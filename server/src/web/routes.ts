import express, { type Request, type Response, Router } from 'express';
import fs from 'node:fs/promises';
import multer from 'multer';
import path from 'node:path';
import {
  CanvasSyncError,
  fetchCanvasSubmissions,
  parseCanvasAssignmentUrl,
  parseCanvasBaseUrl,
} from '../canvasSync.js';
import {
  getCourseStudentRepoDir,
  listCourseRosters,
  mutateGrades,
  readAssignment,
  readCanvasCredentials,
  readCourseRepos,
  readWorkspaceIndex,
  sanitizeCourseId,
  writeAssignment,
  writeCanvasCredentials,
  writeGrades,
  writeWorkspaceIndex,
} from '../store.js';
import type {
  AppStatePayload,
  AssignmentConfig,
  GradesDatabase,
  NpmScriptStep,
  RubricCriterion,
  StudentSubmission,
  WebAssignmentConfig,
} from '../types.js';
import { detectLabSubfolder } from './folderDetector.js';
import { findReadmeInRepo, inspectStudentGitAndReadme } from './gitInspector.js';
import {
  buildCanvasWebSubmissionsPreview,
  normalizeGithubUrl,
  parseCanvasWebSubmissionZip,
  parseWebRosterCsv,
  syncCourseReposBatch,
  type WebSubmissionEntry,
} from './repoIngestor.js';
import {
  cleanupStudentNodeModules,
  getWorkspaceStorageUsage,
  purgeAllNodeModules,
} from './storageManager.js';
import {
  getActivePreviewStatus,
  PreviewStartError,
  runStudentScripts,
  startStudentPreview,
  stopActivePreview,
  subscribeStudentLogs,
} from './webRunner.js';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 200 * 1024 * 1024 },
});

const SOURCE_EXCLUDED_DIRS = new Set(['.git', 'node_modules', 'dist', '.next', '.cache', 'coverage']);

function slugify(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return `${base || 'web-assignment'}-${Date.now()}`;
}

function resolveSafeChildPath(baseDir: string, relPath: string): string | null {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized.includes('\0')) return null;
  const target = path.resolve(baseDir, normalized);
  const resolvedBase = path.resolve(baseDir);
  if (target !== resolvedBase && !target.startsWith(resolvedBase + path.sep)) {
    return null;
  }
  return target;
}

const DEFAULT_RUBRIC: RubricCriterion[] = [
  { id: 'lab-achievement', label: 'Lab Achievement', maxScore: 8 },
  { id: 'github-usage', label: 'GitHub Usage', maxScore: 1 },
  { id: 'in-class-explanation', label: 'In-Class Explanation', maxScore: 1 },
];

function parseJsonArray<T>(raw: unknown, fallback: T[]): T[] {
  if (Array.isArray(raw)) return raw as T[];
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed as T[];
    } catch {
      return fallback;
    }
  }
  return fallback;
}

async function listSourceFiles(rootDir: string, maxFiles = 250): Promise<string[]> {
  const files: string[] = [];

  async function walk(relDir: string, depth: number) {
    if (depth > 4 || files.length >= maxFiles) return;
    const absDir = relDir === '.' ? rootDir : path.join(rootDir, relDir);
    let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }> = [];
    try {
      entries = await fs.readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= maxFiles) break;
      const lower = entry.name.toLowerCase();
      if (entry.isDirectory()) {
        if (SOURCE_EXCLUDED_DIRS.has(lower)) continue;
        const child = relDir === '.' ? entry.name : `${relDir}/${entry.name}`;
        await walk(child, depth + 1);
      } else if (entry.isFile()) {
        const child = relDir === '.' ? entry.name : `${relDir}/${entry.name}`;
        files.push(child);
      }
    }
  }

  await walk('.', 0);
  return files;
}

async function nodeModulesExistsIn(repoPath: string, subfolder: string | null): Promise<boolean> {
  const folder = subfolder && subfolder !== '.' ? path.join(repoPath, subfolder) : repoPath;
  try {
    await fs.access(path.join(folder, 'node_modules'));
    return true;
  } catch {
    return false;
  }
}

export function createWebRouter(
  buildAppState: (
    assignmentId: string | null,
    unparsedFiles?: string[],
    canvasSyncWarning?: string
  ) => Promise<AppStatePayload>
): Router {
  const router = express.Router();

  // Course Rosters
  router.get('/api/courses', async (_req: Request, res: Response) => {
    try {
      const courses = await listCourseRosters();
      res.json({ courses });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Storage Usage & Purge
  router.get('/api/storage/usage', async (_req: Request, res: Response) => {
    try {
      const usage = await getWorkspaceStorageUsage();
      res.json(usage);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.post('/api/assignments/:id/purge-node-modules', async (req: Request, res: Response) => {
    try {
      const assignmentId = String(req.params.id);
      const assignment = await readAssignment(assignmentId);
      if (!assignment) {
        res.status(404).json({ error: 'Assignment not found.' });
        return;
      }

      const courseId = assignment.webConfig?.courseId;
      const { freedBytes, purgedCount } = await purgeAllNodeModules(courseId);

      await mutateGrades(assignmentId, (grades) => {
        for (const student of Object.values(grades)) {
          if (student.webEval) {
            student.webEval.nodeModulesInstalled = false;
          }
        }
        return { result: null, save: true };
      });

      const usage = await getWorkspaceStorageUsage();
      const state = await buildAppState(assignmentId);
      res.json({ freedBytes, purgedCount, usage, state });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Read-only Mango Canvas Web Submissions Preview (multi-link detection)
  router.get(
    '/api/canvas/courses/:courseId/assignments/:assignmentId/web-submissions',
    async (req: Request, res: Response) => {
      try {
        const canvasCourseId = String(req.params.courseId || '').trim();
        const canvasAssignmentId = String(req.params.assignmentId || '').trim();
        if (!canvasCourseId || !canvasAssignmentId) {
          res.status(400).json({ error: 'Canvas courseId and assignmentId are required.' });
          return;
        }

        const creds = await readCanvasCredentials();
        const apiToken = creds?.apiToken?.trim() || '';
        if (!apiToken) {
          res.status(400).json({
            error: 'No saved Mango Canvas access token found. Save a token first in Canvas settings.',
          });
          return;
        }

        const rawBaseUrl = String(req.query.baseUrl || creds?.canvasBaseUrl || '').trim();
        if (!rawBaseUrl) {
          res.status(400).json({ error: 'Mango Canvas base URL is required.' });
          return;
        }
        const baseUrl = parseCanvasBaseUrl(rawBaseUrl);

        const localCourseId = String(req.query.localCourseId || '').trim();
        const labKeyword = String(req.query.labKeyword || '').trim();
        const allowLocalRepoUrl =
          req.query.allowLocalRepoUrl === 'true' || req.query.allowLocalRepoUrl === '1';

        const submissions = await fetchCanvasSubmissions({
          baseUrl,
          courseId: canvasCourseId,
          canvasAssignmentId,
          apiToken,
        });
        const existingCourseRepos = localCourseId
          ? await readCourseRepos(sanitizeCourseId(localCourseId))
          : {};

        const preview = await buildCanvasWebSubmissionsPreview({
          submissions,
          existingCourseRepos,
          labKeyword,
          baseUrl,
          apiToken,
          allowLocalRepoUrl,
        });

        res.json(preview);
      } catch (err) {
        if (err instanceof CanvasSyncError) {
          res.status(err.statusCode).json({ error: err.message });
          return;
        }
        res.status(500).json({ error: (err as Error).message });
      }
    }
  );

  // Create Web Dev Assignment
  router.post(
    '/api/setup/web',
    upload.fields([
      { name: 'submissionZip', maxCount: 1 },
      { name: 'rosterCsv', maxCount: 1 },
    ]),
    async (req: Request, res: Response) => {
      try {
        const name = String(req.body.name || '').trim();
        if (!name) {
          res.status(400).json({ error: 'Assignment name is required.' });
          return;
        }
        const rawCourseId = String(req.body.courseId || req.body.courseName || 'web-course').trim();
        const courseId = sanitizeCourseId(rawCourseId);
        const courseName = String(req.body.courseName || rawCourseId).trim();
        const labKeyword = String(req.body.labKeyword || '').trim();

        const dueDateRaw = String(req.body.dueDate || new Date().toISOString());
        const dueMs = Date.parse(dueDateRaw);
        const validDueMs = Number.isFinite(dueMs) ? dueMs : Date.now();
        const dueDate = new Date(validDueMs).toISOString();

        const labStartDateRaw = String(req.body.labStartDate || '');
        const labStartDate =
          labStartDateRaw && Number.isFinite(Date.parse(labStartDateRaw))
            ? new Date(Date.parse(labStartDateRaw)).toISOString()
            : new Date(validDueMs - 7 * 24 * 60 * 60 * 1000).toISOString();

        const lateDeadlineRaw = String(req.body.lateDeadline || '');
        const lateDeadline =
          lateDeadlineRaw && Number.isFinite(Date.parse(lateDeadlineRaw))
            ? new Date(Date.parse(lateDeadlineRaw)).toISOString()
            : new Date(validDueMs + 7 * 24 * 60 * 60 * 1000).toISOString();

        const minCommitsNum = Number(req.body.minCommits ?? 3);
        const minCommits = Number.isFinite(minCommitsNum) && minCommitsNum >= 0 ? minCommitsNum : 3;

        const rawPipeline = parseJsonArray<Partial<NpmScriptStep>>(req.body.pipelineCommands, []);
        const pipelineCommands: NpmScriptStep[] = rawPipeline
          .filter((s) => typeof s.command === 'string' && s.command.trim().length > 0)
          .map((s, idx) => ({
            id: typeof s.id === 'string' && s.id.trim() ? s.id.trim() : `step-${idx + 1}`,
            label: typeof s.label === 'string' && s.label.trim() ? s.label.trim() : s.command!.trim(),
            command: s.command!.trim(),
            timeoutMs:
              typeof s.timeoutMs === 'number' && Number.isFinite(s.timeoutMs) && s.timeoutMs >= 1000
                ? s.timeoutMs
                : 30_000,
            required: s.required !== false,
          }));

        const rawRubric = parseJsonArray<Partial<RubricCriterion>>(req.body.rubric, DEFAULT_RUBRIC);
        const rubric: RubricCriterion[] = rawRubric
          .filter((r) => typeof r.label === 'string' && r.label.trim().length > 0)
          .map((r, idx) => ({
            id: typeof r.id === 'string' && r.id.trim() ? r.id.trim() : `crit-${idx + 1}`,
            label: r.label!.trim(),
            maxScore:
              typeof r.maxScore === 'number' && Number.isFinite(r.maxScore) && r.maxScore > 0
                ? r.maxScore
                : 1,
            ...(typeof r.description === 'string' && r.description.trim()
              ? { description: r.description.trim() }
              : {}),
          }));
        const finalRubric = rubric.length > 0 ? rubric : DEFAULT_RUBRIC;
        const maxScore = finalRubric.reduce((sum, r) => sum + r.maxScore, 0);

        const previewCommand = String(req.body.previewCommand ?? 'npm start').trim() || 'npm start';
        const autoCleanupNodeModules =
          req.body.autoCleanupNodeModules === undefined
            ? true
            : req.body.autoCleanupNodeModules === true ||
              req.body.autoCleanupNodeModules === 'true';
        const allowLocalRepoUrl =
          req.body.allowLocalRepoUrl === true || req.body.allowLocalRepoUrl === 'true';

        const files = req.files as Record<string, Express.Multer.File[]> | undefined;
        const submissionZip = files?.submissionZip?.[0];
        const rosterCsv = files?.rosterCsv?.[0];
        const reuseCourseId = String(req.body.reuseCourseId || '').trim();
        const webSourceMode = String(req.body.webSourceMode || '').trim();
        const bodyCanvasCourseId = String(req.body.canvasCourseId || '').trim();
        const bodyCanvasAssignmentId = String(req.body.canvasAssignmentId || '').trim();
        const isCanvasSource =
          webSourceMode === 'canvas' || Boolean(bodyCanvasCourseId && bodyCanvasAssignmentId);

        let entries: WebSubmissionEntry[] = [];
        let unparsedFiles: string[] = [];
        let linkedCanvasCourseId: string | undefined;
        let linkedCanvasAssignmentId: string | undefined;
        let linkedCanvasAssignmentUrl: string | undefined;

        if (isCanvasSource) {
          const creds = await readCanvasCredentials();
          const suppliedToken = String(req.body.apiToken || '').trim();
          const apiToken = suppliedToken || creds?.apiToken?.trim() || '';
          if (!apiToken) {
            res.status(400).json({
              error: 'Mango Canvas personal access token is required to pull web submissions.',
            });
            return;
          }

          let resolvedCourseId = bodyCanvasCourseId;
          let resolvedAssignmentId = bodyCanvasAssignmentId;
          let resolvedBaseUrl = String(req.body.canvasBaseUrl || creds?.canvasBaseUrl || '').trim();
          const rawAssignmentUrl = String(req.body.canvasAssignmentUrl || '').trim();

          if (rawAssignmentUrl && (!resolvedCourseId || !resolvedAssignmentId || !resolvedBaseUrl)) {
            const parsedUrl = parseCanvasAssignmentUrl(rawAssignmentUrl);
            resolvedBaseUrl = resolvedBaseUrl || parsedUrl.baseUrl;
            resolvedCourseId = resolvedCourseId || parsedUrl.courseId;
            resolvedAssignmentId = resolvedAssignmentId || parsedUrl.canvasAssignmentId;
            linkedCanvasAssignmentUrl = parsedUrl.normalizedUrl;
          }

          if (!resolvedBaseUrl || !resolvedCourseId || !resolvedAssignmentId) {
            res.status(400).json({
              error: 'Canvas base URL, course ID, and assignment ID are required.',
            });
            return;
          }

          const baseUrl = parseCanvasBaseUrl(resolvedBaseUrl);
          if (suppliedToken && (req.body.saveToken === true || req.body.saveToken === 'true')) {
            await writeCanvasCredentials(suppliedToken, baseUrl);
          }

          linkedCanvasCourseId = resolvedCourseId;
          linkedCanvasAssignmentId = resolvedAssignmentId;
          linkedCanvasAssignmentUrl =
            linkedCanvasAssignmentUrl ||
            `${baseUrl}/courses/${encodeURIComponent(resolvedCourseId)}/assignments/${encodeURIComponent(resolvedAssignmentId)}`;

          let repoOverrides: Record<string, string> = {};
          if (req.body.repoOverrides) {
            if (typeof req.body.repoOverrides === 'string') {
              try {
                const parsedOv = JSON.parse(req.body.repoOverrides);
                if (parsedOv && typeof parsedOv === 'object' && !Array.isArray(parsedOv)) {
                  repoOverrides = parsedOv as Record<string, string>;
                }
              } catch {
                repoOverrides = {};
              }
            } else if (
              typeof req.body.repoOverrides === 'object' &&
              !Array.isArray(req.body.repoOverrides)
            ) {
              repoOverrides = req.body.repoOverrides as Record<string, string>;
            }
          }

          const submissions = await fetchCanvasSubmissions({
            baseUrl,
            courseId: resolvedCourseId,
            canvasAssignmentId: resolvedAssignmentId,
            apiToken,
          });
          const existingCourseRepos = await readCourseRepos(courseId);
          const preview = await buildCanvasWebSubmissionsPreview({
            submissions,
            existingCourseRepos,
            labKeyword,
            baseUrl,
            apiToken,
            allowLocalRepoUrl,
          });

          for (const student of preview.students) {
            const overrideUrl = repoOverrides[student.studentId];
            let chosen = overrideUrl
              ? student.candidateRepoUrls.find(
                  (c) => c.repoUrl.toLowerCase() === overrideUrl.trim().toLowerCase()
                ) ?? null
              : null;

            let normalizedOverride = null;
            if (!chosen && overrideUrl?.trim()) {
              normalizedOverride = normalizeGithubUrl(overrideUrl.trim(), { allowLocalRepoUrl });
            }

            if (!chosen && !normalizedOverride && student.selectedRepoUrl) {
              chosen =
                student.candidateRepoUrls.find(
                  (c) => c.repoUrl.toLowerCase() === student.selectedRepoUrl!.toLowerCase()
                ) ?? null;
            }

            if (chosen) {
              entries.push({
                studentId: student.studentId,
                studentName: student.studentName,
                repoUrl: chosen.repoUrl,
                cloneUrl: chosen.cloneUrl,
                branchHint: chosen.branchHint,
                subfolderHint: chosen.subfolderHint,
                isCanvasLate: student.isCanvasLate,
                ...(student.submittedAt ? { canvasSubmittedAt: student.submittedAt } : {}),
              });
            } else if (normalizedOverride) {
              entries.push({
                studentId: student.studentId,
                studentName: student.studentName,
                repoUrl: normalizedOverride.repoUrl,
                cloneUrl: normalizedOverride.cloneUrl,
                branchHint: normalizedOverride.branchHint,
                subfolderHint: normalizedOverride.subfolderHint,
                isCanvasLate: student.isCanvasLate,
                ...(student.submittedAt ? { canvasSubmittedAt: student.submittedAt } : {}),
              });
            } else {
              unparsedFiles.push(
                `${student.studentId} ${student.studentName} (${student.status})`
              );
            }
          }
        } else if (submissionZip) {
          const parsed = parseCanvasWebSubmissionZip(submissionZip.buffer, { allowLocalRepoUrl });
          entries = parsed.entries;
          unparsedFiles = parsed.unparsedFiles;
        } else if (rosterCsv) {
          const parsed = parseWebRosterCsv(rosterCsv.buffer.toString('utf-8'), {
            allowLocalRepoUrl,
          });
          entries = parsed.entries;
          unparsedFiles = parsed.skippedLines;
        } else if (reuseCourseId) {
          const existing = await readCourseRepos(reuseCourseId);
          entries = Object.values(existing).map((r) => ({
            studentId: r.studentId,
            studentName: r.studentName,
            repoUrl: r.repoUrl,
            cloneUrl: r.repoUrl.startsWith('file://')
              ? r.repoUrl
              : `${r.repoUrl.replace(/\.git$/i, '')}.git`,
            branchHint: r.defaultBranch ?? null,
            subfolderHint: null,
            isCanvasLate: false,
          }));
          if (entries.length === 0) {
            res.status(400).json({ error: `No saved student repos found for course "${reuseCourseId}".` });
            return;
          }
        } else {
          res.status(400).json({
            error: 'Provide submissionZip, rosterCsv, reuseCourseId, or Canvas assignment source for Web Dev setup.',
          });
          return;
        }

        const assignmentId = slugify(name);
        const now = new Date().toISOString();

        const webConfig: WebAssignmentConfig = {
          runnerType: 'web-repo',
          courseId,
          labKeyword,
          labStartDate,
          dueDate,
          lateDeadline,
          minCommits,
          pipelineCommands,
          previewCommand,
          autoCleanupNodeModules,
          rubric: finalRubric,
        };

        const assignment: AssignmentConfig = {
          id: assignmentId,
          name,
          courseName,
          ...(linkedCanvasCourseId ? { canvasCourseId: linkedCanvasCourseId } : {}),
          ...(linkedCanvasAssignmentId ? { canvasAssignmentId: linkedCanvasAssignmentId } : {}),
          ...(linkedCanvasAssignmentUrl ? { canvasAssignmentUrl: linkedCanvasAssignmentUrl } : {}),
          ...(isCanvasSource ? { canvasSyncedAt: now } : {}),
          assignmentType: 'coding',
          runnerType: 'web-repo',
          webConfig,
          dueDate,
          maxScore,
          expectedOutput: '',
          authoritativeCsvName: '',
          hasReferenceCsv: false,
          cliArgs: [],
          stdinInput: '',
          timeoutMs: 30_000,
          normalizeWhitespace: true,
          createdAt: now,
          updatedAt: now,
        };

        const syncResults = await syncCourseReposBatch(courseId, entries);
        const grades: GradesDatabase = {};

        for (const entry of entries) {
          const synced = syncResults.get(entry.studentId);
          const repoPath = getCourseStudentRepoDir(courseId, entry.studentId);
          const rubricScores: Record<string, number | null> = {};
          for (const crit of finalRubric) {
            rubricScores[crit.id] = null;
          }

          let selectedSubfolder: string | null = '.';
          let candidateSubfolders: string[] = ['.'];
          let gitMetrics = null;
          let readmePath: string | null = null;
          let readmeHasImages = false;
          let nodeModulesInstalled = false;

          if (synced && !synced.error) {
            const detected = await detectLabSubfolder(repoPath, {
              labKeyword,
              urlHint: entry.subfolderHint,
              labStartDate,
              lateDeadline,
            });
            selectedSubfolder = detected.selectedSubfolder;
            candidateSubfolders = detected.candidateSubfolders;
            const inspected = await inspectStudentGitAndReadme(repoPath, selectedSubfolder, {
              labStartDate,
              dueDate,
              lateDeadline,
              minCommits,
            });
            gitMetrics = inspected.gitMetrics;
            readmePath = inspected.readmePath;
            readmeHasImages = inspected.readmeHasImages;
            nodeModulesInstalled = await nodeModulesExistsIn(repoPath, selectedSubfolder);
          }

          grades[entry.studentId] = {
            studentId: entry.studentId,
            studentName: entry.studentName,
            isCanvasLate: entry.isCanvasLate,
            latePenaltyTier: 'NONE',
            submittedAt: entry.canvasSubmittedAt ?? null,
            ...(entry.canvasSubmittedAt ? { submittedAtSource: 'canvas_api' as const } : {}),
            status: 'PENDING',
            javaFiles: [],
            csvFiles: [],
            imageFiles: [],
            detectedMainClasses: [],
            selectedMainClass: null,
            execution: null,
            resubmissionDeadline: null,
            webEval: {
              repoUrl: entry.repoUrl,
              canvasSubmittedAt: entry.canvasSubmittedAt,
              selectedSubfolder,
              candidateSubfolders,
              nodeModulesInstalled,
              scriptResults: [],
              gitMetrics,
              readmePath,
              readmeHasImages,
              rubricScores,
              explanationStatus: 'PENDING',
              excelChecked: false,
              canvasSubmitted: false,
              cloneError: synced?.error ?? null,
              urlSubfolderHint: entry.subfolderHint,
            },
            score: null,
            comment: synced?.error ? `[System: Git sync failed: ${synced.error}]` : '',
            canvasSubmitted: false,
            updatedAt: now,
          };
        }

        await writeAssignment(assignment);
        await writeGrades(assignmentId, grades);

        const index = await readWorkspaceIndex();
        index.assignmentIds = [
          assignmentId,
          ...index.assignmentIds.filter((existing) => existing !== assignmentId),
        ];
        index.activeAssignmentId = assignmentId;
        await writeWorkspaceIndex(index);

        const state = await buildAppState(assignmentId, unparsedFiles);
        res.json(state);
      } catch (err) {
        if (err instanceof CanvasSyncError) {
          res.status(err.statusCode).json({ error: err.message });
          return;
        }
        res.status(500).json({ error: (err as Error).message });
      }
    }
  );

  // Pull Latest Repos for an Assignment
  router.post('/api/assignments/:id/pull-repos', async (req: Request, res: Response) => {
    try {
      const assignmentId = String(req.params.id);
      const assignment = await readAssignment(assignmentId);
      if (!assignment?.webConfig) {
        res.status(404).json({ error: 'Web Dev assignment not found.' });
        return;
      }
      const webConfig = assignment.webConfig;
      const registry = await readCourseRepos(webConfig.courseId);

      const state = await mutateGrades(assignmentId, async (grades) => {
        const entries: WebSubmissionEntry[] = Object.values(grades)
          .filter((s) => s.webEval?.repoUrl)
          .map((s) => ({
            studentId: s.studentId,
            studentName: s.studentName,
            repoUrl: s.webEval!.repoUrl,
            cloneUrl: s.webEval!.repoUrl.startsWith('file://')
              ? s.webEval!.repoUrl
              : `${s.webEval!.repoUrl.replace(/\.git$/i, '')}.git`,
            branchHint: registry[s.studentId]?.defaultBranch ?? null,
            subfolderHint: s.webEval!.urlSubfolderHint ?? null,
            isCanvasLate: s.isCanvasLate,
          }));

        const synced = await syncCourseReposBatch(webConfig.courseId, entries);
        for (const student of Object.values(grades)) {
          const outcome = synced.get(student.studentId);
          if (!outcome || !student.webEval) continue;
          student.webEval.cloneError = outcome.error;
          if (!outcome.error) {
            const repoPath = getCourseStudentRepoDir(webConfig.courseId, student.studentId);
            const detected = await detectLabSubfolder(repoPath, {
              labKeyword: webConfig.labKeyword,
              urlHint: student.webEval.selectedSubfolder || student.webEval.urlSubfolderHint,
              labStartDate: webConfig.labStartDate,
              lateDeadline: webConfig.lateDeadline,
            });
            student.webEval.candidateSubfolders = detected.candidateSubfolders;
            if (!student.webEval.selectedSubfolder) {
              student.webEval.selectedSubfolder = detected.selectedSubfolder;
            }
            const inspected = await inspectStudentGitAndReadme(
              repoPath,
              student.webEval.selectedSubfolder,
              {
                labStartDate: webConfig.labStartDate,
                dueDate: webConfig.dueDate,
                lateDeadline: webConfig.lateDeadline,
                minCommits: webConfig.minCommits,
              }
            );
            student.webEval.gitMetrics = inspected.gitMetrics;
            student.webEval.readmePath = inspected.readmePath;
            student.webEval.readmeHasImages = inspected.readmeHasImages;
            student.webEval.nodeModulesInstalled = await nodeModulesExistsIn(
              repoPath,
              student.webEval.selectedSubfolder
            );
          }
          student.updatedAt = new Date().toISOString();
        }
        return { result: null, save: true };
      });

      void state;
      res.json(await buildAppState(assignmentId));
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Manual Subfolder Selection
  router.patch(
    '/api/assignments/:assignmentId/students/:studentId/subfolder',
    async (req: Request, res: Response) => {
      try {
        const assignmentId = String(req.params.assignmentId);
        const studentId = String(req.params.studentId);
        const rawSubfolder = typeof req.body?.subfolder === 'string' ? req.body.subfolder : '';
        const cleaned = rawSubfolder.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') || '.';

        const assignment = await readAssignment(assignmentId);
        if (!assignment?.webConfig) {
          res.status(404).json({ error: 'Web Dev assignment not found.' });
          return;
        }
        const webConfig = assignment.webConfig;
        const repoPath = getCourseStudentRepoDir(webConfig.courseId, studentId);
        if (cleaned !== '.') {
          const safeTarget = resolveSafeChildPath(repoPath, cleaned);
          if (!safeTarget) {
            res.status(400).json({ error: 'Invalid subfolder path.' });
            return;
          }
          try {
            await fs.access(safeTarget);
          } catch {
            res.status(404).json({ error: `Subfolder "${cleaned}" not found in repository.` });
            return;
          }
        }

        const outcome = await mutateGrades<{ errorStatus: number; error: string } | { student: StudentSubmission }>(
          assignmentId,
          async (grades) => {
            const student = grades[studentId];
            if (!student?.webEval) {
              return {
                result: { errorStatus: 404, error: 'Student not found.' },
                save: false,
              };
            }
            const inspected = await inspectStudentGitAndReadme(repoPath, cleaned, {
              labStartDate: webConfig.labStartDate,
              dueDate: webConfig.dueDate,
              lateDeadline: webConfig.lateDeadline,
              minCommits: webConfig.minCommits,
            });
            student.webEval.selectedSubfolder = cleaned;
            student.webEval.gitMetrics = inspected.gitMetrics;
            student.webEval.readmePath = inspected.readmePath;
            student.webEval.readmeHasImages = inspected.readmeHasImages;
            student.webEval.scriptResults = [];
            student.webEval.nodeModulesInstalled = await nodeModulesExistsIn(repoPath, cleaned);
            student.updatedAt = new Date().toISOString();
            return { result: { student }, save: true };
          }
        );

        if ('error' in outcome) {
          res.status(outcome.errorStatus).json({ error: outcome.error });
          return;
        }
        res.json(outcome);
      } catch (err) {
        res.status(500).json({ error: (err as Error).message });
      }
    }
  );

  // Run NPM Scripts for One Student
  router.post(
    '/api/assignments/:assignmentId/students/:studentId/run-scripts',
    async (req: Request, res: Response) => {
      try {
        const assignmentId = String(req.params.assignmentId);
        const studentId = String(req.params.studentId);
        const assignment = await readAssignment(assignmentId);
        if (!assignment?.webConfig) {
          res.status(404).json({ error: 'Web Dev assignment not found.' });
          return;
        }
        const repoPath = getCourseStudentRepoDir(assignment.webConfig.courseId, studentId);

        const outcome = await mutateGrades<{ errorStatus: number; error: string } | { student: StudentSubmission }>(
          assignmentId,
          async (grades) => {
            const student = grades[studentId];
            if (!student?.webEval) {
              return { result: { errorStatus: 404, error: 'Student not found.' }, save: false };
            }
            await runStudentScripts(assignmentId, student, assignment, repoPath);
            student.updatedAt = new Date().toISOString();
            return { result: { student }, save: true };
          }
        );

        if ('error' in outcome) {
          res.status(outcome.errorStatus).json({ error: outcome.error });
          return;
        }
        res.json(outcome);
      } catch (err) {
        res.status(500).json({ error: (err as Error).message });
      }
    }
  );

  // Sequential Batch Run All Scripts with Optional Per-Student Cleanup
  router.post('/api/assignments/:id/run-all-scripts', async (req: Request, res: Response) => {
    try {
      const assignmentId = String(req.params.id);
      const cleanupAfterEach = req.body?.cleanupAfterEach !== false;
      const assignment = await readAssignment(assignmentId);
      if (!assignment?.webConfig) {
        res.status(404).json({ error: 'Web Dev assignment not found.' });
        return;
      }

      const webConfig = assignment.webConfig;
      await mutateGrades(assignmentId, async (grades) => {
        for (const student of Object.values(grades)) {
          if (!student.webEval || student.webEval.cloneError) continue;
          const repoPath = getCourseStudentRepoDir(webConfig.courseId, student.studentId);
          await runStudentScripts(assignmentId, student, assignment, repoPath);
          if (cleanupAfterEach) {
            await cleanupStudentNodeModules(repoPath, student.webEval.selectedSubfolder);
            student.webEval.nodeModulesInstalled = false;
          }
          student.updatedAt = new Date().toISOString();
        }
        return { result: null, save: true };
      });

      const state = await buildAppState(assignmentId);
      const usage = await getWorkspaceStorageUsage();
      res.json({ state, usage });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // SSE Log Stream
  router.get(
    '/api/assignments/:assignmentId/students/:studentId/logs/stream',
    (req: Request, res: Response) => {
      const assignmentId = String(req.params.assignmentId);
      const studentId = String(req.params.studentId);

      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();

      const unsubscribe = subscribeStudentLogs(assignmentId, studentId, (event) => {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      });

      req.on('close', () => {
        unsubscribe();
        res.end();
      });
    }
  );

  // Single-Active-Server Preview Controls
  router.get('/api/preview/status', (_req: Request, res: Response) => {
    res.json({ preview: getActivePreviewStatus() });
  });

  router.post('/api/preview/start', async (req: Request, res: Response) => {
    try {
      const assignmentId = String(req.body?.assignmentId || '').trim();
      const studentId = String(req.body?.studentId || '').trim();
      if (!assignmentId || !studentId) {
        res.status(400).json({ error: 'assignmentId and studentId are required.' });
        return;
      }

      const assignment = await readAssignment(assignmentId);
      if (!assignment?.webConfig) {
        res.status(404).json({ error: 'Web Dev assignment not found.' });
        return;
      }

      const studentResult = await mutateGrades<{ errorStatus: number; error: string } | { folderPath: string }>(
        assignmentId,
        (grades) => {
          const student = grades[studentId];
          if (!student?.webEval) {
            return { result: { errorStatus: 404, error: 'Student not found.' }, save: false };
          }
          const repoPath = getCourseStudentRepoDir(assignment.webConfig!.courseId, studentId);
          const sub = student.webEval.selectedSubfolder;
          const folderPath = sub && sub !== '.' ? path.join(repoPath, sub) : repoPath;
          return { result: { folderPath }, save: false };
        }
      );
      if ('error' in studentResult) {
        res.status(studentResult.errorStatus).json({ error: studentResult.error });
        return;
      }

      const info = await startStudentPreview({
        assignmentId,
        studentId,
        folderPath: studentResult.folderPath,
        previewCommand: assignment.webConfig.previewCommand,
      });

      res.json({ preview: info, ...info });
    } catch (err) {
      if (err instanceof PreviewStartError) {
        res.status(err.statusCode).json({
          error: err.message,
          logs: err.logs,
          exitCode: err.exitCode,
        });
        return;
      }
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.post('/api/preview/stop', async (_req: Request, res: Response) => {
    try {
      await stopActivePreview();
      res.json({ ok: true, preview: null });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Web Repo File Tree, File Reader, and README Reader
  router.get(
    '/api/assignments/:assignmentId/students/:studentId/web-files',
    async (req: Request, res: Response) => {
      try {
        const assignmentId = String(req.params.assignmentId);
        const studentId = String(req.params.studentId);
        const assignment = await readAssignment(assignmentId);
        if (!assignment?.webConfig) {
          res.status(404).json({ error: 'Web Dev assignment not found.' });
          return;
        }
        const subfolder = typeof req.query.subfolder === 'string' ? req.query.subfolder : '.';
        const repoPath = getCourseStudentRepoDir(assignment.webConfig.courseId, studentId);
        const targetRoot =
          subfolder && subfolder !== '.'
            ? resolveSafeChildPath(repoPath, subfolder)
            : repoPath;
        if (!targetRoot) {
          res.status(400).json({ error: 'Invalid subfolder path.' });
          return;
        }
        const files = await listSourceFiles(targetRoot);
        res.json({ files });
      } catch (err) {
        res.status(500).json({ error: (err as Error).message });
      }
    }
  );

  router.get(
    '/api/assignments/:assignmentId/students/:studentId/web-file',
    async (req: Request, res: Response) => {
      try {
        const assignmentId = String(req.params.assignmentId);
        const studentId = String(req.params.studentId);
        const relPath = typeof req.query.file === 'string' ? req.query.file : '';
        if (!relPath) {
          res.status(400).json({ error: 'Query parameter "file" is required.' });
          return;
        }
        const assignment = await readAssignment(assignmentId);
        if (!assignment?.webConfig) {
          res.status(404).json({ error: 'Web Dev assignment not found.' });
          return;
        }
        const repoPath = getCourseStudentRepoDir(assignment.webConfig.courseId, studentId);
        const fullPath = resolveSafeChildPath(repoPath, relPath);
        if (!fullPath) {
          res.status(400).json({ error: 'Invalid file path.' });
          return;
        }
        const content = await fs.readFile(fullPath, 'utf-8');
        res.json({ file: relPath, content });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
          res.status(404).json({ error: 'File not found.' });
          return;
        }
        res.status(500).json({ error: (err as Error).message });
      }
    }
  );

  router.get(
    '/api/assignments/:assignmentId/students/:studentId/readme',
    async (req: Request, res: Response) => {
      try {
        const assignmentId = String(req.params.assignmentId);
        const studentId = String(req.params.studentId);
        const assignment = await readAssignment(assignmentId);
        if (!assignment?.webConfig) {
          res.status(404).json({ error: 'Web Dev assignment not found.' });
          return;
        }
        const subfolder = typeof req.query.subfolder === 'string' ? req.query.subfolder : '.';
        const repoPath = getCourseStudentRepoDir(assignment.webConfig.courseId, studentId);
        const readme = await findReadmeInRepo(repoPath, subfolder);
        res.json(readme);
      } catch (err) {
        res.status(500).json({ error: (err as Error).message });
      }
    }
  );

  // Static Asset Serving for README images inside student repos
  router.use('/files/web-repos/:courseId/:studentId', async (req: Request, res: Response) => {
    const courseId = String(req.params.courseId);
    const studentId = String(req.params.studentId);
    const relPath = decodeURIComponent(req.path.replace(/^\/+/, ''));
    const repoDir = getCourseStudentRepoDir(courseId, studentId);
    const fullPath = resolveSafeChildPath(repoDir, relPath);
    if (!fullPath) {
      res.status(400).json({ error: 'Invalid file path.' });
      return;
    }
    res.sendFile(fullPath, (err) => {
      if (err && !res.headersSent) {
        res.status(404).json({ error: 'File not found.' });
      }
    });
  });

  return router;
}
