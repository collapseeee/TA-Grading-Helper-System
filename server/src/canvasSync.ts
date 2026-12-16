import {
  applyLatePenalty,
  resolveLatePenaltyTier,
  syncLateCommentNote,
} from './evaluator.js';
import type {
  AssignmentConfig,
  CanvasSyncSummary,
  GradesDatabase,
  StudentSubmission,
} from './types.js';

export interface ParsedCanvasAssignmentUrl {
  baseUrl: string;
  courseId: string;
  canvasAssignmentId: string;
  normalizedUrl: string;
}

export interface CanvasRemoteUser {
  id: number | string;
  name?: string | null;
  sortable_name?: string | null;
  short_name?: string | null;
  sis_user_id?: string | null;
  login_id?: string | null;
  integration_id?: string | null;
}

export interface CanvasRemoteSubmission {
  id?: number | string;
  user_id: number | string;
  submitted_at?: string | null;
  late?: boolean;
  seconds_late?: number | null;
  workflow_state?: string;
  user?: CanvasRemoteUser | null;
}

export class CanvasSyncError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'CanvasSyncError';
    this.statusCode = statusCode;
  }
}

export function parseCanvasAssignmentUrl(rawUrl: string): ParsedCanvasAssignmentUrl {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new CanvasSyncError('Mango Canvas assignment URL is required.', 400);
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new CanvasSyncError(
      'Invalid Mango Canvas URL. Paste a URL like https://canvas.example.edu/courses/123/assignments/456.',
      400
    );
  }

  if (parsed.username || parsed.password) {
    throw new CanvasSyncError('Canvas URL must not contain embedded credentials.', 400);
  }

  const isLocalhost =
    parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocalhost)) {
    throw new CanvasSyncError(
      'Canvas URL must use HTTPS (HTTP is only permitted for localhost testing).',
      400
    );
  }

  const assignMatch = parsed.pathname.match(/\/courses\/(\d+)\/assignments\/(\d+)(?:\/|$)/);
  if (assignMatch) {
    const courseId = assignMatch[1];
    const canvasAssignmentId = assignMatch[2];
    return {
      baseUrl: parsed.origin,
      courseId,
      canvasAssignmentId,
      normalizedUrl: `${parsed.origin}/courses/${courseId}/assignments/${canvasAssignmentId}`,
    };
  }

  const speedGraderMatch = parsed.pathname.match(/\/courses\/(\d+)\/gradebook\/speed_grader\/?$/);
  const speedGraderAssignmentId = parsed.searchParams.get('assignment_id')?.trim();
  if (speedGraderMatch && speedGraderAssignmentId && /^\d+$/.test(speedGraderAssignmentId)) {
    const courseId = speedGraderMatch[1];
    return {
      baseUrl: parsed.origin,
      courseId,
      canvasAssignmentId: speedGraderAssignmentId,
      normalizedUrl: `${parsed.origin}/courses/${courseId}/assignments/${speedGraderAssignmentId}`,
    };
  }

  throw new CanvasSyncError(
    'Could not find course ID and assignment ID in URL. Expected /courses/<id>/assignments/<id> or SpeedGrader URL.',
    400
  );
}

export function parseNextLinkHeader(
  linkHeader: string | null,
  expectedOrigin: string
): string | null {
  if (!linkHeader) return null;

  const parts = linkHeader.split(',');
  for (const part of parts) {
    const match = part.match(/<([^>]+)>\s*;\s*([^]*)$/);
    if (!match) continue;
    const href = match[1].trim();
    const params = match[2];
    const relMatch = params.match(/\brel\s*=\s*"([^"]+)"|\brel\s*=\s*([^\s;]+)/i);
    const relValue = (relMatch?.[1] ?? relMatch?.[2] ?? '').toLowerCase();
    const relTokens = relValue.split(/\s+/).filter(Boolean);
    if (!relTokens.includes('next')) continue;

    let resolved: URL;
    try {
      resolved = new URL(href, expectedOrigin);
    } catch {
      throw new CanvasSyncError('Canvas pagination returned an invalid URL.', 502);
    }

    if (resolved.origin !== expectedOrigin) {
      throw new CanvasSyncError(
        'Refused cross-origin pagination URL returned by Canvas.',
        502
      );
    }
    return resolved.toString();
  }

  return null;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

async function fetchSameOriginJson(
  url: string,
  expectedOrigin: string,
  token: string,
  fetchImpl: typeof fetch
): Promise<{ data: unknown; linkHeader: string | null }> {
  let currentUrl = url;

  for (let hop = 0; hop <= 3; hop++) {
    const parsed = new URL(currentUrl);
    if (parsed.origin !== expectedOrigin) {
      throw new CanvasSyncError('Refused cross-origin request while contacting Canvas.', 502);
    }

    let res: globalThis.Response;
    try {
      res = await fetchImpl(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Network error';
      throw new CanvasSyncError(`Failed to reach Mango Canvas: ${msg}`, 502);
    }

    if (REDIRECT_STATUSES.has(res.status)) {
      const location = res.headers.get('location');
      if (!location) {
        throw new CanvasSyncError(`Canvas returned redirect (${res.status}) without Location.`, 502);
      }
      if (hop === 3) {
        throw new CanvasSyncError('Too many redirects while contacting Mango Canvas.', 502);
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, expectedOrigin);
      } catch {
        throw new CanvasSyncError('Canvas returned an invalid redirect URL.', 502);
      }
      if (nextUrl.origin !== expectedOrigin) {
        throw new CanvasSyncError(
          'Refused cross-origin redirect from Mango Canvas to protect your access token.',
          502
        );
      }
      currentUrl = nextUrl.toString();
      continue;
    }

    if (res.status === 401) {
      throw new CanvasSyncError(
        'Canvas rejected the access token (401 Unauthorized). Check or regenerate your token.',
        401
      );
    }
    if (res.status === 403) {
      throw new CanvasSyncError(
        'Access denied by Canvas (403 Forbidden). Make sure your account has TA/Instructor access to this course.',
        403
      );
    }
    if (res.status === 404) {
      throw new CanvasSyncError(
        'Course or assignment not found on Canvas (404). Check the assignment URL.',
        404
      );
    }
    if (!res.ok) {
      throw new CanvasSyncError(
        `Canvas API returned HTTP ${res.status} (${res.statusText || 'Error'}).`,
        502
      );
    }

    let data: unknown;
    try {
      data = await res.json();
    } catch {
      throw new CanvasSyncError('Canvas API returned malformed JSON.', 502);
    }

    return {
      data,
      linkHeader: res.headers.get('link'),
    };
  }

  throw new CanvasSyncError('Too many redirects while contacting Mango Canvas.', 502);
}

export async function fetchCanvasSubmissions(params: {
  baseUrl: string;
  courseId: string;
  canvasAssignmentId: string;
  apiToken: string;
  fetchImpl?: typeof fetch;
}): Promise<CanvasRemoteSubmission[]> {
  const token = params.apiToken.trim();
  if (!token) {
    throw new CanvasSyncError('Canvas personal access token is required.', 400);
  }

  const fetchFn = params.fetchImpl ?? fetch;
  const expectedOrigin = new URL(params.baseUrl).origin;
  const results: CanvasRemoteSubmission[] = [];

  let nextUrl: string | null =
    `${expectedOrigin}/api/v1/courses/${encodeURIComponent(params.courseId)}` +
    `/assignments/${encodeURIComponent(params.canvasAssignmentId)}` +
    `/submissions?include[]=user&per_page=100`;

  const maxPages = 20;
  for (let page = 0; page < maxPages && nextUrl; page++) {
    const { data, linkHeader } = await fetchSameOriginJson(
      nextUrl,
      expectedOrigin,
      token,
      fetchFn
    );

    if (!Array.isArray(data)) {
      throw new CanvasSyncError('Unexpected response shape from Canvas submissions API.', 502);
    }

    for (const item of data) {
      if (item && typeof item === 'object' && 'user_id' in item) {
        results.push(item as CanvasRemoteSubmission);
      }
    }

    nextUrl = parseNextLinkHeader(linkHeader, expectedOrigin);
  }

  return results;
}

function normalizeNameKey(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9\u0e00-\u0e7f]+/g, '');
}

function extractCandidateStudentIds(user?: CanvasRemoteUser | null): string[] {
  if (!user) return [];
  const rawFields = [
    user.sis_user_id,
    user.login_id,
    user.integration_id,
    user.name,
    user.sortable_name,
    user.short_name,
  ];
  const ids = new Set<string>();

  for (const field of rawFields) {
    if (!field || typeof field !== 'string') continue;
    const trimmed = field.trim();
    if (!trimmed) continue;

    if (field === user.sis_user_id || field === user.login_id || field === user.integration_id) {
      ids.add(trimmed);
      const localPart = trimmed.split('@')[0];
      if (localPart) ids.add(localPart);
    }

    const leading9 = trimmed.match(/^(\d{9})\b/);
    if (leading9) {
      ids.add(leading9[1]);
    }

    for (const match of trimmed.matchAll(/\b(\d{9})\b/g)) {
      ids.add(match[1]);
    }
  }

  return Array.from(ids);
}

function formatRemoteStudentName(remote: CanvasRemoteSubmission, studentId: string): string | null {
  const rawName = remote.user?.name?.trim() || remote.user?.short_name?.trim();
  if (!rawName) return null;
  const escapedId = studentId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const stripped = rawName.replace(new RegExp(`^${escapedId}[\\s_:-]*`), '').trim();
  return stripped || rawName;
}

export function matchAndApplyCanvasSubmissions(
  remoteSubmissions: CanvasRemoteSubmission[],
  grades: GradesDatabase,
  assignment: AssignmentConfig
): CanvasSyncSummary {
  const syncedAt = new Date().toISOString();

  const byStudentId = new Map<string, CanvasRemoteSubmission>();
  const byCanvasUserId = new Map<string, CanvasRemoteSubmission>();
  const nameCandidates = new Map<string, CanvasRemoteSubmission[]>();

  for (const sub of remoteSubmissions) {
    byCanvasUserId.set(String(sub.user_id), sub);

    for (const candidateId of extractCandidateStudentIds(sub.user)) {
      if (!byStudentId.has(candidateId)) {
        byStudentId.set(candidateId, sub);
      }
    }

    const nameValues = [sub.user?.name, sub.user?.sortable_name, sub.user?.short_name];
    for (const nv of nameValues) {
      if (!nv || typeof nv !== 'string') continue;
      const key = normalizeNameKey(nv);
      if (!key) continue;
      const list = nameCandidates.get(key) ?? [];
      if (!list.includes(sub)) {
        list.push(sub);
        nameCandidates.set(key, list);
      }
    }
  }

  const byUniqueNormalizedName = new Map<string, CanvasRemoteSubmission>();
  for (const [key, list] of nameCandidates.entries()) {
    if (list.length === 1) {
      byUniqueNormalizedName.set(key, list[0]);
    }
  }

  let matchedCount = 0;
  let updatedCount = 0;
  const unmatchedStudentIds: string[] = [];

  for (const student of Object.values(grades)) {
    let remote = byStudentId.get(student.studentId);

    if (!remote && student.canvasUserId) {
      remote = byCanvasUserId.get(String(student.canvasUserId));
    }

    if (!remote && student.studentName && student.studentName !== '-') {
      const normalized = normalizeNameKey(student.studentName);
      if (normalized) {
        remote = byUniqueNormalizedName.get(normalized);
      }
    }

    if (!remote) {
      unmatchedStudentIds.push(student.studentId);
      continue;
    }

    matchedCount++;

    student.canvasUserId = String(remote.user_id);

    if (remote.submitted_at) {
      const parsedTs = Date.parse(remote.submitted_at);
      student.submittedAt = Number.isNaN(parsedTs) ? null : new Date(parsedTs).toISOString();
    } else {
      student.submittedAt = null;
    }
    student.submittedAtSource = 'canvas_api';
    student.isCanvasLate = Boolean(remote.late);
    student.secondsLate =
      typeof remote.seconds_late === 'number' && Number.isFinite(remote.seconds_late)
        ? remote.seconds_late
        : null;

    if (student.studentName === '-') {
      const cleanName = formatRemoteStudentName(remote, student.studentId);
      if (cleanName) {
        student.studentName = cleanName;
      }
    }

    if (!student.latePenaltyManual) {
      student.latePenaltyTier = resolveLatePenaltyTier(student, assignment.dueDate);
      if (student.status === 'CORRECT') {
        student.score = applyLatePenalty(assignment.maxScore, student.latePenaltyTier);
        student.comment = syncLateCommentNote(student.comment, student.latePenaltyTier);
      }
    }

    student.updatedAt = syncedAt;
    updatedCount++;
  }

  unmatchedStudentIds.sort((a, b) => a.localeCompare(b));

  return {
    totalRemoteSubmissions: remoteSubmissions.length,
    matchedCount,
    updatedCount,
    unmatchedStudentIds,
    syncedAt,
  };
}
