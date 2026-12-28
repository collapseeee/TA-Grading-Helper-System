import cors from 'cors';
import express, { type Request, type Response } from 'express';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import multer from 'multer';
import {
  ingestSingleCanvasSubmissionFiles,
  pullCanvasAssignmentSubmissions,
} from './canvasPuller.js';
import {
  CanvasSyncError,
  extractCanvasGradeSnapshot,
  fetchCanvasAssignmentDetail,
  fetchCanvasAssignments,
  fetchCanvasCourseName,
  fetchCanvasCourses,
  fetchCanvasSubmissions,
  fetchSingleCanvasSubmission,
  matchAndApplyCanvasSubmissions,
  parseCanvasAssignmentUrl,
  parseCanvasBaseUrl,
} from './canvasSync.js';
import {
  applyLatePenalty,
  resolveLatePenaltyTier,
  syncLateCommentNote,
} from './evaluator.js';
import {
  classifyStudentAssets,
  ingestCanvasSubmissionFiles,
  ingestCanvasSubmissionZip,
  ingestStudentResubmission,
} from './ingestor.js';
import {
  compileAndEvaluateAll,
  compileAndEvaluateStudent,
  sanitizeStdinInput,
  separatePromptsFromOutput,
} from './runner.js';
import {
  deleteAssignmentData,
  deleteCanvasCredentials,
  ensureWorkspaceRoot,
  getAnswerKeyDir,
  getAssignmentDir,
  getCanvasTokenStatus,
  getCourseStudentRepoDir,
  getReferenceCsvPath,
  getStudentRawDir,
  getStudentSandboxDir,
  listAssignmentSummaries,
  loadAndEnforceGrades,
  mutateGrades,
  readAssignment,
  readCanvasCredentials,
  readCourseRepos,
  readWorkspaceIndex,
  sortStudents,
  updateCanvasBaseUrl,
  writeAssignment,
  writeCanvasCredentials,
  writeGrades,
  writeWorkspaceIndex,
} from './store.js';
import type {
  AppStatePayload,
  AssignmentConfig,
  AssignmentType,
  CanvasSyncSummary,
  ExplanationStatus,
  LatePenaltyTier,
  StudentSubmission,
  SubmissionStatus,
} from './types.js';
import { detectLabSubfolder } from './web/folderDetector.js';
import { inspectStudentGitAndReadme } from './web/gitInspector.js';
import {
  buildCanvasWebSubmissionsPreview,
  syncCourseReposBatch,
} from './web/repoIngestor.js';
import { createWebRouter } from './web/routes.js';
import { cleanupStudentNodeModules } from './web/storageManager.js';
import { registerPreviewShutdownHooks } from './web/webRunner.js';

const VALID_EXPLANATION_STATUSES = new Set<ExplanationStatus>([
  'PENDING',
  'EXPLAINED',
  'ABSENT_GRACE',
  'MISSED_ZERO',
]);

const VALID_LATE_TIERS = new Set<LatePenaltyTier>(['NONE', 'WEEK_1', 'OVER_WEEK_1']);

type GradeRouteOutcome<P = { student: StudentSubmission }> =
  | { errorStatus: number; error: string }
  | P;

const PORT = Number(process.env.PORT || 3001);

export const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 200 * 1024 * 1024, files: 5000 },
});

const VALID_STATUSES = new Set<SubmissionStatus>([
  'UNCOMPILED',
  'COMPILE_ERROR',
  'NO_MAIN',
  'FIXING',
  'ZERO_LATE',
  'COMPILED',
  'CORRECT',
  'PENDING',
  'REVIEWED',
  'MISSING',
]);

function parseAssignmentType(raw: unknown): AssignmentType {
  return String(raw || '').trim().toLowerCase() === 'written' ? 'written' : 'coding';
}

function slugify(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return `${base || 'assignment'}-${Date.now()}`;
}

function parseCliArgs(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((item) => String(item).trim()).filter(Boolean);
  }
  if (typeof raw !== 'string') return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.map((item) => String(item).trim()).filter(Boolean);
      }
    } catch {
      // Fall through to whitespace split
    }
  }
  // Support quoted tokens or whitespace-separated args
  const matches = trimmed.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  return matches.map((tok) => tok.replace(/^['"]|['"]$/g, '')).filter(Boolean);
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

const ALLOWED_ANSWER_KEY_EXTS = new Set(['.pdf', '.png', '.jpg', '.jpeg', '.webp', '.gif']);

function sanitizeAnswerKeyFileName(rawName: string, index: number): string {
  const leaf = path.posix.basename((rawName || '').replace(/\\/g, '/').trim());
  const ext = path.posix.extname(leaf).toLowerCase();
  const safeBase = leaf
    .slice(0, leaf.length - ext.length)
    .replace(/[\x00-\x1f<>:"|?*/\\]/g, '_')
    .replace(/[\s.]+$/g, '');
  const cleanExt = ALLOWED_ANSWER_KEY_EXTS.has(ext) ? ext : '';
  if (!cleanExt) return '';
  return `${safeBase || `key-${index + 1}`}${cleanExt}`;
}

async function saveAnswerKeyFiles(
  assignmentId: string,
  uploaded: Express.Multer.File[],
  existing: string[] = []
): Promise<string[]> {
  if (uploaded.length === 0) return existing;
  const keyDir = getAnswerKeyDir(assignmentId);
  await fs.mkdir(keyDir, { recursive: true });

  const result = [...existing];
  const usedLower = new Set(result.map((f) => f.toLowerCase()));

  for (let i = 0; i < uploaded.length; i++) {
    const file = uploaded[i];
    const sanitized = sanitizeAnswerKeyFileName(file.originalname, i);
    if (!sanitized) {
      throw new Error(
        `Unsupported answer key file "${file.originalname}". Allowed formats: PDF, PNG, JPG, JPEG, WEBP, GIF.`
      );
    }

    const ext = path.posix.extname(sanitized);
    const stem = sanitized.slice(0, sanitized.length - ext.length);
    let finalName = sanitized;
    let suffix = 1;
    while (usedLower.has(finalName.toLowerCase())) {
      finalName = `${stem}-${suffix}${ext}`;
      suffix++;
    }
    usedLower.add(finalName.toLowerCase());

    const dest = resolveSafeChildPath(keyDir, finalName);
    if (!dest) continue;
    await fs.writeFile(dest, file.buffer);
    result.push(finalName);
  }

  return result;
}

async function resolveTargetAssignmentId(req: Request): Promise<string | null> {
  const fromQuery = typeof req.query.assignmentId === 'string' ? req.query.assignmentId : null;
  const fromBody =
    req.body && typeof req.body.assignmentId === 'string' ? req.body.assignmentId : null;
  const candidate = fromQuery || fromBody;

  const index = await readWorkspaceIndex();
  if (candidate && index.assignmentIds.includes(candidate)) {
    return candidate;
  }
  if (index.activeAssignmentId && index.assignmentIds.includes(index.activeAssignmentId)) {
    return index.activeAssignmentId;
  }
  return index.assignmentIds[0] ?? null;
}

const courseBackfillAttempted = new Set<string>();

async function backfillMissingCourseNames(): Promise<void> {
  const index = await readWorkspaceIndex();
  if (index.assignmentIds.length === 0) return;

  const candidates: Array<{
    config: AssignmentConfig;
    baseUrl: string;
    courseId: string;
    cacheKey: string;
  }> = [];

  for (const id of index.assignmentIds) {
    const config = await readAssignment(id);
    if (!config || config.courseName?.trim()) continue;
    if (!config.canvasAssignmentUrl && !config.canvasCourseId) continue;

    candidates.push({ config, baseUrl: '', courseId: '', cacheKey: '' });
  }

  if (candidates.length === 0) return;

  const creds = await readCanvasCredentials();
  if (!creds) return;

  const resolved: typeof candidates = [];
  for (const item of candidates) {
    let baseUrl = '';
    let courseId = '';
    try {
      if (item.config.canvasAssignmentUrl) {
        const parsed = parseCanvasAssignmentUrl(item.config.canvasAssignmentUrl);
        baseUrl = parsed.baseUrl;
        courseId = parsed.courseId;
      } else if (item.config.canvasCourseId && creds.canvasBaseUrl) {
        baseUrl = parseCanvasBaseUrl(creds.canvasBaseUrl);
        courseId = item.config.canvasCourseId;
      }
    } catch {
      continue;
    }

    if (!baseUrl || !courseId) continue;
    const cacheKey = `${item.config.id}|${baseUrl}|${courseId}`;
    if (courseBackfillAttempted.has(cacheKey)) continue;

    resolved.push({ config: item.config, baseUrl, courseId, cacheKey });
  }

  if (resolved.length === 0) return;

  const courseLookups = new Map<string, Promise<string | null>>();
  for (const item of resolved) {
    const lookupKey = `${item.baseUrl}|${item.courseId}`;
    if (!courseLookups.has(lookupKey)) {
      courseLookups.set(
        lookupKey,
        fetchCanvasCourseName({
          baseUrl: item.baseUrl,
          courseId: item.courseId,
          apiToken: creds.apiToken,
        })
      );
    }
  }

  for (const item of resolved) {
    courseBackfillAttempted.add(item.cacheKey);
    const lookupKey = `${item.baseUrl}|${item.courseId}`;
    const courseName = await courseLookups.get(lookupKey)!;
    if (courseName) {
      item.config.courseName = courseName;
      await writeAssignment(item.config);
    }
  }
}

async function buildAppState(
  assignmentId: string | null,
  unparsedFiles?: string[],
  canvasSyncWarning?: string
): Promise<AppStatePayload> {
  const index = await readWorkspaceIndex();
  const targetId =
    assignmentId && index.assignmentIds.includes(assignmentId)
      ? assignmentId
      : index.activeAssignmentId && index.assignmentIds.includes(index.activeAssignmentId)
      ? index.activeAssignmentId
      : index.assignmentIds[0] ?? null;

  const assignments = await listAssignmentSummaries();
  const canvasTokenStatus = await getCanvasTokenStatus();

  if (!targetId) {
    return {
      assignments,
      activeAssignmentId: null,
      assignment: null,
      students: [],
      unparsedFiles,
      canvasTokenStatus,
      ...(canvasSyncWarning ? { canvasSyncWarning } : {}),
    };
  }

  const assignment = await readAssignment(targetId);
  const grades = await loadAndEnforceGrades(targetId);
  const students = sortStudents(grades);

  if (
    assignment &&
    assignment.assignmentType !== 'written' &&
    assignment.runnerType !== 'web-repo'
  ) {
    for (const student of students) {
      const exec = student.execution;
      if (!exec || !exec.compileSuccess || exec.cleanStdout !== undefined) {
        continue;
      }
      const effectiveStdin = student.customStdin ?? assignment.stdinInput ?? '';
      if (effectiveStdin.trim().length === 0) {
        continue;
      }
      const separated = separatePromptsFromOutput(exec.stdout, effectiveStdin);
      exec.rawStdout = separated.rawStdout;
      exec.cleanStdout = separated.cleanStdout;
      exec.interactiveTranscript = separated.interactiveTranscript;
    }
  }

  return {
    assignments,
    activeAssignmentId: targetId,
    assignment,
    students,
    unparsedFiles,
    canvasTokenStatus,
    ...(canvasSyncWarning ? { canvasSyncWarning } : {}),
  };
}

app.get('/api/health', (_req: Request, res: Response) => {
  res.json({ ok: true });
});

app.get('/api/canvas/credentials', async (_req: Request, res: Response) => {
  try {
    res.json(await getCanvasTokenStatus());
  } catch {
    res.status(500).json({ error: 'Failed to inspect Canvas credentials.' });
  }
});

app.put('/api/canvas/credentials', async (req: Request, res: Response) => {
  try {
    const body = req.body as { apiToken?: unknown; canvasBaseUrl?: unknown };
    const providedToken = typeof body.apiToken === 'string' ? body.apiToken.trim() : '';

    let normalizedBaseUrl: string | undefined;
    if (typeof body.canvasBaseUrl === 'string' && body.canvasBaseUrl.trim()) {
      normalizedBaseUrl = parseCanvasBaseUrl(body.canvasBaseUrl);
    }

    if (!providedToken) {
      const existing = await readCanvasCredentials();
      if (existing && normalizedBaseUrl) {
        await updateCanvasBaseUrl(normalizedBaseUrl);
        courseBackfillAttempted.clear();
        res.json(await getCanvasTokenStatus());
        return;
      }
      res.status(400).json({ error: 'Canvas personal access token is required.' });
      return;
    }

    const status = await writeCanvasCredentials(providedToken, normalizedBaseUrl);
    courseBackfillAttempted.clear();
    res.json(status);
  } catch (err) {
    if (err instanceof CanvasSyncError) {
      res.status(err.statusCode).json({ error: err.message });
      return;
    }
    res.status(500).json({ error: 'Failed to save Canvas credentials.' });
  }
});

app.get('/api/canvas/courses', async (req: Request, res: Response) => {
  try {
    const creds = await readCanvasCredentials();
    if (!creds) {
      res.status(400).json({ error: 'Save your Mango Canvas token first to load courses.' });
      return;
    }
    const tokenStatus = creds.canvasBaseUrl ? null : await getCanvasTokenStatus();
    const rawBaseUrl =
      typeof req.query.baseUrl === 'string' && req.query.baseUrl.trim()
        ? req.query.baseUrl
        : creds.canvasBaseUrl || tokenStatus?.canvasBaseUrl || '';
    if (!rawBaseUrl) {
      res.status(400).json({
        error: 'Mango Canvas Host URL is required (e.g. https://mango-cmu.instructure.com).',
      });
      return;
    }
    const baseUrl = parseCanvasBaseUrl(rawBaseUrl);
    const courses = await fetchCanvasCourses({ baseUrl, apiToken: creds.apiToken });
    await updateCanvasBaseUrl(baseUrl);
    res.json({ courses, baseUrl });
  } catch (err) {
    if (err instanceof CanvasSyncError) {
      res.status(err.statusCode).json({ error: err.message });
      return;
    }
    res.status(500).json({ error: 'Failed to load courses from Mango Canvas.' });
  }
});

app.get('/api/canvas/courses/:courseId/assignments', async (req: Request, res: Response) => {
  try {
    const creds = await readCanvasCredentials();
    if (!creds) {
      res.status(400).json({ error: 'Save your Mango Canvas token first to load assignments.' });
      return;
    }
    const tokenStatus = creds.canvasBaseUrl ? null : await getCanvasTokenStatus();
    const rawBaseUrl =
      typeof req.query.baseUrl === 'string' && req.query.baseUrl.trim()
        ? req.query.baseUrl
        : creds.canvasBaseUrl || tokenStatus?.canvasBaseUrl || '';
    if (!rawBaseUrl) {
      res.status(400).json({
        error: 'Mango Canvas Host URL is required (e.g. https://mango-cmu.instructure.com).',
      });
      return;
    }
    const baseUrl = parseCanvasBaseUrl(rawBaseUrl);
    const courseId = String(req.params.courseId);
    const assignments = await fetchCanvasAssignments({
      baseUrl,
      courseId,
      apiToken: creds.apiToken,
    });
    res.json({ assignments });
  } catch (err) {
    if (err instanceof CanvasSyncError) {
      res.status(err.statusCode).json({ error: err.message });
      return;
    }
    res.status(500).json({ error: 'Failed to load assignments from Mango Canvas.' });
  }
});

app.get('/api/canvas/assignment-meta', async (req: Request, res: Response) => {
  try {
    const creds = await readCanvasCredentials();
    if (!creds) {
      res.status(400).json({ error: 'Save your Mango Canvas token first.' });
      return;
    }
    const rawUrl = typeof req.query.url === 'string' ? req.query.url : '';
    const parsed = parseCanvasAssignmentUrl(rawUrl);
    const [detail, courseName] = await Promise.all([
      fetchCanvasAssignmentDetail({
        baseUrl: parsed.baseUrl,
        courseId: parsed.courseId,
        canvasAssignmentId: parsed.canvasAssignmentId,
        apiToken: creds.apiToken,
      }),
      fetchCanvasCourseName({
        baseUrl: parsed.baseUrl,
        courseId: parsed.courseId,
        apiToken: creds.apiToken,
      }),
    ]);
    await updateCanvasBaseUrl(parsed.baseUrl);
    res.json({
      ...detail,
      normalizedUrl: parsed.normalizedUrl,
      ...(courseName ? { courseName } : {}),
    });
  } catch (err) {
    if (err instanceof CanvasSyncError) {
      res.status(err.statusCode).json({ error: err.message });
      return;
    }
    res.status(500).json({ error: 'Failed to fetch assignment details from Mango Canvas.' });
  }
});

app.delete('/api/canvas/credentials', async (_req: Request, res: Response) => {
  try {
    const status = await deleteCanvasCredentials();
    res.json(status);
  } catch {
    res.status(500).json({ error: 'Failed to remove Canvas credentials.' });
  }
});

app.get('/api/state', async (req: Request, res: Response) => {
  try {
    await backfillMissingCourseNames();
    const requestedId =
      typeof req.query.assignmentId === 'string' ? req.query.assignmentId : null;
    const state = await buildAppState(requestedId);
    res.json(state);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.get('/api/assignments', async (_req: Request, res: Response) => {
  try {
    const assignments = await listAssignmentSummaries();
    res.json({ assignments });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.post('/api/assignments/:id/select', async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const index = await readWorkspaceIndex();
    if (!index.assignmentIds.includes(id)) {
      res.status(404).json({ error: 'Assignment not found.' });
      return;
    }
    index.activeAssignmentId = id;
    await writeWorkspaceIndex(index);
    const state = await buildAppState(id);
    res.json(state);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.delete('/api/assignments/:id', async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const index = await readWorkspaceIndex();
    if (!index.assignmentIds.includes(id)) {
      res.status(404).json({ error: 'Assignment not found.' });
      return;
    }
    await deleteAssignmentData(id);
    const state = await buildAppState(null);
    res.json(state);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

function normalizeAssignmentNote(raw: string): string | undefined {
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (normalized.trim().length === 0) {
    return undefined;
  }
  return normalized
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n+$/g, '');
}

app.patch('/api/assignments/:id/note', async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const body = req.body as { note?: unknown };
    if (typeof body?.note !== 'string') {
      res.status(400).json({ error: '"note" must be a string.' });
      return;
    }

    const assignment = await readAssignment(id);
    if (!assignment) {
      res.status(404).json({ error: 'Assignment not found.' });
      return;
    }

    const cleanedNote = normalizeAssignmentNote(body.note);
    if (cleanedNote !== undefined) {
      assignment.note = cleanedNote;
    } else {
      delete assignment.note;
    }
    assignment.updatedAt = new Date().toISOString();
    await writeAssignment(assignment);

    const summaries = await listAssignmentSummaries();
    const summary = summaries.find((s) => s.id === id);
    res.json({ assignment, summary });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.patch('/api/assignments/:id', async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const assignment = await readAssignment(id);
    if (!assignment) {
      res.status(404).json({ error: 'Assignment not found.' });
      return;
    }

    const body = req.body as Record<string, unknown>;
    if (typeof body.name === 'string' && body.name.trim()) {
      assignment.name = body.name.trim();
    }
    if (typeof body.courseName === 'string') {
      const trimmedCourse = body.courseName.trim();
      assignment.courseName = trimmedCourse || undefined;
    }
    if (typeof body.dueDate === 'string' && body.dueDate.trim()) {
      assignment.dueDate = body.dueDate.trim();
    }
    if (body.maxScore !== undefined) {
      const parsed = Number(body.maxScore);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        res.status(400).json({ error: 'maxScore must be a positive number.' });
        return;
      }
      assignment.maxScore = parsed;
    }
    if (typeof body.expectedOutput === 'string') {
      assignment.expectedOutput = body.expectedOutput;
    }
    if (typeof body.authoritativeCsvName === 'string') {
      assignment.authoritativeCsvName = body.authoritativeCsvName.trim();
    }
    if (body.cliArgs !== undefined) {
      assignment.cliArgs = parseCliArgs(body.cliArgs);
    }
    if (typeof body.stdinInput === 'string') {
      assignment.stdinInput = sanitizeStdinInput(body.stdinInput);
    }
    if (body.timeoutMs !== undefined) {
      const parsedTimeout = Number(body.timeoutMs);
      if (!Number.isFinite(parsedTimeout) || parsedTimeout < 100) {
        res.status(400).json({ error: 'timeoutMs must be >= 100.' });
        return;
      }
      assignment.timeoutMs = parsedTimeout;
    }
    if (typeof body.normalizeWhitespace === 'boolean') {
      assignment.normalizeWhitespace = body.normalizeWhitespace;
    }
    if (typeof body.stripInteractivePrompts === 'boolean') {
      assignment.stripInteractivePrompts = body.stripInteractivePrompts;
    }
    if (typeof body.answerKeyText === 'string') {
      assignment.answerKeyText = body.answerKeyText;
    }
    if (typeof body.note === 'string') {
      const cleanedNote = normalizeAssignmentNote(body.note);
      if (cleanedNote !== undefined) {
        assignment.note = cleanedNote;
      } else {
        delete assignment.note;
      }
    }

    assignment.updatedAt = new Date().toISOString();
    await writeAssignment(assignment);

    const grades = await loadAndEnforceGrades(id);
    if (
      body.rerunAll === true &&
      assignment.assignmentType !== 'written' &&
      assignment.runnerType !== 'web-repo'
    ) {
      const runnable = Object.values(grades).filter(
        (s) => s.status !== 'FIXING' && s.status !== 'ZERO_LATE' && s.status !== 'MISSING'
      );
      await compileAndEvaluateAll(id, runnable, assignment);
      await writeGrades(id, grades);
    }

    const state = await buildAppState(id);
    res.json(state);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.post(
  '/api/assignments/:id/answer-key',
  upload.array('answerKeyFiles', 20),
  async (req: Request, res: Response) => {
    try {
      const id = String(req.params.id);
      const assignment = await readAssignment(id);
      if (!assignment) {
        res.status(404).json({ error: 'Assignment not found.' });
        return;
      }

      const keyDir = getAnswerKeyDir(id);
      let currentFiles = [...(assignment.answerKeyFiles ?? [])];

      if (typeof req.body.removeFiles === 'string' && req.body.removeFiles.trim()) {
        let toRemove: string[] = [];
        try {
          const parsed = JSON.parse(req.body.removeFiles);
          if (Array.isArray(parsed)) {
            toRemove = parsed.map((v) => String(v));
          }
        } catch {
          res.status(400).json({ error: 'Invalid removeFiles payload.' });
          return;
        }
        const removeSet = new Set(toRemove);
        for (const targetName of removeSet) {
          const safeTarget = resolveSafeChildPath(keyDir, targetName);
          if (safeTarget) {
            await fs.rm(safeTarget, { force: true }).catch(() => {});
          }
        }
        currentFiles = currentFiles.filter((f) => !removeSet.has(f));
      }

      const uploaded = (req.files as Express.Multer.File[]) ?? [];
      if (uploaded.length > 0) {
        currentFiles = await saveAnswerKeyFiles(id, uploaded, currentFiles);
      }

      if (typeof req.body.answerKeyText === 'string') {
        assignment.answerKeyText = req.body.answerKeyText;
      }
      assignment.answerKeyFiles = currentFiles;
      assignment.updatedAt = new Date().toISOString();
      await writeAssignment(assignment);

      const state = await buildAppState(id);
      res.json(state);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  }
);

app.post('/api/assignments/:id/rerun-all', async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const assignment = await readAssignment(id);
    if (!assignment) {
      res.status(404).json({ error: 'Assignment not found.' });
      return;
    }
    const grades = await loadAndEnforceGrades(id);
    if (assignment.assignmentType !== 'written' && assignment.runnerType !== 'web-repo') {
      const runnable = Object.values(grades).filter(
        (s) => s.status !== 'FIXING' && s.status !== 'ZERO_LATE' && s.status !== 'MISSING'
      );
      await compileAndEvaluateAll(id, runnable, assignment);
      await writeGrades(id, grades);
    }

    const state = await buildAppState(id);
    res.json(state);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.post('/api/assignments/:id/sync-canvas', async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const body = req.body as {
      canvasAssignmentUrl?: unknown;
      apiToken?: unknown;
      saveToken?: unknown;
    };

    if (typeof body.canvasAssignmentUrl !== 'string' || !body.canvasAssignmentUrl.trim()) {
      res.status(400).json({ error: 'Mango Canvas assignment URL is required.' });
      return;
    }

    const providedToken = typeof body.apiToken === 'string' ? body.apiToken.trim() : '';
    const savedCreds = providedToken ? null : await readCanvasCredentials();
    const effectiveToken = providedToken || savedCreds?.apiToken || '';

    if (!effectiveToken) {
      res.status(400).json({
        error:
          'No saved Mango Canvas token. Enter your personal access token once to reuse it across all assignments.',
      });
      return;
    }

    const assignment = await readAssignment(id);
    if (!assignment) {
      res.status(404).json({ error: 'Assignment not found.' });
      return;
    }

    const parsed = parseCanvasAssignmentUrl(body.canvasAssignmentUrl);
    const remoteSubmissions = await fetchCanvasSubmissions({
      baseUrl: parsed.baseUrl,
      courseId: parsed.courseId,
      canvasAssignmentId: parsed.canvasAssignmentId,
      apiToken: effectiveToken,
    });

    if (providedToken && body.saveToken !== false) {
      await writeCanvasCredentials(providedToken, parsed.baseUrl);
    } else {
      await updateCanvasBaseUrl(parsed.baseUrl);
    }

    const summary = await mutateGrades<CanvasSyncSummary>(id, (grades) => {
      const result = matchAndApplyCanvasSubmissions(remoteSubmissions, grades, assignment);
      return { result, save: true };
    });

    assignment.canvasAssignmentUrl = parsed.normalizedUrl;
    assignment.canvasCourseId = parsed.courseId;
    assignment.canvasAssignmentId = parsed.canvasAssignmentId;
    if (!assignment.courseName) {
      const fetchedCourseName = await fetchCanvasCourseName({
        baseUrl: parsed.baseUrl,
        courseId: parsed.courseId,
        apiToken: effectiveToken,
      });
      if (fetchedCourseName) {
        assignment.courseName = fetchedCourseName;
      }
    }
    assignment.canvasSyncedAt = summary.syncedAt;
    assignment.updatedAt = summary.syncedAt;
    await writeAssignment(assignment);

    const state = await buildAppState(id);
    res.json({ state, sync: summary });
  } catch (err) {
    if (err instanceof CanvasSyncError) {
      res.status(err.statusCode).json({ error: err.message });
      return;
    }
    res.status(500).json({ error: 'Failed to sync submissions from Mango Canvas.' });
  }
});

// Single-student late submission fetch (local POST; outbound Mango Canvas calls are strictly GET-only)
app.post(
  '/api/assignments/:assignmentId/students/:studentId/fetch-canvas-submission',
  async (req: Request, res: Response) => {
    try {
      const assignmentId = String(req.params.assignmentId || '').trim();
      const studentId = String(req.params.studentId || '').trim();
      if (!assignmentId || !studentId) {
        res.status(400).json({ error: 'assignmentId and studentId are required.' });
        return;
      }

      const assignment = await readAssignment(assignmentId);
      if (!assignment) {
        res.status(404).json({ error: 'Assignment not found.' });
        return;
      }

      let canvasCourseId = assignment.canvasCourseId?.trim() || '';
      let canvasAssignmentId = assignment.canvasAssignmentId?.trim() || '';
      let baseUrl = '';

      if (assignment.canvasAssignmentUrl) {
        try {
          const parsedUrl = parseCanvasAssignmentUrl(assignment.canvasAssignmentUrl);
          baseUrl = parsedUrl.baseUrl;
          canvasCourseId = canvasCourseId || parsedUrl.courseId;
          canvasAssignmentId = canvasAssignmentId || parsedUrl.canvasAssignmentId;
        } catch {
          // Handled by linkage check below
        }
      }

      if (!canvasCourseId || !canvasAssignmentId) {
        res.status(400).json({
          error:
            'This assignment is not linked to Mango Canvas. Fetch Student Submission is available only for assignments pulled from Mango Canvas.',
        });
        return;
      }

      const creds = await readCanvasCredentials();
      const apiToken = creds?.apiToken?.trim() || '';
      if (!apiToken) {
        res.status(400).json({
          error:
            'Mango Canvas credentials are not configured. Save your access token in Canvas settings first.',
        });
        return;
      }

      const rawBaseUrl = baseUrl || creds?.canvasBaseUrl?.trim() || '';
      if (!rawBaseUrl) {
        res.status(400).json({
          error: 'Mango Canvas base URL is not configured.',
        });
        return;
      }
      const resolvedBaseUrl = parseCanvasBaseUrl(rawBaseUrl);

      const gradesSnapshot = await loadAndEnforceGrades(assignmentId);
      const existingStudent = gradesSnapshot[studentId];
      if (!existingStudent) {
        res.status(404).json({ error: `Student "${studentId}" not found in this assignment.` });
        return;
      }

      const fetchOutcome = await fetchSingleCanvasSubmission({
        baseUrl: resolvedBaseUrl,
        apiToken,
        courseId: canvasCourseId,
        assignmentId: canvasAssignmentId,
        canvasUserId: existingStudent.canvasUserId,
        studentId,
      });

      if (!fetchOutcome.found) {
        res.json({
          found: false,
          status: 'NOT_FOUND',
          message: 'Submission not found on Mango Canvas.',
        });
        return;
      }

      const remote = fetchOutcome.submission;
      const nowIso = new Date().toISOString();

      // Web Dev (web-repo) mode
      if (assignment.runnerType === 'web-repo' && assignment.webConfig) {
        const webConfig = assignment.webConfig;
        const allowLocalRepoUrl =
          req.body?.allowLocalRepoUrl === true || req.body?.allowLocalRepoUrl === 'true';
        const existingCourseRepos = await readCourseRepos(webConfig.courseId);
        const preview = await buildCanvasWebSubmissionsPreview({
          submissions: [remote],
          existingCourseRepos,
          labKeyword: webConfig.labKeyword,
          baseUrl: resolvedBaseUrl,
          apiToken,
          allowLocalRepoUrl,
        });
        const previewItem = preview.students[0];

        const parsedSubTs = remote.submitted_at ? Date.parse(remote.submitted_at) : NaN;
        const submittedAt = Number.isFinite(parsedSubTs)
          ? new Date(parsedSubTs).toISOString()
          : null;
        const dueMs = Date.parse(assignment.dueDate);
        const isCanvasLate =
          Boolean(remote.late) ||
          (Number.isFinite(dueMs) && Number.isFinite(parsedSubTs) && parsedSubTs > dueMs);
        const secondsLate =
          typeof remote.seconds_late === 'number' && Number.isFinite(remote.seconds_late)
            ? remote.seconds_late
            : Number.isFinite(dueMs) && Number.isFinite(parsedSubTs) && parsedSubTs > dueMs
            ? Math.floor((parsedSubTs - dueMs) / 1000)
            : null;
        const latePenaltyTier = resolveLatePenaltyTier(
          {
            isCanvasLate,
            submittedAt,
            secondsLate,
            latePenaltyTier: existingStudent.latePenaltyTier ?? 'NONE',
            latePenaltyManual: existingStudent.latePenaltyManual,
          },
          assignment.dueDate
        );
        const canvasGrade = extractCanvasGradeSnapshot(remote, nowIso);
        const resolvedCanvasUserId = String(
          remote.user?.id ?? remote.user_id ?? existingStudent.canvasUserId ?? ''
        );

        const chosenCand = previewItem?.selectedRepoUrl
          ? previewItem.candidateRepoUrls.find(
              (c) => c.repoUrl.toLowerCase() === previewItem.selectedRepoUrl!.toLowerCase()
            ) ?? null
          : null;

        if (!chosenCand) {
          const savedMissing = await mutateGrades<StudentSubmission>(assignmentId, (grades) => {
            const current = grades[studentId];
            if (!current) return { result: existingStudent, save: false };
            current.canvasUserId = resolvedCanvasUserId || current.canvasUserId;
            current.submittedAt = submittedAt;
            current.submittedAtSource = 'canvas_api';
            current.isCanvasLate = isCanvasLate;
            current.secondsLate = secondsLate;
            current.latePenaltyTier = latePenaltyTier;
            current.canvasGrade = canvasGrade;
            current.comment = syncLateCommentNote(current.comment ?? '', latePenaltyTier);
            current.updatedAt = nowIso;
            return { result: current, save: true };
          });
          res.json({
            found: true,
            missingRepoUrl: true,
            student: savedMissing,
            message: 'Submission found on Mango, but no GitHub repository URL was detected.',
          });
          return;
        }

        const syncedMap = await syncCourseReposBatch(webConfig.courseId, [
          {
            studentId,
            studentName: existingStudent.studentName,
            repoUrl: chosenCand.repoUrl,
            cloneUrl: chosenCand.cloneUrl,
            branchHint: chosenCand.branchHint,
            subfolderHint: chosenCand.subfolderHint,
            isCanvasLate,
            ...(submittedAt ? { canvasSubmittedAt: submittedAt } : {}),
          },
        ]);
        const synced = syncedMap.get(studentId);
        const repoPath = getCourseStudentRepoDir(webConfig.courseId, studentId);

        let selectedSubfolder: string | null = '.';
        let candidateSubfolders: string[] = ['.'];
        let gitMetrics = null;
        let readmePath: string | null = null;
        let readmeHasImages = false;
        let nodeModulesInstalled = false;

        if (synced && !synced.error) {
          const detected = await detectLabSubfolder(repoPath, {
            labKeyword: webConfig.labKeyword,
            urlHint: chosenCand.subfolderHint,
            labStartDate: webConfig.labStartDate,
            lateDeadline: webConfig.lateDeadline,
          });
          selectedSubfolder = detected.selectedSubfolder;
          candidateSubfolders = detected.candidateSubfolders;
          const inspected = await inspectStudentGitAndReadme(repoPath, selectedSubfolder, {
            labStartDate: webConfig.labStartDate,
            dueDate: webConfig.dueDate,
            lateDeadline: webConfig.lateDeadline,
            minCommits: webConfig.minCommits,
          });
          gitMetrics = inspected.gitMetrics;
          readmePath = inspected.readmePath;
          readmeHasImages = inspected.readmeHasImages;
          try {
            const subDir =
              selectedSubfolder && selectedSubfolder !== '.'
                ? path.join(repoPath, selectedSubfolder)
                : repoPath;
            await fs.access(path.join(subDir, 'node_modules'));
            nodeModulesInstalled = true;
          } catch {
            nodeModulesInstalled = false;
          }
        }

        const updatedWeb = await mutateGrades<StudentSubmission>(assignmentId, (grades) => {
          const current = grades[studentId];
          if (!current) return { result: existingStudent, save: false };
          const prevWeb = current.webEval;
          const rubricScores: Record<string, number | null> = prevWeb?.rubricScores
            ? { ...prevWeb.rubricScores }
            : {};
          for (const crit of webConfig.rubric) {
            if (!(crit.id in rubricScores)) rubricScores[crit.id] = null;
          }
          current.canvasUserId = resolvedCanvasUserId || current.canvasUserId;
          current.submittedAt = submittedAt;
          current.submittedAtSource = 'canvas_api';
          current.isCanvasLate = isCanvasLate;
          current.secondsLate = secondsLate;
          current.latePenaltyTier = latePenaltyTier;
          current.canvasGrade = canvasGrade;
          current.status = current.status === 'REVIEWED' ? 'REVIEWED' : 'PENDING';
          current.comment = syncLateCommentNote(current.comment ?? '', latePenaltyTier);
          current.webEval = {
            repoUrl: chosenCand.repoUrl,
            canvasSubmittedAt: submittedAt ?? undefined,
            selectedSubfolder,
            candidateSubfolders,
            nodeModulesInstalled,
            scriptResults: prevWeb?.scriptResults ?? [],
            gitMetrics,
            readmePath,
            readmeHasImages,
            rubricScores,
            explanationStatus: prevWeb?.explanationStatus ?? 'PENDING',
            excelChecked: prevWeb?.excelChecked ?? false,
            canvasSubmitted: prevWeb?.canvasSubmitted ?? false,
            cloneError: synced?.error ?? null,
            urlSubfolderHint: chosenCand.subfolderHint,
          };
          current.updatedAt = nowIso;
          return { result: current, save: true };
        });

        res.json({ found: true, student: updatedWeb });
        return;
      }

      // Coding (Java CLI) or Written mode
      const assignmentType = assignment.assignmentType ?? 'coding';
      const { student: ingestedStudent } = await ingestSingleCanvasSubmissionFiles({
        assignmentId,
        studentId,
        existingStudent,
        remote,
        baseUrl: resolvedBaseUrl,
        courseId: canvasCourseId,
        canvasAssignmentId,
        apiToken,
        assignmentType,
        dueDate: assignment.dueDate,
      });

      if (assignmentType === 'coding') {
        await compileAndEvaluateStudent(assignmentId, ingestedStudent, assignment);
      }

      const savedStudent = await mutateGrades<StudentSubmission>(assignmentId, (grades) => {
        grades[studentId] = ingestedStudent;
        return { result: ingestedStudent, save: true };
      });

      res.json({ found: true, student: savedStudent });
    } catch (err) {
      if (err instanceof CanvasSyncError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: (err as Error).message });
    }
  }
);

app.post(
  '/api/setup',
  upload.fields([
    { name: 'submissionZip', maxCount: 1 },
    { name: 'submissionFiles', maxCount: 5000 },
    { name: 'referenceCsv', maxCount: 1 },
    { name: 'answerKeyFiles', maxCount: 20 },
  ]),
  async (req: Request, res: Response) => {
    try {
      const files = req.files as Record<string, Express.Multer.File[]> | undefined;
      const submissionZip = files?.submissionZip?.[0];
      const submissionFiles = files?.submissionFiles ?? [];
      const referenceCsv = files?.referenceCsv?.[0];
      const uploadedAnswerKeyFiles = files?.answerKeyFiles ?? [];

      if (!submissionZip && submissionFiles.length === 0) {
        res.status(400).json({
          error: 'Either submissionZip or an unzipped submission folder (submissionFiles) is required.',
        });
        return;
      }

      const name = String(req.body.name || '').trim();
      if (!name) {
        res.status(400).json({ error: 'Assignment name is required.' });
        return;
      }

      const dueDate = String(req.body.dueDate || new Date().toISOString());
      const maxScore = Number(req.body.maxScore ?? 10);
      if (!Number.isFinite(maxScore) || maxScore <= 0) {
        res.status(400).json({ error: 'maxScore must be a positive number.' });
        return;
      }

      const timeoutMs = Number(req.body.timeoutMs ?? 5000);
      const normalizeWhitespace =
        req.body.normalizeWhitespace === undefined
          ? true
          : req.body.normalizeWhitespace === true || req.body.normalizeWhitespace === 'true';

      const id = slugify(name);
      const now = new Date().toISOString();
      const assignmentDir = getAssignmentDir(id);
      await fs.mkdir(assignmentDir, { recursive: true });

      const hasReferenceCsv = Boolean(referenceCsv);
      const authoritativeCsvName = String(
        req.body.authoritativeCsvName || referenceCsv?.originalname || ''
      ).trim();

      if (referenceCsv) {
        await fs.writeFile(getReferenceCsvPath(id), referenceCsv.buffer);
      }

      const assignmentType = parseAssignmentType(req.body.assignmentType);
      const effectiveStdinInput =
        assignmentType === 'written' ? '' : sanitizeStdinInput(String(req.body.stdinInput ?? ''));
      const stripInteractivePrompts =
        req.body.stripInteractivePrompts === undefined
          ? effectiveStdinInput.trim().length > 0
          : req.body.stripInteractivePrompts === true ||
            req.body.stripInteractivePrompts === 'true';
      const answerKeyFiles = await saveAnswerKeyFiles(id, uploadedAnswerKeyFiles);
      const answerKeyText =
        typeof req.body.answerKeyText === 'string' ? req.body.answerKeyText : '';
      const rawCourseName =
        typeof req.body.courseName === 'string' ? req.body.courseName.trim() : '';
      const assignment: AssignmentConfig = {
        id,
        name,
        ...(rawCourseName ? { courseName: rawCourseName } : {}),
        assignmentType,
        dueDate,
        maxScore,
        expectedOutput: assignmentType === 'written' ? '' : String(req.body.expectedOutput ?? ''),
        authoritativeCsvName: assignmentType === 'written' ? '' : authoritativeCsvName,
        hasReferenceCsv: assignmentType === 'written' ? false : hasReferenceCsv,
        cliArgs: assignmentType === 'written' ? [] : parseCliArgs(req.body.cliArgs),
        stdinInput: effectiveStdinInput,
        timeoutMs: Number.isFinite(timeoutMs) && timeoutMs >= 100 ? timeoutMs : 5000,
        normalizeWhitespace,
        stripInteractivePrompts,
        ...(answerKeyText.trim() ? { answerKeyText } : {}),
        ...(answerKeyFiles.length > 0 ? { answerKeyFiles } : {}),
        createdAt: now,
        updatedAt: now,
      };

      let submissionPaths: string[] = [];
      if (typeof req.body.submissionPaths === 'string') {
        try {
          const parsed = JSON.parse(req.body.submissionPaths);
          if (Array.isArray(parsed)) {
            submissionPaths = parsed.map((p) => String(p));
          }
        } catch {
          // Fallback to originalname
        }
      }

      let submissionLastModified: Array<number | undefined> = [];
      if (typeof req.body.submissionLastModified === 'string') {
        try {
          const parsed = JSON.parse(req.body.submissionLastModified);
          if (Array.isArray(parsed)) {
            submissionLastModified = parsed.map((ts) =>
              typeof ts === 'number' && Number.isFinite(ts) ? ts : undefined
            );
          }
        } catch {
          // Ignore malformed timestamps
        }
      }

      const { students, unparsedFiles } = submissionZip
        ? await ingestCanvasSubmissionZip(id, submissionZip.buffer)
        : await ingestCanvasSubmissionFiles(
            id,
            submissionFiles.map((file, idx) => ({
              relPath: submissionPaths[idx] || file.originalname,
              buffer: file.buffer,
              lastModifiedMs: submissionLastModified[idx],
            }))
          );

      if (assignmentType === 'written') {
        for (const student of Object.values(students)) {
          student.latePenaltyTier = resolveLatePenaltyTier(student, assignment.dueDate);
          student.status = 'PENDING';
          student.score = null;
        }
      } else {
        await compileAndEvaluateAll(id, Object.values(students), assignment);
      }

      let canvasSyncWarning: string | undefined;
      const rawCanvasUrl =
        typeof req.body.canvasAssignmentUrl === 'string'
          ? req.body.canvasAssignmentUrl.trim()
          : '';
      if (rawCanvasUrl) {
        try {
          const parsedCanvasUrl = parseCanvasAssignmentUrl(rawCanvasUrl);
          assignment.canvasAssignmentUrl = parsedCanvasUrl.normalizedUrl;
          assignment.canvasCourseId = parsedCanvasUrl.courseId;
          assignment.canvasAssignmentId = parsedCanvasUrl.canvasAssignmentId;

          const savedCreds = await readCanvasCredentials();
          if (savedCreds) {
            await updateCanvasBaseUrl(parsedCanvasUrl.baseUrl);
            const remoteSubmissions = await fetchCanvasSubmissions({
              baseUrl: parsedCanvasUrl.baseUrl,
              courseId: parsedCanvasUrl.courseId,
              canvasAssignmentId: parsedCanvasUrl.canvasAssignmentId,
              apiToken: savedCreds.apiToken,
            });
            const syncSummary = matchAndApplyCanvasSubmissions(
              remoteSubmissions,
              students,
              assignment
            );
            assignment.canvasSyncedAt = syncSummary.syncedAt;
            if (!assignment.courseName) {
              const fetchedCourseName = await fetchCanvasCourseName({
                baseUrl: parsedCanvasUrl.baseUrl,
                courseId: parsedCanvasUrl.courseId,
                apiToken: savedCreds.apiToken,
              });
              if (fetchedCourseName) {
                assignment.courseName = fetchedCourseName;
              }
            }
          }
        } catch (err) {
          canvasSyncWarning =
            err instanceof CanvasSyncError
              ? err.message
              : 'Assignment created, but automatic Canvas sync failed.';
        }
      }

      await writeAssignment(assignment);
      await writeGrades(id, students);

      const index = await readWorkspaceIndex();
      index.assignmentIds = [id, ...index.assignmentIds.filter((existing) => existing !== id)];
      index.activeAssignmentId = id;
      await writeWorkspaceIndex(index);

      const state = await buildAppState(id, unparsedFiles, canvasSyncWarning);
      res.json(state);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  }
);

app.post(
  '/api/setup/canvas',
  upload.fields([
    { name: 'referenceCsv', maxCount: 1 },
    { name: 'answerKeyFiles', maxCount: 20 },
  ]),
  async (req: Request, res: Response) => {
    let createdAssignmentDir: string | null = null;
    try {
      const canvasAssignmentUrl = String(req.body.canvasAssignmentUrl || '').trim();
      if (!canvasAssignmentUrl) {
        res.status(400).json({ error: 'Mango Canvas assignment URL is required.' });
        return;
      }

      const providedToken = typeof req.body.apiToken === 'string' ? req.body.apiToken.trim() : '';
      const savedCreds = providedToken ? null : await readCanvasCredentials();
      const effectiveToken = providedToken || savedCreds?.apiToken || '';
      if (!effectiveToken) {
        res.status(400).json({
          error:
            'No saved Mango Canvas token. Save your token first or paste it to pull submissions.',
        });
        return;
      }

      const parsedUrl = parseCanvasAssignmentUrl(canvasAssignmentUrl);
      const name = String(req.body.name || '').trim();
      if (!name) {
        res.status(400).json({ error: 'Assignment name is required.' });
        return;
      }

      const dueDate = String(req.body.dueDate || new Date().toISOString());
      const maxScore = Number(req.body.maxScore ?? 10);
      if (!Number.isFinite(maxScore) || maxScore <= 0) {
        res.status(400).json({ error: 'maxScore must be a positive number.' });
        return;
      }

      const assignmentType = parseAssignmentType(req.body.assignmentType);
      const timeoutMs = Number(req.body.timeoutMs ?? 5000);
      const normalizeWhitespace =
        req.body.normalizeWhitespace === undefined
          ? true
          : req.body.normalizeWhitespace === true || req.body.normalizeWhitespace === 'true';

      const id = slugify(name);
      const now = new Date().toISOString();
      const assignmentDir = getAssignmentDir(id);
      createdAssignmentDir = assignmentDir;
      await fs.mkdir(assignmentDir, { recursive: true });

      const files = req.files as Record<string, Express.Multer.File[]> | undefined;
      const referenceCsv = files?.referenceCsv?.[0];
      const uploadedAnswerKeyFiles = files?.answerKeyFiles ?? [];
      const hasReferenceCsv = assignmentType === 'coding' && Boolean(referenceCsv);
      const authoritativeCsvName =
        assignmentType === 'written'
          ? ''
          : String(req.body.authoritativeCsvName || referenceCsv?.originalname || '').trim();

      if (referenceCsv && assignmentType === 'coding') {
        await fs.writeFile(getReferenceCsvPath(id), referenceCsv.buffer);
      }

      const pullResult = await pullCanvasAssignmentSubmissions({
        assignmentId: id,
        baseUrl: parsedUrl.baseUrl,
        courseId: parsedUrl.courseId,
        canvasAssignmentId: parsedUrl.canvasAssignmentId,
        apiToken: effectiveToken,
        assignmentType,
        dueDate,
      });

      const saveToken = req.body.saveToken !== false && req.body.saveToken !== 'false';
      if (providedToken && saveToken) {
        await writeCanvasCredentials(providedToken, parsedUrl.baseUrl);
      } else {
        await updateCanvasBaseUrl(parsedUrl.baseUrl);
      }

      const answerKeyFiles = await saveAnswerKeyFiles(id, uploadedAnswerKeyFiles);
      const answerKeyText =
        typeof req.body.answerKeyText === 'string' ? req.body.answerKeyText : '';
      let courseName =
        typeof req.body.courseName === 'string' ? req.body.courseName.trim() : '';
      if (!courseName) {
        const fetchedCourseName = await fetchCanvasCourseName({
          baseUrl: parsedUrl.baseUrl,
          courseId: parsedUrl.courseId,
          apiToken: effectiveToken,
        });
        if (fetchedCourseName) {
          courseName = fetchedCourseName;
        }
      }

      const effectiveStdinInput =
        assignmentType === 'written' ? '' : sanitizeStdinInput(String(req.body.stdinInput ?? ''));
      const stripInteractivePrompts =
        req.body.stripInteractivePrompts === undefined
          ? effectiveStdinInput.trim().length > 0
          : req.body.stripInteractivePrompts === true ||
            req.body.stripInteractivePrompts === 'true';

      const assignment: AssignmentConfig = {
        id,
        name,
        ...(courseName ? { courseName } : {}),
        assignmentType,
        dueDate,
        maxScore,
        expectedOutput: assignmentType === 'written' ? '' : String(req.body.expectedOutput ?? ''),
        authoritativeCsvName,
        hasReferenceCsv,
        cliArgs: assignmentType === 'written' ? [] : parseCliArgs(req.body.cliArgs),
        stdinInput: effectiveStdinInput,
        timeoutMs: Number.isFinite(timeoutMs) && timeoutMs >= 100 ? timeoutMs : 5000,
        normalizeWhitespace,
        stripInteractivePrompts,
        ...(answerKeyText.trim() ? { answerKeyText } : {}),
        ...(answerKeyFiles.length > 0 ? { answerKeyFiles } : {}),
        canvasAssignmentUrl: parsedUrl.normalizedUrl,
        canvasCourseId: parsedUrl.courseId,
        canvasAssignmentId: parsedUrl.canvasAssignmentId,
        canvasSyncedAt: new Date().toISOString(),
        createdAt: now,
        updatedAt: now,
      };

      if (assignmentType === 'coding') {
        const runnable = Object.values(pullResult.students).filter(
          (s) => s.status !== 'MISSING'
        );
        await compileAndEvaluateAll(id, runnable, assignment);
      }

      await writeAssignment(assignment);
      await writeGrades(id, pullResult.students);

      const index = await readWorkspaceIndex();
      index.assignmentIds = [id, ...index.assignmentIds.filter((existing) => existing !== id)];
      index.activeAssignmentId = id;
      await writeWorkspaceIndex(index);

      const pullWarning =
        pullResult.warnings.length > 0 ? pullResult.warnings.slice(0, 3).join(' | ') : undefined;
      const state = await buildAppState(id, undefined, pullWarning);
      res.json(state);
    } catch (err) {
      if (createdAssignmentDir) {
        await fs.rm(createdAssignmentDir, { recursive: true, force: true }).catch(() => {});
      }
      if (err instanceof CanvasSyncError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Failed to create assignment from Mango Canvas.' });
    }
  }
);

app.get('/api/students/:id/source', async (req: Request, res: Response) => {
  try {
    const assignmentId = await resolveTargetAssignmentId(req);
    if (!assignmentId) {
      res.status(404).json({ error: 'No active assignment.' });
      return;
    }

    const studentId = String(req.params.id);
    const relPath = typeof req.query.file === 'string' ? req.query.file : '';
    if (!relPath) {
      res.status(400).json({ error: 'Query parameter "file" is required.' });
      return;
    }

    const rawDir = getStudentRawDir(assignmentId, studentId);
    const fullPath = resolveSafeChildPath(rawDir, relPath);
    if (!fullPath) {
      res.status(400).json({ error: 'Invalid file path.' });
      return;
    }

    const content = await fs.readFile(fullPath, 'utf-8');
    res.json({ file: relPath, content });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      res.status(404).json({ error: 'Source file not found.' });
      return;
    }
    res.status(500).json({ error: (err as Error).message });
  }
});

app.patch('/api/students/:id/files/rename', async (req: Request, res: Response) => {
  try {
    const assignmentId = await resolveTargetAssignmentId(req);
    if (!assignmentId) {
      res.status(404).json({ error: 'No active assignment.' });
      return;
    }

    const studentId = String(req.params.id);
    const body = req.body as { oldFile?: unknown; newName?: unknown };
    if (typeof body.oldFile !== 'string' || !body.oldFile.trim()) {
      res.status(400).json({ error: '"oldFile" is required.' });
      return;
    }
    if (typeof body.newName !== 'string' || !body.newName.trim()) {
      res.status(400).json({ error: 'New filename cannot be empty.' });
      return;
    }

    const rawNewName = body.newName.trim();
    if (
      rawNewName.includes('\0') ||
      rawNewName.includes('..') ||
      rawNewName.includes('/') ||
      rawNewName.includes('\\')
    ) {
      res.status(400).json({
        error: 'Invalid filename: path separators and ".." are not allowed.',
      });
      return;
    }

    const finalBaseName = rawNewName.toLowerCase().endsWith('.java')
      ? rawNewName
      : `${rawNewName}.java`;
    const stem = finalBaseName.slice(0, -'.java'.length);
    if (
      !stem ||
      stem === '.' ||
      stem === '..' ||
      /[\x00-\x1f<>:"|?*]/.test(stem) ||
      /^[.\s]|[.\s]$/.test(stem)
    ) {
      res.status(400).json({
        error: 'Invalid .java filename. Avoid special characters or leading/trailing spaces/dots.',
      });
      return;
    }

    const oldRelPath = body.oldFile.replace(/\\/g, '/').replace(/^\/+/, '');
    const dirName = path.posix.dirname(oldRelPath);
    const newRelPath = dirName === '.' ? finalBaseName : `${dirName}/${finalBaseName}`;

    const rawDir = getStudentRawDir(assignmentId, studentId);
    const oldFullPath = resolveSafeChildPath(rawDir, oldRelPath);
    const newFullPath = resolveSafeChildPath(rawDir, newRelPath);
    if (!oldFullPath || !newFullPath) {
      res.status(400).json({ error: 'Invalid file path.' });
      return;
    }

    const assignment = await readAssignment(assignmentId);
    if (!assignment) {
      res.status(404).json({ error: 'Student or assignment not found.' });
      return;
    }

    type RenameOutcome =
      | { errorStatus: number; error: string }
      | { student: StudentSubmission; oldFile: string; newFile: string };

    const outcome = await mutateGrades<RenameOutcome>(assignmentId, async (grades) => {
      const student = grades[studentId];
      if (!student) {
        return {
          result: { errorStatus: 404, error: 'Student or assignment not found.' },
          save: false,
        };
      }

      const fileIndex = student.javaFiles.findIndex(
        (f) => f.replace(/\\/g, '/') === oldRelPath
      );
      if (fileIndex === -1) {
        return {
          result: { errorStatus: 404, error: 'Source file not found in student submission.' },
          save: false,
        };
      }

      try {
        await fs.access(oldFullPath);
      } catch {
        return {
          result: { errorStatus: 404, error: 'Source file not found on disk.' },
          save: false,
        };
      }

      if (oldRelPath !== newRelPath) {
        if (oldRelPath.toLowerCase() !== newRelPath.toLowerCase()) {
          try {
            await fs.access(newFullPath);
            return {
              result: {
                errorStatus: 409,
                error: `A file named "${finalBaseName}" already exists in this folder.`,
              },
              save: false,
            };
          } catch {
            // Safe to rename
          }
          await fs.rename(oldFullPath, newFullPath);
        } else {
          const tmpPath = path.join(
            path.dirname(oldFullPath),
            `__rename_tmp_${Date.now()}_${Math.random().toString(36).slice(2)}.java`
          );
          await fs.rename(oldFullPath, tmpPath);
          await fs.rename(tmpPath, newFullPath);
        }

        student.javaFiles = student.javaFiles.map((f, idx) =>
          idx === fileIndex ? newRelPath : f
        );
      }

      const sandboxDir = getStudentSandboxDir(assignmentId, studentId);
      await fs.rm(sandboxDir, { recursive: true, force: true });

      await compileAndEvaluateStudent(assignmentId, student, assignment);
      return { result: { student, oldFile: oldRelPath, newFile: newRelPath } };
    });

    if ('error' in outcome) {
      res.status(outcome.errorStatus).json({ error: outcome.error });
      return;
    }
    res.json(outcome);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.put('/api/students/:id/source', async (req: Request, res: Response) => {
  try {
    const assignmentId = await resolveTargetAssignmentId(req);
    if (!assignmentId) {
      res.status(404).json({ error: 'No active assignment.' });
      return;
    }

    const studentId = String(req.params.id);
    const { file, content } = req.body as { file?: string; content?: string };
    if (!file || typeof content !== 'string') {
      res.status(400).json({ error: '"file" and "content" are required.' });
      return;
    }

    const assignment = await readAssignment(assignmentId);
    if (!assignment) {
      res.status(404).json({ error: 'Student or assignment not found.' });
      return;
    }

    const rawDir = getStudentRawDir(assignmentId, studentId);
    const fullPath = resolveSafeChildPath(rawDir, file);
    if (!fullPath) {
      res.status(400).json({ error: 'Invalid file path.' });
      return;
    }

    const outcome = await mutateGrades<GradeRouteOutcome>(assignmentId, async (grades) => {
      const student = grades[studentId];
      if (!student) {
        return { result: { errorStatus: 404, error: 'Student or assignment not found.' }, save: false };
      }

      await fs.mkdir(path.dirname(fullPath), { recursive: true });
      await fs.writeFile(fullPath, content, 'utf-8');

      const assets = await classifyStudentAssets(rawDir);
      student.javaFiles = assets.javaFiles;
      student.csvFiles = assets.csvFiles;
      student.imageFiles = assets.imageFiles;

      await compileAndEvaluateStudent(assignmentId, student, assignment);
      return { result: { student } };
    });

    if ('error' in outcome) {
      res.status(outcome.errorStatus).json({ error: outcome.error });
      return;
    }
    res.json(outcome);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.post('/api/students/:id/rerun', async (req: Request, res: Response) => {
  try {
    const assignmentId = await resolveTargetAssignmentId(req);
    if (!assignmentId) {
      res.status(404).json({ error: 'No active assignment.' });
      return;
    }

    const studentId = String(req.params.id);
    const assignment = await readAssignment(assignmentId);
    if (!assignment) {
      res.status(404).json({ error: 'Student or assignment not found.' });
      return;
    }

    const body = req.body as {
      selectedMainClass?: string;
      customStdin?: string | null;
      customCliArgs?: string[] | string | null;
    };

    const outcome = await mutateGrades<GradeRouteOutcome>(assignmentId, async (grades) => {
      const student = grades[studentId];
      if (!student) {
        return { result: { errorStatus: 404, error: 'Student or assignment not found.' }, save: false };
      }

      if (typeof body.selectedMainClass === 'string' && body.selectedMainClass.trim()) {
        student.selectedMainClass = body.selectedMainClass.trim();
      }
      if ('customStdin' in body) {
        student.customStdin =
          typeof body.customStdin === 'string' && body.customStdin.length > 0
            ? sanitizeStdinInput(body.customStdin)
            : null;
      }
      if ('customCliArgs' in body) {
        if (body.customCliArgs === null) {
          student.customCliArgs = null;
        } else {
          const parsed = parseCliArgs(body.customCliArgs);
          student.customCliArgs = parsed.length > 0 ? parsed : null;
        }
      }

      await compileAndEvaluateStudent(assignmentId, student, assignment);
      return { result: { student } };
    });

    if ('error' in outcome) {
      res.status(outcome.errorStatus).json({ error: outcome.error });
      return;
    }
    res.json(outcome);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.post('/api/students/:id/mark-fixing', async (req: Request, res: Response) => {
  try {
    const assignmentId = await resolveTargetAssignmentId(req);
    if (!assignmentId) {
      res.status(404).json({ error: 'No active assignment.' });
      return;
    }

    const studentId = String(req.params.id);
    const { deadline, comment } = req.body as { deadline?: string; comment?: string };
    if (!deadline || Number.isNaN(Date.parse(deadline))) {
      res.status(400).json({ error: 'A valid ISO "deadline" timestamp is required.' });
      return;
    }

    const outcome = await mutateGrades<GradeRouteOutcome>(assignmentId, (grades) => {
      const student = grades[studentId];
      if (!student) {
        return { result: { errorStatus: 404, error: 'Student not found.' }, save: false };
      }

      student.status = 'FIXING';
      student.resubmissionDeadline = new Date(deadline).toISOString();
      student.score = null;
      if (typeof comment === 'string' && comment.trim()) {
        student.comment = comment.trim();
      }
      student.updatedAt = new Date().toISOString();
      return { result: { student } };
    });

    if ('error' in outcome) {
      res.status(outcome.errorStatus).json({ error: outcome.error });
      return;
    }
    res.json(outcome);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.post(
  '/api/students/:id/resubmit',
  upload.array('files', 20),
  async (req: Request, res: Response) => {
    try {
      const assignmentId = await resolveTargetAssignmentId(req);
      if (!assignmentId) {
        res.status(404).json({ error: 'No active assignment.' });
        return;
      }

      const studentId = String(req.params.id);
      const assignment = await readAssignment(assignmentId);
      if (!assignment) {
        res.status(404).json({ error: 'Student or assignment not found.' });
        return;
      }

      const uploaded = (req.files as Express.Multer.File[]) ?? [];
      if (uploaded.length === 0) {
        res.status(400).json({ error: 'At least one resubmission file (.java or .zip) is required.' });
        return;
      }

      const forceOverride =
        req.body.forceOverride === true || req.body.forceOverride === 'true';

      const outcome = await mutateGrades<
        GradeRouteOutcome<{ student: StudentSubmission; rejectedLate: boolean }>
      >(assignmentId, async (grades) => {
        const student = grades[studentId];
        if (!student) {
          return { result: { errorStatus: 404, error: 'Student or assignment not found.' }, save: false };
        }

        const deadlineMs = student.resubmissionDeadline
          ? Date.parse(student.resubmissionDeadline)
          : null;

        if (
          !forceOverride &&
          (student.status === 'ZERO_LATE' ||
            (deadlineMs !== null && !Number.isNaN(deadlineMs) && Date.now() > deadlineMs))
        ) {
          const note = '[Auto-0: Resubmission submitted after deadline]';
          student.status = 'ZERO_LATE';
          student.score = 0;
          if (!student.comment.includes(note)) {
            student.comment = student.comment.trim()
              ? `${student.comment.trim()}\n${note}`
              : note;
          }
          student.updatedAt = new Date().toISOString();
          return { result: { student, rejectedLate: true } };
        }

        const assets = await ingestStudentResubmission(
          assignmentId,
          studentId,
          uploaded.map((f) => ({ originalname: f.originalname, buffer: f.buffer }))
        );

        student.javaFiles = assets.javaFiles;
        student.csvFiles = assets.csvFiles;
        student.imageFiles = assets.imageFiles;
        student.pdfFiles = assets.pdfFiles;
        student.documentFiles = assets.documentFiles;
        student.submittedAt = new Date().toISOString();
        student.submittedAtSource = 'resubmit';
        student.resubmissionDeadline = null;
        student.selectedMainClass = null;

        if (assignment.assignmentType === 'written') {
          student.status = 'PENDING';
          student.score = null;
          student.updatedAt = new Date().toISOString();
        } else {
          await compileAndEvaluateStudent(assignmentId, student, assignment);
        }
        return { result: { student, rejectedLate: false } };
      });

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

app.patch('/api/students/:id/grade', async (req: Request, res: Response) => {
  try {
    const assignmentId = await resolveTargetAssignmentId(req);
    if (!assignmentId) {
      res.status(404).json({ error: 'No active assignment.' });
      return;
    }

    const studentId = String(req.params.id);
    const assignment = await readAssignment(assignmentId);
    if (!assignment) {
      res.status(404).json({ error: 'Student or assignment not found.' });
      return;
    }

    const body = req.body as {
      score?: number | null;
      status?: SubmissionStatus;
      comment?: string;
      canvasSubmitted?: boolean;
      latePenaltyTier?: LatePenaltyTier;
      rubricScores?: Record<string, number | null>;
      explanationStatus?: ExplanationStatus;
      excelChecked?: boolean;
    };

    const outcome = await mutateGrades<GradeRouteOutcome>(assignmentId, async (grades) => {
      const student = grades[studentId];
      if (!student) {
        return { result: { errorStatus: 404, error: 'Student or assignment not found.' }, save: false };
      }

      const prevStatus = student.status;

      if (body.score !== undefined) {
        if (body.score === null) {
          student.score = null;
        } else {
          const num = Number(body.score);
          if (!Number.isFinite(num) || num < 0 || num > assignment.maxScore) {
            return {
              result: {
                errorStatus: 400,
                error: `Score must be between 0 and ${assignment.maxScore} (or null).`,
              },
              save: false,
            };
          }
          student.score = num;
        }
      }

      if (body.status !== undefined) {
        if (!VALID_STATUSES.has(body.status)) {
          return {
            result: { errorStatus: 400, error: `Invalid status "${body.status}".` },
            save: false,
          };
        }
        student.status = body.status;
      }

      if (typeof body.comment === 'string') {
        student.comment = body.comment;
      }

      if (body.latePenaltyTier !== undefined) {
        if (!VALID_LATE_TIERS.has(body.latePenaltyTier)) {
          return {
            result: { errorStatus: 400, error: `Invalid latePenaltyTier "${body.latePenaltyTier}".` },
            save: false,
          };
        }
        const tierChanged = body.latePenaltyTier !== student.latePenaltyTier;
        student.latePenaltyTier = body.latePenaltyTier;
        student.latePenaltyManual = true;
        if (tierChanged) {
          student.comment = syncLateCommentNote(student.comment, student.latePenaltyTier);
          if (body.score === undefined && student.status === 'CORRECT') {
            student.score = applyLatePenalty(assignment.maxScore, student.latePenaltyTier);
          }
        }
      }

      if (typeof body.canvasSubmitted === 'boolean') {
        student.canvasSubmitted = body.canvasSubmitted;
        if (student.webEval) {
          student.webEval.canvasSubmitted = body.canvasSubmitted;
        }
      }

      if (student.webEval) {
        if (body.rubricScores && typeof body.rubricScores === 'object') {
          const nextScores: Record<string, number | null> = {
            ...student.webEval.rubricScores,
          };
          for (const [critId, val] of Object.entries(body.rubricScores)) {
            if (val === null || val === undefined) {
              nextScores[critId] = null;
            } else {
              const num = Number(val);
              if (Number.isFinite(num) && num >= 0) {
                nextScores[critId] = num;
              }
            }
          }
          student.webEval.rubricScores = nextScores;
          if (body.score === undefined) {
            const values = Object.values(nextScores).filter(
              (v): v is number => typeof v === 'number' && Number.isFinite(v)
            );
            student.score =
              values.length > 0
                ? Math.min(
                    assignment.maxScore,
                    Math.round(values.reduce((acc, v) => acc + v, 0) * 100) / 100
                  )
                : null;
          }
        }
        if (
          body.explanationStatus !== undefined &&
          VALID_EXPLANATION_STATUSES.has(body.explanationStatus)
        ) {
          student.webEval.explanationStatus = body.explanationStatus;
        }
        if (typeof body.excelChecked === 'boolean') {
          student.webEval.excelChecked = body.excelChecked;
        }

        const shouldAutoCleanup =
          assignment.webConfig?.autoCleanupNodeModules &&
          (body.canvasSubmitted === true || body.excelChecked === true) &&
          student.webEval.canvasSubmitted &&
          student.webEval.excelChecked;
        const shouldAutoCleanupOnCanvas =
          assignment.webConfig?.autoCleanupNodeModules &&
          body.canvasSubmitted === true &&
          student.webEval.nodeModulesInstalled;
        if (shouldAutoCleanup || shouldAutoCleanupOnCanvas) {
          const repoPath = getCourseStudentRepoDir(
            assignment.webConfig!.courseId,
            student.studentId
          );
          await cleanupStudentNodeModules(repoPath, student.webEval.selectedSubfolder);
          student.webEval.nodeModulesInstalled = false;
        }
      }

      if (student.status === 'PENDING') {
        if (prevStatus === 'REVIEWED' && body.status === 'PENDING') {
          student.score = null;
        } else if (student.score !== null) {
          student.status = 'REVIEWED';
        }
      }
      if (student.status === 'REVIEWED' && student.score === null) {
        student.status = 'PENDING';
      }

      student.updatedAt = new Date().toISOString();
      return { result: { student } };
    });

    if ('error' in outcome) {
      res.status(outcome.errorStatus).json({ error: outcome.error });
      return;
    }
    res.json(outcome);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// Serve static assignment answer key files (PDFs, images)
app.use('/files/:assignmentId/answer-key', async (req: Request, res: Response) => {
  const assignmentId = String(req.params.assignmentId);
  const relPath = decodeURIComponent(req.path.replace(/^\/+/, ''));
  const keyDir = getAnswerKeyDir(assignmentId);
  const fullPath = resolveSafeChildPath(keyDir, relPath);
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

// Serve static student artifacts (screenshots, etc.) scoped to assignmentId
app.use('/files/:assignmentId/students/:studentId', async (req: Request, res: Response) => {
  const assignmentId = String(req.params.assignmentId);
  const studentId = String(req.params.studentId);
  const relPath = decodeURIComponent(req.path.replace(/^\/+/, ''));
  const rawDir = getStudentRawDir(assignmentId, studentId);
  const fullPath = resolveSafeChildPath(rawDir, relPath);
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

// Alias using active assignmentId
app.use('/files/students/:studentId', async (req: Request, res: Response) => {
  const index = await readWorkspaceIndex();
  const assignmentId = index.activeAssignmentId;
  if (!assignmentId) {
    res.status(404).json({ error: 'No active assignment.' });
    return;
  }
  const studentId = String(req.params.studentId);
  const relPath = decodeURIComponent(req.path.replace(/^\/+/, ''));
  const rawDir = getStudentRawDir(assignmentId, studentId);
  const fullPath = resolveSafeChildPath(rawDir, relPath);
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

app.use(createWebRouter(buildAppState));

async function start() {
  registerPreviewShutdownHooks();
  await ensureWorkspaceRoot();
  const summaries = await listAssignmentSummaries();
  console.log(
    `[TA-GHS] Workspace ready (${summaries.length} assignment${summaries.length === 1 ? '' : 's'} loaded).`
  );
  app.listen(PORT, () => {
    console.log(`[TA-GHS] Server listening on http://localhost:${PORT}`);
  });
}

const isMainModule =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  start().catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}
