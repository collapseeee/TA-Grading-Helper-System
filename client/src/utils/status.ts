import type { SubmissionStatus } from '../types';

export interface StatusMeta {
  label: string;
  badgeClass: string;
  dotClass: string;
}

const STATUS_META: Record<SubmissionStatus, StatusMeta> = {
  CORRECT: {
    label: 'CORRECT',
    badgeClass: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
    dotClass: 'bg-emerald-400',
  },
  PENDING: {
    label: 'PENDING',
    badgeClass: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
    dotClass: 'bg-amber-400',
  },
  REVIEWED: {
    label: 'REVIEWED',
    badgeClass: 'bg-teal-500/15 text-teal-300 border-teal-500/30',
    dotClass: 'bg-teal-400',
  },
  COMPILE_ERROR: {
    label: 'COMPILE ERROR',
    badgeClass: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
    dotClass: 'bg-rose-400',
  },
  NO_MAIN: {
    label: 'NO MAIN',
    badgeClass: 'bg-orange-500/15 text-orange-300 border-orange-500/30',
    dotClass: 'bg-orange-400',
  },
  FIXING: {
    label: 'FIXING',
    badgeClass: 'bg-sky-500/15 text-sky-300 border-sky-500/30',
    dotClass: 'bg-sky-400',
  },
  ZERO_LATE: {
    label: 'ZERO LATE',
    badgeClass: 'bg-red-900/40 text-red-300 border-red-700/60',
    dotClass: 'bg-red-500',
  },
  COMPILED: {
    label: 'COMPILED',
    badgeClass: 'bg-indigo-500/15 text-indigo-300 border-indigo-500/30',
    dotClass: 'bg-indigo-400',
  },
  UNCOMPILED: {
    label: 'UNCOMPILED',
    badgeClass: 'bg-slate-700/60 text-slate-300 border-slate-600',
    dotClass: 'bg-slate-400',
  },
  MISSING: {
    label: 'MISSING',
    badgeClass: 'bg-zinc-800/80 text-zinc-400 border-zinc-600/60',
    dotClass: 'bg-zinc-500',
  },
};

export function getStatusMeta(status: SubmissionStatus): StatusMeta {
  return STATUS_META[status] ?? STATUS_META.UNCOMPILED;
}

export function isTriageStatus(status: SubmissionStatus): boolean {
  return status === 'COMPILE_ERROR' || status === 'NO_MAIN' || status === 'FIXING';
}
