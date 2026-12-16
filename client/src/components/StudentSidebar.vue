<script setup lang="ts">
import { computed } from 'vue';
import { CheckCircle2, Clock, Search } from 'lucide-vue-next';
import type { SidebarFilter, StudentSubmission } from '../types';
import { formatDateTime24 } from '../utils/deadline';
import { getLateBadgeLabel } from '../utils/late';
import { getStatusMeta, isTriageStatus } from '../utils/status';

const props = defineProps<{
  students: StudentSubmission[];
  selectedStudentId: string | null;
  maxScore: number;
  searchQuery: string;
  activeFilter: SidebarFilter;
}>();

const emit = defineEmits<{
  (e: 'select', studentId: string): void;
  (e: 'update:searchQuery', value: string): void;
  (e: 'update:activeFilter', value: SidebarFilter): void;
}>();

const filterTabs = computed(() => {
  const counts = {
    all: props.students.length,
    pending: props.students.filter((s) => s.status === 'PENDING').length,
    reviewed: props.students.filter((s) => s.status === 'REVIEWED').length,
    correct: props.students.filter((s) => s.status === 'CORRECT').length,
    triage: props.students.filter((s) => isTriageStatus(s.status)).length,
    missing: props.students.filter((s) => s.status === 'MISSING').length,
    unchecked: props.students.filter((s) => !s.canvasSubmitted).length,
  };
  const tabs: Array<{ id: SidebarFilter; label: string; count: number }> = [
    { id: 'all', label: 'All', count: counts.all },
    { id: 'pending', label: 'Pending', count: counts.pending },
    { id: 'reviewed', label: 'Reviewed', count: counts.reviewed },
    { id: 'correct', label: 'Correct', count: counts.correct },
    { id: 'triage', label: 'Errors / Fixing', count: counts.triage },
    { id: 'unchecked', label: 'Unchecked', count: counts.unchecked },
  ];
  if (counts.missing > 0) {
    tabs.splice(4, 0, { id: 'missing', label: 'Missing', count: counts.missing });
  }
  return tabs;
});

const filteredStudents = computed(() => {
  const q = props.searchQuery.trim().toLowerCase();
  return props.students.filter((student) => {
    if (props.activeFilter === 'pending' && student.status !== 'PENDING') return false;
    if (props.activeFilter === 'reviewed' && student.status !== 'REVIEWED') return false;
    if (props.activeFilter === 'correct' && student.status !== 'CORRECT') return false;
    if (props.activeFilter === 'triage' && !isTriageStatus(student.status)) return false;
    if (props.activeFilter === 'missing' && student.status !== 'MISSING') return false;
    if (props.activeFilter === 'unchecked' && student.canvasSubmitted) return false;

    if (!q) return true;
    return (
      student.studentId.toLowerCase().includes(q) ||
      student.studentName.toLowerCase().includes(q)
    );
  });
});
</script>

<template>
  <aside class="flex h-full w-76 shrink-0 flex-col border-r border-slate-800 bg-slate-900/70">
    <div class="space-y-2.5 border-b border-slate-800 p-3">
      <div class="relative">
        <Search class="pointer-events-none absolute top-2.5 left-2.5 h-3.5 w-3.5 text-slate-500" />
        <input
          :value="searchQuery"
          type="text"
          placeholder="Search student ID or name..."
          class="w-full rounded-lg border border-slate-700 bg-slate-950 py-1.5 pr-3 pl-8 text-xs text-slate-100 placeholder-slate-500 focus:border-amber-500 focus:outline-none"
          @input="emit('update:searchQuery', ($event.target as HTMLInputElement).value)"
        />
      </div>

      <div class="flex flex-wrap gap-1">
        <button
          v-for="tab in filterTabs"
          :key="tab.id"
          type="button"
          class="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors"
          :class="
            activeFilter === tab.id
              ? 'bg-amber-500/20 text-amber-300 ring-1 ring-amber-500/40'
              : 'bg-slate-800/80 text-slate-400 hover:bg-slate-800 hover:text-slate-200'
          "
          @click="emit('update:activeFilter', tab.id)"
        >
          <span>{{ tab.label }}</span>
          <span class="rounded bg-slate-950/70 px-1 text-[10px] text-slate-300">
            {{ tab.count }}
          </span>
        </button>
      </div>
    </div>

    <div class="flex-1 divide-y divide-slate-800/70 overflow-y-auto">
      <div
        v-if="filteredStudents.length === 0"
        class="px-4 py-8 text-center text-xs text-slate-500"
      >
        No students match this filter.
      </div>

      <button
        v-for="student in filteredStudents"
        :key="student.studentId"
        type="button"
        class="flex w-full items-start justify-between gap-2 px-3 py-2.5 text-left transition-colors"
        :class="
          selectedStudentId === student.studentId
            ? 'bg-slate-800/90 ring-1 ring-inset ring-amber-500/50'
            : 'hover:bg-slate-800/40'
        "
        @click="emit('select', student.studentId)"
      >
        <div class="min-w-0 flex-1">
          <div class="flex items-center gap-1.5">
            <span class="font-mono text-xs font-semibold text-slate-100">
              {{ student.studentId }}
            </span>
            <span
              v-if="student.isCanvasLate || (student.latePenaltyTier && student.latePenaltyTier !== 'NONE')"
              class="inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-[9px] font-semibold"
              :class="
                student.latePenaltyTier === 'OVER_WEEK_1'
                  ? 'bg-red-500/20 text-red-300'
                  : student.latePenaltyTier === 'NONE'
                  ? 'bg-slate-700/70 text-slate-300'
                  : 'bg-rose-500/15 text-rose-300'
              "
              title="Canvas late submission"
            >
              <Clock class="h-2.5 w-2.5" />
              {{ getLateBadgeLabel(student.latePenaltyTier, student.isCanvasLate) }}
            </span>
          </div>
          <p class="truncate text-xs text-slate-400">
            {{ student.studentName }}
          </p>
          <p
            v-if="
              formatDateTime24(student.submittedAt) &&
              (student.submittedAtSource === 'canvas_api' || student.submittedAtSource === 'resubmit')
            "
            data-testid="sidebar-submitted-at"
            class="mt-0.5 font-mono text-[10px] text-slate-500"
            :title="`Submitted: ${formatDateTime24(student.submittedAt)}`"
          >
            {{ formatDateTime24(student.submittedAt) }}
          </p>
          <div class="mt-1.5 flex items-center gap-1.5">
            <span
              class="inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-semibold"
              :class="getStatusMeta(student.status).badgeClass"
            >
              <span
                class="h-1.5 w-1.5 rounded-full"
                :class="getStatusMeta(student.status).dotClass"
              />
              {{ getStatusMeta(student.status).label }}
            </span>
          </div>
        </div>

        <div class="flex shrink-0 flex-col items-end gap-1.5">
          <span
            class="rounded bg-slate-950 px-1.5 py-0.5 font-mono text-[11px] font-semibold"
            :class="student.score === null ? 'text-slate-500' : 'text-slate-200'"
          >
            {{ student.score === null ? '--' : student.score }}/{{ maxScore }}
          </span>
          <CheckCircle2
            v-if="student.canvasSubmitted"
            class="h-4 w-4 text-emerald-400"
            title="Checked on Mango Canvas"
          />
        </div>
      </button>
    </div>
  </aside>
</template>
