import AdmZip from 'adm-zip';
import http, { type Server } from 'node:http';
import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  assertReadOnlyGetRequest,
  CANVAS_READ_ONLY_ERROR,
  CanvasSyncError,
  fetchSingleCanvasSubmission,
  parseCanvasAssignmentUrl,
  parseNextLinkHeader,
} from '../canvasSync.js';
import { app } from '../index.js';
import { deleteCanvasCredentials, writeCanvasCredentials } from '../store.js';
import type {
  AppStatePayload,
  CanvasSyncSummary,
  CanvasTokenStatus,
  StudentSubmission,
} from '../types.js';

let tmpWorkspaceDir = '';
let appServer: Server;
let appBaseUrl = '';
let mockCanvasServer: Server;
let mockCanvasOrigin = '';

const VALID_TOKEN = 'super-secret-canvas-token-12345';

function makeJava(output: string): string {
  return `public class Main {
  public static void main(String[] args) {
    System.out.println("${output}");
  }
}
`;
}

describe('Mango Canvas API submission timestamp sync', () => {
  beforeAll(async () => {
    tmpWorkspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'taghs-canvas-sync-test-'));
    process.env.TAGHS_WORKSPACE_DIR = tmpWorkspaceDir;

    await new Promise<void>((resolve) => {
      appServer = app.listen(0, '127.0.0.1', () => resolve());
    });
    const appAddr = appServer.address() as AddressInfo;
    appBaseUrl = `http://127.0.0.1:${appAddr.port}`;

    await new Promise<void>((resolve) => {
      mockCanvasServer = http.createServer((req, res) => {
        const auth = req.headers.authorization;
        if (auth !== `Bearer ${VALID_TOKEN}`) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ errors: [{ message: 'Invalid access token.' }] }));
          return;
        }

        const url = new URL(req.url || '/', mockCanvasOrigin);
        if (url.pathname === '/api/v1/courses/777/assignments/888/submissions') {
          const page = url.searchParams.get('page') || '1';
          if (page === '1') {
            res.writeHead(200, {
              'Content-Type': 'application/json',
              Link: `<${mockCanvasOrigin}/api/v1/courses/777/assignments/888/submissions?page=2&per_page=100>; rel="next"`,
            });
            res.end(
              JSON.stringify([
                // Matched via sis_user_id: on-time
                {
                  user_id: 9001,
                  submitted_at: '2026-12-01T10:15:00.000Z',
                  late: false,
                  seconds_late: 0,
                  user: {
                    id: 9001,
                    name: 'Alice Wonder',
                    sis_user_id: '692115001',
                  },
                },
                // Matched via 9-digit prefix in user.name & omitted studentName '-': late > 1 week
                {
                  user_id: 109858,
                  submitted_at: '2026-12-10T18:30:00.000Z',
                  late: true,
                  seconds_late: 9 * 24 * 60 * 60,
                  user: {
                    id: 109858,
                    name: '692115002 Somchai Jaidee',
                  },
                },
              ])
            );
            return;
          }

          // Page 2: matched via canvasUserId fallback & manual override preservation
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify([
              {
                user_id: 109859,
                submitted_at: '2026-12-03T12:00:00.000Z',
                late: true,
                seconds_late: 2 * 24 * 60 * 60,
                user: {
                  id: 109859,
                  name: 'External Account User',
                },
              },
              {
                user_id: 109860,
                submitted_at: '2026-12-12T08:45:00.000Z',
                late: true,
                seconds_late: 10 * 24 * 60 * 60,
                user: {
                  id: 109860,
                  name: 'Manual Tier Student',
                  sis_user_id: '692115004',
                },
              },
            ])
          );
          return;
        }

        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errors: [{ message: 'Not found' }] }));
      });
      mockCanvasServer.listen(0, '127.0.0.1', () => {
        const addr = mockCanvasServer.address() as AddressInfo;
        mockCanvasOrigin = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  }, 30_000);

  afterAll(async () => {
    await Promise.all([
      new Promise<void>((resolve) => (appServer ? appServer.close(() => resolve()) : resolve())),
      new Promise<void>((resolve) =>
        mockCanvasServer ? mockCanvasServer.close(() => resolve()) : resolve()
      ),
    ]);
    delete process.env.TAGHS_WORKSPACE_DIR;
    if (tmpWorkspaceDir) {
      await fs.rm(tmpWorkspaceDir, { recursive: true, force: true });
    }
  });

  it('parses standard and SpeedGrader URLs, enforces HTTPS, and blocks embedded credentials & cross-origin pagination', () => {
    const std = parseCanvasAssignmentUrl(
      'https://mango.cmu.ac.th/courses/12345/assignments/67890?module_item_id=5'
    );
    expect(std).toEqual({
      baseUrl: 'https://mango.cmu.ac.th',
      courseId: '12345',
      canvasAssignmentId: '67890',
      normalizedUrl: 'https://mango.cmu.ac.th/courses/12345/assignments/67890',
    });

    const sg = parseCanvasAssignmentUrl(
      'https://mango.cmu.ac.th/courses/12345/gradebook/speed_grader?assignment_id=67890&student_id=1'
    );
    expect(sg.courseId).toBe('12345');
    expect(sg.canvasAssignmentId).toBe('67890');

    expect(() =>
      parseCanvasAssignmentUrl('http://mango.cmu.ac.th/courses/1/assignments/2')
    ).toThrow(/HTTPS/i);

    expect(() =>
      parseCanvasAssignmentUrl('https://user:pass@mango.cmu.ac.th/courses/1/assignments/2')
    ).toThrow(/credentials/i);

    expect(
      parseNextLinkHeader(
        '<https://mango.cmu.ac.th/api/v1/courses/1/assignments/2/submissions?page=2>; rel="next"',
        'https://mango.cmu.ac.th'
      )
    ).toBe('https://mango.cmu.ac.th/api/v1/courses/1/assignments/2/submissions?page=2');

    expect(() =>
      parseNextLinkHeader(
        '<https://evil.example.com/steal-token>; rel="next"',
        'https://mango.cmu.ac.th'
      )
    ).toThrow(/cross-origin/i);
  });

  it('syncs paginated Canvas submissions, updates timestamps/lateness/scores, handles 401 safely, and never writes token to disk', async () => {
    const dueDate = '2026-12-01T16:59:00.000Z';
    const zip = new AdmZip();

    const addOldFile = (entryPath: string, content: string) => {
      zip.addFile(entryPath, Buffer.from(content, 'utf-8'));
      const entry = zip.getEntry(entryPath);
      if (entry) {
        // Stamped with a bogus export date far after dueDate
        entry.header.time = new Date('2026-12-16T09:20:52.000Z');
      }
    };

    addOldFile('submissions/692115001Alice_1001_201_Main.java', makeJava('OK'));
    // No name in Canvas filename -> studentName starts as '-'
    addOldFile('submissions/692115002_LATE_109858_202_Main.java', makeJava('OK'));
    // Different 9-digit prefix but matches via subId/canvasUserId = 109859
    addOldFile('submissions/692115003Bob_109859_203_Main.java', makeJava('OK'));
    // Student with manual late tier override that must remain preserved
    addOldFile('submissions/692115004Carol_LATE_109860_204_Main.java', makeJava('OK'));

    const form = new FormData();
    form.append('name', 'Canvas Sync Lab');
    form.append('dueDate', dueDate);
    form.append('maxScore', '10');
    form.append('expectedOutput', 'OK');
    form.append('cliArgs', '');
    form.append('stdinInput', '');
    form.append('timeoutMs', '5000');
    form.append('submissionZip', new Blob([zip.toBuffer()]), 'submissions.zip');

    const setupRes = await fetch(`${appBaseUrl}/api/setup`, { method: 'POST', body: form });
    expect(setupRes.status).toBe(200);
    const setupState = (await setupRes.json()) as AppStatePayload;
    const asgId = setupState.assignment!.id;

    // Before sync, timestamp source comes from file_mtime
    const beforeMap = Object.fromEntries(setupState.students.map((s) => [s.studentId, s]));
    expect(beforeMap['692115001'].submittedAtSource).toBe('file_mtime');
    expect(beforeMap['692115002'].studentName).toBe('-');

    // Manually waive late penalty on 692115004 before syncing
    await fetch(`${appBaseUrl}/api/students/692115004/grade`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        assignmentId: asgId,
        latePenaltyTier: 'NONE',
      }),
    });

    // Reject bad token cleanly with 401 without echoing token
    const badToken = 'wrong-token-do-not-leak';
    const badRes = await fetch(`${appBaseUrl}/api/assignments/${asgId}/sync-canvas`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        canvasAssignmentUrl: `${mockCanvasOrigin}/courses/777/assignments/888`,
        apiToken: badToken,
      }),
    });
    expect(badRes.status).toBe(401);
    const badPayload = (await badRes.json()) as { error: string };
    expect(badPayload.error).toContain('401');
    expect(badPayload.error).not.toContain(badToken);

    // Perform real sync against local mock Canvas server
    const syncRes = await fetch(`${appBaseUrl}/api/assignments/${asgId}/sync-canvas`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        canvasAssignmentUrl: `${mockCanvasOrigin}/courses/777/assignments/888`,
        apiToken: VALID_TOKEN,
      }),
    });
    expect(syncRes.status).toBe(200);
    const synced = (await syncRes.json()) as { state: AppStatePayload; sync: CanvasSyncSummary };

    expect(synced.sync.totalRemoteSubmissions).toBe(4);
    expect(synced.sync.matchedCount).toBe(4);
    expect(synced.sync.unmatchedStudentIds).toEqual([]);
    expect(synced.state.assignment!.canvasAssignmentUrl).toBe(
      `${mockCanvasOrigin}/courses/777/assignments/888`
    );
    expect(synced.state.assignment!.canvasSyncedAt).toBeTruthy();

    const byId = Object.fromEntries(synced.state.students.map((s) => [s.studentId, s]));

    // 001: on-time verified Canvas timestamp
    expect(byId['692115001'].submittedAt).toBe('2026-12-01T10:15:00.000Z');
    expect(byId['692115001'].submittedAtSource).toBe('canvas_api');
    expect(byId['692115001'].isCanvasLate).toBe(false);
    expect(byId['692115001'].score).toBe(10);

    // 002: matched from 9-digit prefix, name enriched from '-', seconds_late > 1 wk -> -50%
    expect(byId['692115002'].submittedAt).toBe('2026-12-10T18:30:00.000Z');
    expect(byId['692115002'].submittedAtSource).toBe('canvas_api');
    expect(byId['692115002'].studentName).toBe('Somchai Jaidee');
    expect(byId['692115002'].isCanvasLate).toBe(true);
    expect(byId['692115002'].latePenaltyTier).toBe('OVER_WEEK_1');
    expect(byId['692115002'].score).toBe(5);

    // 003: page 2 matched via canvasUserId 109859, late <= 1 wk -> -25%
    expect(byId['692115003'].submittedAt).toBe('2026-12-03T12:00:00.000Z');
    expect(byId['692115003'].submittedAtSource).toBe('canvas_api');
    expect(byId['692115003'].isCanvasLate).toBe(true);
    expect(byId['692115003'].latePenaltyTier).toBe('WEEK_1');
    expect(byId['692115003'].score).toBe(7.5);

    // 004: timestamp updated from Canvas API, manual NONE override preserved!
    expect(byId['692115004'].submittedAt).toBe('2026-12-12T08:45:00.000Z');
    expect(byId['692115004'].submittedAtSource).toBe('canvas_api');
    expect(byId['692115004'].latePenaltyManual).toBe(true);
    expect(byId['692115004'].latePenaltyTier).toBe('NONE');
    expect(byId['692115004'].score).toBe(10);

    // Security check: token must NEVER be written anywhere in assignment.json or grades.json
    const assignmentJsonRaw = await fs.readFile(
      path.join(tmpWorkspaceDir, 'assignments', asgId, 'assignment.json'),
      'utf-8'
    );
    const gradesJsonRaw = await fs.readFile(
      path.join(tmpWorkspaceDir, 'assignments', asgId, 'grades.json'),
      'utf-8'
    );
    expect(assignmentJsonRaw).not.toContain(VALID_TOKEN);
    expect(gradesJsonRaw).not.toContain(VALID_TOKEN);

    // Sync saved VALID_TOKEN automatically after succeeding; /api/canvas/credentials exposes only masked hint
    expect(synced.state.canvasTokenStatus?.hasSavedToken).toBe(true);
    expect(synced.state.canvasTokenStatus?.tokenHint).toBe('••••2345');

    const credStatusRes = await fetch(`${appBaseUrl}/api/canvas/credentials`);
    expect(credStatusRes.status).toBe(200);
    const credStatus = (await credStatusRes.json()) as CanvasTokenStatus;
    expect(credStatus.hasSavedToken).toBe(true);
    expect(credStatus.tokenHint).toBe('••••2345');
    expect(JSON.stringify(credStatus)).not.toContain(VALID_TOKEN);
  }, 30_000);

  it('reuses the saved global token on setup auto-sync, second assignments, and deletes cleanly', async () => {
    const dueDate = '2026-12-01T16:59:00.000Z';

    // Save token via PUT /api/canvas/credentials (never returns raw token)
    const putRes = await fetch(`${appBaseUrl}/api/canvas/credentials`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiToken: VALID_TOKEN }),
    });
    expect(putRes.status).toBe(200);
    const putStatus = (await putRes.json()) as CanvasTokenStatus;
    expect(putStatus.hasSavedToken).toBe(true);
    expect(putStatus.tokenHint).toBe('••••2345');
    expect(JSON.stringify(putStatus)).not.toContain(VALID_TOKEN);

    // Create Assignment 2 WITH canvasAssignmentUrl -> auto-syncs during setup using saved token!
    const zip2 = new AdmZip();
    zip2.addFile(
      'submissions/692115001Alice_1001_201_Main.java',
      Buffer.from(makeJava('OK'), 'utf-8')
    );
    const form2 = new FormData();
    form2.append('name', 'Auto Sync Setup Lab');
    form2.append('dueDate', dueDate);
    form2.append('maxScore', '10');
    form2.append('expectedOutput', 'OK');
    form2.append('canvasAssignmentUrl', `${mockCanvasOrigin}/courses/777/assignments/888`);
    form2.append('submissionZip', new Blob([zip2.toBuffer()]), 'submissions.zip');

    const setup2Res = await fetch(`${appBaseUrl}/api/setup`, { method: 'POST', body: form2 });
    expect(setup2Res.status).toBe(200);
    const setup2State = (await setup2Res.json()) as AppStatePayload;
    expect(setup2State.assignment!.canvasSyncedAt).toBeTruthy();
    expect(setup2State.students[0].submittedAt).toBe('2026-12-01T10:15:00.000Z');
    expect(setup2State.students[0].submittedAtSource).toBe('canvas_api');

    // Sync Assignment 2 again WITHOUT passing apiToken in request body -> reuses saved global token
    const reuseRes = await fetch(
      `${appBaseUrl}/api/assignments/${setup2State.assignment!.id}/sync-canvas`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          canvasAssignmentUrl: `${mockCanvasOrigin}/courses/777/assignments/888`,
        }),
      }
    );
    expect(reuseRes.status).toBe(200);
    const reusePayload = (await reuseRes.json()) as {
      state: AppStatePayload;
      sync: CanvasSyncSummary;
    };
    expect(reusePayload.sync.matchedCount).toBe(1);

    // Delete global token -> subsequent sync without apiToken returns 400
    const delRes = await fetch(`${appBaseUrl}/api/canvas/credentials`, { method: 'DELETE' });
    expect(delRes.status).toBe(200);
    const delStatus = (await delRes.json()) as CanvasTokenStatus;
    expect(delStatus.hasSavedToken).toBe(false);
    expect(delStatus.tokenHint).toBeNull();

    const afterDelRes = await fetch(
      `${appBaseUrl}/api/assignments/${setup2State.assignment!.id}/sync-canvas`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          canvasAssignmentUrl: `${mockCanvasOrigin}/courses/777/assignments/888`,
        }),
      }
    );
    expect(afterDelRes.status).toBe(400);
  }, 30_000);

  it('enforces read-only GET-only guardrail on outbound Canvas requests', () => {
    expect(() => assertReadOnlyGetRequest({ method: 'GET' })).not.toThrow();

    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect(() => assertReadOnlyGetRequest({ method })).toThrowError(CanvasSyncError);
      expect(() => assertReadOnlyGetRequest({ method })).toThrow(CANVAS_READ_ONLY_ERROR);
    }

    expect(() =>
      assertReadOnlyGetRequest({ method: 'GET', body: JSON.stringify({ score: 10 }) })
    ).toThrowError(CanvasSyncError);
    expect(() =>
      assertReadOnlyGetRequest({ method: 'GET', body: JSON.stringify({ score: 10 }) })
    ).toThrow('Canvas client is strictly read-only: only GET requests are allowed.');
  });

  it('fetches single student submission (read-only GET), handles NOT_FOUND/404, and ingests late coding submission cleanly', async () => {
    const dueDate = '2026-12-01T16:59:59.000Z';
    const lateSubIso = '2026-12-03T12:00:00.000Z'; // 2 days late -> WEEK_1 (-25%)
    const singleToken = 'single-fetch-token-67890';
    const observedMethods: string[] = [];
    let bobSubmitted = false;

    const singleMock = http.createServer((req, res) => {
      observedMethods.push(req.method || '');
      if (req.headers.authorization !== `Bearer ${singleToken}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errors: [{ message: 'Unauthorized' }] }));
        return;
      }

      const url = new URL(req.url || '/', singleOrigin);
      if (url.pathname === '/api/v1/courses/321/assignments/654/submissions') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify([
            {
              user_id: 5001,
              submission_type: 'online_upload',
              workflow_state: 'submitted',
              submitted_at: '2026-12-01T10:00:00.000Z',
              late: false,
              seconds_late: 0,
              user: { id: 5001, name: 'Alice OnTime', sis_user_id: '692115801' },
              attachments: [
                {
                  id: 1,
                  filename: 'Main.java',
                  display_name: 'Main.java',
                  url: `${singleOrigin}/files/alice-main.java`,
                },
              ],
            },
            bobSubmitted
              ? {
                  user_id: 5002,
                  submission_type: 'online_upload',
                  workflow_state: 'submitted',
                  submitted_at: lateSubIso,
                  late: true,
                  seconds_late: 2 * 24 * 60 * 60,
                  score: 7.5,
                  grade: '7.5',
                  grade_matches_current_submission: true,
                  submission_comments: [{ comment: 'Submitted late, sorry!' }],
                  user: { id: 5002, name: 'Bob Late', sis_user_id: '692115802' },
                  attachments: [
                    {
                      id: 2,
                      filename: 'Main(1).java',
                      display_name: 'Main(1).java',
                      url: `${singleOrigin}/files/bob-main.java`,
                    },
                  ],
                }
              : {
                  user_id: 5002,
                  submission_type: null,
                  workflow_state: 'unsubmitted',
                  submitted_at: null,
                  late: false,
                  user: { id: 5002, name: 'Bob Late', sis_user_id: '692115802' },
                  attachments: [],
                },
          ])
        );
        return;
      }

      if (url.pathname === '/api/v1/courses/321/assignments/654/submissions/5002') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (!bobSubmitted) {
          res.end(
            JSON.stringify({
              user_id: 5002,
              submission_type: null,
              workflow_state: 'unsubmitted',
              submitted_at: null,
              late: false,
              user: { id: 5002, name: 'Bob Late', sis_user_id: '692115802' },
              attachments: [],
            })
          );
        } else {
          res.end(
            JSON.stringify({
              user_id: 5002,
              submission_type: 'online_upload',
              workflow_state: 'submitted',
              submitted_at: lateSubIso,
              late: true,
              seconds_late: 2 * 24 * 60 * 60,
              score: 7.5,
              grade: '7.5',
              grade_matches_current_submission: true,
              submission_comments: [{ comment: 'Submitted late, sorry!' }],
              user: { id: 5002, name: 'Bob Late', sis_user_id: '692115802' },
              attachments: [
                {
                  id: 2,
                  filename: 'Main(1).java',
                  display_name: 'Main(1).java',
                  url: `${singleOrigin}/files/bob-main.java`,
                },
              ],
            })
          );
        }
        return;
      }

      if (url.pathname === '/api/v1/courses/321/assignments/654/submissions/9999') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errors: [{ message: 'Not found' }] }));
        return;
      }

      if (url.pathname === '/files/alice-main.java') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(makeJava('HELLO'));
        return;
      }

      if (url.pathname === '/files/bob-main.java') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(makeJava('HELLO'));
        return;
      }

      if (url.pathname === '/api/v1/courses/321') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 321, name: 'CS101', course_code: 'CS101' }));
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ errors: [{ message: 'Not found' }] }));
    });

    await new Promise<void>((resolve) => singleMock.listen(0, '127.0.0.1', () => resolve()));
    const singleOrigin = `http://127.0.0.1:${(singleMock.address() as AddressInfo).port}`;

    try {
      // 1) Direct unit tests on fetchSingleCanvasSubmission: 404 & unsubmitted & fallback
      const notFound404 = await fetchSingleCanvasSubmission({
        baseUrl: singleOrigin,
        apiToken: singleToken,
        courseId: '321',
        assignmentId: '654',
        canvasUserId: '9999',
        studentId: '692115999',
      });
      expect(notFound404).toEqual({ found: false });

      const unsubDirect = await fetchSingleCanvasSubmission({
        baseUrl: singleOrigin,
        apiToken: singleToken,
        courseId: '321',
        assignmentId: '654',
        canvasUserId: '5002',
        studentId: '692115802',
      });
      expect(unsubDirect).toEqual({ found: false });

      const fallbackFound = await fetchSingleCanvasSubmission({
        baseUrl: singleOrigin,
        apiToken: singleToken,
        courseId: '321',
        assignmentId: '654',
        canvasUserId: null,
        studentId: '692115801',
      });
      expect(fallbackFound.found).toBe(true);

      // 2) Create a non-Canvas local assignment -> endpoint returns 400
      const zipLocal = new AdmZip();
      zipLocal.addFile('692115801Alice_1_1_Main.java', Buffer.from(makeJava('HELLO'), 'utf-8'));
      const localForm = new FormData();
      localForm.append('name', 'Local Non-Canvas Lab');
      localForm.append('dueDate', dueDate);
      localForm.append('maxScore', '10');
      localForm.append('expectedOutput', 'HELLO');
      localForm.append('submissionZip', new Blob([zipLocal.toBuffer()]), 'subs.zip');
      const localRes = await fetch(`${appBaseUrl}/api/setup`, { method: 'POST', body: localForm });
      const localState = (await localRes.json()) as AppStatePayload;

      const nonCanvasFetch = await fetch(
        `${appBaseUrl}/api/assignments/${localState.assignment!.id}/students/692115801/fetch-canvas-submission`,
        { method: 'POST' }
      );
      expect(nonCanvasFetch.status).toBe(400);

      // 3) Pull Canvas coding assignment where Alice submitted and Bob is MISSING
      await writeCanvasCredentials(singleToken, singleOrigin);
      const canvasForm = new FormData();
      canvasForm.append('name', 'Canvas Single Fetch Lab');
      canvasForm.append('assignmentType', 'coding');
      canvasForm.append('dueDate', dueDate);
      canvasForm.append('maxScore', '10');
      canvasForm.append('expectedOutput', 'HELLO');
      canvasForm.append('canvasAssignmentUrl', `${singleOrigin}/courses/321/assignments/654`);

      const canvasSetupRes = await fetch(`${appBaseUrl}/api/setup/canvas`, {
        method: 'POST',
        body: canvasForm,
      });
      expect(canvasSetupRes.status).toBe(200);
      const canvasState = (await canvasSetupRes.json()) as AppStatePayload;
      const asgId = canvasState.assignment!.id;

      const aliceBefore = canvasState.students.find((s) => s.studentId === '692115801')!;
      const bobBefore = canvasState.students.find((s) => s.studentId === '692115802')!;
      expect(aliceBefore.status).toBe('CORRECT');
      expect(aliceBefore.score).toBe(10);
      expect(bobBefore.status).toBe('MISSING');

      // 4) Fetch Bob while still unsubmitted -> NOT_FOUND, Bob remains MISSING
      const notYetRes = await fetch(
        `${appBaseUrl}/api/assignments/${asgId}/students/692115802/fetch-canvas-submission`,
        { method: 'POST' }
      );
      expect(notYetRes.status).toBe(200);
      const notYetBody = (await notYetRes.json()) as { found: boolean; status?: string };
      expect(notYetBody.found).toBe(false);
      expect(notYetBody.status).toBe('NOT_FOUND');

      // 5) Bob submits late -> Fetch Bob -> compiles Main(1).java -> Main.java, CORRECT with -25% (7.5), Alice untouched
      bobSubmitted = true;
      const foundRes = await fetch(
        `${appBaseUrl}/api/assignments/${asgId}/students/692115802/fetch-canvas-submission`,
        { method: 'POST' }
      );
      expect(foundRes.status).toBe(200);
      const foundBody = (await foundRes.json()) as { found: boolean; student: StudentSubmission };
      expect(foundBody.found).toBe(true);
      expect(foundBody.student.status).toBe('CORRECT');
      expect(foundBody.student.isCanvasLate).toBe(true);
      expect(foundBody.student.latePenaltyTier).toBe('WEEK_1');
      expect(foundBody.student.score).toBe(7.5);
      expect(foundBody.student.javaFiles).toEqual(['Main.java']);
      expect(foundBody.student.canvasGrade?.score).toBe(7.5);
      expect(foundBody.student.canvasGrade?.gradeMatchesCurrentSubmission).toBe(true);
      expect(foundBody.student.canvasGrade?.comments).toContain('Submitted late, sorry!');

      // Verify Alice was completely untouched
      const afterStateRes = await fetch(`${appBaseUrl}/api/state?assignmentId=${asgId}`);
      const afterState = (await afterStateRes.json()) as AppStatePayload;
      const aliceAfter = afterState.students.find((s) => s.studentId === '692115801')!;
      expect(aliceAfter.status).toBe('CORRECT');
      expect(aliceAfter.score).toBe(10);

      // Verify 100% of outbound calls to Mango Canvas were GET
      expect(observedMethods.length).toBeGreaterThan(0);
      expect(observedMethods.every((m) => m === 'GET')).toBe(true);
    } finally {
      await deleteCanvasCredentials();
      await new Promise<void>((resolve) => singleMock.close(() => resolve()));
    }
  }, 30_000);
});
