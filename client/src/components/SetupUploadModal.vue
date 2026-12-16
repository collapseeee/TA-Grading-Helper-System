<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import {
  CloudDownload,
  Code2,
  FileArchive,
  FileSpreadsheet,
  FolderOpen,
  Loader2,
  PenTool,
  RefreshCw,
  Settings2,
  Upload,
  X,
} from 'lucide-vue-next';
import {
  fetchCanvasAssignmentMeta,
  fetchCanvasAssignments,
  fetchCanvasCourses,
  setupAssignment,
  setupCanvasAssignment,
  updateAssignment,
} from '../api/client';
import type {
  AppStatePayload,
  AssignmentConfig,
  AssignmentType,
  CanvasAssignmentSummary,
  CanvasCourseSummary,
} from '../types';
import { getTodayBeforeMidnightIso } from '../utils/deadline';
import DeadlinePicker from './DeadlinePicker.vue';

const props = defineProps<{
  open: boolean;
  mode: 'create' | 'edit';
  assignment: AssignmentConfig | null;
  hasSavedCanvasToken?: boolean;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'completed', payload: AppStatePayload): void;
}>();

const name = ref('');
const assignmentType = ref<AssignmentType>('coding');
const dueDate = ref('');
const maxScore = ref(10);
const expectedOutput = ref('');
const authoritativeCsvName = ref('data.csv');
const cliArgs = ref('');
const stdinInput = ref('');
const timeoutMs = ref(5000);
const normalizeWhitespace = ref(true);
const canvasAssignmentUrl = ref('');
const rerunAllOnSave = ref(true);

const submissionMode = ref<'canvas' | 'zip' | 'folder'>('zip');
const submissionZip = ref<File | null>(null);
const submissionFolderFiles = ref<File[]>([]);
const referenceCsv = ref<File | null>(null);

// Canvas Direct Pull Picker state
const canvasBaseUrl = ref('https://mango.cmu.ac.th');
const canvasInlineToken = ref('');
const saveInlineToken = ref(true);
const canvasCourses = ref<CanvasCourseSummary[]>([]);
const canvasAssignments = ref<CanvasAssignmentSummary[]>([]);
const selectedCourseId = ref('');
const selectedCanvasAssignmentId = ref('');
const loadingCourses = ref(false);
const loadingAssignments = ref(false);
const loadingMeta = ref(false);
const pickerNotice = ref('');

const ALWAYS_IGNORED_FOLDER_SEGMENTS = new Set([
  '__macosx',
  '.idea',
  '.vscode',
  '.git',
  'node_modules',
]);

const BUILD_OUTPUT_SEGMENTS = new Set(['bin', 'target', 'build']);

const folderSummaryLabel = computed(() => {
  if (submissionFolderFiles.value.length === 0) {
    return 'Choose extracted submissions folder...';
  }
  const firstRel = submissionFolderFiles.value[0].webkitRelativePath || '';
  const rootName = firstRel.split('/')[0] || 'Selected folder';
  return `${rootName} (${submissionFolderFiles.value.length} files)`;
});

const submitting = ref(false);
const errorMessage = ref('');

watch(
  () => [props.open, props.mode, props.assignment] as const,
  ([isOpen, mode, existing]) => {
    if (!isOpen) return;
    errorMessage.value = '';
    submissionMode.value = 'zip';
    submissionZip.value = null;
    submissionFolderFiles.value = [];
    referenceCsv.value = null;

    if (mode === 'edit' && existing) {
      name.value = existing.name;
      assignmentType.value = existing.assignmentType ?? 'coding';
      dueDate.value = existing.dueDate;
      maxScore.value = existing.maxScore;
      expectedOutput.value = existing.expectedOutput;
      authoritativeCsvName.value = existing.authoritativeCsvName;
      cliArgs.value = existing.cliArgs.join(' ');
      stdinInput.value = existing.stdinInput;
      timeoutMs.value = existing.timeoutMs;
      normalizeWhitespace.value = existing.normalizeWhitespace;
      rerunAllOnSave.value = true;
    } else {
      name.value = '';
      assignmentType.value = 'coding';
      submissionMode.value = props.hasSavedCanvasToken ? 'canvas' : 'zip';
      dueDate.value = getTodayBeforeMidnightIso();
      maxScore.value = 10;
      expectedOutput.value = '';
      authoritativeCsvName.value = '';
      cliArgs.value = '';
      stdinInput.value = '';
      timeoutMs.value = 5000;
      normalizeWhitespace.value = true;
      canvasAssignmentUrl.value = '';
      canvasInlineToken.value = '';
      saveInlineToken.value = true;
      canvasAssignments.value = [];
      selectedCourseId.value = '';
      selectedCanvasAssignmentId.value = '';
      pickerNotice.value = '';
      if (props.hasSavedCanvasToken && canvasCourses.value.length === 0) {
        void loadCanvasCoursesList();
      }
    }
  },
  { immediate: true }
);

function onZipSelected(event: Event) {
  const input = event.target as HTMLInputElement;
  submissionZip.value = input.files?.[0] ?? null;
}

function isIgnoredClientFile(file: File): boolean {
  const rel = (file.webkitRelativePath || file.name).replace(/\\/g, '/');
  const segments = rel.split('/').filter(Boolean);
  const lowerName = file.name.toLowerCase();
  if (lowerName.startsWith('._')) return true;
  if (lowerName === '.ds_store' || lowerName === 'thumbs.db') return true;
  if (lowerName.endsWith('.class') || lowerName.endsWith('.jar')) return true;

  const isJava = lowerName.endsWith('.java');
  for (const seg of segments) {
    const lowerSeg = seg.toLowerCase();
    if (ALWAYS_IGNORED_FOLDER_SEGMENTS.has(lowerSeg)) return true;
    if (!isJava && BUILD_OUTPUT_SEGMENTS.has(lowerSeg)) return true;
  }
  return false;
}

function onFolderSelected(event: Event) {
  const input = event.target as HTMLInputElement;
  const list = input.files ? Array.from(input.files) : [];
  submissionFolderFiles.value = list.filter((f) => !isIgnoredClientFile(f));
}

function onCsvSelected(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0] ?? null;
  referenceCsv.value = file;
  if (file && !authoritativeCsvName.value.trim()) {
    authoritativeCsvName.value = file.name;
  }
}

async function loadCanvasCoursesList() {
  loadingCourses.value = true;
  pickerNotice.value = '';
  try {
    const res = await fetchCanvasCourses(canvasBaseUrl.value.trim() || undefined);
    canvasCourses.value = res.courses;
    if (res.baseUrl) canvasBaseUrl.value = res.baseUrl;
  } catch (err) {
    pickerNotice.value = (err as Error).message;
  } finally {
    loadingCourses.value = false;
  }
}

async function onCourseSelected(event: Event) {
  const courseId = (event.target as HTMLSelectElement).value;
  selectedCourseId.value = courseId;
  selectedCanvasAssignmentId.value = '';
  canvasAssignments.value = [];
  if (!courseId) return;

  loadingAssignments.value = true;
  pickerNotice.value = '';
  try {
    const res = await fetchCanvasAssignments(
      courseId,
      canvasBaseUrl.value.trim() || undefined
    );
    canvasAssignments.value = res.assignments;
  } catch (err) {
    pickerNotice.value = (err as Error).message;
  } finally {
    loadingAssignments.value = false;
  }
}

function applyCanvasMetaToForm(meta: CanvasAssignmentSummary & { htmlUrl?: string; normalizedUrl?: string }) {
  if (meta.name) name.value = meta.name;
  if (meta.dueAt) {
    const ts = Date.parse(meta.dueAt);
    if (!Number.isNaN(ts)) dueDate.value = new Date(ts).toISOString();
  }
  if (meta.pointsPossible && meta.pointsPossible > 0) {
    maxScore.value = meta.pointsPossible;
  }
  const url = meta.normalizedUrl || meta.htmlUrl;
  if (url) canvasAssignmentUrl.value = url;
}

function onCanvasAssignmentSelected(event: Event) {
  const id = (event.target as HTMLSelectElement).value;
  selectedCanvasAssignmentId.value = id;
  const chosen = canvasAssignments.value.find((a) => a.id === id);
  if (chosen) {
    applyCanvasMetaToForm(chosen);
  }
}

async function handleAutoFillFromUrl() {
  if (!canvasAssignmentUrl.value.trim()) return;
  loadingMeta.value = true;
  pickerNotice.value = '';
  try {
    const meta = await fetchCanvasAssignmentMeta(canvasAssignmentUrl.value.trim());
    applyCanvasMetaToForm(meta);
  } catch (err) {
    pickerNotice.value = (err as Error).message;
  } finally {
    loadingMeta.value = false;
  }
}

async function handleSubmit() {
  errorMessage.value = '';
  if (!name.value.trim()) {
    errorMessage.value = 'Assignment name is required.';
    return;
  }

  const isoDueDate = dueDate.value || getTodayBeforeMidnightIso();

  submitting.value = true;
  try {
    if (props.mode === 'create') {
      if (submissionMode.value === 'canvas') {
        if (!canvasAssignmentUrl.value.trim()) {
          errorMessage.value = 'Select a Canvas assignment or paste its Mango Canvas URL.';
          submitting.value = false;
          return;
        }
        if (!props.hasSavedCanvasToken && !canvasInlineToken.value.trim()) {
          errorMessage.value = 'Enter your Mango Canvas personal access token to pull submissions.';
          submitting.value = false;
          return;
        }
        const result = await setupCanvasAssignment({
          name: name.value.trim(),
          assignmentType: assignmentType.value,
          dueDate: isoDueDate,
          maxScore: Number(maxScore.value),
          expectedOutput: expectedOutput.value,
          authoritativeCsvName: authoritativeCsvName.value.trim(),
          cliArgs: cliArgs.value,
          stdinInput: stdinInput.value,
          timeoutMs: Number(timeoutMs.value),
          normalizeWhitespace: normalizeWhitespace.value,
          canvasAssignmentUrl: canvasAssignmentUrl.value.trim(),
          apiToken: canvasInlineToken.value.trim() || undefined,
          saveToken: saveInlineToken.value,
          referenceCsv: assignmentType.value === 'coding' ? referenceCsv.value : null,
        });
        emit('completed', result);
        return;
      }

      if (submissionMode.value === 'zip' && !submissionZip.value) {
        errorMessage.value = 'Please select submission.zip from Mango Canvas.';
        submitting.value = false;
        return;
      }
      if (submissionMode.value === 'folder' && submissionFolderFiles.value.length === 0) {
        errorMessage.value = 'Please select an extracted submissions folder containing student files.';
        submitting.value = false;
        return;
      }
      const result = await setupAssignment({
        name: name.value.trim(),
        assignmentType: assignmentType.value,
        dueDate: isoDueDate,
        maxScore: Number(maxScore.value),
        expectedOutput: expectedOutput.value,
        authoritativeCsvName: authoritativeCsvName.value.trim(),
        cliArgs: cliArgs.value,
        stdinInput: stdinInput.value,
        timeoutMs: Number(timeoutMs.value),
        normalizeWhitespace: normalizeWhitespace.value,
        canvasAssignmentUrl: canvasAssignmentUrl.value.trim() || undefined,
        submissionZip: submissionMode.value === 'zip' ? submissionZip.value : null,
        submissionFolderFiles:
          submissionMode.value === 'folder' ? submissionFolderFiles.value : undefined,
        referenceCsv: assignmentType.value === 'coding' ? referenceCsv.value : null,
      });
      emit('completed', result);
    } else if (props.assignment) {
      const result = await updateAssignment(props.assignment.id, {
        name: name.value.trim(),
        dueDate: isoDueDate,
        maxScore: Number(maxScore.value),
        expectedOutput: expectedOutput.value,
        authoritativeCsvName: authoritativeCsvName.value.trim(),
        cliArgs: cliArgs.value,
        stdinInput: stdinInput.value,
        timeoutMs: Number(timeoutMs.value),
        normalizeWhitespace: normalizeWhitespace.value,
        rerunAll: rerunAllOnSave.value,
      });
      emit('completed', result);
    }
  } catch (err) {
    errorMessage.value = (err as Error).message;
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <div
    v-if="open"
    class="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
  >
    <div
      class="flex max-h-[92vh] w-full max-w-3xl flex-col overflow-hidden rounded-xl border border-slate-700 bg-slate-900 shadow-2xl"
    >
      <div class="flex items-center justify-between border-b border-slate-800 px-5 py-4">
        <div class="flex items-center gap-2.5">
          <div class="flex h-9 w-9 items-center justify-center rounded-lg bg-amber-500/15 text-amber-400">
            <Upload v-if="mode === 'create'" class="h-5 w-5" />
            <Settings2 v-else class="h-5 w-5" />
          </div>
          <div>
            <h2 class="text-base font-semibold text-slate-100">
              {{ mode === 'create' ? 'New Assignment Setup & Ingestion' : 'Edit Assignment Settings' }}
            </h2>
            <p class="text-xs text-slate-400">
              {{
                mode === 'create'
                  ? 'Upload Mango Canvas submission.zip and configure automated compilation & evaluation.'
                  : 'Update runner parameters, expected output, or scoring settings.'
              }}
            </p>
          </div>
        </div>
        <button
          type="button"
          class="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
          :disabled="submitting"
          @click="emit('close')"
        >
          <X class="h-5 w-5" />
        </button>
      </div>

      <form class="flex-1 space-y-4 overflow-y-auto px-5 py-4" @submit.prevent="handleSubmit">
        <div
          v-if="errorMessage"
          class="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3.5 py-2.5 text-sm text-rose-300"
        >
          {{ errorMessage }}
        </div>

        <div v-if="mode === 'create'" class="grid grid-cols-2 gap-2.5">
          <button
            type="button"
            class="flex items-center gap-2.5 rounded-xl border px-3.5 py-2.5 text-left transition-colors"
            :class="
              assignmentType === 'coding'
                ? 'border-amber-500/60 bg-amber-500/15 text-amber-200'
                : 'border-slate-700 bg-slate-950/70 text-slate-300 hover:bg-slate-800/60'
            "
            @click="assignmentType = 'coding'"
          >
            <Code2 class="h-4 w-4 shrink-0 text-amber-400" />
            <div>
              <div class="text-xs font-semibold">Coding (Java)</div>
              <div class="text-[11px] text-slate-400">Compile, sandbox execute &amp; diff stdout</div>
            </div>
          </button>

          <button
            type="button"
            class="flex items-center gap-2.5 rounded-xl border px-3.5 py-2.5 text-left transition-colors"
            :class="
              assignmentType === 'written'
                ? 'border-amber-500/60 bg-amber-500/15 text-amber-200'
                : 'border-slate-700 bg-slate-950/70 text-slate-300 hover:bg-slate-800/60'
            "
            @click="assignmentType = 'written'"
          >
            <PenTool class="h-4 w-4 shrink-0 text-amber-400" />
            <div>
              <div class="text-xs font-semibold">Handwriting / Written Exercise</div>
              <div class="text-[11px] text-slate-400">PDFs, handwritten photos, text &amp; URLs</div>
            </div>
          </button>
        </div>

        <div class="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <div class="sm:col-span-2">
            <label class="mb-1 block text-xs font-medium text-slate-300">Assignment Name *</label>
            <input
              v-model="name"
              type="text"
              placeholder="e.g. Lab 04 — Linked List & CSV Loader"
              class="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder-slate-500 focus:border-amber-500 focus:outline-none"
              required
            />
          </div>
          <div>
            <label class="mb-1 block text-xs font-medium text-slate-300">Max Score *</label>
            <input
              v-model.number="maxScore"
              type="number"
              min="1"
              step="0.5"
              class="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 focus:border-amber-500 focus:outline-none"
              required
            />
          </div>
        </div>

        <div class="grid grid-cols-1 gap-4 sm:grid-cols-12">
          <div :class="assignmentType === 'coding' ? 'sm:col-span-6' : 'sm:col-span-12'">
            <label class="mb-1 block text-xs font-medium text-slate-300">
              Due Date (24h)
            </label>
            <DeadlinePicker v-model="dueDate" compact />
          </div>
          <div v-if="assignmentType === 'coding'" class="sm:col-span-4">
            <label class="mb-1 block text-xs font-medium text-slate-300">
              Authoritative CSV Name
            </label>
            <input
              v-model="authoritativeCsvName"
              type="text"
              placeholder="e.g. data.csv (optional)"
              class="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder-slate-500 focus:border-amber-500 focus:outline-none"
            />
          </div>
          <div v-if="assignmentType === 'coding'" class="sm:col-span-2">
            <label class="mb-1 block text-xs font-medium text-slate-300">Timeout (ms)</label>
            <input
              v-model.number="timeoutMs"
              type="number"
              min="100"
              step="500"
              class="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 focus:border-amber-500 focus:outline-none"
            />
          </div>
        </div>

        <div v-if="mode === 'create'" class="space-y-3">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <label class="text-xs font-medium text-slate-300">
              Submission Source *
            </label>
            <div class="inline-flex rounded-md border border-slate-700 bg-slate-950 p-0.5 text-[11px]">
              <button
                type="button"
                class="inline-flex items-center gap-1 rounded px-2.5 py-1 font-medium transition-colors"
                :class="
                  submissionMode === 'canvas'
                    ? 'bg-amber-500 text-slate-950'
                    : 'text-slate-400 hover:text-slate-200'
                "
                @click="
                  submissionMode = 'canvas';
                  if (hasSavedCanvasToken && canvasCourses.length === 0) void loadCanvasCoursesList();
                "
              >
                <CloudDownload class="h-3 w-3" />
                Pull from Mango Canvas
              </button>
              <button
                type="button"
                class="rounded px-2.5 py-1 font-medium transition-colors"
                :class="
                  submissionMode === 'zip'
                    ? 'bg-amber-500 text-slate-950'
                    : 'text-slate-400 hover:text-slate-200'
                "
                @click="submissionMode = 'zip'"
              >
                .zip Archive
              </button>
              <button
                type="button"
                class="rounded px-2.5 py-1 font-medium transition-colors"
                :class="
                  submissionMode === 'folder'
                    ? 'bg-amber-500 text-slate-950'
                    : 'text-slate-400 hover:text-slate-200'
                "
                @click="submissionMode = 'folder'"
              >
                Folder (Unzipped)
              </button>
            </div>
          </div>

          <!-- Canvas Direct Pull Panel -->
          <div
            v-if="submissionMode === 'canvas'"
            class="space-y-3 rounded-xl border border-amber-500/30 bg-slate-950/80 p-3.5"
          >
            <div v-if="hasSavedCanvasToken" class="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <div>
                <div class="mb-1 flex items-center justify-between">
                  <label class="text-[11px] font-medium text-slate-300">Course</label>
                  <button
                    type="button"
                    class="inline-flex items-center gap-1 text-[10px] text-amber-300 hover:text-amber-200"
                    :disabled="loadingCourses"
                    @click="loadCanvasCoursesList"
                  >
                    <RefreshCw class="h-2.5 w-2.5" :class="{ 'animate-spin': loadingCourses }" />
                    Reload
                  </button>
                </div>
                <select
                  :value="selectedCourseId"
                  class="w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-100 focus:border-amber-500 focus:outline-none"
                  @change="onCourseSelected"
                >
                  <option value="">
                    {{ loadingCourses ? 'Loading courses...' : 'Select course (optional)...' }}
                  </option>
                  <option v-for="c in canvasCourses" :key="c.id" :value="c.id">
                    {{ c.courseCode ? `${c.courseCode} — ${c.name}` : c.name }}
                  </option>
                </select>
              </div>

              <div>
                <label class="mb-1 block text-[11px] font-medium text-slate-300">
                  Assignment (auto-fills Name, Due, Max)
                </label>
                <select
                  :value="selectedCanvasAssignmentId"
                  class="w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-100 focus:border-amber-500 focus:outline-none disabled:opacity-50"
                  :disabled="!selectedCourseId || loadingAssignments"
                  @change="onCanvasAssignmentSelected"
                >
                  <option value="">
                    {{ loadingAssignments ? 'Loading assignments...' : 'Select assignment...' }}
                  </option>
                  <option v-for="a in canvasAssignments" :key="a.id" :value="a.id">
                    {{ a.name }}
                  </option>
                </select>
              </div>
            </div>

            <div class="space-y-1">
              <label class="block text-[11px] font-medium text-slate-300">
                Mango Canvas Assignment URL *
              </label>
              <div class="flex gap-2">
                <input
                  v-model="canvasAssignmentUrl"
                  type="url"
                  placeholder="https://mango.cmu.ac.th/courses/12345/assignments/67890"
                  class="min-w-0 flex-1 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 font-mono text-xs text-slate-100 placeholder-slate-500 focus:border-amber-500 focus:outline-none"
                />
                <button
                  v-if="hasSavedCanvasToken"
                  type="button"
                  class="inline-flex shrink-0 items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-[11px] font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
                  :disabled="loadingMeta || !canvasAssignmentUrl.trim()"
                  @click="handleAutoFillFromUrl"
                >
                  <Loader2 v-if="loadingMeta" class="h-3 w-3 animate-spin" />
                  Auto-fill
                </button>
              </div>
            </div>

            <div v-if="!hasSavedCanvasToken" class="space-y-1.5">
              <label class="block text-[11px] font-medium text-slate-300">
                Personal Access Token *
              </label>
              <input
                v-model="canvasInlineToken"
                type="password"
                autocomplete="off"
                placeholder="Paste your Mango Canvas token (read-only GET pull)..."
                class="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 font-mono text-xs text-slate-100 placeholder-slate-500 focus:border-amber-500 focus:outline-none"
              />
              <label class="inline-flex cursor-pointer items-center gap-2 text-[11px] text-slate-400">
                <input
                  v-model="saveInlineToken"
                  type="checkbox"
                  class="h-3.5 w-3.5 rounded border-slate-600 bg-slate-950 accent-amber-500"
                />
                Save token locally (gitignored) to reuse across all assignments
              </label>
            </div>

            <p v-if="pickerNotice" class="text-[11px] text-amber-300">
              {{ pickerNotice }}
            </p>
            <p class="text-[11px] text-emerald-300/80">
              Downloads directly per student from Canvas (0% mismatch, includes MISSING status &amp; exact 24h timestamps).
            </p>
          </div>

          <!-- Archive / Folder + Optional Reference CSV -->
          <div class="grid grid-cols-1 gap-4" :class="assignmentType === 'coding' ? 'sm:grid-cols-2' : 'sm:grid-cols-1'">
            <div v-if="submissionMode !== 'canvas'">
              <label
                v-if="submissionMode === 'zip'"
                class="flex cursor-pointer items-center gap-2.5 rounded-lg border border-dashed border-slate-600 bg-slate-950/80 px-3 py-2.5 text-sm hover:border-amber-500/70"
              >
                <FileArchive class="h-4 w-4 shrink-0 text-amber-400" />
                <span class="truncate text-slate-300">
                  {{ submissionZip ? submissionZip.name : 'Choose submission .zip archive...' }}
                </span>
                <input
                  type="file"
                  accept=".zip"
                  class="hidden"
                  @change="onZipSelected"
                />
              </label>

              <label
                v-else
                class="flex cursor-pointer items-center gap-2.5 rounded-lg border border-dashed border-slate-600 bg-slate-950/80 px-3 py-2.5 text-sm hover:border-amber-500/70"
              >
                <FolderOpen class="h-4 w-4 shrink-0 text-amber-400" />
                <span class="truncate text-slate-300">
                  {{ folderSummaryLabel }}
                </span>
                <input
                  type="file"
                  webkitdirectory
                  directory
                  multiple
                  class="hidden"
                  @change="onFolderSelected"
                />
              </label>
            </div>

            <div v-if="assignmentType === 'coding'">
              <label class="mb-1 block text-xs font-medium text-slate-300">
                Authoritative Reference <code class="text-emerald-300">.csv</code> (Optional)
              </label>
              <label
                class="flex cursor-pointer items-center gap-2.5 rounded-lg border border-dashed border-slate-600 bg-slate-950/80 px-3 py-2.5 text-sm hover:border-emerald-500/70"
              >
                <FileSpreadsheet class="h-4 w-4 shrink-0 text-emerald-400" />
                <span class="truncate text-slate-300">
                  {{ referenceCsv ? referenceCsv.name : 'Choose reference .csv (if needed)...' }}
                </span>
                <input
                  type="file"
                  accept=".csv,text/csv"
                  class="hidden"
                  @change="onCsvSelected"
                />
              </label>
            </div>
          </div>

          <!-- Optional Canvas URL for timestamp auto-sync when uploading ZIP/Folder -->
          <div v-if="submissionMode !== 'canvas'" class="space-y-1">
            <label class="block text-xs font-medium text-slate-300">
              Mango Canvas Assignment URL (Optional for exact timestamps)
            </label>
            <input
              v-model="canvasAssignmentUrl"
              type="url"
              placeholder="https://mango.cmu.ac.th/courses/12345/assignments/67890"
              class="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 placeholder-slate-500 focus:border-amber-500 focus:outline-none"
            />
            <p v-if="hasSavedCanvasToken" class="text-[11px] text-emerald-400">
              Saved Canvas token detected — submission dates &amp; lateness will sync automatically on creation.
            </p>
            <p v-else class="text-[11px] text-slate-500">
              Save your Canvas token once under Canvas Token / Sync Canvas to auto-sync submission timestamps on creation.
            </p>
          </div>
        </div>

        <template v-if="assignmentType === 'coding'">
          <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label class="mb-1 block text-xs font-medium text-slate-300">
                CLI Arguments (space-separated or JSON array)
              </label>
              <input
                v-model="cliArgs"
                type="text"
                placeholder='e.g. data.csv or ["data.csv", "10"]'
                class="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 placeholder-slate-500 focus:border-amber-500 focus:outline-none"
              />
            </div>

            <div class="flex flex-col justify-end gap-2 pb-1">
              <label class="flex cursor-pointer items-center gap-2 text-xs text-slate-300">
                <input
                  v-model="normalizeWhitespace"
                  type="checkbox"
                  class="h-4 w-4 rounded border-slate-600 bg-slate-950 accent-amber-500"
                />
                Normalize trailing spaces &amp; trailing blank lines when comparing output
              </label>

              <label
                v-if="mode === 'edit'"
                class="flex cursor-pointer items-center gap-2 text-xs text-amber-300"
              >
                <input
                  v-model="rerunAllOnSave"
                  type="checkbox"
                  class="h-4 w-4 rounded border-slate-600 bg-slate-950 accent-amber-500"
                />
                Re-compile &amp; re-evaluate all runnable students after saving
              </label>
            </div>
          </div>

          <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label class="mb-1 block text-xs font-medium text-slate-300">
                Simulated <code class="text-sky-300">stdin</code> Input (for Scanner)
              </label>
              <textarea
                v-model="stdinInput"
                rows="5"
                placeholder="1&#10;2&#10;exit"
                class="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 placeholder-slate-500 focus:border-amber-500 focus:outline-none"
              />
            </div>

            <div>
              <label class="mb-1 block text-xs font-medium text-slate-300">
                Expected <code class="text-emerald-300">stdout</code> Output
              </label>
              <textarea
                v-model="expectedOutput"
                rows="5"
                placeholder="Paste exact expected console output..."
                class="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 placeholder-slate-500 focus:border-amber-500 focus:outline-none"
              />
            </div>
          </div>
        </template>
      </form>

      <div class="flex items-center justify-end gap-2.5 border-t border-slate-800 bg-slate-950/60 px-5 py-3.5">
        <button
          type="button"
          class="rounded-lg border border-slate-700 px-4 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800"
          :disabled="submitting"
          @click="emit('close')"
        >
          Cancel
        </button>
        <button
          type="button"
          class="inline-flex items-center gap-2 rounded-lg bg-amber-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-60"
          :disabled="submitting"
          @click="handleSubmit"
        >
          <Loader2 v-if="submitting" class="h-4 w-4 animate-spin" />
          {{
            submitting
              ? mode === 'create'
                ? 'Ingesting & Running JDK Sandbox...'
                : 'Saving & Updating...'
              : mode === 'create'
              ? 'Create & Grade Submissions'
              : 'Save Settings'
          }}
        </button>
      </div>
    </div>
  </div>
</template>
