<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import {
  AlertTriangle,
  ArrowRight,
  Calendar,
  CheckCircle2,
  Clock,
  FileCode2,
  Loader2,
  Play,
  Upload,
} from 'lucide-vue-next';
import {
  fetchStudentSource,
  markStudentFixing,
  resubmitStudent,
  saveStudentSource,
} from '../api/client';
import type { StudentSubmission } from '../types';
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
let sourceLoadToken = 0;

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
          <div class="flex items-center gap-1.5 overflow-x-auto border-b border-slate-800 bg-slate-900/40 px-3 py-2">
            <FileCode2 class="mr-1 h-4 w-4 shrink-0 text-amber-400" />
            <button
              v-for="file in currentStudent.javaFiles"
              :key="file"
              type="button"
              class="shrink-0 rounded-md px-2.5 py-1 font-mono text-xs transition-colors"
              :class="
                selectedFile === file
                  ? 'bg-amber-500/20 text-amber-300 ring-1 ring-amber-500/40'
                  : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
              "
              @click="onSelectFile(file)"
            >
              {{ file }}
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
