<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  Calendar,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  FileCode2,
  Loader2,
  Pencil,
  Play,
  Upload,
  X,
} from 'lucide-vue-next';
import {
  fetchStudentSource,
  markStudentFixing,
  renameStudentFile,
  resubmitStudent,
  saveStudentSource,
} from '../api/client';
import type { StudentSubmission } from '../types';
import { assembleStudentJavaCode, copyTextToClipboard } from '../utils/copyCode';
import { formatDateTime24, getTodayBeforeMidnightIso } from '../utils/deadline';
import { getStatusMeta, isTriageStatus } from '../utils/status';
import DeadlinePicker from './DeadlinePicker.vue';

const props = defineProps<{
  assignmentId: string;
  students: StudentSubmission[];
  initialStudentId?: string | null;
}>();

const emit = defineEmits<{
  (e: 'student-updated', student: StudentSubmission): void;
  (e: 'close-triage', studentId?: string): void;
}>();

const triageStudents = computed(() =>
  props.students.filter((s) => isTriageStatus(s.status) || s.status === 'ZERO_LATE')
);

const selectedId = ref<string | null>(null);
const selectedFile = ref<string>('');
const editorContent = ref<string>('');
const loadingFile = ref(false);
const savingCode = ref(false);
const markingFixing = ref(false);
const uploadingResubmit = ref(false);
const actionError = ref('');
const actionMessage = ref('');
const renamingFile = ref<string | null>(null);
const renameDraft = ref('');
const renamingInProgress = ref(false);
const renameInputRef = ref<HTMLInputElement | HTMLInputElement[] | null>(null);
const sourceCache = ref<Record<string, string>>({});
const copyCodeState = ref<'idle' | 'loading' | 'success' | 'error'>('idle');
const copyCodeSummary = ref('');
let copyCodeResetTimer: ReturnType<typeof setTimeout> | null = null;
let copyCodeRunToken = 0;
let sourceLoadToken = 0;

function resetCopyCodeState() {
  copyCodeRunToken++;
  if (copyCodeResetTimer !== null) {
    clearTimeout(copyCodeResetTimer);
    copyCodeResetTimer = null;
  }
  copyCodeState.value = 'idle';
  copyCodeSummary.value = '';
}

onBeforeUnmount(() => {
  resetCopyCodeState();
});

const showFixingForm = ref(false);
const fixingDeadline = ref(getTodayBeforeMidnightIso());
const fixingComment = ref('Compile error — please fix and resubmit before deadline.');
const forceOverrideLate = ref(false);
const resubmitInput = ref<HTMLInputElement | null>(null);

const currentStudent = computed(
  () => triageStudents.value.find((s) => s.studentId === selectedId.value) ?? triageStudents.value[0] ?? null
);

watch(
  () => [props.initialStudentId, triageStudents.value] as const,
  ([initId, list]) => {
    if (initId && list.some((s) => s.studentId === initId)) {
      selectedId.value = initId;
    } else if (!selectedId.value || !list.some((s) => s.studentId === selectedId.value)) {
      selectedId.value = list[0]?.studentId ?? null;
    }
  },
  { immediate: true }
);

watch(
  () => currentStudent.value,
  async (student) => {
    actionError.value = '';
    actionMessage.value = '';
    showFixingForm.value = false;
    renamingFile.value = null;
    resetCopyCodeState();
    sourceCache.value = {};
    fixingDeadline.value =
      student?.resubmissionDeadline ?? getTodayBeforeMidnightIso();
    if (!student) {
      selectedFile.value = '';
      editorContent.value = '';
      return;
    }
    const firstFile = student.javaFiles[0] ?? '';
    selectedFile.value = firstFile;
    if (firstFile) {
      await loadSource(student.studentId, firstFile);
    } else {
      editorContent.value = '// No .java files found in this submission.';
    }
  },
  { immediate: true }
);

async function loadSource(studentId: string, file: string) {
  const token = ++sourceLoadToken;
  loadingFile.value = true;
  actionError.value = '';
  try {
    const res = await fetchStudentSource(props.assignmentId, studentId, file);
    if (
      token !== sourceLoadToken ||
      currentStudent.value?.studentId !== studentId ||
      selectedFile.value !== file
    ) {
      return;
    }
    editorContent.value = res.content;
    sourceCache.value = { ...sourceCache.value, [file]: res.content };
  } catch (err) {
    if (
      token !== sourceLoadToken ||
      currentStudent.value?.studentId !== studentId ||
      selectedFile.value !== file
    ) {
      return;
    }
    actionError.value = (err as Error).message;
    editorContent.value = '';
  } finally {
    if (token === sourceLoadToken) {
      loadingFile.value = false;
    }
  }
}

async function onSelectFile(file: string) {
  selectedFile.value = file;
  if (currentStudent.value) {
    await loadSource(currentStudent.value.studentId, file);
  }
}

function getBaseFileName(relPath: string): string {
  const parts = relPath.replace(/\\/g, '/').split('/');
  return parts[parts.length - 1] || relPath;
}

async function startRenameFile(file: string) {
  const baseName = getBaseFileName(file);
  renamingFile.value = file;
  renameDraft.value = baseName;
  actionError.value = '';
  await nextTick();
  const input = Array.isArray(renameInputRef.value)
    ? renameInputRef.value[0]
    : renameInputRef.value;
  if (input) {
    input.focus();
    const dotIdx = baseName.toLowerCase().lastIndexOf('.java');
    input.setSelectionRange(0, dotIdx > 0 ? dotIdx : baseName.length);
  }
}

function cancelRenameFile() {
  renamingFile.value = null;
  renameDraft.value = '';
}

async function confirmRenameFile() {
  const student = currentStudent.value;
  const oldFile = renamingFile.value;
  if (!student || !oldFile || renamingInProgress.value) return;
  const newName = renameDraft.value.trim();
  if (!newName) {
    actionError.value = 'New filename cannot be empty.';
    return;
  }

  renamingInProgress.value = true;
  actionError.value = '';
  actionMessage.value = '';
  try {
    const { student: updated, newFile } = await renameStudentFile(
      props.assignmentId,
      student.studentId,
      oldFile,
      newName
    );
    const nextCache = { ...sourceCache.value };
    if (oldFile in nextCache && oldFile !== newFile) {
      nextCache[newFile] = nextCache[oldFile];
      delete nextCache[oldFile];
      sourceCache.value = nextCache;
    }
    if (selectedFile.value === oldFile) {
      selectedFile.value = newFile;
    }
    renamingFile.value = null;
    renameDraft.value = '';
    emit('student-updated', updated);
    actionMessage.value = `Renamed to ${newFile} & re-evaluated: status is now ${updated.status}.`;
  } catch (err) {
    actionError.value = (err as Error).message;
  } finally {
    renamingInProgress.value = false;
  }
}

async function handleCopyAllCode() {
  const student = currentStudent.value;
  if (!student || student.javaFiles.length === 0 || copyCodeState.value === 'loading') {
    return;
  }

  resetCopyCodeState();
  const token = copyCodeRunToken;
  const studentId = student.studentId;
  const files = [...student.javaFiles];
  copyCodeState.value = 'loading';

  try {
    const entries = await Promise.all(
      files.map(async (relPath) => {
        const cached = sourceCache.value[relPath];
        if (cached !== undefined) {
          return { path: relPath, content: cached };
        }
        const res = await fetchStudentSource(props.assignmentId, studentId, relPath);
        if (token === copyCodeRunToken && currentStudent.value?.studentId === studentId) {
          sourceCache.value = { ...sourceCache.value, [relPath]: res.content };
        }
        return { path: relPath, content: res.content };
      })
    );

    if (token !== copyCodeRunToken || currentStudent.value?.studentId !== studentId) {
      return;
    }

    const assembled = assembleStudentJavaCode(entries);
    await copyTextToClipboard(assembled.text);

    if (token !== copyCodeRunToken || currentStudent.value?.studentId !== studentId) {
      return;
    }

    const lineLabel = `${assembled.lineCount} ${assembled.lineCount === 1 ? 'line' : 'lines'}`;
    copyCodeSummary.value =
      assembled.fileCount > 1
        ? `Copied! (${assembled.fileCount} files, ${lineLabel})`
        : `Copied! (${lineLabel})`;
    copyCodeState.value = 'success';
    copyCodeResetTimer = setTimeout(() => {
      if (token === copyCodeRunToken) {
        copyCodeState.value = 'idle';
        copyCodeSummary.value = '';
        copyCodeResetTimer = null;
      }
    }, 2000);
  } catch {
    if (token !== copyCodeRunToken || currentStudent.value?.studentId !== studentId) {
      return;
    }
    copyCodeState.value = 'error';
    copyCodeSummary.value = 'Copy Failed';
    copyCodeResetTimer = setTimeout(() => {
      if (token === copyCodeRunToken) {
        copyCodeState.value = 'idle';
        copyCodeSummary.value = '';
        copyCodeResetTimer = null;
      }
    }, 2500);
  }
}

async function handleSaveAndReeval() {
  if (!currentStudent.value || !selectedFile.value) return;
  savingCode.value = true;
  actionError.value = '';
  actionMessage.value = '';
  try {
    const { student } = await saveStudentSource(
      props.assignmentId,
      currentStudent.value.studentId,
      selectedFile.value,
      editorContent.value
    );
    emit('student-updated', student);
    sourceCache.value = { ...sourceCache.value, [selectedFile.value]: editorContent.value };
    actionMessage.value = `Saved & re-evaluated: status is now ${student.status}.`;
  } catch (err) {
    actionError.value = (err as Error).message;
  } finally {
    savingCode.value = false;
  }
}

async function handleMarkFixing() {
  if (!currentStudent.value || !fixingDeadline.value) return;
  markingFixing.value = true;
  actionError.value = '';
  actionMessage.value = '';
  try {
    const iso = new Date(fixingDeadline.value).toISOString();
    const { student } = await markStudentFixing(
      props.assignmentId,
      currentStudent.value.studentId,
      iso,
      fixingComment.value
    );
    emit('student-updated', student);
    showFixingForm.value = false;
    actionMessage.value = `Marked ${student.studentId} as FIXING until ${new Date(
      iso
    ).toLocaleString()}.`;
  } catch (err) {
    actionError.value = (err as Error).message;
  } finally {
    markingFixing.value = false;
  }
}

function triggerResubmitPicker() {
  resubmitInput.value?.click();
}

async function handleResubmitFiles(event: Event) {
  const input = event.target as HTMLInputElement;
  const files = input.files ? Array.from(input.files) : [];
  input.value = '';
  if (!currentStudent.value || files.length === 0) return;

  uploadingResubmit.value = true;
  actionError.value = '';
  actionMessage.value = '';
  try {
    const { student, rejectedLate } = await resubmitStudent(
      props.assignmentId,
      currentStudent.value.studentId,
      files,
      forceOverrideLate.value
    );
    emit('student-updated', student);
    actionMessage.value = rejectedLate
      ? `Resubmission arrived after deadline — marked ZERO_LATE (score 0).`
      : `Resubmission ingested & evaluated: status is now ${student.status}.`;
  } catch (err) {
    actionError.value = (err as Error).message;
  } finally {
    uploadingResubmit.value = false;
  }
}
</script>

<template>
  <div class="flex h-full flex-1 overflow-hidden bg-slate-950">
    <!-- Triage Queue Sidebar -->
    <aside class="flex w-72 shrink-0 flex-col border-r border-slate-800 bg-slate-900/70">
      <div class="flex items-center justify-between border-b border-slate-800 px-3.5 py-3">
        <div>
          <h2 class="text-xs font-semibold tracking-wide text-slate-200 uppercase">
            Compile &amp; Fixing Triage
          </h2>
          <p class="text-[11px] text-slate-400">
            {{ triageStudents.length }} submission(s) need attention
          </p>
        </div>
        <button
          type="button"
          class="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-700"
          @click="emit('close-triage', currentStudent?.studentId)"
        >
          Workspace
          <ArrowRight class="h-3 w-3" />
        </button>
      </div>

      <div class="flex-1 divide-y divide-slate-800/70 overflow-y-auto">
        <div
          v-if="triageStudents.length === 0"
          class="flex flex-col items-center gap-2 px-4 py-10 text-center text-xs text-slate-400"
        >
          <CheckCircle2 class="h-7 w-7 text-emerald-400" />
          <p>All compile errors and fixing queues are resolved.</p>
          <button
            type="button"
            class="mt-1 rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-400"
            @click="emit('close-triage')"
          >
            Return to Grading Workspace
          </button>
        </div>

        <button
          v-for="student in triageStudents"
          :key="student.studentId"
          type="button"
          class="flex w-full flex-col gap-1 px-3.5 py-2.5 text-left transition-colors"
          :class="
            currentStudent?.studentId === student.studentId
              ? 'bg-slate-800/90 ring-1 ring-inset ring-amber-500/50'
              : 'hover:bg-slate-800/40'
          "
          @click="selectedId = student.studentId"
        >
          <div class="flex items-center justify-between gap-2">
            <span class="font-mono text-xs font-semibold text-slate-100">
              {{ student.studentId }}
            </span>
            <span
              class="rounded border px-1.5 py-0.5 text-[10px] font-semibold"
              :class="getStatusMeta(student.status).badgeClass"
            >
              {{ getStatusMeta(student.status).label }}
            </span>
          </div>
          <span class="truncate text-xs text-slate-400">{{ student.studentName }}</span>
          <span
            v-if="
              formatDateTime24(student.submittedAt) &&
              (student.submittedAtSource === 'canvas_api' || student.submittedAtSource === 'resubmit')
            "
            class="font-mono text-[10px] text-slate-500"
          >
            {{ formatDateTime24(student.submittedAt) }}
          </span>
          <span
            v-if="student.status === 'FIXING' && student.resubmissionDeadline"
            class="inline-flex items-center gap-1 text-[10px] text-sky-300"
          >
            <Clock class="h-3 w-3" />
            Due {{ formatDateTime24(student.resubmissionDeadline) }}
          </span>
        </button>
      </div>
    </aside>

    <!-- Triage Inspector & Editor -->
    <main v-if="currentStudent" class="flex min-w-0 flex-1 flex-col overflow-hidden">
      <div class="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 bg-slate-900/50 px-5 py-3">
        <div class="flex items-center gap-3">
          <div>
            <div class="flex items-center gap-2">
              <span class="font-mono text-sm font-bold text-slate-100">
                {{ currentStudent.studentId }}
              </span>
              <span class="text-sm font-medium text-slate-300">
                {{ currentStudent.studentName }}
              </span>
              <span
                class="rounded border px-2 py-0.5 text-[11px] font-semibold"
                :class="getStatusMeta(currentStudent.status).badgeClass"
              >
                {{ getStatusMeta(currentStudent.status).label }}
              </span>
              <span
                v-if="
                  formatDateTime24(currentStudent.submittedAt) &&
                  (currentStudent.submittedAtSource === 'canvas_api' ||
                    currentStudent.submittedAtSource === 'resubmit')
                "
                class="inline-flex items-center gap-1 rounded bg-slate-800/80 px-2 py-0.5 font-mono text-[11px] text-slate-300"
              >
                <Calendar class="h-3 w-3 text-slate-400" />
                Submitted {{ formatDateTime24(currentStudent.submittedAt) }}
              </span>
            </div>
            <p
              v-if="currentStudent.status === 'FIXING' && currentStudent.resubmissionDeadline"
              class="mt-0.5 text-xs text-sky-300"
            >
              Awaiting resubmission before
              {{ formatDateTime24(currentStudent.resubmissionDeadline) }}
            </p>
          </div>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <button
            type="button"
            class="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
            :disabled="savingCode || !selectedFile"
            @click="handleSaveAndReeval"
          >
            <Loader2 v-if="savingCode" class="h-3.5 w-3.5 animate-spin" />
            <Play v-else class="h-3.5 w-3.5" />
            Save &amp; Re-evaluate
          </button>

          <button
            type="button"
            class="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-xs font-semibold text-sky-300 hover:bg-sky-500/25"
            @click="showFixingForm = !showFixingForm"
          >
            <Clock class="h-3.5 w-3.5" />
            Reject &amp; Mark Fixing
          </button>

          <input
            ref="resubmitInput"
            type="file"
            multiple
            accept=".java,.zip,.csv,.png,.jpg,.jpeg"
            class="hidden"
            @change="handleResubmitFiles"
          />
          <button
            type="button"
            class="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/15 px-3 py-1.5 text-xs font-semibold text-amber-300 hover:bg-amber-500/25 disabled:opacity-50"
            :disabled="uploadingResubmit"
            @click="triggerResubmitPicker"
          >
            <Loader2 v-if="uploadingResubmit" class="h-3.5 w-3.5 animate-spin" />
            <Upload v-else class="h-3.5 w-3.5" />
            Upload Resubmission
          </button>

          <label class="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-400">
            <input
              v-model="forceOverrideLate"
              type="checkbox"
              class="h-3.5 w-3.5 rounded border-slate-600 bg-slate-900 accent-amber-500"
            />
            Force accept past deadline
          </label>
        </div>
      </div>

      <!-- Alerts & Fixing Deadline Picker -->
      <div class="space-y-2 border-b border-slate-800 bg-slate-950 px-5 py-2.5 empty:hidden">
        <div
          v-if="actionError"
          class="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300"
        >
          {{ actionError }}
        </div>
        <div
          v-if="actionMessage"
          class="rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300"
        >
          {{ actionMessage }}
        </div>

        <div
          v-if="showFixingForm"
          class="flex flex-wrap items-end gap-3 rounded-lg border border-sky-500/30 bg-sky-950/20 p-3"
        >
          <div class="w-72">
            <label class="mb-1 block text-[11px] font-medium text-sky-200">
              Resubmission Deadline (24h)
            </label>
            <DeadlinePicker v-model="fixingDeadline" compact />
          </div>
          <div class="min-w-52 flex-1">
            <label class="mb-1 block text-[11px] font-medium text-sky-200">Comment</label>
            <input
              v-model="fixingComment"
              type="text"
              class="w-full rounded-md border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100"
            />
          </div>
          <button
            type="button"
            class="rounded-md bg-sky-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-50"
            :disabled="markingFixing || !fixingDeadline"
            @click="handleMarkFixing"
          >
            Confirm Fixing
          </button>
        </div>
      </div>

      <!-- Diagnostics + Code Editor Split -->
      <div class="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-2">
        <section class="flex min-h-0 flex-col border-b border-slate-800 lg:border-r lg:border-b-0">
          <div class="flex items-center gap-2 border-b border-slate-800 bg-slate-900/40 px-4 py-2">
            <AlertTriangle class="h-4 w-4 text-rose-400" />
            <span class="text-xs font-semibold text-slate-200">
              Compiler / Entrypoint Diagnostic
            </span>
          </div>
          <div class="flex-1 overflow-auto p-4">
            <div
              v-if="currentStudent.status === 'NO_MAIN'"
              class="mb-3 rounded-lg border border-orange-500/40 bg-orange-500/10 p-3 text-xs text-orange-200"
            >
              Compilation succeeded, but no <code class="font-mono">public static void main(String[] args)</code> method was detected in any submitted file. Add or fix the <code class="font-mono">main</code> method on the right.
            </div>
            <pre
              class="whitespace-pre-wrap rounded-lg border border-rose-500/20 bg-slate-900/80 p-3.5 font-mono text-xs leading-relaxed text-rose-200"
            >{{
              currentStudent.execution?.compileStderr ||
              (currentStudent.status === 'FIXING'
                ? 'Student marked FIXING. Waiting for resubmission or deadline expiry.'
                : 'No compiler stderr output.')
            }}</pre>
          </div>
        </section>

        <section class="flex min-h-0 flex-col">
          <div class="flex items-center justify-between gap-2 border-b border-slate-800 bg-slate-900/40 px-3 py-2">
            <div class="flex min-w-0 items-center gap-1.5 overflow-x-auto">
            <FileCode2 class="mr-1 h-4 w-4 shrink-0 text-amber-400" />
            <template v-for="file in currentStudent.javaFiles" :key="file">
              <div
                v-if="renamingFile === file"
                class="inline-flex shrink-0 items-center gap-1 rounded-md bg-slate-800 px-1.5 py-0.5 ring-1 ring-amber-500/60"
              >
                <input
                  ref="renameInputRef"
                  v-model="renameDraft"
                  data-testid="triage-rename-input"
                  type="text"
                  class="w-40 bg-slate-950 px-1.5 py-0.5 font-mono text-xs text-slate-100 focus:outline-none"
                  :disabled="renamingInProgress"
                  @keydown.enter.prevent="confirmRenameFile"
                  @keydown.esc.prevent="cancelRenameFile"
                />
                <button
                  type="button"
                  data-testid="triage-rename-confirm"
                  class="rounded p-0.5 text-emerald-400 hover:bg-emerald-500/20 disabled:opacity-50"
                  title="Confirm rename"
                  :disabled="renamingInProgress"
                  @click="confirmRenameFile"
                >
                  <Loader2 v-if="renamingInProgress" class="h-3.5 w-3.5 animate-spin" />
                  <Check v-else class="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  data-testid="triage-rename-cancel"
                  class="rounded p-0.5 text-slate-400 hover:bg-slate-700 hover:text-slate-100 disabled:opacity-50"
                  title="Cancel rename"
                  :disabled="renamingInProgress"
                  @click="cancelRenameFile"
                >
                  <X class="h-3.5 w-3.5" />
                </button>
              </div>

              <div
                v-else
                class="inline-flex shrink-0 items-center gap-0.5 rounded-md transition-colors"
                :class="
                  selectedFile === file
                    ? 'bg-amber-500/20 text-amber-300 ring-1 ring-amber-500/40'
                    : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
                "
              >
                <button
                  type="button"
                  class="py-1 pl-2.5 pr-1 font-mono text-xs"
                  title="Double-click to rename file"
                  @click="onSelectFile(file)"
                  @dblclick.stop="startRenameFile(file)"
                >
                  {{ file }}
                </button>
                <button
                  type="button"
                  data-testid="triage-rename-btn"
                  class="mr-1 rounded p-0.5 opacity-60 hover:bg-slate-700/60 hover:opacity-100"
                  title="Rename file"
                  @click.stop="startRenameFile(file)"
                >
                  <Pencil class="h-3 w-3" />
                </button>
              </div>
            </template>
            </div>

            <button
              type="button"
              data-testid="triage-copy-all-code-btn"
              class="inline-flex shrink-0 items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50"
              :class="
                copyCodeState === 'success'
                  ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                  : copyCodeState === 'error'
                  ? 'border-rose-500/40 bg-rose-500/15 text-rose-300'
                  : 'border-slate-700 bg-slate-900 text-slate-300 hover:bg-slate-800 hover:text-slate-100'
              "
              :disabled="currentStudent.javaFiles.length === 0 || copyCodeState === 'loading'"
              @click="handleCopyAllCode"
            >
              <Loader2 v-if="copyCodeState === 'loading'" class="h-3.5 w-3.5 animate-spin" />
              <Check v-else-if="copyCodeState === 'success'" class="h-3.5 w-3.5 text-emerald-400" />
              <AlertCircle v-else-if="copyCodeState === 'error'" class="h-3.5 w-3.5 text-rose-400" />
              <Copy v-else class="h-3.5 w-3.5" />
              <span v-if="copyCodeState === 'loading'">Copying...</span>
              <span v-else-if="copyCodeState === 'success'">{{ copyCodeSummary }}</span>
              <span v-else-if="copyCodeState === 'error'">Copy Failed</span>
              <span v-else>
                {{
                  currentStudent.javaFiles.length > 1
                    ? `Copy All Code (${currentStudent.javaFiles.length})`
                    : 'Copy All Code'
                }}
              </span>
            </button>
          </div>

          <div class="relative flex-1 overflow-hidden">
            <div
              v-if="loadingFile"
              class="flex h-full items-center justify-center text-xs text-slate-400"
            >
              <Loader2 class="mr-2 h-4 w-4 animate-spin" />
              Loading Java source...
            </div>
            <textarea
              v-else
              v-model="editorContent"
              spellcheck="false"
              class="h-full w-full resize-none bg-slate-950 p-4 font-mono text-[13px] leading-relaxed text-slate-100 focus:outline-none"
            />
          </div>
        </section>
      </div>
    </main>

    <div
      v-else
      class="flex flex-1 flex-col items-center justify-center gap-3 text-sm text-slate-400"
    >
      <CheckCircle2 class="h-10 w-10 text-emerald-400" />
      <p>No students require compile or resubmission triage.</p>
      <button
        type="button"
        class="rounded-lg bg-amber-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-amber-400"
        @click="emit('close-triage')"
      >
        Open Grading Workspace
      </button>
    </div>
  </div>
</template>
