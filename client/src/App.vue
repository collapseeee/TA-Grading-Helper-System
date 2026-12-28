<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  CloudDownload,
  FolderPlus,
  KeyRound,
  Loader2,
  Play,
  RefreshCw,
  Settings2,
  Trash2,
  Wrench,
  X,
} from 'lucide-vue-next';
import {
  deleteAssignment,
  fetchState,
  rerunAllStudents,
  selectAssignment,
} from './api/client';
import CompileTriageView from './components/CompileTriageView.vue';
import CanvasSyncModal from './components/CanvasSyncModal.vue';
import GradingWorkspace from './components/GradingWorkspace.vue';
import LandingPage from './components/LandingPage.vue';
import SetupUploadModal from './components/SetupUploadModal.vue';
import WebGradingWorkspace from './components/WebGradingWorkspace.vue';
import type {
  AppStatePayload,
  AssignmentSummary,
  CanvasTokenStatus,
  StudentSubmission,
} from './types';

const state = ref<AppStatePayload>({
  assignments: [],
  activeAssignmentId: null,
  assignment: null,
  students: [],
});

const loading = ref(true);
const rerunningAll = ref(false);
const errorBanner = ref('');
const unparsedWarning = ref<string[]>([]);

const viewMode = ref<'landing' | 'workspace' | 'triage'>('landing');
const selectedStudentId = ref<string | null>(null);
const triageFocusStudentId = ref<string | null>(null);

const setupModalOpen = ref(false);
const setupModalMode = ref<'create' | 'edit'>('create');
const canvasSyncModalOpen = ref(false);
const forceGlobalCanvasModal = ref(false);
const canvasSyncWarning = ref('');
const canvasTokenStatus = computed<CanvasTokenStatus>(
  () =>
    state.value.canvasTokenStatus ?? {
      hasSavedToken: false,
      tokenHint: null,
      updatedAt: null,
    }
);
const deleteTarget = ref<{ id: string; name: string } | null>(null);
const deleting = ref(false);

const counts = computed(() => {
  const list = state.value.students;
  const compileError = list.filter(
    (s) => s.status === 'COMPILE_ERROR' || s.status === 'NO_MAIN'
  ).length;
  const fixing = list.filter((s) => s.status === 'FIXING').length;
  const missing = list.filter((s) => s.status === 'MISSING').length;
  const correct = list.filter((s) => s.status === 'CORRECT').length;
  const pending = list.filter((s) => s.status === 'PENDING').length;
  const reviewed = list.filter((s) => s.status === 'REVIEWED').length;
  const checked = list.filter((s) => s.canvasSubmitted).length;
  return {
    total: list.length,
    compileError,
    fixing,
    missing,
    correct,
    pending,
    reviewed,
    checked,
  };
});

const isWrittenAssignment = computed(
  () => state.value.assignment?.assignmentType === 'written'
);

function applyAppState(payload: AppStatePayload, autoSelectTriage = false) {
  state.value = payload;
  if (payload.unparsedFiles && payload.unparsedFiles.length > 0) {
    unparsedWarning.value = payload.unparsedFiles;
  }
  canvasSyncWarning.value = payload.canvasSyncWarning ?? '';

  const exists = payload.students.some(
    (s) => s.studentId === selectedStudentId.value
  );
  if (!exists) {
    selectedStudentId.value = payload.students[0]?.studentId ?? null;
  }

  if (autoSelectTriage) {
    const firstErr = payload.students.find(
      (s) => s.status === 'COMPILE_ERROR' || s.status === 'NO_MAIN'
    );
    if (firstErr) {
      triageFocusStudentId.value = firstErr.studentId;
      viewMode.value = 'triage';
    } else {
      viewMode.value = 'workspace';
    }
  }
}

async function loadInitialState() {
  loading.value = true;
  errorBanner.value = '';
  try {
    const payload = await fetchState();
    applyAppState(payload);
  } catch (err) {
    errorBanner.value = (err as Error).message;
  } finally {
    loading.value = false;
  }
}

async function openAssignmentById(id: string) {
  if (!id) return;
  loading.value = true;
  errorBanner.value = '';
  try {
    const payload = await selectAssignment(id);
    viewMode.value = 'workspace';
    selectedStudentId.value = payload.students[0]?.studentId ?? null;
    applyAppState(payload);
  } catch (err) {
    errorBanner.value = (err as Error).message;
  } finally {
    loading.value = false;
  }
}

async function handleSwitchAssignment(event: Event) {
  const id = (event.target as HTMLSelectElement).value;
  await openAssignmentById(id);
}

async function goToLanding() {
  viewMode.value = 'landing';
  try {
    const payload = await fetchState();
    state.value.assignments = payload.assignments;
  } catch {
    // Keep existing summaries on transient error
  }
}

function openCreateModal() {
  setupModalMode.value = 'create';
  setupModalOpen.value = true;
}

function openEditModal() {
  if (!state.value.assignment) return;
  setupModalMode.value = 'edit';
  setupModalOpen.value = true;
}

function handleSetupCompleted(payload: AppStatePayload) {
  setupModalOpen.value = false;
  applyAppState(payload, setupModalMode.value === 'create');
}

async function handleRerunAll() {
  if (!state.value.assignment) return;
  rerunningAll.value = true;
  errorBanner.value = '';
  try {
    const payload = await rerunAllStudents(state.value.assignment.id);
    applyAppState(payload);
  } catch (err) {
    errorBanner.value = (err as Error).message;
  } finally {
    rerunningAll.value = false;
  }
}

function requestDeleteCurrent() {
  if (!state.value.assignment) return;
  deleteTarget.value = {
    id: state.value.assignment.id,
    name: state.value.assignment.name,
  };
}

function requestDeleteSummary(item: AssignmentSummary) {
  deleteTarget.value = { id: item.id, name: item.name };
}

function handleAssignmentNoteUpdated(summary: AssignmentSummary) {
  state.value.assignments = state.value.assignments.map((a) =>
    a.id === summary.id ? summary : a
  );
  if (state.value.assignment && state.value.assignment.id === summary.id) {
    state.value.assignment = {
      ...state.value.assignment,
      note: summary.note,
      updatedAt: summary.updatedAt,
    };
  }
}

async function handleConfirmDelete() {
  if (!deleteTarget.value) return;
  const targetId = deleteTarget.value.id;
  const deletingActive = state.value.activeAssignmentId === targetId;
  deleting.value = true;
  errorBanner.value = '';
  try {
    const payload = await deleteAssignment(targetId);
    deleteTarget.value = null;
    if (deletingActive || payload.assignments.length === 0) {
      viewMode.value = 'landing';
    }
    applyAppState(payload);
  } catch (err) {
    errorBanner.value = (err as Error).message;
  } finally {
    deleting.value = false;
  }
}

function handleStudentUpdated(updated: StudentSubmission) {
  const idx = state.value.students.findIndex(
    (s) => s.studentId === updated.studentId
  );
  if (idx !== -1) {
    const nextStudents = [...state.value.students];
    nextStudents[idx] = updated;
    state.value.students = nextStudents;
  }

  // Keep summary checked count and last-edit timestamp in sync
  const activeId = state.value.activeAssignmentId;
  if (activeId) {
    state.value.assignments = state.value.assignments.map((a) =>
      a.id === activeId
        ? {
            ...a,
            updatedAt: updated.updatedAt,
            checkedCount: state.value.students.filter((s) => s.canvasSubmitted).length,
          }
        : a
    );
  }
}

function openTriage(studentId?: string) {
  triageFocusStudentId.value = studentId ?? null;
  viewMode.value = 'triage';
}

function closeTriage(studentId?: string) {
  if (studentId) {
    selectedStudentId.value = studentId;
  }
  viewMode.value = 'workspace';
}

function openGlobalCanvasSettings() {
  forceGlobalCanvasModal.value = true;
  canvasSyncModalOpen.value = true;
}

function closeCanvasSyncModal() {
  canvasSyncModalOpen.value = false;
  forceGlobalCanvasModal.value = false;
}

function handleTokenUpdated(status: CanvasTokenStatus) {
  state.value = {
    ...state.value,
    canvasTokenStatus: status,
  };
}

onMounted(loadInitialState);
</script>

<template>
  <div class="flex h-screen flex-col overflow-hidden bg-slate-950 text-slate-100">
    <!-- Top Header Bar -->
    <header class="shrink-0 border-b border-slate-800 bg-slate-900/90 px-4 py-2.5">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="flex flex-wrap items-center gap-3">
          <button
            type="button"
            class="flex items-center gap-2 text-left transition-opacity hover:opacity-85"
            @click="goToLanding"
          >
            <img
              src="/icons.png"
              alt="TA-GHS"
              class="h-8 w-8 rounded-lg object-contain"
            />
            <div>
              <span class="text-sm font-bold tracking-tight text-slate-100">TA-GHS</span>
              <span class="ml-1.5 hidden text-[11px] text-slate-400 sm:inline">
                TA Grading Helper
              </span>
            </div>
          </button>

          <button
            v-if="viewMode === 'landing'"
            type="button"
            class="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/80 px-2.5 py-1.5 text-xs text-slate-200 hover:bg-slate-700"
            title="Manage global Mango Canvas API token reused across all assignments"
            @click="canvasSyncModalOpen = true"
          >
            <KeyRound class="h-3.5 w-3.5 text-amber-400" />
            <span>Canvas Token</span>
            <span
              v-if="canvasTokenStatus.hasSavedToken"
              class="h-1.5 w-1.5 rounded-full bg-emerald-400"
              title="Saved locally"
            />
          </button>

          <button
            v-if="viewMode !== 'landing'"
            type="button"
            class="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800/80 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
            @click="goToLanding"
          >
            <ArrowLeft class="h-3.5 w-3.5" />
            Assignments
          </button>

          <!-- Assignment Switcher -->
          <div v-if="viewMode !== 'landing' && state.assignments.length > 0" class="flex items-center gap-1.5">
            <select
              :value="state.activeAssignmentId ?? ''"
              class="max-w-64 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs font-medium text-slate-100 focus:border-amber-500 focus:outline-none"
              @change="handleSwitchAssignment"
            >
              <option v-for="item in state.assignments" :key="item.id" :value="item.id">
                {{ item.courseName ? `${item.courseName} · ${item.name}` : item.name }} ({{ item.checkedCount }}/{{ item.studentCount }})
              </option>
            </select>
          </div>

          <button
            v-if="viewMode !== 'landing'"
            type="button"
            class="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-400"
            @click="openCreateModal"
          >
            <FolderPlus class="h-3.5 w-3.5" />
            New Assignment
          </button>

          <template v-if="viewMode !== 'landing' && state.assignment">
            <button
              type="button"
              class="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800/80 px-2.5 py-1.5 text-xs text-slate-200 hover:bg-slate-700"
              title="Edit Assignment Settings"
              @click="openEditModal"
            >
              <Settings2 class="h-3.5 w-3.5" />
              Settings
            </button>

            <button
              type="button"
              class="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/80 px-2.5 py-1.5 text-xs text-slate-200 hover:bg-slate-700"
              title="Sync exact submission timestamps & lateness from Mango Canvas"
              @click="canvasSyncModalOpen = true"
            >
              <CloudDownload class="h-3.5 w-3.5 text-amber-400" />
              <span>Sync Canvas</span>
              <span
                v-if="state.assignment.canvasSyncedAt"
                class="h-1.5 w-1.5 rounded-full bg-emerald-400"
                title="Synced with Mango Canvas"
              />
            </button>

            <button
              v-if="!isWrittenAssignment"
              type="button"
              class="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800/80 px-2.5 py-1.5 text-xs text-slate-200 hover:bg-slate-700 disabled:opacity-50"
              :disabled="rerunningAll"
              title="Re-compile and re-evaluate all runnable students"
              @click="handleRerunAll"
            >
              <RefreshCw class="h-3.5 w-3.5" :class="{ 'animate-spin': rerunningAll }" />
              Re-run All
            </button>

            <button
              type="button"
              class="inline-flex items-center gap-1 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-xs text-rose-300 hover:bg-rose-500/20"
              title="Delete Current Assignment"
              @click="requestDeleteCurrent"
            >
              <Trash2 class="h-3.5 w-3.5" />
            </button>
          </template>
        </div>

        <!-- Live Status Pills -->
        <div v-if="viewMode !== 'landing' && state.assignment" class="flex flex-wrap items-center gap-1.5 text-[11px] font-medium">
          <span class="rounded-md border border-slate-700 bg-slate-950 px-2 py-1 text-slate-300">
            Due {{ new Date(state.assignment.dueDate).toLocaleDateString() }} · Max {{ state.assignment.maxScore }}
          </span>
          <span class="rounded-md bg-slate-800 px-2 py-1 text-slate-200">
            Total: {{ counts.total }}
          </span>
          <span
            v-if="isWrittenAssignment"
            class="rounded-md border border-indigo-500/30 bg-indigo-500/15 px-2 py-1 text-indigo-300"
          >
            Written / Handwriting
          </span>
          <button
            v-if="!isWrittenAssignment"
            type="button"
            class="rounded-md border border-rose-500/30 bg-rose-500/15 px-2 py-1 text-rose-300 hover:bg-rose-500/25"
            @click="openTriage()"
          >
            Compile Error: {{ counts.compileError }}
          </button>
          <button
            v-if="!isWrittenAssignment"
            type="button"
            class="rounded-md border border-sky-500/30 bg-sky-500/15 px-2 py-1 text-sky-300 hover:bg-sky-500/25"
            @click="openTriage()"
          >
            Fixing: {{ counts.fixing }}
          </button>
          <span
            v-if="counts.missing > 0"
            class="rounded-md border border-zinc-600/60 bg-zinc-800/70 px-2 py-1 text-zinc-300"
          >
            Missing: {{ counts.missing }}
          </span>
          <span
            v-if="!isWrittenAssignment"
            class="rounded-md border border-emerald-500/30 bg-emerald-500/15 px-2 py-1 text-emerald-300"
          >
            Correct (Auto): {{ counts.correct }}
          </span>
          <span class="rounded-md border border-amber-500/30 bg-amber-500/15 px-2 py-1 text-amber-300">
            Pending (To Grade): {{ counts.pending }}
          </span>
          <span class="rounded-md border border-teal-500/30 bg-teal-500/15 px-2 py-1 text-teal-300">
            Reviewed: {{ counts.reviewed }}
          </span>
          <span class="inline-flex items-center gap-1 rounded-md border border-emerald-500/40 bg-emerald-950/50 px-2 py-1 text-emerald-300">
            <CheckCircle2 class="h-3 w-3" />
            Canvas Checked ({{ counts.checked }}/{{ counts.total }})
          </span>
        </div>
      </div>
    </header>

    <!-- Stage Banner for Compile Errors / Fixing -->
    <div
      v-if="
        viewMode !== 'landing' &&
        state.assignment &&
        !isWrittenAssignment &&
        state.assignment.runnerType !== 'web-repo' &&
        (counts.compileError > 0 || counts.fixing > 0)
      "
      class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-amber-500/30 bg-amber-500/10 px-4 py-2 text-xs"
    >
      <div class="flex items-center gap-2 text-amber-200">
        <AlertTriangle class="h-4 w-4 shrink-0 text-amber-400" />
        <span>
          <strong>{{ counts.compileError }}</strong> compile/entrypoint issue(s) and
          <strong>{{ counts.fixing }}</strong> student(s) in resubmission window.
        </span>
      </div>
      <div class="flex items-center gap-2">
        <button
          v-if="viewMode !== 'triage'"
          type="button"
          class="inline-flex items-center gap-1.5 rounded-md bg-amber-500 px-2.5 py-1 font-semibold text-slate-950 hover:bg-amber-400"
          @click="openTriage()"
        >
          <Wrench class="h-3.5 w-3.5" />
          Open Compile Triage
        </button>
        <button
          v-else
          type="button"
          class="inline-flex items-center gap-1.5 rounded-md border border-slate-600 bg-slate-900 px-2.5 py-1 font-semibold text-slate-200 hover:bg-slate-800"
          @click="closeTriage()"
        >
          <Play class="h-3.5 w-3.5" />
          Back to Grading Workspace
        </button>
      </div>
    </div>

    <!-- Error / Unparsed Warnings -->
    <div
      v-if="errorBanner"
      class="flex shrink-0 items-center justify-between border-b border-rose-500/40 bg-rose-950/60 px-4 py-2 text-xs text-rose-200"
    >
      <span>{{ errorBanner }}</span>
      <button type="button" class="text-rose-300 hover:text-white" @click="errorBanner = ''">
        <X class="h-4 w-4" />
      </button>
    </div>

    <div
      v-if="unparsedWarning.length > 0"
      class="flex shrink-0 items-center justify-between border-b border-amber-500/30 bg-slate-900 px-4 py-2 text-xs text-amber-200"
    >
      <span>
        Skipped {{ unparsedWarning.length }} unparsed archive entry(ies):
        <code class="font-mono text-amber-300">{{ unparsedWarning.slice(0, 3).join(', ') }}</code>
        <span v-if="unparsedWarning.length > 3">...</span>
      </span>
      <button type="button" class="text-slate-400 hover:text-white" @click="unparsedWarning = []">
        <X class="h-4 w-4" />
      </button>
    </div>

    <div
      v-if="canvasSyncWarning"
      class="flex shrink-0 items-center justify-between border-b border-amber-500/30 bg-amber-950/30 px-4 py-2 text-xs text-amber-200"
    >
      <span>Canvas auto-sync notice: {{ canvasSyncWarning }}</span>
      <button type="button" class="text-slate-400 hover:text-white" @click="canvasSyncWarning = ''">
        <X class="h-4 w-4" />
      </button>
    </div>

    <!-- Main Body -->
    <div v-if="loading" class="flex flex-1 items-center justify-center text-sm text-slate-400">
      <Loader2 class="mr-2.5 h-5 w-5 animate-spin text-amber-400" />
      Loading workspace...
    </div>

    <LandingPage
      v-else-if="viewMode === 'landing'"
      :assignments="state.assignments"
      @open-assignment="openAssignmentById"
      @create-assignment="openCreateModal"
      @delete-assignment="requestDeleteSummary"
      @note-updated="handleAssignmentNoteUpdated"
    />

    <template v-else-if="state.assignment">
      <WebGradingWorkspace
        v-if="state.assignment.runnerType === 'web-repo'"
        :assignment="state.assignment"
        :students="state.students"
        :selected-student-id="selectedStudentId"
        @update:selected-student-id="selectedStudentId = $event"
        @student-updated="handleStudentUpdated"
        @state-updated="applyAppState"
      />
      <CompileTriageView
        v-else-if="viewMode === 'triage'"
        :assignment-id="state.assignment.id"
        :students="state.students"
        :initial-student-id="triageFocusStudentId"
        @student-updated="handleStudentUpdated"
        @close-triage="closeTriage"
      />
      <GradingWorkspace
        v-else
        :assignment="state.assignment"
        :students="state.students"
        :selected-student-id="selectedStudentId"
        @update:selected-student-id="selectedStudentId = $event"
        @student-updated="handleStudentUpdated"
        @open-triage="openTriage"
        @open-canvas-sync="canvasSyncModalOpen = true"
        @open-settings="openEditModal"
      />
    </template>

    <!-- Fallback if no assignment selected -->
    <LandingPage
      v-else
      :assignments="state.assignments"
      @open-assignment="openAssignmentById"
      @create-assignment="openCreateModal"
      @delete-assignment="requestDeleteSummary"
      @note-updated="handleAssignmentNoteUpdated"
    />

    <!-- Setup / Edit Modal -->
    <SetupUploadModal
      :open="setupModalOpen"
      :mode="setupModalMode"
      :assignment="state.assignment"
      :has-saved-canvas-token="canvasTokenStatus.hasSavedToken"
      :saved-canvas-base-url="canvasTokenStatus.canvasBaseUrl"
      @close="setupModalOpen = false"
      @completed="handleSetupCompleted"
      @open-canvas-settings="openGlobalCanvasSettings"
    />

    <!-- Canvas Sync / Global Token Modal -->
    <CanvasSyncModal
      :open="canvasSyncModalOpen"
      :assignment="forceGlobalCanvasModal || viewMode === 'landing' ? null : state.assignment"
      :token-status="canvasTokenStatus"
      @close="closeCanvasSyncModal"
      @token-updated="handleTokenUpdated"
      @synced="applyAppState($event.state)"
    />

    <!-- Delete Confirmation Modal -->
    <div
      v-if="deleteTarget"
      class="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
    >
      <div class="w-full max-w-md rounded-xl border border-slate-700 bg-slate-900 p-5 shadow-2xl">
        <h3 class="text-base font-semibold text-slate-100">Delete Assignment?</h3>
        <p class="mt-2 text-xs leading-relaxed text-slate-400">
          This will permanently remove <strong class="text-slate-200">{{ deleteTarget.name }}</strong> and all extracted student files and grades inside <code class="font-mono">workspace/assignments/{{ deleteTarget.id }}</code>.
        </p>
        <div class="mt-5 flex justify-end gap-2">
          <button
            type="button"
            class="rounded-lg border border-slate-700 px-3.5 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-800"
            :disabled="deleting"
            @click="deleteTarget = null"
          >
            Cancel
          </button>
          <button
            type="button"
            class="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
            :disabled="deleting"
            @click="handleConfirmDelete"
          >
            <Loader2 v-if="deleting" class="h-3.5 w-3.5 animate-spin" />
            Delete Assignment
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
