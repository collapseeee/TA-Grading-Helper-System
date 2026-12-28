import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  AssignmentConfig,
  AssignmentSummary,
  CanvasTokenStatus,
  CourseRosterSummary,
  CourseStudentRepo,
  GradesDatabase,
  StudentSubmission,
  WorkspaceIndex,
} from './types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const REPO_ROOT = path.resolve(__dirname, '..', '..');

export function getWorkspaceRoot(): string {
  return process.env.TAGHS_WORKSPACE_DIR
    ? path.resolve(process.env.TAGHS_WORKSPACE_DIR)
    : path.join(REPO_ROOT, 'workspace');
}

export function getAssignmentsRoot(): string {
  return path.join(getWorkspaceRoot(), 'assignments');
}

export function getWorkspaceIndexPath(): string {
  return path.join(getWorkspaceRoot(), 'index.json');
}

export function getCanvasCredentialsPath(): string {
  return path.join(getWorkspaceRoot(), 'canvas-credentials.json');
}

interface StoredCanvasCredentials {
  apiToken: string;
  canvasBaseUrl?: string;
  updatedAt: string;
}

function maskToken(token: string): string {
  if (token.length <= 6) return '••••';
  return `••••${token.slice(-4)}`;
}

export async function readCanvasCredentials(): Promise<StoredCanvasCredentials | null> {
  const raw = await readJsonFile<StoredCanvasCredentials>(getCanvasCredentialsPath());
  if (!raw || typeof raw.apiToken !== 'string' || !raw.apiToken.trim()) {
    return null;
  }
  return {
    apiToken: raw.apiToken.trim(),
    canvasBaseUrl:
      typeof raw.canvasBaseUrl === 'string' && raw.canvasBaseUrl.trim()
        ? raw.canvasBaseUrl.trim()
        : undefined,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
  };
}

async function inferCanvasBaseUrlFromAssignments(): Promise<string | null> {
  const index = await readWorkspaceIndex();
  for (const id of index.assignmentIds) {
    const config = await readAssignment(id);
    if (!config?.canvasAssignmentUrl) continue;
    try {
      const parsed = new URL(config.canvasAssignmentUrl);
      if (parsed.origin && parsed.origin !== 'null') {
        return parsed.origin;
      }
    } catch {
      // Ignore malformed URLs
    }
  }
  return null;
}

export async function getCanvasTokenStatus(): Promise<CanvasTokenStatus> {
  const creds = await readCanvasCredentials();
  const inferredBaseUrl =
    creds?.canvasBaseUrl ?? (await inferCanvasBaseUrlFromAssignments());
  if (!creds) {
    return {
      hasSavedToken: false,
      tokenHint: null,
      canvasBaseUrl: inferredBaseUrl ?? null,
      updatedAt: null,
    };
  }
  return {
    hasSavedToken: true,
    tokenHint: maskToken(creds.apiToken),
    canvasBaseUrl: inferredBaseUrl ?? null,
    updatedAt: creds.updatedAt || null,
  };
}

export async function writeCanvasCredentials(
  apiToken: string,
  canvasBaseUrl?: string
): Promise<CanvasTokenStatus> {
  const trimmed = apiToken.trim();
  if (!trimmed) {
    throw new Error('Canvas personal access token cannot be empty.');
  }
  const filePath = getCanvasCredentialsPath();

  await withFileLock(filePath, async () => {
    const existing = await readJsonFile<StoredCanvasCredentials>(filePath);
    const resolvedBaseUrl =
      typeof canvasBaseUrl === 'string'
        ? canvasBaseUrl.trim() || undefined
        : existing?.canvasBaseUrl?.trim() || undefined;

    const payload: StoredCanvasCredentials = {
      apiToken: trimmed,
      ...(resolvedBaseUrl ? { canvasBaseUrl: resolvedBaseUrl } : {}),
      updatedAt: new Date().toISOString(),
    };
    await writeJsonAtomic(filePath, payload);
    try {
      await fs.chmod(filePath, 0o600);
    } catch {
      // Ignore chmod restrictions on Windows / unsupported filesystems
    }
  });

  return getCanvasTokenStatus();
}

export async function updateCanvasBaseUrl(canvasBaseUrl: string): Promise<void> {
  const normalized = canvasBaseUrl.trim();
  if (!normalized) return;
  const filePath = getCanvasCredentialsPath();
  await withFileLock(filePath, async () => {
    const existing = await readJsonFile<StoredCanvasCredentials>(filePath);
    if (!existing || typeof existing.apiToken !== 'string' || !existing.apiToken.trim()) {
      return;
    }
    if (existing.canvasBaseUrl === normalized) return;
    const payload: StoredCanvasCredentials = {
      apiToken: existing.apiToken.trim(),
      canvasBaseUrl: normalized,
      updatedAt: existing.updatedAt || new Date().toISOString(),
    };
    await writeJsonAtomic(filePath, payload);
    try {
      await fs.chmod(filePath, 0o600);
    } catch {
      // Ignore chmod restrictions on Windows / unsupported filesystems
    }
  });
}

export async function deleteCanvasCredentials(): Promise<CanvasTokenStatus> {
  const filePath = getCanvasCredentialsPath();
  await withFileLock(filePath, async () => {
    await fs.rm(filePath, { force: true });
  });
  return { hasSavedToken: false, tokenHint: null, canvasBaseUrl: null, updatedAt: null };
}

const writeLocks = new Map<string, Promise<void>>();

/**
 * Serializes read-modify-write / atomic file operations per target path so
 * concurrent requests never overwrite or corrupt JSON state.
 */
export async function withFileLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = writeLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  writeLocks.set(key, prev.then(() => current));

  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (writeLocks.get(key) === current) {
      writeLocks.delete(key);
    }
  }
}

export async function ensureWorkspaceRoot(): Promise<void> {
  await fs.mkdir(getAssignmentsRoot(), { recursive: true });
}

export function getAssignmentDir(assignmentId: string): string {
  return path.join(getAssignmentsRoot(), assignmentId);
}

export function sanitizeCourseId(courseId: string): string {
  const cleaned = courseId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'default-course';
}

export function getCoursesRoot(): string {
  return path.join(getWorkspaceRoot(), 'courses');
}

export function getCourseDir(courseId: string): string {
  return path.join(getCoursesRoot(), sanitizeCourseId(courseId));
}

export function getCourseReposJsonPath(courseId: string): string {
  return path.join(getCourseDir(courseId), 'repos.json');
}

export function getCourseReposRoot(courseId: string): string {
  return path.join(getCourseDir(courseId), 'repos');
}

export function getCourseStudentRepoDir(courseId: string, studentId: string): string {
  const safeStudentId = studentId.replace(/[^a-zA-Z0-9._-]/g, '_');
  return path.join(getCourseReposRoot(courseId), safeStudentId);
}

export async function readCourseRepos(
  courseId: string
): Promise<Record<string, CourseStudentRepo>> {
  const data = await readJsonFile<Record<string, CourseStudentRepo>>(
    getCourseReposJsonPath(courseId)
  );
  return data ?? {};
}

export async function writeCourseRepos(
  courseId: string,
  repos: Record<string, CourseStudentRepo>
): Promise<void> {
  const filePath = getCourseReposJsonPath(courseId);
  await withFileLock(filePath, () => writeJsonAtomic(filePath, repos));
}

export async function listCourseRosters(): Promise<CourseRosterSummary[]> {
  const coursesRoot = getCoursesRoot();
  let entries: Array<{ name: string; isDirectory(): boolean }> = [];
  try {
    entries = await fs.readdir(coursesRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  const summaries: CourseRosterSummary[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const repos = await readCourseRepos(entry.name);
    const list = Object.values(repos);
    let latestMs = 0;
    for (const r of list) {
      const ts = r.lastPulledAt ? Date.parse(r.lastPulledAt) : 0;
      if (Number.isFinite(ts) && ts > latestMs) latestMs = ts;
    }
    summaries.push({
      courseId: entry.name,
      repoCount: list.length,
      updatedAt: latestMs > 0 ? new Date(latestMs).toISOString() : null,
    });
  }
  summaries.sort((a, b) => a.courseId.localeCompare(b.courseId));
  return summaries;
}

export function getAnswerKeyDir(assignmentId: string): string {
  return path.join(getAssignmentDir(assignmentId), 'answer-key');
}

export function getAssignmentJsonPath(assignmentId: string): string {
  return path.join(getAssignmentDir(assignmentId), 'assignment.json');
}

export function getGradesJsonPath(assignmentId: string): string {
  return path.join(getAssignmentDir(assignmentId), 'grades.json');
}

export function getReferenceCsvPath(assignmentId: string): string {
  return path.join(getAssignmentDir(assignmentId), 'reference.csv');
}

export function getStudentsRoot(assignmentId: string): string {
  return path.join(getAssignmentDir(assignmentId), 'students');
}

export function getStudentRawDir(assignmentId: string, studentId: string): string {
  return path.join(getStudentsRoot(assignmentId), studentId, 'raw');
}

export function getStudentSandboxDir(assignmentId: string, studentId: string): string {
  return path.join(getStudentsRoot(assignmentId), studentId, 'sandbox');
}

export function getStudentProvenancePath(assignmentId: string, studentId: string): string {
  return path.join(getStudentsRoot(assignmentId), studentId, 'provenance.json');
}

export async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random()
    .toString(36)
    .slice(2, 7)}.tmp`;
  const payload = JSON.stringify(data, null, 2);
  await fs.writeFile(tmpPath, payload, 'utf-8');
  await fs.rename(tmpPath, filePath);
}

export async function readJsonFile<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await fs.readFile(filePath, 'utf-8');
    return JSON.parse(raw) as T;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    throw err;
  }
}

export async function readWorkspaceIndex(): Promise<WorkspaceIndex> {
  await ensureWorkspaceRoot();
  const idx = await readJsonFile<WorkspaceIndex>(getWorkspaceIndexPath());
  if (idx) return idx;
  return { activeAssignmentId: null, assignmentIds: [] };
}

export async function writeWorkspaceIndex(index: WorkspaceIndex): Promise<void> {
  const indexPath = getWorkspaceIndexPath();
  await withFileLock(indexPath, () => writeJsonAtomic(indexPath, index));
}

export async function readAssignment(assignmentId: string): Promise<AssignmentConfig | null> {
  return readJsonFile<AssignmentConfig>(getAssignmentJsonPath(assignmentId));
}

export async function writeAssignment(config: AssignmentConfig): Promise<void> {
  const filePath = getAssignmentJsonPath(config.id);
  await withFileLock(filePath, () => writeJsonAtomic(filePath, config));
}

export async function readGrades(assignmentId: string): Promise<GradesDatabase> {
  const data = await readJsonFile<GradesDatabase>(getGradesJsonPath(assignmentId));
  return data ?? {};
}

export async function writeGrades(assignmentId: string, grades: GradesDatabase): Promise<void> {
  const filePath = getGradesJsonPath(assignmentId);
  await withFileLock(filePath, () => writeJsonAtomic(filePath, grades));
}

/**
 * Transitions any FIXING student whose resubmissionDeadline has passed to ZERO_LATE.
 * Returns true if any record was modified.
 */
export function enforceFixingDeadlines(grades: GradesDatabase): boolean {
  const now = Date.now();
  let modified = false;

  for (const student of Object.values(grades)) {
    if (student.status !== 'FIXING' || !student.resubmissionDeadline) continue;
    const deadlineMs = Date.parse(student.resubmissionDeadline);
    if (Number.isNaN(deadlineMs)) continue;

    if (now > deadlineMs) {
      const note = '[Auto-0: Resubmission deadline expired]';
      student.status = 'ZERO_LATE';
      student.score = 0;
      if (!student.comment.includes(note)) {
        student.comment = student.comment.trim()
          ? `${student.comment.trim()}\n${note}`
          : note;
      }
      student.updatedAt = new Date().toISOString();
      modified = true;
    }
  }

  return modified;
}

export function migrateReviewedStatus(grades: GradesDatabase): boolean {
  let modified = false;
  const now = new Date().toISOString();

  for (const student of Object.values(grades)) {
    if (!student.latePenaltyTier) {
      student.latePenaltyTier = student.isCanvasLate ? 'WEEK_1' : 'NONE';
      modified = true;
    }
    if (student.status === 'PENDING' && student.score !== null) {
      student.status = 'REVIEWED';
      student.updatedAt = now;
      modified = true;
    }
  }

  return modified;
}

export async function loadAndEnforceGrades(assignmentId: string): Promise<GradesDatabase> {
  const filePath = getGradesJsonPath(assignmentId);
  return withFileLock(filePath, async () => {
    const grades = await readGrades(assignmentId);
    const expired = enforceFixingDeadlines(grades);
    const migrated = migrateReviewedStatus(grades);
    if (expired || migrated) {
      await writeJsonAtomic(filePath, grades);
    }
    return grades;
  });
}

/**
 * Atomically reads, enforces/migrates, mutates, and persists grades.json for an
 * assignment under a single per-file lock so concurrent updates to different
 * students never clobber one another.
 */
export async function mutateGrades<T>(
  assignmentId: string,
  mutator: (
    grades: GradesDatabase
  ) => Promise<{ result: T; save?: boolean }> | { result: T; save?: boolean }
): Promise<T> {
  const filePath = getGradesJsonPath(assignmentId);
  return withFileLock(filePath, async () => {
    const grades = await readGrades(assignmentId);
    const expired = enforceFixingDeadlines(grades);
    const migrated = migrateReviewedStatus(grades);
    const { result, save = true } = await mutator(grades);
    if (save || expired || migrated) {
      await writeJsonAtomic(filePath, grades);
    }
    return result;
  });
}

export async function listAssignmentSummaries(): Promise<AssignmentSummary[]> {
  const index = await readWorkspaceIndex();
  const summaries: AssignmentSummary[] = [];

  for (const id of index.assignmentIds) {
    const config = await readAssignment(id);
    if (!config) continue;
    const grades = await loadAndEnforceGrades(id);
    const students = Object.values(grades);

    let lastEditedMs = Date.parse(config.updatedAt) || Date.parse(config.createdAt) || 0;
    for (const s of students) {
      const ts = Date.parse(s.updatedAt) || 0;
      if (ts > lastEditedMs) lastEditedMs = ts;
    }

    summaries.push({
      id: config.id,
      name: config.name,
      ...(config.courseName ? { courseName: config.courseName } : {}),
      ...(config.note ? { note: config.note } : {}),
      ...(config.runnerType ? { runnerType: config.runnerType } : {}),
      dueDate: config.dueDate,
      maxScore: config.maxScore,
      createdAt: config.createdAt,
      updatedAt: lastEditedMs > 0 ? new Date(lastEditedMs).toISOString() : config.updatedAt,
      studentCount: students.length,
      checkedCount: students.filter((s) => s.canvasSubmitted).length,
    });
  }

  summaries.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  return summaries;
}

export function sortStudents(grades: GradesDatabase): StudentSubmission[] {
  return Object.values(grades).sort((a, b) =>
    a.studentId.localeCompare(b.studentId, undefined, { numeric: true, sensitivity: 'base' })
  );
}

export async function deleteAssignmentData(assignmentId: string): Promise<void> {
  const dir = getAssignmentDir(assignmentId);
  await fs.rm(dir, { recursive: true, force: true });

  const index = await readWorkspaceIndex();
  index.assignmentIds = index.assignmentIds.filter((id) => id !== assignmentId);
  if (index.activeAssignmentId === assignmentId) {
    index.activeAssignmentId = index.assignmentIds[0] ?? null;
  }
  await writeWorkspaceIndex(index);
}
