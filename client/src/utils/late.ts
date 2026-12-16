import type { LatePenaltyTier } from '../types';

const LATE_NOTE_REGEX = /\[Late submission:[^\]]*\]/g;

export function getLateMultiplier(tier: LatePenaltyTier): number {
  if (tier === 'WEEK_1') return 0.75;
  if (tier === 'OVER_WEEK_1') return 0.5;
  return 1;
}

export function applyLatePenalty(rawScore: number, tier: LatePenaltyTier): number {
  return Math.round(rawScore * getLateMultiplier(tier) * 100) / 100;
}

export function getLateBadgeLabel(tier: LatePenaltyTier | undefined, isCanvasLate: boolean): string {
  const effective = tier ?? (isCanvasLate ? 'WEEK_1' : 'NONE');
  if (effective === 'WEEK_1') return 'LATE -25%';
  if (effective === 'OVER_WEEK_1') return 'LATE -50%';
  if (isCanvasLate) return 'LATE (Waived)';
  return '';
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
