import fs from 'node:fs/promises';
import path from 'node:path';
import {
  CanvasSyncError,
  type CanvasRemoteSubmission,
  downloadCanvasAttachmentSafe,
  extractCanvasGradeSnapshot,
  fetchCanvasSubmissions,
} from './canvasSync.js';
import { resolveLatePenaltyTier, syncLateCommentNote } from './evaluator.js';
import {
  classifyStudentAssets,
  detectArchiveMagic,
  extractArchiveBufferRecursively,
  flattenRedundantFolders,
  isArchiveFilename,
  normalizeCanvasJavaSuffixes,
  writeSafeFile,
} from './ingestor.js';
import {
  getStudentProvenancePath,
  getStudentRawDir,
  writeJsonAtomic,
} from './store.js';
import type {
  AssignmentType,
  GradesDatabase,
  ProvenanceAttachmentRecord,
  StudentProvenanceManifest,
  StudentSubmission,
} from './types.js';

const DEFAULT_MAX_STUDENT_TOTAL_BYTES = 250 * 1024 * 1024;
const DOWNLOAD_CONCURRENCY = 4;

function resolveCanonicalStudentIdentity(remote: CanvasRemoteSubmission): {
  studentId: string;
  studentName: string;
  sisUserId: string | null;
} {
  const user = remote.user;
  const sisRaw = user?.sis_user_id?.trim() || null;
  const idSources = [
    user?.sis_user_id,
    user?.integration_id,
    user?.login_id,
    user?.name,
    user?.sortable_name,
    user?.short_name,
  ];

  let studentId: string | null = null;
  for (const field of idSources) {
    if (!field || typeof field !== 'string') continue;
    const match9 = field.match(/\b(\d{9})\b/);
    if (match9) {
      studentId = match9[1];
      break;
    }
  }

  if (!studentId && sisRaw) {
    const cleanSis = sisRaw.replace(/[^a-zA-Z0-9._-]/g, '_');
    if (cleanSis) studentId = cleanSis;
  }
  if (!studentId) {
    studentId = `canvas_${String(remote.user_id)}`;
  }

  const rawName = user?.name?.trim() || user?.short_name?.trim() || '';
  const escapedId = studentId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const cleanedName = rawName.replace(new RegExp(`^${escapedId}[\\s_:-]*`), '').trim();

  return {
    studentId,
    studentName: cleanedName || rawName || '-',
    sisUserId: sisRaw,
  };
}

function stripHtmlToPlainText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function sanitizeSafeExternalUrl(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

function sanitizeAttachmentBaseName(rawName: string | null | undefined, fallbackId: string): string {
  const leaf = path.posix.basename((rawName || '').replace(/\\/g, '/').trim());
  const cleaned = leaf.replace(/[\x00-\x1f<>:"|?*]/g, '_').replace(/[\s.]+$/g, '');
  return cleaned || `attachment_${fallbackId}`;
}

async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  let nextIdx = 0;
  const runnerCount = Math.min(concurrency, items.length);
  const runners = Array.from({ length: runnerCount }, async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) break;
      await worker(items[idx]);
    }
  });
  await Promise.all(runners);
}

export interface PullCanvasSubmissionsResult {
  students: GradesDatabase;
  warnings: string[];
  totalRemoteSubmissions: number;
  submittedCount: number;
  missingCount: number;
}

export async function pullCanvasAssignmentSubmissions(params: {
  assignmentId: string;
  baseUrl: string;
  courseId: string;
  canvasAssignmentId: string;
  apiToken: string;
  assignmentType: AssignmentType;
  dueDate: string;
  fetchImpl?: typeof fetch;
  maxAttachmentBytes?: number;
  maxStudentTotalBytes?: number;
}): Promise<PullCanvasSubmissionsResult> {
  const expectedCanvasOrigin = new URL(params.baseUrl).origin;
  const remoteSubmissions = await fetchCanvasSubmissions({
    baseUrl: expectedCanvasOrigin,
    courseId: params.courseId,
    canvasAssignmentId: params.canvasAssignmentId,
    apiToken: params.apiToken,
    fetchImpl: params.fetchImpl,
  });

  const warnings: string[] = [];
  const students: GradesDatabase = {};
  const usedStudentIds = new Map<string, string>();

  const maxStudentTotalBytes =
    params.maxStudentTotalBytes ?? DEFAULT_MAX_STUDENT_TOTAL_BYTES;
  const pulledAt = new Date().toISOString();

  // Filter out Canvas's built-in "Test Student" fake account
  const validRemote = remoteSubmissions.filter((sub) => {
    const name = sub.user?.name?.trim().toLowerCase();
    return name !== 'test student';
  });

  const resolvedRecords = validRemote.map((remote) => {
    const canvasUserId = String(remote.user_id);
    const identity = resolveCanonicalStudentIdentity(remote);
    let studentId = identity.studentId;

    const existingOwner = usedStudentIds.get(studentId);
    if (existingOwner && existingOwner !== canvasUserId) {
      warnings.push(
        `ID collision detected for ${studentId} (Canvas users ${existingOwner} & ${canvasUserId}); disambiguated to ${studentId}_${canvasUserId}.`
      );
      studentId = `${studentId}_${canvasUserId}`;
    }
    usedStudentIds.set(studentId, canvasUserId);

    return {
      remote,
      canvasUserId,
      studentId,
      studentName: identity.studentName,
      sisUserId: identity.sisUserId,
    };
  });

  let submittedCount = 0;
  let missingCount = 0;

  await runWithConcurrency(resolvedRecords, DOWNLOAD_CONCURRENCY, async (rec) => {
    const { remote, canvasUserId, studentId, studentName, sisUserId } = rec;
    const attachments = Array.isArray(remote.attachments) ? remote.attachments : [];
    const plainTextBody =
      typeof remote.body === 'string' && remote.body.trim()
        ? stripHtmlToPlainText(remote.body)
        : null;
    const safeUrl =
      remote.submission_type === 'online_url' ? sanitizeSafeExternalUrl(remote.url) : null;

    const parsedSubTs = remote.submitted_at ? Date.parse(remote.submitted_at) : NaN;
    const submittedAt = Number.isFinite(parsedSubTs)
      ? new Date(parsedSubTs).toISOString()
      : null;

    const isUnsubmitted =
      (remote.workflow_state === 'unsubmitted' &&
        attachments.length === 0 &&
        !plainTextBody &&
        !safeUrl) ||
      (!submittedAt && attachments.length === 0 && !plainTextBody && !safeUrl);

    if (isUnsubmitted) {
      missingCount++;
      students[studentId] = {
        studentId,
        studentName,
        canvasUserId,
        isCanvasLate: false,
        latePenaltyTier: 'NONE',
        submittedAt: null,
        submittedAtSource: 'canvas_api',
        secondsLate: null,
        status: 'MISSING',
        javaFiles: [],
        csvFiles: [],
        imageFiles: [],
        pdfFiles: [],
        documentFiles: [],
        detectedMainClasses: [],
        selectedMainClass: null,
        submissionType: remote.submission_type ?? null,
        submittedText: null,
        submittedUrl: null,
        attempt: typeof remote.attempt === 'number' ? remote.attempt : null,
        canvasGroupName: remote.group?.name?.trim() || null,
        provenanceAvailable: false,
        execution: null,
        resubmissionDeadline: null,
        score: null,
        comment: '',
        canvasSubmitted: false,
        updatedAt: pulledAt,
      };
      return;
    }

    submittedCount++;
    const rawDir = getStudentRawDir(params.assignmentId, studentId);
    await fs.rm(rawDir, { recursive: true, force: true });
    await fs.mkdir(rawDir, { recursive: true });

    const seenNames = new Set<string>();
    const provenanceAttachments: ProvenanceAttachmentRecord[] = [];
    const studentNotes: string[] = [];
    let studentBytes = 0;

    for (const att of attachments) {
      const attId = String(att.id ?? '0');
      let saveName = sanitizeAttachmentBaseName(att.display_name || att.filename, attId);
      if (seenNames.has(saveName.toLowerCase())) {
        saveName = `${attId}_${saveName}`;
      }
      seenNames.add(saveName.toLowerCase());

      try {
        const dl = await downloadCanvasAttachmentSafe({
          url: att.url,
          expectedCanvasOrigin,
          apiToken: params.apiToken,
          maxBytes: params.maxAttachmentBytes,
          fetchImpl: params.fetchImpl,
        });

        studentBytes += dl.sizeBytes;
        if (studentBytes > maxStudentTotalBytes) {
          throw new CanvasSyncError(
            `Total downloads for ${studentId} exceed ${Math.round(maxStudentTotalBytes / (1024 * 1024))} MB.`,
            413
          );
        }

        const isArchive =
          isArchiveFilename(saveName) || detectArchiveMagic(dl.buffer) !== null;
        if (isArchive) {
          const ok = await extractArchiveBufferRecursively(dl.buffer, rawDir, saveName);
          if (!ok) {
            studentNotes.push(
              `[System: Failed to extract archive "${saveName}" — archive may be corrupt, encrypted, or unsupported]`
            );
          }
        } else {
          await writeSafeFile(rawDir, saveName, dl.buffer);
        }

        provenanceAttachments.push({
          attachmentId: attId,
          originalDisplayName: att.display_name || att.filename || saveName,
          savedRelPath: saveName,
          sizeBytes: dl.sizeBytes,
          contentType: dl.contentType,
          sha256: dl.sha256,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Download failed';
        warnings.push(`${studentId} (${saveName}): ${msg}`);
        studentNotes.push(`[System: Failed to download "${saveName}": ${msg}]`);
      }
    }

    await flattenRedundantFolders(rawDir);
    if (params.assignmentType === 'coding') {
      await normalizeCanvasJavaSuffixes(rawDir);
    }

    const assets = await classifyStudentAssets(rawDir);
    const isCanvasLate = Boolean(remote.late);
    const secondsLate =
      typeof remote.seconds_late === 'number' && Number.isFinite(remote.seconds_late)
        ? remote.seconds_late
        : null;

    const latePenaltyTier = resolveLatePenaltyTier(
      { isCanvasLate, submittedAt, secondsLate, latePenaltyTier: 'NONE' },
      params.dueDate
    );

    const manifest: StudentProvenanceManifest = {
      studentId,
      canvasUserId,
      sisUserId,
      canvasCourseId: String(params.courseId),
      canvasAssignmentId: String(params.canvasAssignmentId),
      attempt: typeof remote.attempt === 'number' ? remote.attempt : null,
      submissionType: remote.submission_type ?? null,
      submittedAt,
      late: isCanvasLate,
      secondsLate,
      groupId: remote.group?.id !== undefined ? String(remote.group.id) : null,
      groupName: remote.group?.name?.trim() || null,
      pulledAt,
      attachments: provenanceAttachments,
    };
    await writeJsonAtomic(getStudentProvenancePath(params.assignmentId, studentId), manifest);

    students[studentId] = {
      studentId,
      studentName,
      canvasUserId,
      isCanvasLate,
      latePenaltyTier,
      submittedAt,
      submittedAtSource: 'canvas_api',
      secondsLate,
      status: params.assignmentType === 'written' ? 'PENDING' : 'UNCOMPILED',
      javaFiles: assets.javaFiles,
      csvFiles: assets.csvFiles,
      imageFiles: assets.imageFiles,
      pdfFiles: assets.pdfFiles,
      documentFiles: assets.documentFiles,
      detectedMainClasses: [],
      selectedMainClass: null,
      submissionType: remote.submission_type ?? null,
      submittedText: plainTextBody,
      submittedUrl: safeUrl,
      attempt: typeof remote.attempt === 'number' ? remote.attempt : null,
      canvasGroupName: remote.group?.name?.trim() || null,
      provenanceAvailable: true,
      execution: null,
      resubmissionDeadline: null,
      score: null,
      comment: studentNotes.join('\n'),
      canvasSubmitted: false,
      updatedAt: pulledAt,
    };
  });

  return {
    students,
    warnings,
    totalRemoteSubmissions: validRemote.length,
    submittedCount,
    missingCount,
  };
}

export async function ingestSingleCanvasSubmissionFiles(params: {
  assignmentId: string;
  studentId: string;
  existingStudent: StudentSubmission;
  remote: CanvasRemoteSubmission;
  baseUrl: string;
  courseId: string;
  canvasAssignmentId: string;
  apiToken: string;
  assignmentType: AssignmentType;
  dueDate: string;
  fetchImpl?: typeof fetch;
  maxAttachmentBytes?: number;
  maxStudentTotalBytes?: number;
}): Promise<{ student: StudentSubmission; warnings: string[] }> {
  const { remote, studentId, existingStudent } = params;
  const expectedCanvasOrigin = new URL(params.baseUrl).origin;
  const maxStudentTotalBytes =
    params.maxStudentTotalBytes ?? DEFAULT_MAX_STUDENT_TOTAL_BYTES;
  const pulledAt = new Date().toISOString();
  const warnings: string[] = [];

  const canvasUserId = String(remote.user?.id ?? remote.user_id ?? existingStudent.canvasUserId ?? '');
  const sisUserId = remote.user?.sis_user_id?.trim() || null;
  const attachments = Array.isArray(remote.attachments) ? remote.attachments : [];
  const plainTextBody =
    typeof remote.body === 'string' && remote.body.trim()
      ? stripHtmlToPlainText(remote.body)
      : null;
  const safeUrl = sanitizeSafeExternalUrl(remote.url);

  const rawDir = getStudentRawDir(params.assignmentId, studentId);
  await fs.rm(rawDir, { recursive: true, force: true });
  await fs.mkdir(rawDir, { recursive: true });

  const seenNames = new Set<string>();
  const provenanceAttachments: ProvenanceAttachmentRecord[] = [];
  const systemNotes: string[] = [];
  let studentBytes = 0;

  for (const att of attachments) {
    const attId = String(att.id ?? '0');
    let saveName = sanitizeAttachmentBaseName(att.display_name || att.filename, attId);
    if (seenNames.has(saveName.toLowerCase())) {
      saveName = `${attId}_${saveName}`;
    }
    seenNames.add(saveName.toLowerCase());

    try {
      const dl = await downloadCanvasAttachmentSafe({
        url: att.url,
        expectedCanvasOrigin,
        apiToken: params.apiToken,
        maxBytes: params.maxAttachmentBytes,
        fetchImpl: params.fetchImpl,
      });

      studentBytes += dl.sizeBytes;
      if (studentBytes > maxStudentTotalBytes) {
        throw new CanvasSyncError(
          `Total downloads for ${studentId} exceed ${Math.round(maxStudentTotalBytes / (1024 * 1024))} MB.`,
          413
        );
      }

      const isArchive =
        isArchiveFilename(saveName) || detectArchiveMagic(dl.buffer) !== null;
      if (isArchive) {
        const ok = await extractArchiveBufferRecursively(dl.buffer, rawDir, saveName);
        if (!ok) {
          systemNotes.push(
            `[System: Failed to extract archive "${saveName}" — archive may be corrupt, encrypted, or unsupported]`
          );
        }
      } else {
        await writeSafeFile(rawDir, saveName, dl.buffer);
      }

      provenanceAttachments.push({
        attachmentId: attId,
        originalDisplayName: att.display_name || att.filename || saveName,
        savedRelPath: saveName,
        sizeBytes: dl.sizeBytes,
        contentType: dl.contentType,
        sha256: dl.sha256,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Download failed';
      warnings.push(`${studentId} (${saveName}): ${msg}`);
      systemNotes.push(`[System: Failed to download "${saveName}": ${msg}]`);
    }
  }

  await flattenRedundantFolders(rawDir);
  if (params.assignmentType === 'coding') {
    await normalizeCanvasJavaSuffixes(rawDir);
  }

  const assets = await classifyStudentAssets(rawDir);
  const parsedSubTs = remote.submitted_at ? Date.parse(remote.submitted_at) : NaN;
  const submittedAt = Number.isFinite(parsedSubTs)
    ? new Date(parsedSubTs).toISOString()
    : null;
  const dueMs = Date.parse(params.dueDate);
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
    params.dueDate
  );

  const canvasGrade = extractCanvasGradeSnapshot(remote, pulledAt);

  const manifest: StudentProvenanceManifest = {
    studentId,
    canvasUserId,
    sisUserId,
    canvasCourseId: String(params.courseId),
    canvasAssignmentId: String(params.canvasAssignmentId),
    attempt: typeof remote.attempt === 'number' ? remote.attempt : null,
    submissionType: remote.submission_type ?? null,
    submittedAt,
    late: isCanvasLate,
    secondsLate,
    groupId: remote.group?.id !== undefined ? String(remote.group.id) : null,
    groupName: remote.group?.name?.trim() || null,
    pulledAt,
    attachments: provenanceAttachments,
  };
  await writeJsonAtomic(getStudentProvenancePath(params.assignmentId, studentId), manifest);

  const baseComment = [existingStudent.comment?.trim() || '', ...systemNotes]
    .filter(Boolean)
    .join('\n');
  const updatedComment = syncLateCommentNote(baseComment, latePenaltyTier);

  const updated: StudentSubmission = {
    ...existingStudent,
    ...(canvasUserId ? { canvasUserId } : {}),
    isCanvasLate,
    latePenaltyTier,
    submittedAt,
    submittedAtSource: 'canvas_api',
    secondsLate,
    canvasGrade,
    status: params.assignmentType === 'written' ? 'PENDING' : 'UNCOMPILED',
    javaFiles: assets.javaFiles,
    csvFiles: assets.csvFiles,
    imageFiles: assets.imageFiles,
    pdfFiles: assets.pdfFiles,
    documentFiles: assets.documentFiles,
    detectedMainClasses: [],
    selectedMainClass: null,
    submissionType: remote.submission_type ?? null,
    submittedText: plainTextBody,
    submittedUrl: safeUrl,
    attempt: typeof remote.attempt === 'number' ? remote.attempt : null,
    canvasGroupName: remote.group?.name?.trim() || null,
    provenanceAvailable: true,
    execution: null,
    comment: updatedComment,
    updatedAt: pulledAt,
  };

  return { student: updated, warnings };
}
