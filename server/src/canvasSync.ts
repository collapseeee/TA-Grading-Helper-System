import crypto from 'node:crypto';
import net from 'node:net';
import {
  applyLatePenalty,
  resolveLatePenaltyTier,
  syncLateCommentNote,
} from './evaluator.js';
import type {
  AssignmentConfig,
  CanvasAssignmentSummary,
  CanvasCourseSummary,
  CanvasGradeSnapshot,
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

export interface CanvasRemoteAttachment {
  id: number | string;
  filename?: string | null;
  display_name?: string | null;
  'content-type'?: string | null;
  content_type?: string | null;
  size?: number | null;
  url: string;
}

export interface CanvasRemoteGroup {
  id?: number | string;
  name?: string | null;
}

export interface CanvasRemoteSubmissionComment {
  id?: number | string;
  comment?: string | null;
  author_name?: string | null;
  created_at?: string | null;
}

export interface CanvasRemoteSubmission {
  id?: number | string;
  user_id: number | string;
  attempt?: number | null;
  submission_type?: string | null;
  body?: string | null;
  url?: string | null;
  missing?: boolean;
  submitted_at?: string | null;
  late?: boolean;
  seconds_late?: number | null;
  workflow_state?: string;
  score?: number | null;
  grade?: string | null;
  grade_matches_current_submission?: boolean | null;
  graded_at?: string | null;
  user?: CanvasRemoteUser | null;
  group?: CanvasRemoteGroup | null;
  attachments?: CanvasRemoteAttachment[];
  submission_comments?: CanvasRemoteSubmissionComment[];
}

export class CanvasSyncError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'CanvasSyncError';
    this.statusCode = statusCode;
  }
}

export function parseCanvasBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new CanvasSyncError('Mango Canvas base URL is required.', 400);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new CanvasSyncError(
      'Invalid Mango Canvas base URL. Example: https://mango.cmu.ac.th',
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
  return parsed.origin;
}

function isLocalHostname(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h.endsWith('.localhost') || h === '127.0.0.1' || h === '::1';
}

export function isBlockedPrivateHost(hostname: string): boolean {
  const clean = hostname.replace(/^\[|\]$/g, '').toLowerCase().trim();
  if (!clean) return true;
  if (clean === 'localhost' || clean.endsWith('.localhost')) return true;

  const ipv4Candidate = clean.startsWith('::ffff:') ? clean.slice(7) : clean;
  if (net.isIPv4(ipv4Candidate)) {
    const [a, b] = ipv4Candidate.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }

  if (net.isIPv6(clean)) {
    if (clean === '::' || clean === '::1') return true;
    const firstHex = clean.split(':')[0] || '';
    const val = parseInt(firstHex, 16);
    if (!Number.isNaN(val)) {
      if ((val & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
      if ((val & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    }
    return false;
  }

  return false;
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export const CANVAS_READ_ONLY_ERROR =
  'Canvas client is strictly read-only: only GET requests are allowed.';

export function assertReadOnlyGetRequest(init: RequestInit): void {
  if (init.method !== 'GET' || ('body' in init && init.body !== undefined && init.body !== null)) {
    throw new CanvasSyncError(CANVAS_READ_ONLY_ERROR, 403);
  }
}

async function canvasGet(
  url: string,
  options: {
    headers: Record<string, string>;
    timeoutMs: number;
    fetchImpl: typeof fetch;
  }
): Promise<globalThis.Response> {
  const requestInit: RequestInit = {
    method: 'GET',
    redirect: 'manual',
    headers: options.headers,
    signal: AbortSignal.timeout(options.timeoutMs),
  };
  assertReadOnlyGetRequest(requestInit);
  return options.fetchImpl(url, requestInit);
}

async function fetchSameOriginJson(
  url: string,
  expectedOrigin: string,
  token: string,
  fetchImpl: typeof fetch
): Promise<{ data: unknown; linkHeader: string | null }> {
  let currentUrl = url;
  let rateLimitRetries = 0;

  for (let hop = 0; hop <= 5; hop++) {
    const parsed = new URL(currentUrl);
    if (parsed.origin !== expectedOrigin) {
      throw new CanvasSyncError('Refused cross-origin request while contacting Canvas.', 502);
    }

    let res: globalThis.Response;
    try {
      res = await canvasGet(currentUrl, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
        },
        timeoutMs: 15_000,
        fetchImpl,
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
      if (hop === 5) {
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

    const rateRemaining = res.headers.get('x-rate-limit-remaining');
    const isRateLimited =
      res.status === 429 ||
      (res.status === 403 && rateRemaining !== null && Number(rateRemaining) <= 0);
    if (isRateLimited && rateLimitRetries < 2) {
      rateLimitRetries++;
      const retryAfterSec = Number(res.headers.get('retry-after'));
      const waitMs =
        Number.isFinite(retryAfterSec) && retryAfterSec > 0
          ? Math.min(retryAfterSec * 1000, 5000)
          : 500 * rateLimitRetries;
      await sleep(waitMs);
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
    `/submissions?include[]=user&include[]=group&include[]=submission_comments&per_page=100`;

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

export function extractCanvasGradeSnapshot(
  remote: CanvasRemoteSubmission,
  syncedAt = new Date().toISOString()
): CanvasGradeSnapshot {
  const score =
    typeof remote.score === 'number' && Number.isFinite(remote.score)
      ? remote.score
      : null;
  const grade =
    typeof remote.grade === 'string' && remote.grade.trim()
      ? remote.grade.trim()
      : null;
  const comments = Array.isArray(remote.submission_comments)
    ? remote.submission_comments
        .map((c) => (typeof c?.comment === 'string' ? c.comment.trim() : ''))
        .filter(Boolean)
    : [];
  return {
    score,
    grade,
    gradeMatchesCurrentSubmission: Boolean(remote.grade_matches_current_submission),
    comments,
    syncedAt,
  };
}

export function isCanvasSubmissionEmpty(remote: CanvasRemoteSubmission): boolean {
  const hasAttachments = Array.isArray(remote.attachments) && remote.attachments.length > 0;
  const hasUrl = typeof remote.url === 'string' && remote.url.trim().length > 0;
  const hasBody = typeof remote.body === 'string' && remote.body.trim().length > 0;
  const hasSubmittedAt =
    typeof remote.submitted_at === 'string' && remote.submitted_at.trim().length > 0;

  if (hasAttachments || hasUrl || hasBody) {
    return false;
  }
  if (remote.workflow_state === 'unsubmitted' && !hasSubmittedAt) {
    return true;
  }
  return !hasSubmittedAt;
}

export async function fetchSingleCanvasSubmission(params: {
  baseUrl: string;
  apiToken: string;
  courseId: string;
  assignmentId: string;
  canvasUserId?: string | null;
  studentId: string;
  fetchImpl?: typeof fetch;
}): Promise<{ found: true; submission: CanvasRemoteSubmission } | { found: false }> {
  const token = params.apiToken.trim();
  if (!token) {
    throw new CanvasSyncError('Canvas personal access token is required.', 400);
  }

  const fetchFn = params.fetchImpl ?? fetch;
  const expectedOrigin = parseCanvasBaseUrl(params.baseUrl);
  const directUserId = (params.canvasUserId ?? '').trim();

  if (directUserId) {
    const url =
      `${expectedOrigin}/api/v1/courses/${encodeURIComponent(params.courseId)}` +
      `/assignments/${encodeURIComponent(params.assignmentId)}` +
      `/submissions/${encodeURIComponent(directUserId)}` +
      `?include[]=user&include[]=group&include[]=submission_comments`;

    try {
      const { data } = await fetchSameOriginJson(url, expectedOrigin, token, fetchFn);
      if (!data || typeof data !== 'object' || Array.isArray(data) || !('user_id' in data)) {
        return { found: false };
      }
      const sub = data as CanvasRemoteSubmission;
      if (isCanvasSubmissionEmpty(sub)) {
        return { found: false };
      }
      return { found: true, submission: sub };
    } catch (err) {
      if (err instanceof CanvasSyncError && err.statusCode === 404) {
        return { found: false };
      }
      throw err;
    }
  }

  // Fallback when canvasUserId is absent locally: fetch paginated list via canvasGet and match by SIS / 9-digit prefix / user id
  let submissions: CanvasRemoteSubmission[];
  try {
    submissions = await fetchCanvasSubmissions({
      baseUrl: expectedOrigin,
      courseId: params.courseId,
      canvasAssignmentId: params.assignmentId,
      apiToken: token,
      fetchImpl: fetchFn,
    });
  } catch (err) {
    if (err instanceof CanvasSyncError && err.statusCode === 404) {
      return { found: false };
    }
    throw err;
  }

  const targetId = params.studentId.trim();
  const matched = submissions.find((sub) => {
    const sisId = (sub.user?.sis_user_id ?? '').trim();
    if (sisId && sisId === targetId) return true;
    const rawName = (sub.user?.name ?? '').trim();
    const prefix = rawName.match(/^(\d{9})\b/)?.[1];
    if (prefix && prefix === targetId) return true;
    if (String(sub.user?.id ?? sub.user_id) === targetId) return true;
    return false;
  });

  if (!matched || isCanvasSubmissionEmpty(matched)) {
    return { found: false };
  }
  return { found: true, submission: matched };
}

const TEACHING_ROLES = new Set([
  'ta',
  'taenrollment',
  'teacher',
  'teacherenrollment',
  'designer',
  'designerenrollment',
]);

export async function fetchCanvasCourses(params: {
  baseUrl: string;
  apiToken: string;
  fetchImpl?: typeof fetch;
}): Promise<CanvasCourseSummary[]> {
  const token = params.apiToken.trim();
  if (!token) {
    throw new CanvasSyncError('Canvas personal access token is required.', 400);
  }

  const fetchFn = params.fetchImpl ?? fetch;
  const expectedOrigin = parseCanvasBaseUrl(params.baseUrl);
  const all: CanvasCourseSummary[] = [];

  let nextUrl: string | null =
    `${expectedOrigin}/api/v1/courses?enrollment_state=active&include[]=enrollments&include[]=term&per_page=100`;

  for (let page = 0; page < 10 && nextUrl; page++) {
    const { data, linkHeader } = await fetchSameOriginJson(
      nextUrl,
      expectedOrigin,
      token,
      fetchFn
    );
    if (!Array.isArray(data)) {
      throw new CanvasSyncError('Unexpected response shape from Canvas courses API.', 502);
    }

    for (const item of data) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      if (rec.id === undefined || rec.id === null) continue;
      const rawEnrollments = Array.isArray(rec.enrollments) ? rec.enrollments : [];
      const roles = rawEnrollments
        .flatMap((e) => {
          if (!e || typeof e !== 'object') return [];
          const recE = e as Record<string, unknown>;
          return [
            typeof recE.type === 'string' ? recE.type.trim().toLowerCase() : '',
            typeof recE.role === 'string' ? recE.role.trim().toLowerCase() : '',
          ];
        })
        .filter(Boolean);

      const term =
        rec.term && typeof rec.term === 'object'
          ? String((rec.term as Record<string, unknown>).name || '').trim() || null
          : null;

      all.push({
        id: String(rec.id),
        name: String(rec.name || rec.course_code || `Course ${rec.id}`),
        courseCode: String(rec.course_code || ''),
        termName: term,
        roles,
      });
    }

    nextUrl = parseNextLinkHeader(linkHeader, expectedOrigin);
  }

  const teaching = all.filter(
    (c) => c.roles.length === 0 || c.roles.some((r) => TEACHING_ROLES.has(r))
  );
  return teaching.length > 0 ? teaching : all;
}

/**
 * Best-effort read-only GET of a Canvas course's formatted display name
 * (`"<course_code> — <name>"` or `"<name>"`). Returns `null` if unavailable or on error.
 */
export async function fetchCanvasCourseName(params: {
  baseUrl: string;
  courseId: string;
  apiToken: string;
  fetchImpl?: typeof fetch;
}): Promise<string | null> {
  const token = params.apiToken.trim();
  if (!token || !params.courseId.trim()) return null;

  try {
    const fetchFn = params.fetchImpl ?? fetch;
    const expectedOrigin = parseCanvasBaseUrl(params.baseUrl);
    const url = `${expectedOrigin}/api/v1/courses/${encodeURIComponent(params.courseId.trim())}`;
    const { data } = await fetchSameOriginJson(url, expectedOrigin, token, fetchFn);
    if (!data || typeof data !== 'object') return null;
    const rec = data as Record<string, unknown>;
    const name = typeof rec.name === 'string' ? rec.name.trim() : '';
    const courseCode = typeof rec.course_code === 'string' ? rec.course_code.trim() : '';
    if (!name && !courseCode) return null;
    if (courseCode && name && !name.includes(courseCode)) {
      return `${courseCode} — ${name}`;
    }
    return name || courseCode;
  } catch {
    return null;
  }
}

export async function fetchCanvasAssignments(params: {
  baseUrl: string;
  courseId: string;
  apiToken: string;
  fetchImpl?: typeof fetch;
}): Promise<CanvasAssignmentSummary[]> {
  const token = params.apiToken.trim();
  if (!token) {
    throw new CanvasSyncError('Canvas personal access token is required.', 400);
  }

  const fetchFn = params.fetchImpl ?? fetch;
  const expectedOrigin = parseCanvasBaseUrl(params.baseUrl);
  const results: CanvasAssignmentSummary[] = [];

  let nextUrl: string | null =
    `${expectedOrigin}/api/v1/courses/${encodeURIComponent(params.courseId)}/assignments?per_page=100`;

  for (let page = 0; page < 10 && nextUrl; page++) {
    const { data, linkHeader } = await fetchSameOriginJson(
      nextUrl,
      expectedOrigin,
      token,
      fetchFn
    );
    if (!Array.isArray(data)) {
      throw new CanvasSyncError('Unexpected response shape from Canvas assignments API.', 502);
    }

    for (const item of data) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      if (rec.id === undefined || rec.id === null) continue;
      const id = String(rec.id);
      const pts = Number(rec.points_possible);
      results.push({
        id,
        courseId: String(params.courseId),
        name: String(rec.name || `Assignment ${id}`),
        dueAt: typeof rec.due_at === 'string' && rec.due_at ? rec.due_at : null,
        pointsPossible: Number.isFinite(pts) && pts > 0 ? pts : null,
        submissionTypes: Array.isArray(rec.submission_types)
          ? rec.submission_types.map((s) => String(s))
          : [],
        htmlUrl:
          typeof rec.html_url === 'string' && rec.html_url
            ? rec.html_url
            : `${expectedOrigin}/courses/${encodeURIComponent(params.courseId)}/assignments/${encodeURIComponent(id)}`,
      });
    }

    nextUrl = parseNextLinkHeader(linkHeader, expectedOrigin);
  }

  return results;
}

export async function fetchCanvasAssignmentDetail(params: {
  baseUrl: string;
  courseId: string;
  canvasAssignmentId: string;
  apiToken: string;
  fetchImpl?: typeof fetch;
}): Promise<CanvasAssignmentSummary> {
  const token = params.apiToken.trim();
  if (!token) {
    throw new CanvasSyncError('Canvas personal access token is required.', 400);
  }

  const fetchFn = params.fetchImpl ?? fetch;
  const expectedOrigin = parseCanvasBaseUrl(params.baseUrl);
  const url =
    `${expectedOrigin}/api/v1/courses/${encodeURIComponent(params.courseId)}` +
    `/assignments/${encodeURIComponent(params.canvasAssignmentId)}`;

  const { data } = await fetchSameOriginJson(url, expectedOrigin, token, fetchFn);
  if (!data || typeof data !== 'object') {
    throw new CanvasSyncError('Unexpected response shape from Canvas assignment API.', 502);
  }
  const rec = data as Record<string, unknown>;
  const id = String(rec.id ?? params.canvasAssignmentId);
  const pts = Number(rec.points_possible);
  return {
    id,
    courseId: String(params.courseId),
    name: String(rec.name || `Assignment ${id}`),
    dueAt: typeof rec.due_at === 'string' && rec.due_at ? rec.due_at : null,
    pointsPossible: Number.isFinite(pts) && pts > 0 ? pts : null,
    submissionTypes: Array.isArray(rec.submission_types)
      ? rec.submission_types.map((s) => String(s))
      : [],
    htmlUrl: `${expectedOrigin}/courses/${encodeURIComponent(params.courseId)}/assignments/${encodeURIComponent(id)}`,
  };
}

export const DEFAULT_MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;

export async function downloadCanvasAttachmentSafe(params: {
  url: string;
  expectedCanvasOrigin: string;
  apiToken: string;
  maxBytes?: number;
  fetchImpl?: typeof fetch;
}): Promise<{
  buffer: Buffer;
  sha256: string;
  contentType: string;
  sizeBytes: number;
}> {
  const token = params.apiToken.trim();
  if (!token) {
    throw new CanvasSyncError('Canvas personal access token is required.', 400);
  }

  const maxBytes = params.maxBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES;
  const fetchFn = params.fetchImpl ?? fetch;
  const canvasUrl = new URL(params.expectedCanvasOrigin);
  const canvasOrigin = canvasUrl.origin;
  const allowLocalTestHttp =
    canvasUrl.protocol === 'http:' && isLocalHostname(canvasUrl.hostname);

  let currentUrl: URL;
  try {
    currentUrl = new URL(params.url, canvasOrigin);
  } catch {
    throw new CanvasSyncError('Canvas returned an invalid attachment URL.', 502);
  }

  for (let hop = 0; hop <= 5; hop++) {
    if (currentUrl.username || currentUrl.password) {
      throw new CanvasSyncError('Refused attachment URL containing embedded credentials.', 502);
    }

    const isCanvasOrigin = currentUrl.origin === canvasOrigin;
    if (!isCanvasOrigin) {
      const localTestRedirectOk =
        allowLocalTestHttp &&
        currentUrl.protocol === 'http:' &&
        isLocalHostname(currentUrl.hostname);
      if (currentUrl.protocol !== 'https:' && !localTestRedirectOk) {
        throw new CanvasSyncError(
          'Refused insecure non-HTTPS attachment redirect.',
          502
        );
      }
      if (!localTestRedirectOk && isBlockedPrivateHost(currentUrl.hostname)) {
        throw new CanvasSyncError(
          'Refused attachment download targeting a private or local network host.',
          502
        );
      }
    }

    // Critical S3/CDN token shield: NEVER send Authorization outside Canvas origin
    const headers: Record<string, string> = isCanvasOrigin
      ? { Authorization: `Bearer ${token}` }
      : {};

    let res: globalThis.Response;
    try {
      res = await canvasGet(currentUrl.toString(), {
        headers,
        timeoutMs: 30_000,
        fetchImpl: fetchFn,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Network error';
      throw new CanvasSyncError(`Failed to download attachment: ${msg}`, 502);
    }

    if (REDIRECT_STATUSES.has(res.status)) {
      const location = res.headers.get('location');
      if (!location) {
        throw new CanvasSyncError(`Attachment redirect (${res.status}) missing Location.`, 502);
      }
      if (hop === 5) {
        throw new CanvasSyncError('Too many redirects while downloading attachment.', 502);
      }
      try {
        currentUrl = new URL(location, currentUrl.origin);
      } catch {
        throw new CanvasSyncError('Attachment returned an invalid redirect URL.', 502);
      }
      continue;
    }

    if (res.status === 401) {
      throw new CanvasSyncError(
        'Canvas rejected the access token (401 Unauthorized). Check or regenerate your token.',
        401
      );
    }
    if (!res.ok) {
      throw new CanvasSyncError(
        `Attachment download failed with HTTP ${res.status}.`,
        502
      );
    }

    const declaredLen = Number(res.headers.get('content-length'));
    if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
      throw new CanvasSyncError(
        `Attachment exceeds maximum allowed size (${Math.round(maxBytes / (1024 * 1024))} MB).`,
        413
      );
    }

    let buffer: Buffer;
    if (res.body) {
      const reader = res.body.getReader();
      const chunks: Buffer[] = [];
      let received = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          received += value.byteLength;
          if (received > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new CanvasSyncError(
              `Attachment exceeds maximum allowed size (${Math.round(maxBytes / (1024 * 1024))} MB).`,
              413
            );
          }
          chunks.push(Buffer.from(value));
        }
      } finally {
        reader.releaseLock();
      }
      buffer = Buffer.concat(chunks, received);
    } else {
      const arr = await res.arrayBuffer();
      if (arr.byteLength > maxBytes) {
        throw new CanvasSyncError(
          `Attachment exceeds maximum allowed size (${Math.round(maxBytes / (1024 * 1024))} MB).`,
          413
        );
      }
      buffer = Buffer.from(arr);
    }

    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    const contentType = res.headers.get('content-type') || 'application/octet-stream';
    return {
      buffer,
      sha256,
      contentType,
      sizeBytes: buffer.byteLength,
    };
  }

  throw new CanvasSyncError('Too many redirects while downloading attachment.', 502);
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
