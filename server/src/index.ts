import cors from 'cors';
import express, { type Request, type Response } from 'express';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import multer from 'multer';
import { applyLatePenalty, syncLateCommentNote } from './evaluator.js';
import {
  classifyStudentAssets,
  ingestCanvasSubmissionFiles,
  ingestCanvasSubmissionZip,
  ingestStudentResubmission,
} from './ingestor.js';
import { compileAndEvaluateAll, compileAndEvaluateStudent } from './runner.js';
import {
  deleteAssignmentData,
  ensureWorkspaceRoot,
  getAssignmentDir,
  getReferenceCsvPath,
  getStudentRawDir,
  listAssignmentSummaries,
  loadAndEnforceGrades,
  mutateGrades,
  readAssignment,
  readWorkspaceIndex,
  sortStudents,
  writeAssignment,
  writeGrades,
  writeWorkspaceIndex,
} from './store.js';
import type {
  AppStatePayload,
  AssignmentConfig,
  LatePenaltyTier,
  StudentSubmission,
  SubmissionStatus,
} from './types.js';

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
]);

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

async function buildAppState(
  assignmentId: string | null,
  unparsedFiles?: string[]
): Promise<AppStatePayload> {
  const index = await readWorkspaceIndex();
  const targetId =
    assignmentId && index.assignmentIds.includes(assignmentId)
      ? assignmentId
      : index.activeAssignmentId && index.assignmentIds.includes(index.activeAssignmentId)
      ? index.activeAssignmentId
      : index.assignmentIds[0] ?? null;

  const assignments = await listAssignmentSummaries();

  if (!targetId) {
    return {
      assignments,
      activeAssignmentId: null,
      assignment: null,
      students: [],
      unparsedFiles,
    };
  }

  const assignment = await readAssignment(targetId);
  const grades = await loadAndEnforceGrades(targetId);
  return {
    assignments,
    activeAssignmentId: targetId,
    assignment,
    students: sortStudents(grades),
    unparsedFiles,
  };
}

app.get('/api/health', (_req: Request, res: Response) => {
  res.json({ ok: true });
});

app.get('/api/state', async (req: Request, res: Response) => {
  try {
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
      assignment.stdinInput = body.stdinInput;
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

    assignment.updatedAt = new Date().toISOString();
    await writeAssignment(assignment);

    const grades = await loadAndEnforceGrades(id);
    if (body.rerunAll === true) {
      const runnable = Object.values(grades).filter(
        (s) => s.status !== 'FIXING' && s.status !== 'ZERO_LATE'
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

app.post('/api/assignments/:id/rerun-all', async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const assignment = await readAssignment(id);
    if (!assignment) {
      res.status(404).json({ error: 'Assignment not found.' });
      return;
    }
    const grades = await loadAndEnforceGrades(id);
    const runnable = Object.values(grades).filter(
      (s) => s.status !== 'FIXING' && s.status !== 'ZERO_LATE'
    );
    await compileAndEvaluateAll(id, runnable, assignment);
    await writeGrades(id, grades);

    const state = await buildAppState(id);
    res.json(state);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.post(
  '/api/setup',
  upload.fields([
    { name: 'submissionZip', maxCount: 1 },
    { name: 'submissionFiles', maxCount: 5000 },
    { name: 'referenceCsv', maxCount: 1 },
  ]),
  async (req: Request, res: Response) => {
    try {
      const files = req.files as Record<string, Express.Multer.File[]> | undefined;
      const submissionZip = files?.submissionZip?.[0];
      const submissionFiles = files?.submissionFiles ?? [];
      const referenceCsv = files?.referenceCsv?.[0];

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

      const assignment: AssignmentConfig = {
        id,
        name,
        dueDate,
        maxScore,
        expectedOutput: String(req.body.expectedOutput ?? ''),
        authoritativeCsvName,
        hasReferenceCsv,
        cliArgs: parseCliArgs(req.body.cliArgs),
        stdinInput: String(req.body.stdinInput ?? ''),
        timeoutMs: Number.isFinite(timeoutMs) && timeoutMs >= 100 ? timeoutMs : 5000,
        normalizeWhitespace,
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

      await compileAndEvaluateAll(id, Object.values(students), assignment);

      await writeAssignment(assignment);
      await writeGrades(id, students);

      const index = await readWorkspaceIndex();
      index.assignmentIds = [id, ...index.assignmentIds.filter((existing) => existing !== id)];
      index.activeAssignmentId = id;
      await writeWorkspaceIndex(index);

      const state = await buildAppState(id, unparsedFiles);
      res.json(state);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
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
            ? body.customStdin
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
        student.resubmissionDeadline = null;
        student.selectedMainClass = null;

        await compileAndEvaluateStudent(assignmentId, student, assignment);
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
    };

    const outcome = await mutateGrades<GradeRouteOutcome>(assignmentId, (grades) => {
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

async function start() {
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
