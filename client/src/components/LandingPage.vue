<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import {
  ArrowRight,
  BookOpen,
  Calendar,
  CheckCircle2,
  Clock,
  FolderPlus,
  GraduationCap,
  Search,
  Trash2,
  Users,
  X,
} from 'lucide-vue-next';
import type { AssignmentSummary } from '../types';

const props = defineProps<{
  assignments: AssignmentSummary[];
}>();

const emit = defineEmits<{
  (e: 'open-assignment', id: string): void;
  (e: 'create-assignment'): void;
  (e: 'delete-assignment', item: AssignmentSummary): void;
}>();

const ALL_COURSES = '__ALL__';
const NO_COURSE = '__NO_COURSE__';

const search = ref('');
const selectedCourse = ref<string>(ALL_COURSES);

const courseOptions = computed(() => {
  const counts = new Map<string, number>();
  for (const a of props.assignments) {
    const course = a.courseName?.trim();
    if (!course) continue;
    counts.set(course, (counts.get(course) ?? 0) + 1);
  }
  return Array.from(counts.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([name, count]) => ({ name, count }));
});

const unassignedCount = computed(
  () => props.assignments.filter((a) => !a.courseName?.trim()).length
);

watch(
  () => [courseOptions.value, unassignedCount.value] as const,
  ([options, unassigned]) => {
    if (selectedCourse.value === ALL_COURSES) return;
    if (selectedCourse.value === NO_COURSE) {
      if (unassigned === 0) selectedCourse.value = ALL_COURSES;
      return;
    }
    if (!options.some((c) => c.name === selectedCourse.value)) {
      selectedCourse.value = ALL_COURSES;
    }
  }
);

const filteredAssignments = computed(() => {
  const q = search.value.trim().toLowerCase();
  return props.assignments.filter((a) => {
    const course = a.courseName?.trim() || '';
    if (selectedCourse.value === NO_COURSE) {
      if (course) return false;
    } else if (selectedCourse.value !== ALL_COURSES) {
      if (course !== selectedCourse.value) return false;
    }
    if (!q) return true;
    return a.name.toLowerCase().includes(q) || course.toLowerCase().includes(q);
  });
});

function toggleCourseFilter(courseName: string) {
  const normalized = courseName.trim();
  if (!normalized) return;
  selectedCourse.value = selectedCourse.value === normalized ? ALL_COURSES : normalized;
}

function clearFilters() {
  search.value = '';
  selectedCourse.value = ALL_COURSES;
}

function getCanvasPercent(item: AssignmentSummary): number {
  if (item.studentCount <= 0) return 0;
  return Math.round((item.checkedCount / item.studentCount) * 100);
}

function formatLastEdit(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '—';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 7) return `${diffDay}d ago`;
  return new Date(ts).toLocaleString();
}
</script>

<template>
  <main class="flex-1 overflow-y-auto bg-slate-950 px-6 py-8">
    <!-- Empty State -->
    <div
      v-if="assignments.length === 0"
      class="mx-auto flex max-w-lg flex-col items-center justify-center gap-4 py-20 text-center"
    >
      <div class="flex h-16 w-16 items-center justify-center rounded-2xl border border-amber-500/30 bg-amber-500/10 text-amber-400">
        <GraduationCap class="h-8 w-8" />
      </div>
      <div class="space-y-1.5">
        <h1 class="text-xl font-bold text-slate-100">Welcome to TA-GHS</h1>
        <p class="text-sm text-slate-400">
          Upload a Mango Canvas <code class="text-amber-300">submissions.zip</code> or unzipped folder and an optional authoritative <code class="text-emerald-300">.csv</code> to automatically extract, compile, execute, and grade student Java programs locally.
        </p>
      </div>
      <button
        type="button"
        class="inline-flex items-center gap-2 rounded-xl bg-amber-500 px-5 py-2.5 text-sm font-semibold text-slate-950 hover:bg-amber-400"
        @click="emit('create-assignment')"
      >
        <FolderPlus class="h-4 w-4" />
        Create First Assignment
      </button>
    </div>

    <!-- Assignment Directory -->
    <div v-else class="mx-auto max-w-5xl space-y-6">
      <div class="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 class="text-xl font-bold tracking-tight text-slate-100">Assignments</h1>
          <p class="mt-0.5 text-xs text-slate-400">
            Select an assignment to resume grading or monitor Mango Canvas check progress.
          </p>
        </div>

        <div class="flex flex-wrap items-center gap-2.5">
          <div class="relative">
            <Search class="pointer-events-none absolute top-2.5 left-3 h-3.5 w-3.5 text-slate-500" />
            <input
              v-model="search"
              type="text"
              placeholder="Search assignments or courses..."
              class="w-56 rounded-lg border border-slate-700 bg-slate-900 py-1.5 pr-3 pl-8 text-xs text-slate-100 placeholder-slate-500 focus:border-amber-500 focus:outline-none"
            />
          </div>

          <button
            type="button"
            class="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-amber-400"
            @click="emit('create-assignment')"
          >
            <FolderPlus class="h-3.5 w-3.5" />
            New Assignment
          </button>
        </div>
      </div>

      <!-- Course Filter Bar -->
      <div
        v-if="courseOptions.length > 0"
        data-testid="course-filter-bar"
        class="flex flex-wrap items-center gap-2"
      >
        <span class="text-[11px] font-medium text-slate-400">Course:</span>

        <button
          type="button"
          data-testid="course-filter-all"
          class="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors"
          :class="
            selectedCourse === ALL_COURSES
              ? 'border-sky-500/60 bg-sky-500/20 text-sky-200'
              : 'border-slate-700 bg-slate-900 text-slate-300 hover:border-slate-600 hover:text-slate-100'
          "
          @click="selectedCourse = ALL_COURSES"
        >
          <span>All Courses</span>
          <span class="rounded bg-slate-950/60 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
            {{ assignments.length }}
          </span>
        </button>

        <button
          v-for="c in courseOptions"
          :key="c.name"
          type="button"
          data-testid="course-filter-option"
          :title="c.name"
          class="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors"
          :class="
            selectedCourse === c.name
              ? 'border-sky-500/60 bg-sky-500/20 text-sky-200'
              : 'border-slate-700 bg-slate-900 text-slate-300 hover:border-slate-600 hover:text-slate-100'
          "
          @click="selectedCourse = c.name"
        >
          <BookOpen class="h-3 w-3 shrink-0 text-sky-400" />
          <span class="max-w-[240px] truncate">{{ c.name }}</span>
          <span class="rounded bg-slate-950/60 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
            {{ c.count }}
          </span>
        </button>

        <button
          v-if="unassignedCount > 0"
          type="button"
          data-testid="course-filter-none"
          class="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors"
          :class="
            selectedCourse === NO_COURSE
              ? 'border-sky-500/60 bg-sky-500/20 text-sky-200'
              : 'border-slate-700 bg-slate-900 text-slate-300 hover:border-slate-600 hover:text-slate-100'
          "
          @click="selectedCourse = NO_COURSE"
        >
          <span>No Course</span>
          <span class="rounded bg-slate-950/60 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
            {{ unassignedCount }}
          </span>
        </button>
      </div>

      <div
        v-if="filteredAssignments.length === 0"
        class="flex flex-col items-center justify-center gap-2.5 rounded-xl border border-slate-800 bg-slate-900/50 py-12 text-center text-xs text-slate-400"
      >
        <p v-if="search.trim() && selectedCourse !== ALL_COURSES">
          No assignments match "{{ search }}" in
          <span class="font-medium text-slate-200">
            {{ selectedCourse === NO_COURSE ? 'No Course' : selectedCourse }}
          </span>.
        </p>
        <p v-else-if="search.trim()">
          No assignments match "{{ search }}".
        </p>
        <p v-else>
          No assignments in
          <span class="font-medium text-slate-200">
            {{ selectedCourse === NO_COURSE ? 'No Course' : selectedCourse }}
          </span>.
        </p>
        <button
          type="button"
          data-testid="clear-filters-btn"
          class="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
          @click="clearFilters"
        >
          <X class="h-3 w-3" />
          Clear filters
        </button>
      </div>

      <div v-else class="grid grid-cols-1 gap-3.5 md:grid-cols-2">
        <div
          v-for="item in filteredAssignments"
          :key="item.id"
          role="button"
          tabindex="0"
          class="group flex cursor-pointer flex-col justify-between gap-4 rounded-xl border border-slate-800 bg-slate-900/75 p-4 transition-colors hover:border-amber-500/50 hover:bg-slate-900"
          @click="emit('open-assignment', item.id)"
          @keydown.enter="emit('open-assignment', item.id)"
        >
          <div class="flex items-start justify-between gap-3">
            <div class="min-w-0 flex-1">
              <div v-if="item.courseName" class="mb-1 flex items-center gap-1.5">
                <button
                  type="button"
                  data-testid="card-course-badge"
                  title="Filter by this course"
                  class="inline-flex max-w-full items-center gap-1 truncate rounded-md border px-1.5 py-0.5 text-[10px] font-medium transition-colors"
                  :class="
                    selectedCourse === item.courseName.trim()
                      ? 'border-sky-400/60 bg-sky-500/25 text-sky-200'
                      : 'border-sky-500/25 bg-sky-500/10 text-sky-300 hover:border-sky-400/50 hover:bg-sky-500/20'
                  "
                  @click.stop="toggleCourseFilter(item.courseName)"
                >
                  <BookOpen class="h-3 w-3 shrink-0" />
                  <span class="truncate">{{ item.courseName }}</span>
                </button>
              </div>
              <h2 class="truncate text-sm font-semibold text-slate-100 group-hover:text-amber-300">
                {{ item.name }}
              </h2>
              <div class="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-400">
                <span class="inline-flex items-center gap-1">
                  <Calendar class="h-3 w-3 text-slate-500" />
                  Due {{ new Date(item.dueDate).toLocaleDateString() }}
                </span>
                <span class="inline-flex items-center gap-1">
                  <Users class="h-3 w-3 text-slate-500" />
                  {{ item.studentCount }} student{{ item.studentCount === 1 ? '' : 's' }}
                </span>
                <span>Max {{ item.maxScore }} pts</span>
              </div>
            </div>

            <button
              type="button"
              class="rounded-lg p-1.5 text-slate-500 opacity-70 transition-colors hover:bg-rose-500/15 hover:text-rose-300 group-hover:opacity-100"
              title="Delete assignment"
              @click.stop="emit('delete-assignment', item)"
            >
              <Trash2 class="h-4 w-4" />
            </button>
          </div>

          <!-- Canvas Checked Progress -->
          <div class="space-y-1.5">
            <div class="flex items-center justify-between text-xs">
              <span class="inline-flex items-center gap-1.5 font-medium text-slate-300">
                <CheckCircle2
                  class="h-3.5 w-3.5"
                  :class="
                    getCanvasPercent(item) === 100 && item.studentCount > 0
                      ? 'text-emerald-400'
                      : 'text-amber-400'
                  "
                />
                Canvas Checked
              </span>
              <span class="font-mono font-semibold text-slate-100">
                {{ getCanvasPercent(item) }}%
                <span class="text-[11px] font-normal text-slate-400">
                  ({{ item.checkedCount }}/{{ item.studentCount }})
                </span>
              </span>
            </div>

            <div class="h-2 w-full overflow-hidden rounded-full bg-slate-800">
              <div
                class="h-full rounded-full transition-all duration-300"
                :class="
                  getCanvasPercent(item) === 100 && item.studentCount > 0
                    ? 'bg-emerald-500'
                    : getCanvasPercent(item) > 0
                    ? 'bg-amber-500'
                    : 'bg-slate-600'
                "
                :style="{ width: `${getCanvasPercent(item)}%` }"
              />
            </div>
          </div>

          <!-- Footer: Last Edit + Open -->
          <div class="flex items-center justify-between border-t border-slate-800/80 pt-3 text-[11px]">
            <span
              class="inline-flex items-center gap-1 text-slate-400"
              :title="new Date(item.updatedAt).toLocaleString()"
            >
              <Clock class="h-3 w-3 text-slate-500" />
              Last edit: {{ formatLastEdit(item.updatedAt) }}
            </span>

            <span class="inline-flex items-center gap-1 font-semibold text-amber-400 group-hover:translate-x-0.5 transition-transform">
              Open
              <ArrowRight class="h-3.5 w-3.5" />
            </span>
          </div>
        </div>
      </div>
    </div>
  </main>
</template>
