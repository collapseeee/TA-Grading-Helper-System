import AdmZip from 'adm-zip';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http, { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { app } from '../index.js';
import { deleteCanvasCredentials, readCourseRepos, writeCanvasCredentials } from '../store.js';
import type {
  ActivePreviewInfo,
  AppStatePayload,
  CanvasWebSubmissionsPreviewResponse,
  StudentSubmission,
} from '../types.js';
import {
  extractGithubUrlFromBuffer,
  extractWebSubmissionLinks,
  normalizeGithubUrl,
  parseCanvasWebSubmissionZip,
} from '../web/repoIngestor.js';
import { startStudentPreview, stopActivePreview } from '../web/webRunner.js';

let tmpRoot = '';
let tmpWorkspaceDir = '';
let server: Server;
let baseUrl = '';
const PREV_WORKSPACE = process.env.TAGHS_WORKSPACE_DIR;

function git(cwd: string, args: string[], env?: Record<string, string>) {
  execFileSync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Student',
      GIT_AUTHOR_EMAIL: 'student@example.com',
      GIT_COMMITTER_NAME: 'Student',
      GIT_COMMITTER_EMAIL: 'student@example.com',
      ...env,
    },
    stdio: 'ignore',
  });
}

async function createSeededRepo(
  baseDir: string,
  name: string,
  subfolder: string,
  commits: Array<{ file: string; content: string; message: string; isoDate: string }>
): Promise<string> {
  const workDir = path.join(baseDir, `${name}-work`);
  const bareDir = path.join(baseDir, `${name}.git`);
  await fs.mkdir(workDir, { recursive: true });
  await fs.mkdir(bareDir, { recursive: true });

  git(bareDir, ['init', '--bare', '-b', 'main']);
  git(workDir, ['init', '-b', 'main']);
  git(workDir, ['config', 'user.email', 'student@example.com']);
  git(workDir, ['config', 'user.name', 'Student']);

  for (const c of commits) {
    const absFile = path.join(workDir, c.file);
    await fs.mkdir(path.dirname(absFile), { recursive: true });
    await fs.writeFile(absFile, c.content, 'utf-8');
    git(workDir, ['add', '.']);
    git(workDir, ['commit', '-m', c.message], {
      GIT_AUTHOR_DATE: c.isoDate,
      GIT_COMMITTER_DATE: c.isoDate,
    });
  }

  git(workDir, ['remote', 'add', 'origin', bareDir]);
  git(workDir, ['push', '-u', 'origin', 'main']);
  return bareDir;
}

describe('Web Dev Evaluation Mode (runnerType: web-repo)', () => {
  beforeAll(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'taghs-web-eval-'));
    tmpWorkspaceDir = path.join(tmpRoot, 'workspace');
    process.env.TAGHS_WORKSPACE_DIR = tmpWorkspaceDir;
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await stopActivePreview();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (PREV_WORKSPACE === undefined) {
      delete process.env.TAGHS_WORKSPACE_DIR;
    } else {
      process.env.TAGHS_WORKSPACE_DIR = PREV_WORKSPACE;
    }
    if (tmpRoot) {
      await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('normalizes GitHub URLs and parses Canvas .html redirect submissions inside submission.zip', () => {
    expect(normalizeGithubUrl('https://github.com/alice/web-lab.git')).toMatchObject({
      repoUrl: 'https://github.com/alice/web-lab',
      cloneUrl: 'https://github.com/alice/web-lab.git',
      subfolderHint: null,
    });
    expect(normalizeGithubUrl('https://github.com/bob/course-repo/tree/main/lab01/')).toMatchObject({
      repoUrl: 'https://github.com/bob/course-repo',
      branchHint: 'main',
      subfolderHint: 'lab01',
    });

    const htmlMeta =
      '<html><head><meta http-equiv="refresh" content="0;url=https://github.com/alice/web-lab.git"></head></html>';
    expect(extractGithubUrlFromBuffer('submission.html', Buffer.from(htmlMeta))?.repoUrl).toBe(
      'https://github.com/alice/web-lab'
    );

    const zip = new AdmZip();
    zip.addFile(
      '692115001Alice_10_20_submission.html',
      Buffer.from(htmlMeta, 'utf-8')
    );
    zip.addFile(
      '692115002Bob_11_21_link.html',
      Buffer.from('<a href="https://github.com/bob/course-repo/tree/main/lab01">Repo</a>', 'utf-8')
    );
    zip.addFile(
      '692115003Carol_12_22_repo.txt',
      Buffer.from('My repo: https://github.com/carol/labs', 'utf-8')
    );

    const parsed = parseCanvasWebSubmissionZip(zip.toBuffer());
    expect(parsed.unparsedFiles).toEqual([]);
    expect(parsed.entries).toHaveLength(3);
    expect(parsed.entries.find((e) => e.studentId === '692115001')?.repoUrl).toBe(
      'https://github.com/alice/web-lab'
    );
    expect(parsed.entries.find((e) => e.studentId === '692115002')?.subfolderHint).toBe('lab01');
    expect(parsed.entries.find((e) => e.studentId === '692115003')?.repoUrl).toBe(
      'https://github.com/carol/labs'
    );
  });

  it('clones persistent course repos, filters date-range commits, switches subfolders, enforces single preview server, and cleans node_modules', async () => {
    const bareA = await createSeededRepo(tmpRoot, 'student-a', 'lab03', [
      {
        file: 'my-homework-1/index.html',
        content: '<h1>Student A Preview</h1>',
        message: 'Initial layout',
        isoDate: '2026-12-10T10:00:00Z',
      },
      {
        file: 'my-homework-1/app.js',
        content: 'console.log("step 2");',
        message: 'Add interactivity',
        isoDate: '2026-12-12T10:00:00Z',
      },
      {
        file: 'my-homework-1/README.md',
        content: '# Lab 3\nUsed ChatGPT for CSS tips.\n![demo](./shot.png)\n',
        message: 'Add README late',
        isoDate: '2026-12-16T10:00:00Z',
      },
      {
        file: 'other-folder/index.html',
        content: '<h1>Other Folder</h1>',
        message: 'Out of window commit',
        isoDate: '2026-11-01T10:00:00Z',
      },
    ]);

    const bareB = await createSeededRepo(tmpRoot, 'student-b', 'lab03', [
      {
        file: 'lab03/index.html',
        content: '<h1>Student B Preview</h1>',
        message: 'Only one commit',
        isoDate: '2026-12-11T10:00:00Z',
      },
    ]);

    const csvText = [
      'studentId,studentName,repoUrl',
      `692115101,Alice,${pathToFileURL(bareA).toString()}`,
      `692115102,Bob,${pathToFileURL(bareB).toString()}`,
    ].join('\n');

    const form = new FormData();
    form.append('name', 'Web Lab 03');
    form.append('courseId', '953214-sem2');
    form.append('labKeyword', 'lab03');
    form.append('labStartDate', '2026-12-08T00:00:00.000Z');
    form.append('dueDate', '2026-12-15T00:00:00.000Z');
    form.append('lateDeadline', '2026-12-22T00:00:00.000Z');
    form.append('minCommits', '3');
    form.append('previewCommand', 'npm start');
    form.append('autoCleanupNodeModules', 'true');
    form.append('allowLocalRepoUrl', 'true');
    form.append(
      'pipelineCommands',
      JSON.stringify([{ id: 'check', label: 'Check', command: 'node -e "console.log(1)"', timeoutMs: 10000, required: true }])
    );
    form.append(
      'rubric',
      JSON.stringify([
        { id: 'lab', label: 'Lab Achievement', maxScore: 8 },
        { id: 'git', label: 'GitHub Usage', maxScore: 1 },
        { id: 'exp', label: 'In-Class Explanation', maxScore: 1 },
      ])
    );
    form.append('rosterCsv', new Blob([csvText], { type: 'text/csv' }), 'roster.csv');

    const setupRes = await fetch(`${baseUrl}/api/setup/web`, { method: 'POST', body: form });
    expect(setupRes.status).toBe(200);
    const state = (await setupRes.json()) as AppStatePayload;
    const asgId = state.assignment!.id;

    // Persistent course registry saved once per course
    const registry = await readCourseRepos('953214-sem2');
    expect(Object.keys(registry).sort()).toEqual(['692115101', '692115102']);

    const alice = state.students.find((s) => s.studentId === '692115101')!;
    const bob = state.students.find((s) => s.studentId === '692115102')!;

    // Bob has only 1 commit (< 3)
    expect(bob.webEval?.selectedSubfolder).toBe('lab03');
    expect(bob.webEval?.gitMetrics?.commitCountOnTime).toBe(1);
    expect(bob.webEval?.gitMetrics?.meetsMinCommits).toBe(false);

    // Manual subfolder switch for Alice (misnamed folder `my-homework-1`)
    const switchRes = await fetch(
      `${baseUrl}/api/assignments/${asgId}/students/692115101/subfolder`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subfolder: 'my-homework-1' }),
      }
    );
    expect(switchRes.status).toBe(200);
    const switched = (await switchRes.json()) as { student: StudentSubmission };
    expect(switched.student.webEval?.selectedSubfolder).toBe('my-homework-1');
    expect(switched.student.webEval?.readmePath).toBe('my-homework-1/README.md');
    expect(switched.student.webEval?.readmeHasImages).toBe(true);
    expect(switched.student.webEval?.gitMetrics?.commitCountOnTime).toBe(2);
    expect(switched.student.webEval?.gitMetrics?.commitCountLate).toBe(1);
    expect(switched.student.webEval?.gitMetrics?.commitsInWindow).toHaveLength(3);
    expect(switched.student.webEval?.gitMetrics?.allCommits).toHaveLength(4);
    expect(
      switched.student.webEval?.gitMetrics?.allCommits?.some(
        (c) => c.message === 'Out of window commit'
      )
    ).toBe(true);
    expect(switched.student.webEval?.gitMetrics?.meetsMinCommits).toBe(true);

    // Single-active-server preview enforcement: start A, then start B (A must stop)
    const prevARes = await fetch(`${baseUrl}/api/preview/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assignmentId: asgId, studentId: '692115101' }),
    });
    expect(prevARes.status).toBe(200);
    const prevA = (await prevARes.json()) as { preview: ActivePreviewInfo };
    const bodyA = await (await fetch(prevA.preview.url)).text();
    expect(bodyA).toContain('Student A Preview');

    const prevBRes = await fetch(`${baseUrl}/api/preview/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assignmentId: asgId, studentId: '692115102' }),
    });
    expect(prevBRes.status).toBe(200);
    const prevB = (await prevBRes.json()) as { preview: ActivePreviewInfo };
    const bodyB = await (await fetch(prevB.preview.url)).text();
    expect(bodyB).toContain('Student B Preview');

    // Old preview A server must be closed/unreachable (or replaced if same port reused)
    if (prevA.preview.url !== prevB.preview.url) {
      await expect(fetch(prevA.preview.url)).rejects.toThrow();
    }
    await fetch(`${baseUrl}/api/preview/stop`, { method: 'POST' });

    // Auto-cleanup node_modules on marking student checked + purge-node-modules
    const aliceNm = path.join(registry['692115101'].localRepoPath, 'my-homework-1', 'node_modules');
    const bobNm = path.join(registry['692115102'].localRepoPath, 'lab03', 'node_modules');
    await fs.mkdir(aliceNm, { recursive: true });
    await fs.mkdir(bobNm, { recursive: true });
    await fs.writeFile(path.join(aliceNm, 'pkg.bin'), 'x'.repeat(2048));
    await fs.writeFile(path.join(bobNm, 'pkg.bin'), 'y'.repeat(4096));

    const gradeRes = await fetch(`${baseUrl}/api/students/692115101/grade`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        assignmentId: asgId,
        rubricScores: { lab: 8, git: 1, exp: 1 },
        explanationStatus: 'EXPLAINED',
        excelChecked: true,
        canvasSubmitted: true,
      }),
    });
    expect(gradeRes.status).toBe(200);
    const graded = (await gradeRes.json()) as { student: StudentSubmission };
    expect(graded.student.score).toBe(10);
    expect(graded.student.webEval?.nodeModulesInstalled).toBe(false);
    await expect(fs.access(aliceNm)).rejects.toThrow();

    // Purge remaining node_modules (Bob's) while keeping .git intact
    const purgeRes = await fetch(`${baseUrl}/api/assignments/${asgId}/purge-node-modules`, {
      method: 'POST',
    });
    expect(purgeRes.status).toBe(200);
    const purged = (await purgeRes.json()) as { freedBytes: number; purgedCount: number };
    expect(purged.purgedCount).toBe(1);
    expect(purged.freedBytes).toBeGreaterThanOrEqual(4096);
    await expect(fs.access(bobNm)).rejects.toThrow();
    // .git directory must still exist
    await expect(fs.access(path.join(registry['692115102'].localRepoPath, '.git'))).resolves.toBeUndefined();
  }, 45_000);

  it('extracts and ranks multi-link GitHub repos across submission URL, body, comments, and attachments', () => {
    expect(normalizeGithubUrl('https://github.com/octocat')).toBeNull();
    expect(normalizeGithubUrl('https://github.com/orgs/acme')).toBeNull();

    // Existing repo takes highest precedence
    const rankedExisting = extractWebSubmissionLinks(
      {
        submissionUrl: 'https://github.com/alice/other-repo',
        body: '<p>Demo: https://alice.vercel.app and https://github.com/alice/lab03-app.git</p>',
        comments: ['Profile: https://github.com/alice and backup https://github.com/alice/saved-repo'],
      },
      { existingRepoUrl: 'https://github.com/alice/saved-repo', labKeyword: 'lab03' }
    );
    expect(rankedExisting.hasMultipleRepoLinks).toBe(true);
    expect(rankedExisting.candidateRepoUrls.map((c) => c.repoUrl)).toEqual([
      'https://github.com/alice/other-repo',
      'https://github.com/alice/lab03-app',
      'https://github.com/alice/saved-repo',
    ]);
    expect(rankedExisting.selectedRepoUrl).toBe('https://github.com/alice/saved-repo');
    expect(rankedExisting.otherLinks).toContain('https://alice.vercel.app');
    expect(rankedExisting.otherLinks).toContain('https://github.com/alice');

    // Without existing repo, submission.url beats body/comment
    const rankedSubUrl = extractWebSubmissionLinks(
      {
        submissionUrl: 'https://github.com/bob/submitted-repo/tree/main/lab03',
        body: 'Old link: https://github.com/bob/lab03-old',
      },
      { labKeyword: 'lab03' }
    );
    expect(rankedSubUrl.selectedRepoUrl).toBe('https://github.com/bob/submitted-repo');
    expect(rankedSubUrl.candidateRepoUrls[0].subfolderHint).toBe('lab03');

    // Without existing repo or submission.url, labKeyword match wins
    const rankedKeyword = extractWebSubmissionLinks(
      {
        body: 'Starter: https://github.com/carol/template',
        comments: ['My work: https://github.com/carol/web-lab03'],
        attachmentTexts: [
          {
            filename: 'link.html',
            text: '<meta http-equiv="refresh" content="0;url=https://youtu.be/demo123">',
          },
        ],
      },
      { labKeyword: 'lab03' }
    );
    expect(rankedKeyword.selectedRepoUrl).toBe('https://github.com/carol/web-lab03');
    expect(rankedKeyword.otherLinks).toContain('https://youtu.be/demo123');
  });

  it('previews Mango Canvas web submissions (GET only) and applies TA repoOverrides on setup/web', async () => {
    const repoOneUrl = pathToFileURL(
      await createSeededRepo(tmpRoot, 'canvas-override-1', 'lab03', [
        {
          file: 'lab03/index.html',
          content: '<h1>Repo One</h1>',
          message: 'feat: repo one',
          isoDate: '2026-12-02T10:00:00Z',
        },
      ])
    ).toString();
    const repoTwoUrl = pathToFileURL(
      await createSeededRepo(tmpRoot, 'canvas-override-2', 'lab03', [
        {
          file: 'lab03/index.html',
          content: '<h1>Repo Two Override</h1>',
          message: 'feat: repo two',
          isoDate: '2026-12-02T11:00:00Z',
        },
      ])
    ).toString();
    const repoSingleUrl = pathToFileURL(
      await createSeededRepo(tmpRoot, 'canvas-single', 'lab03', [
        {
          file: 'lab03/index.html',
          content: '<h1>Single Repo</h1>',
          message: 'feat: single',
          isoDate: '2026-12-02T12:00:00Z',
        },
      ])
    ).toString();

    const canvasToken = 'test-web-canvas-token-9999';
    const receivedMethods: string[] = [];
    const receivedUrls: string[] = [];

    const mockCanvas = http.createServer((req, res) => {
      receivedMethods.push(req.method || '');
      receivedUrls.push(req.url || '');
      if (req.headers.authorization !== `Bearer ${canvasToken}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errors: [{ message: 'Unauthorized' }] }));
        return;
      }
      if ((req.url || '').startsWith('/api/v1/courses/555/assignments/666/submissions')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify([
            {
              user_id: 1,
              submitted_at: '2026-12-02T12:00:00Z',
              late: false,
              workflow_state: 'submitted',
              url: repoSingleUrl,
              user: { id: 1, name: 'Single Student', sis_user_id: '692115201' },
            },
            {
              user_id: 2,
              submitted_at: '2026-12-02T13:00:00Z',
              late: true,
              workflow_state: 'submitted',
              url: repoOneUrl,
              body: `Demo: https://student2.vercel.app`,
              submission_comments: [
                { comment: `Actually please grade ${repoTwoUrl} instead!` },
              ],
              user: { id: 2, name: 'Multi Student', sis_user_id: '692115202' },
            },
            {
              user_id: 3,
              submitted_at: '2026-12-02T14:00:00Z',
              late: false,
              workflow_state: 'submitted',
              body: 'Deployed at https://no-github.vercel.app',
              user: { id: 3, name: 'Missing Repo Student', sis_user_id: '692115203' },
            },
            {
              user_id: 4,
              submitted_at: null,
              late: false,
              workflow_state: 'unsubmitted',
              user: { id: 4, name: 'Unsubmitted Student', sis_user_id: '692115204' },
            },
          ])
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => mockCanvas.listen(0, '127.0.0.1', () => resolve()));
    const mockOrigin = `http://127.0.0.1:${(mockCanvas.address() as AddressInfo).port}`;

    try {
      await writeCanvasCredentials(canvasToken, mockOrigin);

      const previewRes = await fetch(
        `${baseUrl}/api/canvas/courses/555/assignments/666/web-submissions?baseUrl=${encodeURIComponent(
          mockOrigin
        )}&localCourseId=WEB-CANVAS-TEST&labKeyword=lab03&allowLocalRepoUrl=true`
      );
      expect(previewRes.status).toBe(200);
      const preview = (await previewRes.json()) as CanvasWebSubmissionsPreviewResponse;
      expect(preview.summary).toEqual({
        total: 4,
        singleRepo: 1,
        multipleLinks: 1,
        missingUrl: 1,
        unsubmitted: 1,
      });

      const multi = preview.students.find((s) => s.studentId === '692115202');
      expect(multi?.hasMultipleRepoLinks).toBe(true);
      expect(multi?.selectedRepoUrl).toBe(repoOneUrl);
      expect(multi?.candidateRepoUrls.map((c) => c.repoUrl)).toEqual([repoOneUrl, repoTwoUrl]);
      expect(multi?.otherLinks).toContain('https://student2.vercel.app');

      // All outbound calls to Mango Canvas must be GET and include submission_comments
      expect(receivedMethods.every((m) => m === 'GET')).toBe(true);
      expect(receivedUrls.some((u) => u.includes('include[]=submission_comments'))).toBe(true);

      // Now create assignment via webSourceMode=canvas with repoOverride selecting repoTwoUrl
      const form = new FormData();
      form.append('name', 'Lab 03 Canvas API');
      form.append('courseId', 'WEB-CANVAS-TEST');
      form.append('courseName', '953214 Web Dev');
      form.append('labKeyword', 'lab03');
      form.append('dueDate', '2026-12-03T16:59:59Z');
      form.append('labStartDate', '2026-11-26T16:59:59Z');
      form.append('lateDeadline', '2026-12-10T16:59:59Z');
      form.append('minCommits', '1');
      form.append('pipelineCommands', JSON.stringify([]));
      form.append('previewCommand', 'npm start');
      form.append('webSourceMode', 'canvas');
      form.append('canvasBaseUrl', mockOrigin);
      form.append('canvasCourseId', '555');
      form.append('canvasAssignmentId', '666');
      form.append('allowLocalRepoUrl', 'true');
      form.append('repoOverrides', JSON.stringify({ '692115202': repoTwoUrl }));

      const setupRes = await fetch(`${baseUrl}/api/setup/web`, { method: 'POST', body: form });
      expect(setupRes.status).toBe(200);
      const state = (await setupRes.json()) as AppStatePayload;

      expect(state.assignment?.canvasCourseId).toBe('555');
      expect(state.assignment?.canvasAssignmentUrl).toBe(
        `${mockOrigin}/courses/555/assignments/666`
      );
      expect(state.students.map((s) => s.studentId).sort()).toEqual(['692115201', '692115202']);
      const overridden = state.students.find((s) => s.studentId === '692115202');
      expect(overridden?.webEval?.repoUrl).toBe(repoTwoUrl);
      expect(overridden?.isCanvasLate).toBe(true);
      expect(state.unparsedFiles).toEqual(
        expect.arrayContaining([
          '692115203 Missing Repo Student (MISSING_URL)',
          '692115204 Unsubmitted Student (UNSUBMITTED)',
        ])
      );

      const registry = await readCourseRepos('WEB-CANVAS-TEST');
      expect(registry['692115202']?.repoUrl).toBe(repoTwoUrl);
      const clonedIndex = await fs.readFile(
        path.join(registry['692115202'].localRepoPath, 'lab03', 'index.html'),
        'utf-8'
      );
      expect(clonedIndex).toContain('Repo Two Override');
      expect(receivedMethods.every((m) => m === 'GET')).toBe(true);
    } finally {
      await deleteCanvasCredentials();
      await new Promise<void>((resolve) => mockCanvas.close(() => resolve()));
    }
  }, 45_000);

  it('fails fast with logs for CLI-only scripts and auto-detects hardcoded ports for live preview', async () => {
    // 1) CLI-only script (exits with code 0 without binding a port)
    const cliDir = path.join(tmpRoot, 'preview-cli-only');
    await fs.mkdir(cliDir, { recursive: true });
    await fs.writeFile(
      path.join(cliDir, 'package.json'),
      JSON.stringify({ name: 'cli-test', type: 'module', scripts: { start: 'node app.js' } }),
      'utf-8'
    );
    await fs.writeFile(
      path.join(cliDir, 'app.js'),
      "console.log('CLI report output: 42 THB');\n",
      'utf-8'
    );

    const startTime = Date.now();
    await expect(
      startStudentPreview({
        assignmentId: 'test-cli',
        studentId: '692115901',
        folderPath: cliDir,
        previewCommand: 'npm start',
      })
    ).rejects.toMatchObject({
      name: 'PreviewStartError',
      statusCode: 422,
      exitCode: 0,
      logs: expect.stringContaining('CLI report output: 42 THB'),
    });
    expect(Date.now() - startTime).toBeLessThan(5000);

    // 2) Hardcoded-port server (ignores process.env.PORT and logs its own port)
    const hardcodedDir = path.join(tmpRoot, 'preview-hardcoded-port');
    await fs.mkdir(hardcodedDir, { recursive: true });
    await fs.writeFile(
      path.join(hardcodedDir, 'package.json'),
      JSON.stringify({ name: 'hardcoded-test', type: 'module', scripts: { start: 'node server.js' } }),
      'utf-8'
    );
    await fs.writeFile(
      path.join(hardcodedDir, 'server.js'),
      `import http from 'node:http';
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<h1>Hardcoded Port Works</h1>');
});
server.listen(0, '127.0.0.1', () => {
  console.log('Running at http://localhost:' + server.address().port);
});
`,
      'utf-8'
    );

    try {
      const info = await startStudentPreview({
        assignmentId: 'test-hardcoded',
        studentId: '692115902',
        folderPath: hardcodedDir,
        previewCommand: 'npm start',
      });
      const body = await (await fetch(info.url)).text();
      expect(body).toContain('Hardcoded Port Works');
    } finally {
      await stopActivePreview();
    }
  }, 20_000);
});
