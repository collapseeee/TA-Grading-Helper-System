import type { AssignmentConfig, LatePenaltyTier, StudentSubmission } from './types.js';

export const ONE_WEEK_MS = 7 * 24 * 60 * 60 * 1000;
export const ONE_WEEK_SECONDS = 7 * 24 * 60 * 60;
const LATE_NOTE_REGEX = /\[Late submission:[^\]]*\]/g;

export function normalizeOutput(text: string, trimWs: boolean): string {
  let out = text.replace(/\r\n/g, '\n');
  if (trimWs) {
    out = out
      .split('\n')
      .map((line) => line.replace(/[ \t]+$/g, ''))
      .join('\n')
      .replace(/\n+$/g, '');
  }
  return out;
}

export function resolveLatePenaltyTier(
  student: Pick<
    StudentSubmission,
    'isCanvasLate' | 'submittedAt' | 'secondsLate' | 'latePenaltyTier' | 'latePenaltyManual'
  >,
  dueDate: string
): LatePenaltyTier {
  if (student.latePenaltyManual && student.latePenaltyTier) {
    return student.latePenaltyTier;
  }
  if (!student.isCanvasLate) {
    return 'NONE';
  }

  if (
    typeof student.secondsLate === 'number' &&
    Number.isFinite(student.secondsLate) &&
    student.secondsLate > 0
  ) {
    return student.secondsLate > ONE_WEEK_SECONDS ? 'OVER_WEEK_1' : 'WEEK_1';
  }

  const dueMs = Date.parse(dueDate);
  const subMs = student.submittedAt ? Date.parse(student.submittedAt) : NaN;
  if (Number.isFinite(dueMs) && Number.isFinite(subMs) && subMs > dueMs) {
    return subMs - dueMs > ONE_WEEK_MS ? 'OVER_WEEK_1' : 'WEEK_1';
  }

  // Fallback for _LATE_ entries lacking a reliable timestamp after dueDate
  return 'WEEK_1';
}

export function getLateMultiplier(tier: LatePenaltyTier): number {
  if (tier === 'WEEK_1') return 0.75;
  if (tier === 'OVER_WEEK_1') return 0.5;
  return 1;
}

export function applyLatePenalty(rawScore: number, tier: LatePenaltyTier): number {
  return Math.round(rawScore * getLateMultiplier(tier) * 100) / 100;
}

export function formatLateNote(tier: LatePenaltyTier): string {
  if (tier === 'WEEK_1') return '[Late submission: -25% (≤ 1 week)]';
  if (tier === 'OVER_WEEK_1') return '[Late submission: -50% (> 1 week)]';
  return '';
}

export function syncLateCommentNote(comment: string, tier: LatePenaltyTier): string {
  const cleaned = comment
    .replace(LATE_NOTE_REGEX, '')
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line, idx, arr) => {
      if (line.trim() !== '') return true;
      return idx > 0 && idx < arr.length - 1 && arr[idx - 1].trim() !== '';
    })
    .join('\n')
    .trim();

  const note = formatLateNote(tier);
  if (!note) return cleaned;
  return cleaned ? `${cleaned}\n${note}` : note;
}

export function evaluateOutput(
  student: StudentSubmission,
  assignment: AssignmentConfig
): void {
  const exec = student.execution;
  if (!exec || !exec.compileSuccess) {
    return;
  }

  student.latePenaltyTier = resolveLatePenaltyTier(student, assignment.dueDate);

  const effectiveStdin = student.customStdin ?? assignment.stdinInput ?? '';
  const useCleanStdout =
    effectiveStdin.trim().length > 0 && assignment.stripInteractivePrompts !== false;
  const candidateStdout = useCleanStdout
    ? (exec.cleanStdout ?? exec.stdout)
    : (exec.rawStdout ?? exec.stdout);

  const actualNormalized = normalizeOutput(candidateStdout, assignment.normalizeWhitespace);
  const expectedNormalized = normalizeOutput(
    assignment.expectedOutput,
    assignment.normalizeWhitespace
  );

  if (!exec.timedOut && exec.exitCode === 0 && actualNormalized === expectedNormalized) {
    student.status = 'CORRECT';
    student.score = applyLatePenalty(assignment.maxScore, student.latePenaltyTier);
    student.comment = syncLateCommentNote(student.comment, student.latePenaltyTier);
  } else {
    student.status = 'PENDING';
    student.score = null;
  }
  student.updatedAt = new Date().toISOString();
}
