import AdmZip from 'adm-zip';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  downloadCanvasAttachmentSafe,
  type CanvasRemoteSubmission,
} from '../canvasSync.js';
import { parseCanvasEntryPath } from '../ingestor.js';
import {
  getCourseStudentRepoDir,
  readCourseRepos,
  writeCourseRepos,
} from '../store.js';
import type {
  CanvasWebRepoCandidate,
  CanvasWebSubmissionPreviewItem,
  CanvasWebSubmissionsPreviewResponse,
  CanvasWebSubmissionPreviewStatus,
  CourseStudentRepo,
} from '../types.js';

export interface NormalizedRepoUrl {
  repoUrl: string;
  cloneUrl: string;
  branchHint: string | null;
  subfolderHint: string | null;
  isLocal: boolean;
}

const GITHUB_URL_IN_TEXT_REGEX =
  /https?:\/\/(?:www\.)?github\.com\/[\w.-]+\/[\w.-]+[^\s"'<>)]*/i;

const NON_REPO_GITHUB_OWNERS = new Set([
  'orgs',
  'settings',
  'features',
  'topics',
  'explore',
  'marketplace',
  'login',
  'signup',
  'notifications',
  'pulls',
  'issues',
  'sponsors',
  'pricing',
  'about',
  'collections',
  'events',
  'enterprise',
  'team',
  'security',
  'readme',
  'customer-stories',
  'solutions',
  'resources',
  'apps',
  'new',
  'search',
  'stars',
  'watching',
]);

export function normalizeGithubUrl(
  rawUrl: string,
  options?: { allowLocalRepoUrl?: boolean }
): NormalizedRepoUrl | null {
  let trimmed = rawUrl.trim().replace(/^["']|["']$/g, '');
  if (!trimmed) return null;

  // Allow file:// repositories (e.g., automated tests using local bare git repos)
  if (trimmed.toLowerCase().startsWith('file://') && options?.allowLocalRepoUrl) {
    const cleanLocal = trimmed.replace(/\/+$/, '');
    return {
      repoUrl: cleanLocal,
      cloneUrl: cleanLocal,
      branchHint: null,
      subfolderHint: null,
      isLocal: true,
    };
  }

  // Convert ssh git@github.com:owner/repo(.git) -> https
  const sshMatch = trimmed.match(/^git@github\.com:([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i);
  if (sshMatch) {
    const canonical = `https://github.com/${sshMatch[1]}/${sshMatch[2]}`;
    return {
      repoUrl: canonical,
      cloneUrl: `${canonical}.git`,
      branchHint: null,
      subfolderHint: null,
      isLocal: false,
    };
  }

  if (/^github\.com\//i.test(trimmed)) {
    trimmed = `https://${trimmed}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  if (host !== 'github.com' && host !== 'www.github.com') {
    return null;
  }

  const parts = parsed.pathname.split('/').filter(Boolean);
  if (parts.length < 2) return null;

  const owner = parts[0];
  let repo = parts[1].replace(/\.git$/i, '');
  if (!owner || !repo) return null;
  if (NON_REPO_GITHUB_OWNERS.has(owner.toLowerCase())) return null;

  let branchHint: string | null = null;
  let subfolderHint: string | null = null;

  if (parts.length >= 4 && (parts[2] === 'tree' || parts[2] === 'blob')) {
    branchHint = decodeURIComponent(parts[3]);
    const rest = parts.slice(4).map((s) => decodeURIComponent(s));
    if (parts[2] === 'tree' && rest.length > 0) {
      subfolderHint = rest.join('/');
    } else if (parts[2] === 'blob' && rest.length > 1) {
      subfolderHint = rest.slice(0, -1).join('/');
    }
  }

  const canonical = `https://github.com/${owner}/${repo}`;
  return {
    repoUrl: canonical,
    cloneUrl: `${canonical}.git`,
    branchHint,
    subfolderHint,
    isLocal: false,
  };
}

export function extractGithubUrlFromBuffer(
  filename: string,
  buffer: Buffer,
  options?: { allowLocalRepoUrl?: boolean }
): NormalizedRepoUrl | null {
  const text = buffer.toString('utf-8');
  const ext = path.posix.extname(filename.toLowerCase());

  if (ext === '.html' || ext === '.htm' || /<meta\s+/i.test(text) || /<a\s+/i.test(text)) {
    const metaMatch = text.match(
      /<meta[^>]+http-equiv=["']?refresh["']?[^>]+content=["'][^"']*url=([^"'>\s]+)/i
    );
    if (metaMatch?.[1]) {
      const normalized = normalizeGithubUrl(decodeHtmlEntities(metaMatch[1]), options);
      if (normalized) return normalized;
    }

    const hrefMatch = text.match(/<a[^>]+href=["']([^"']+)["']/i);
    if (hrefMatch?.[1]) {
      const normalized = normalizeGithubUrl(decodeHtmlEntities(hrefMatch[1]), options);
      if (normalized) return normalized;
    }
  }

  const rawMatch = text.match(GITHUB_URL_IN_TEXT_REGEX);
  if (rawMatch?.[0]) {
    const cleaned = rawMatch[0].replace(/[.,;)]+$/, '');
    const normalized = normalizeGithubUrl(cleaned, options);
    if (normalized) return normalized;
  }

  if (options?.allowLocalRepoUrl) {
    const fileMatch = text.match(/file:\/\/[^\s"'<>)]+/i);
    if (fileMatch?.[0]) {
      return normalizeGithubUrl(fileMatch[0], options);
    }
  }

  return null;
}

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function cleanExtractedUrl(raw: string): string {
  return decodeHtmlEntities(raw.trim()).replace(/[.,;:'")\]>]+$/g, '');
}

function extractUrlsFromText(
  text: string,
  options?: { allowLocalRepoUrl?: boolean }
): string[] {
  const urls: string[] = [];
  if (!text) return urls;

  const metaRegex =
    /<meta[^>]+http-equiv=["']?refresh["']?[^>]+content=["'][^"']*url=([^"'>\s]+)/gi;
  for (const m of text.matchAll(metaRegex)) {
    if (m[1]) urls.push(cleanExtractedUrl(m[1]));
  }

  const hrefRegex = /<a[^>]+href=["']([^"']+)["']/gi;
  for (const m of text.matchAll(hrefRegex)) {
    if (m[1]) urls.push(cleanExtractedUrl(m[1]));
  }

  const httpRegex = /https?:\/\/[^\s"'<>)]+/gi;
  for (const m of text.matchAll(httpRegex)) {
    if (m[0]) urls.push(cleanExtractedUrl(m[0]));
  }

  const sshRegex = /git@github\.com:[\w.-]+\/[\w.-]+(?:\.git)?/gi;
  for (const m of text.matchAll(sshRegex)) {
    if (m[0]) urls.push(cleanExtractedUrl(m[0]));
  }

  if (options?.allowLocalRepoUrl) {
    const fileRegex = /file:\/\/[^\s"'<>)]+/gi;
    for (const m of text.matchAll(fileRegex)) {
      if (m[0]) urls.push(cleanExtractedUrl(m[0]));
    }
  }

  return urls;
}

function normalizeToken(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function candidateMatchesLabKeyword(
  candidate: CanvasWebRepoCandidate,
  labKeyword: string
): boolean {
  const kw = normalizeToken(labKeyword);
  if (!kw) return false;
  const repoHaystack = normalizeToken(candidate.repoUrl);
  const subHaystack = candidate.subfolderHint ? normalizeToken(candidate.subfolderHint) : '';
  return repoHaystack.includes(kw) || subHaystack.includes(kw);
}

export interface ExtractedWebSubmissionLinks {
  candidateRepoUrls: CanvasWebRepoCandidate[];
  otherLinks: string[];
  selectedRepoUrl: string | null;
  selectedCandidate: CanvasWebRepoCandidate | null;
  hasMultipleRepoLinks: boolean;
}

export function extractWebSubmissionLinks(
  sources: {
    submissionUrl?: string | null;
    body?: string | null;
    comments?: string[];
    attachmentTexts?: Array<{ filename: string; text: string }>;
  },
  options?: {
    existingRepoUrl?: string | null;
    labKeyword?: string;
    allowLocalRepoUrl?: boolean;
  }
): ExtractedWebSubmissionLinks {
  const candidateMap = new Map<string, CanvasWebRepoCandidate>();
  const otherLinkSet = new Set<string>();

  const processUrls = (
    rawUrls: string[],
    source: CanvasWebRepoCandidate['source']
  ) => {
    for (const raw of rawUrls) {
      const cleaned = cleanExtractedUrl(raw);
      if (!cleaned) continue;

      const normalized = normalizeGithubUrl(cleaned, options);
      if (normalized) {
        const key = normalized.repoUrl.toLowerCase();
        const existing = candidateMap.get(key);
        if (!existing) {
          candidateMap.set(key, {
            repoUrl: normalized.repoUrl,
            cloneUrl: normalized.cloneUrl,
            branchHint: normalized.branchHint,
            subfolderHint: normalized.subfolderHint,
            source,
          });
        } else {
          if (source === 'submission_url') {
            existing.source = 'submission_url';
          }
          if (!existing.branchHint && normalized.branchHint) {
            existing.branchHint = normalized.branchHint;
          }
          if (!existing.subfolderHint && normalized.subfolderHint) {
            existing.subfolderHint = normalized.subfolderHint;
          }
        }
        continue;
      }

      if (/^https?:\/\//i.test(cleaned)) {
        otherLinkSet.add(cleaned);
      }
    }
  };

  if (sources.submissionUrl?.trim()) {
    const trimmed = sources.submissionUrl.trim();
    const extracted = extractUrlsFromText(trimmed, options);
    processUrls(extracted.length > 0 ? extracted : [trimmed], 'submission_url');
  }
  if (sources.body?.trim()) {
    processUrls(extractUrlsFromText(sources.body, options), 'body');
  }
  if (sources.comments && sources.comments.length > 0) {
    for (const comment of sources.comments) {
      if (comment?.trim()) {
        processUrls(extractUrlsFromText(comment, options), 'comment');
      }
    }
  }
  if (sources.attachmentTexts && sources.attachmentTexts.length > 0) {
    for (const att of sources.attachmentTexts) {
      if (att.text?.trim()) {
        processUrls(extractUrlsFromText(att.text, options), 'attachment');
      }
    }
  }

  const candidateRepoUrls = Array.from(candidateMap.values());
  const existingKey = options?.existingRepoUrl?.trim().toLowerCase() || '';
  const labKeyword = options?.labKeyword?.trim() || '';

  let selectedCandidate: CanvasWebRepoCandidate | null = null;
  if (candidateRepoUrls.length > 0) {
    if (existingKey) {
      selectedCandidate =
        candidateRepoUrls.find((c) => c.repoUrl.toLowerCase() === existingKey) ?? null;
    }
    if (!selectedCandidate) {
      selectedCandidate =
        candidateRepoUrls.find((c) => c.source === 'submission_url') ?? null;
    }
    if (!selectedCandidate && labKeyword) {
      selectedCandidate =
        candidateRepoUrls.find((c) => candidateMatchesLabKeyword(c, labKeyword)) ?? null;
    }
    if (!selectedCandidate) {
      selectedCandidate = candidateRepoUrls[0];
    }
  }

  return {
    candidateRepoUrls,
    otherLinks: Array.from(otherLinkSet),
    selectedRepoUrl: selectedCandidate?.repoUrl ?? null,
    selectedCandidate,
    hasMultipleRepoLinks: candidateRepoUrls.length > 1,
  };
}

function resolveCanvasStudentIdentity(sub: CanvasRemoteSubmission): {
  studentId: string;
  studentName: string;
  canvasUserId: string;
} {
  const user = sub.user ?? null;
  const canvasUserId = String(user?.id ?? sub.user_id);
  const rawName = (user?.name ?? '').trim();
  const sisId = (user?.sis_user_id ?? '').trim();

  if (sisId) {
    return {
      studentId: sisId,
      studentName: rawName || '-',
      canvasUserId,
    };
  }

  const prefixMatch = rawName.match(/^(\d{9})(?:\s+|-|_)*(.*)$/);
  if (prefixMatch) {
    return {
      studentId: prefixMatch[1],
      studentName: prefixMatch[2].trim() || rawName || '-',
      canvasUserId,
    };
  }

  return {
    studentId: canvasUserId,
    studentName: rawName || '-',
    canvasUserId,
  };
}

const MAX_TEXT_ATTACHMENT_BYTES = 256 * 1024;

function isInspectableTextAttachment(filename: string, contentType?: string | null): boolean {
  const ext = path.posix.extname(filename.toLowerCase());
  if (ext === '.html' || ext === '.htm' || ext === '.txt') return true;
  const ct = (contentType ?? '').toLowerCase();
  return ct.includes('text/html') || ct.includes('text/plain');
}

export async function buildCanvasWebSubmissionsPreview(params: {
  submissions: CanvasRemoteSubmission[];
  existingCourseRepos?: Record<string, CourseStudentRepo>;
  labKeyword?: string;
  baseUrl: string;
  apiToken: string;
  allowLocalRepoUrl?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<CanvasWebSubmissionsPreviewResponse> {
  const expectedCanvasOrigin = new URL(params.baseUrl).origin;
  const students: CanvasWebSubmissionPreviewItem[] = [];

  for (const sub of params.submissions) {
    const { studentId, studentName, canvasUserId } = resolveCanvasStudentIdentity(sub);
    const attachmentTexts: Array<{ filename: string; text: string }> = [];

    if (Array.isArray(sub.attachments)) {
      for (const att of sub.attachments) {
        if (!att?.url) continue;
        const filename = (att.display_name || att.filename || '').trim();
        const ct = att.content_type ?? att['content-type'] ?? null;
        if (!isInspectableTextAttachment(filename, ct)) continue;
        if (typeof att.size === 'number' && att.size > MAX_TEXT_ATTACHMENT_BYTES) continue;

        try {
          const downloaded = await downloadCanvasAttachmentSafe({
            url: att.url,
            expectedCanvasOrigin,
            apiToken: params.apiToken,
            maxBytes: MAX_TEXT_ATTACHMENT_BYTES,
            fetchImpl: params.fetchImpl,
          });
          attachmentTexts.push({
            filename,
            text: downloaded.buffer.toString('utf-8'),
          });
        } catch {
          // Non-fatal: continue inspecting other sources
        }
      }
    }

    const comments = Array.isArray(sub.submission_comments)
      ? sub.submission_comments
          .map((c) => (typeof c?.comment === 'string' ? c.comment : ''))
          .filter(Boolean)
      : [];

    const existingRepoUrl = params.existingCourseRepos?.[studentId]?.repoUrl ?? null;
    const extracted = extractWebSubmissionLinks(
      {
        submissionUrl: sub.url ?? null,
        body: sub.body ?? null,
        comments,
        attachmentTexts,
      },
      {
        existingRepoUrl,
        labKeyword: params.labKeyword,
        allowLocalRepoUrl: params.allowLocalRepoUrl,
      }
    );

    const submittedAt =
      typeof sub.submitted_at === 'string' && sub.submitted_at.trim()
        ? sub.submitted_at.trim()
        : null;
    const isCanvasLate = Boolean(sub.late);

    let status: CanvasWebSubmissionPreviewStatus;
    if (extracted.candidateRepoUrls.length === 0) {
      status =
        submittedAt && sub.workflow_state !== 'unsubmitted'
          ? 'MISSING_URL'
          : 'UNSUBMITTED';
    } else if (extracted.hasMultipleRepoLinks) {
      status = 'MULTIPLE_LINKS';
    } else {
      status = 'SINGLE_REPO';
    }

    students.push({
      studentId,
      studentName,
      canvasUserId,
      submittedAt,
      isCanvasLate,
      status,
      candidateRepoUrls: extracted.candidateRepoUrls,
      otherLinks: extracted.otherLinks,
      selectedRepoUrl: extracted.selectedRepoUrl,
      hasMultipleRepoLinks: extracted.hasMultipleRepoLinks,
    });
  }

  students.sort((a, b) => a.studentId.localeCompare(b.studentId));

  const summary = {
    total: students.length,
    singleRepo: students.filter((s) => s.status === 'SINGLE_REPO').length,
    multipleLinks: students.filter((s) => s.status === 'MULTIPLE_LINKS').length,
    missingUrl: students.filter((s) => s.status === 'MISSING_URL').length,
    unsubmitted: students.filter((s) => s.status === 'UNSUBMITTED').length,
  };

  return { students, summary };
}

export interface WebSubmissionEntry {
  studentId: string;
  studentName: string;
  repoUrl: string;
  cloneUrl: string;
  branchHint: string | null;
  subfolderHint: string | null;
  isCanvasLate: boolean;
  canvasSubmittedAt?: string;
}

export function parseCanvasWebSubmissionZip(
  zipBuffer: Buffer,
  options?: { allowLocalRepoUrl?: boolean }
): { entries: WebSubmissionEntry[]; unparsedFiles: string[] } {
  const zip = new AdmZip(zipBuffer);
  const rawEntries = zip.getEntries().filter((e) => !e.isDirectory);
  const byStudent = new Map<string, WebSubmissionEntry>();
  const unparsedFiles: string[] = [];

  for (const entry of rawEntries) {
    const parsed = parseCanvasEntryPath(entry.entryName);
    if (!parsed) {
      unparsedFiles.push(entry.entryName);
      continue;
    }

    const buf = entry.getData();
    const extracted = extractGithubUrlFromBuffer(parsed.actualName, buf, options);
    if (!extracted) {
      unparsedFiles.push(entry.entryName);
      continue;
    }

    const mtime =
      entry.header?.time instanceof Date && !Number.isNaN(entry.header.time.getTime())
        ? entry.header.time.getTime()
        : undefined;
    const submittedIso =
      mtime && mtime >= Date.UTC(2000, 0, 1) ? new Date(mtime).toISOString() : undefined;

    const existing = byStudent.get(parsed.studentId);
    if (!existing) {
      byStudent.set(parsed.studentId, {
        studentId: parsed.studentId,
        studentName: parsed.studentName,
        repoUrl: extracted.repoUrl,
        cloneUrl: extracted.cloneUrl,
        branchHint: extracted.branchHint,
        subfolderHint: extracted.subfolderHint,
        isCanvasLate: parsed.isCanvasLate,
        canvasSubmittedAt: submittedIso,
      });
    } else {
      if (existing.studentName === '-' && parsed.studentName !== '-') {
        existing.studentName = parsed.studentName;
      }
      if (!existing.subfolderHint && extracted.subfolderHint) {
        existing.subfolderHint = extracted.subfolderHint;
      }
      if (parsed.isCanvasLate) {
        existing.isCanvasLate = true;
      }
    }
  }

  return { entries: Array.from(byStudent.values()), unparsedFiles };
}

function splitCsvLine(line: string): string[] {
  const cells: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        current += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

export function parseWebRosterCsv(
  csvText: string,
  options?: { allowLocalRepoUrl?: boolean }
): { entries: WebSubmissionEntry[]; skippedLines: string[] } {
  const lines = csvText
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const entries: WebSubmissionEntry[] = [];
  const skippedLines: string[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < lines.length; i++) {
    const cols = splitCsvLine(lines[i]);
    if (cols.length < 2) {
      skippedLines.push(lines[i]);
      continue;
    }

    // Skip header row
    if (i === 0 && /student.?id/i.test(cols[0]) && /url|repo/i.test(lines[i])) {
      continue;
    }

    const studentId = cols[0].trim();
    const studentName = cols.length >= 3 ? cols[1].trim() || '-' : '-';
    const rawUrl = cols.length >= 3 ? cols[2] : cols[1];
    const normalized = normalizeGithubUrl(rawUrl, options);

    if (!studentId || !normalized) {
      skippedLines.push(lines[i]);
      continue;
    }
    if (seen.has(studentId)) continue;
    seen.add(studentId);

    entries.push({
      studentId,
      studentName,
      repoUrl: normalized.repoUrl,
      cloneUrl: normalized.cloneUrl,
      branchHint: normalized.branchHint,
      subfolderHint: normalized.subfolderHint,
      isCanvasLate: false,
    });
  }

  return { entries, skippedLines };
}

function runGit(
  cwd: string,
  args: string[],
  timeoutMs = 120_000
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve) => {
    const child = spawn('git', args, {
      cwd,
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let settled = false;

    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        stdout: Buffer.concat(outChunks).toString('utf-8'),
        stderr: Buffer.concat(errChunks).toString('utf-8'),
        code,
      });
    };

    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore
      }
      finish(null);
    }, timeoutMs);

    child.stdout?.on('data', (c: Buffer) => outChunks.push(c));
    child.stderr?.on('data', (c: Buffer) => errChunks.push(c));
    child.on('error', (err) => {
      errChunks.push(Buffer.from(err.message, 'utf-8'));
      finish(null);
    });
    child.on('close', (code) => finish(code));
  });
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function detectDefaultBranch(repoDir: string): Promise<string> {
  const sym = await runGit(repoDir, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], 10_000);
  if (sym.code === 0 && sym.stdout.trim()) {
    return sym.stdout.trim().replace(/^origin\//, '');
  }
  const cur = await runGit(repoDir, ['rev-parse', '--abbrev-ref', 'HEAD'], 10_000);
  if (cur.code === 0 && cur.stdout.trim() && cur.stdout.trim() !== 'HEAD') {
    return cur.stdout.trim();
  }
  return 'main';
}

export async function cloneOrPullStudentRepo(
  courseId: string,
  entry: {
    studentId: string;
    studentName: string;
    repoUrl: string;
    cloneUrl?: string;
    branchHint?: string | null;
  }
): Promise<{ repo: CourseStudentRepo; error: string | null }> {
  const localRepoPath = getCourseStudentRepoDir(courseId, entry.studentId);
  const gitDir = path.join(localRepoPath, '.git');
  const cloneUrl =
    entry.cloneUrl ||
    (entry.repoUrl.startsWith('file://') ? entry.repoUrl : `${entry.repoUrl.replace(/\.git$/i, '')}.git`);

  let error: string | null = null;

  if (!(await pathExists(gitDir))) {
    await fs.rm(localRepoPath, { recursive: true, force: true });
    await fs.mkdir(path.dirname(localRepoPath), { recursive: true });
    const cloneRes = await runGit(
      path.dirname(localRepoPath),
      ['clone', cloneUrl, localRepoPath],
      120_000
    );
    if (cloneRes.code !== 0) {
      error = cloneRes.stderr.trim() || cloneRes.stdout.trim() || 'git clone failed.';
    }
  } else {
    const fetchRes = await runGit(localRepoPath, ['fetch', '--all', '--prune'], 60_000);
    if (fetchRes.code !== 0) {
      error = fetchRes.stderr.trim() || fetchRes.stdout.trim() || 'git fetch failed.';
    } else {
      const pullRes = await runGit(localRepoPath, ['pull', '--ff-only'], 60_000);
      if (pullRes.code !== 0) {
        const branch = entry.branchHint || (await detectDefaultBranch(localRepoPath));
        const resetRes = await runGit(
          localRepoPath,
          ['reset', '--hard', `origin/${branch}`],
          30_000
        );
        if (resetRes.code !== 0) {
          error =
            resetRes.stderr.trim() ||
            pullRes.stderr.trim() ||
            'git pull/reset failed.';
        }
      }
    }
  }

  let defaultBranch: string | undefined = entry.branchHint ?? undefined;
  if (!error && (await pathExists(gitDir))) {
    defaultBranch = await detectDefaultBranch(localRepoPath);
  }

  const now = new Date().toISOString();
  const repo: CourseStudentRepo = {
    studentId: entry.studentId,
    studentName: entry.studentName,
    repoUrl: entry.repoUrl,
    ...(defaultBranch ? { defaultBranch } : {}),
    localRepoPath,
    lastPulledAt: error ? null : now,
  };

  return { repo, error };
}

export async function syncCourseReposBatch(
  courseId: string,
  entries: WebSubmissionEntry[],
  concurrency = 3
): Promise<Map<string, { repo: CourseStudentRepo; error: string | null }>> {
  const existingRegistry = await readCourseRepos(courseId);
  const results = new Map<string, { repo: CourseStudentRepo; error: string | null }>();

  let index = 0;
  const workerCount = Math.min(concurrency, Math.max(1, entries.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (index < entries.length) {
        const entry = entries[index++];
        const outcome = await cloneOrPullStudentRepo(courseId, entry);
        results.set(entry.studentId, outcome);
        const prev = existingRegistry[entry.studentId];
        existingRegistry[entry.studentId] = {
          ...outcome.repo,
          studentName:
            outcome.repo.studentName !== '-'
              ? outcome.repo.studentName
              : prev?.studentName || '-',
          lastPulledAt: outcome.repo.lastPulledAt ?? prev?.lastPulledAt ?? null,
        };
      }
    })
  );

  await writeCourseRepos(courseId, existingRegistry);
  return results;
}
