<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CloudDownload,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-vue-next';
import {
  deleteCanvasToken,
  saveCanvasToken,
  syncCanvasSubmissions,
} from '../api/client';
import type {
  AppStatePayload,
  AssignmentConfig,
  CanvasSyncSummary,
  CanvasTokenStatus,
} from '../types';
import { formatDateTime24 } from '../utils/deadline';

const props = defineProps<{
  open: boolean;
  assignment: AssignmentConfig | null;
  tokenStatus: CanvasTokenStatus;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'token-updated', status: CanvasTokenStatus): void;
  (e: 'synced', payload: { state: AppStatePayload; sync: CanvasSyncSummary }): void;
}>();

const assignmentUrl = ref('');
const canvasBaseUrlInput = ref('');
const apiTokenInput = ref('');
const saveTokenForAll = ref(true);
const editingToken = ref(false);
const showToken = ref(false);
const showHelp = ref(false);
const busy = ref(false);
const errorMessage = ref('');
const statusMessage = ref('');
const syncResult = ref<CanvasSyncSummary | null>(null);

watch(
  () => [props.open, props.assignment?.id, props.tokenStatus.hasSavedToken] as const,
  ([isOpen]) => {
    if (!isOpen) return;
    assignmentUrl.value = props.assignment?.canvasAssignmentUrl ?? '';
    canvasBaseUrlInput.value = props.tokenStatus.canvasBaseUrl ?? '';
    apiTokenInput.value = '';
    saveTokenForAll.value = true;
    editingToken.value = !props.tokenStatus.hasSavedToken;
    errorMessage.value = '';
    statusMessage.value = '';
    syncResult.value = null;
  },
  { immediate: true }
);

const isGlobalMode = computed(() => props.assignment === null);

const parsedUrlPreview = computed(() => {
  const raw = assignmentUrl.value.trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password) {
      return { error: 'URL must not contain embedded credentials.' };
    }
    const isLocalhost =
      parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocalhost)) {
      return { error: 'URL must use HTTPS.' };
    }

    const assignMatch = parsed.pathname.match(/\/courses\/(\d+)\/assignments\/(\d+)(?:\/|$)/);
    if (assignMatch) {
      return {
        host: parsed.host,
        courseId: assignMatch[1],
        assignmentId: assignMatch[2],
      };
    }

    const sgMatch = parsed.pathname.match(/\/courses\/(\d+)\/gradebook\/speed_grader\/?$/);
    const sgAssignmentId = parsed.searchParams.get('assignment_id')?.trim();
    if (sgMatch && sgAssignmentId && /^\d+$/.test(sgAssignmentId)) {
      return {
        host: parsed.host,
        courseId: sgMatch[1],
        assignmentId: sgAssignmentId,
      };
    }

    return { error: 'Expected /courses/<id>/assignments/<id> or SpeedGrader URL.' };
  } catch {
    return { error: 'Enter a valid Canvas assignment URL.' };
  }
});

const hasEffectiveToken = computed(() => {
  if (apiTokenInput.value.trim().length > 0) return true;
  return !editingToken.value && props.tokenStatus.hasSavedToken;
});

const canSubmitSync = computed(() => {
  return (
    !busy.value &&
    Boolean(props.assignment) &&
    Boolean(parsedUrlPreview.value && !('error' in parsedUrlPreview.value)) &&
    hasEffectiveToken.value
  );
});

const canSaveGlobalToken = computed(() => {
  if (busy.value) return false;
  if (apiTokenInput.value.trim().length > 0) return true;
  return props.tokenStatus.hasSavedToken && canvasBaseUrlInput.value.trim().length > 0;
});

async function handleSaveGlobalToken() {
  if (!canSaveGlobalToken.value) return;
  busy.value = true;
  errorMessage.value = '';
  statusMessage.value = '';
  try {
    const nextStatus = await saveCanvasToken(
      apiTokenInput.value.trim() || undefined,
      canvasBaseUrlInput.value.trim() || undefined
    );
    apiTokenInput.value = '';
    editingToken.value = false;
    emit('token-updated', nextStatus);
    statusMessage.value = `Saved Mango Canvas settings (${nextStatus.tokenHint ?? '••••'}). It will be reused automatically across all assignments.`;
  } catch (err) {
    errorMessage.value = (err as Error).message;
  } finally {
    busy.value = false;
  }
}

async function handleRemoveToken() {
  if (busy.value) return;
  busy.value = true;
  errorMessage.value = '';
  statusMessage.value = '';
  try {
    const nextStatus = await deleteCanvasToken();
    editingToken.value = true;
    emit('token-updated', nextStatus);
    statusMessage.value = 'Removed saved Mango Canvas token.';
  } catch (err) {
    errorMessage.value = (err as Error).message;
  } finally {
    busy.value = false;
  }
}

async function handleSync() {
  if (!canSubmitSync.value || !props.assignment) return;
  busy.value = true;
  errorMessage.value = '';
  statusMessage.value = '';
  syncResult.value = null;
  try {
    const typedToken = apiTokenInput.value.trim();
    const payload = await syncCanvasSubmissions(
      props.assignment.id,
      assignmentUrl.value.trim(),
      typedToken || undefined,
      saveTokenForAll.value
    );
    syncResult.value = payload.sync;
    if (typedToken && saveTokenForAll.value) {
      apiTokenInput.value = '';
      editingToken.value = false;
    }
    if (payload.state.canvasTokenStatus) {
      emit('token-updated', payload.state.canvasTokenStatus);
    }
    emit('synced', payload);
  } catch (err) {
    errorMessage.value = (err as Error).message;
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div
    v-if="open"
    class="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
    @click.self="!busy && emit('close')"
  >
    <div class="w-full max-w-lg overflow-hidden rounded-2xl border border-slate-800 bg-slate-900 shadow-2xl">
      <!-- Header -->
      <div class="flex items-center justify-between border-b border-slate-800 px-5 py-4">
        <div class="flex items-center gap-2.5">
          <div class="flex h-8 w-8 items-center justify-center rounded-lg bg-amber-500/20 text-amber-400">
            <KeyRound v-if="isGlobalMode" class="h-4 w-4" />
            <CloudDownload v-else class="h-4 w-4" />
          </div>
          <div>
            <h2 class="text-sm font-bold text-slate-100">
              {{
                isGlobalMode
                  ? 'Mango Canvas Access Token'
                  : 'Sync Mango Canvas Timestamps'
              }}
            </h2>
            <p class="text-[11px] text-slate-400">
              <template v-if="assignment">
                {{ assignment.name }}
                <span v-if="assignment.canvasSyncedAt" class="text-emerald-400">
                  · Last synced {{ formatDateTime24(assignment.canvasSyncedAt) }}
                </span>
              </template>
              <template v-else>
                Save once locally to reuse across every assignment
              </template>
            </p>
          </div>
        </div>
        <button
          type="button"
          class="rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
          :disabled="busy"
          @click="emit('close')"
        >
          <X class="h-4 w-4" />
        </button>
      </div>

      <!-- Body -->
      <div class="space-y-4 px-5 py-4">
        <!-- Security Notice -->
        <div class="flex items-start gap-2.5 rounded-xl border border-emerald-500/30 bg-emerald-950/30 px-3.5 py-2.5 text-xs text-emerald-200">
          <ShieldCheck class="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
          <div class="space-y-1">
            <div class="flex flex-wrap items-center gap-2">
              <p class="font-semibold text-emerald-300">Strictly Read-Only &amp; Local Storage Only</p>
              <span
                data-testid="canvas-readonly-badge"
                class="inline-flex items-center gap-1 rounded-full border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5 font-mono text-[10px] font-semibold text-emerald-300"
              >
                Read-Only (GET only)
              </span>
            </div>
            <p class="text-[11px] leading-relaxed text-emerald-200/85">
              TA-GHS only reads courses, assignments, and submissions from Mango Canvas. It never writes grades, comments, or changes back to Canvas.
            </p>
            <p class="text-[11px] leading-relaxed text-emerald-200/70">
              Saving stores your token locally inside gitignored <code class="font-mono text-emerald-300">workspace/canvas-credentials.json</code> (never inside assignment files, git, or browser storage), and you can remove it anytime.
            </p>
          </div>
        </div>

        <!-- Canvas Base URL (Global Mode) -->
        <div v-if="isGlobalMode" class="space-y-1.5">
          <label class="block text-xs font-medium text-slate-300">
            Mango Canvas Base URL (for Course &amp; Assignment Picker)
          </label>
          <input
            v-model="canvasBaseUrlInput"
            type="url"
            placeholder="https://mango-cmu.instructure.com"
            class="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 placeholder-slate-500 focus:border-amber-500 focus:outline-none"
          />
        </div>

        <!-- Assignment URL (Assignment Mode Only) -->
        <div v-if="!isGlobalMode" class="space-y-1.5">
          <label class="block text-xs font-medium text-slate-300">
            Mango Canvas Assignment URL
          </label>
          <input
            v-model="assignmentUrl"
            type="url"
            placeholder="https://mango-cmu.instructure.com/courses/12345/assignments/67890"
            class="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 placeholder-slate-500 focus:border-amber-500 focus:outline-none"
          />
          <div v-if="parsedUrlPreview" class="text-[11px]">
            <p v-if="'error' in parsedUrlPreview" class="text-rose-400">
              {{ parsedUrlPreview.error }}
            </p>
            <p v-else class="font-mono text-emerald-400">
              Host: {{ parsedUrlPreview.host }} · Course #{{ parsedUrlPreview.courseId }} · Assignment #{{ parsedUrlPreview.assignmentId }}
            </p>
          </div>
        </div>

        <!-- Saved Token Banner OR Token Input -->
        <div class="space-y-2">
          <div
            v-if="tokenStatus.hasSavedToken && !editingToken"
            class="flex items-center justify-between gap-2 rounded-lg border border-slate-700 bg-slate-950/80 px-3 py-2.5"
          >
            <div class="min-w-0">
              <div class="flex items-center gap-1.5 text-xs font-medium text-emerald-300">
                <CheckCircle2 class="h-3.5 w-3.5 shrink-0" />
                <span>Saved locally (<code class="font-mono">{{ tokenStatus.tokenHint }}</code>)</span>
              </div>
              <p class="mt-0.5 text-[11px] text-slate-400">
                Reused automatically across all assignments
                <span v-if="tokenStatus.updatedAt">
                  · Updated {{ formatDateTime24(tokenStatus.updatedAt) }}
                </span>
              </p>
            </div>
            <div class="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                class="rounded border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-700"
                :disabled="busy"
                @click="editingToken = true"
              >
                Change
              </button>
              <button
                type="button"
                class="inline-flex items-center gap-1 rounded border border-rose-500/30 bg-rose-500/10 px-2 py-1 text-[11px] font-medium text-rose-300 hover:bg-rose-500/20"
                :disabled="busy"
                title="Remove saved token"
                @click="handleRemoveToken"
              >
                <Trash2 class="h-3 w-3" />
                Remove
              </button>
            </div>
          </div>

          <div v-else class="space-y-2">
            <div class="flex items-center justify-between">
              <label class="block text-xs font-medium text-slate-300">
                Personal Access Token
              </label>
              <button
                v-if="tokenStatus.hasSavedToken"
                type="button"
                class="text-[11px] text-slate-400 hover:text-slate-200"
                @click="
                  editingToken = false;
                  apiTokenInput = '';
                "
              >
                Use saved ({{ tokenStatus.tokenHint }})
              </button>
            </div>
            <div class="relative">
              <input
                v-model="apiTokenInput"
                :type="showToken ? 'text' : 'password'"
                autocomplete="off"
                spellcheck="false"
                placeholder="Paste your Mango Canvas access token..."
                class="w-full rounded-lg border border-slate-700 bg-slate-950 py-2 pr-9 pl-3 font-mono text-xs text-slate-100 placeholder-slate-500 focus:border-amber-500 focus:outline-none"
              />
              <button
                type="button"
                class="absolute top-1.5 right-2 rounded p-1 text-slate-400 hover:text-slate-200"
                :title="showToken ? 'Hide token' : 'Show token'"
                @click="showToken = !showToken"
              >
                <EyeOff v-if="showToken" class="h-3.5 w-3.5" />
                <Eye v-else class="h-3.5 w-3.5" />
              </button>
            </div>

            <label
              v-if="!isGlobalMode"
              class="inline-flex cursor-pointer items-center gap-2 text-[11px] text-slate-300"
            >
              <input
                v-model="saveTokenForAll"
                type="checkbox"
                class="h-3.5 w-3.5 rounded border-slate-600 bg-slate-950 accent-amber-500"
              />
              Save token locally (gitignored) to reuse across all assignments
            </label>
          </div>
        </div>

        <!-- Collapsible How-to -->
        <div class="rounded-lg border border-slate-800 bg-slate-950/60">
          <button
            type="button"
            class="flex w-full items-center gap-1.5 px-3 py-2 text-left text-[11px] font-medium text-slate-300 hover:text-slate-100"
            @click="showHelp = !showHelp"
          >
            <ChevronDown v-if="showHelp" class="h-3.5 w-3.5 text-slate-400" />
            <ChevronRight v-else class="h-3.5 w-3.5 text-slate-400" />
            How to generate a token in Mango Canvas
          </button>
          <ol
            v-if="showHelp"
            class="list-decimal space-y-1 border-t border-slate-800 px-7 py-2.5 text-[11px] text-slate-400"
          >
            <li>Open Mango Canvas and go to <strong>Account → Settings</strong>.</li>
            <li>Scroll to <strong>Approved Integrations</strong> and click <strong>+ New Access Token</strong>.</li>
            <li>Enter a purpose (e.g. <code class="text-slate-200">TA-GHS Sync</code>) and set an expiration date.</li>
            <li>Copy the generated token and paste it above (save once, reuse everywhere).</li>
          </ol>
        </div>

        <!-- Error Banner -->
        <div
          v-if="errorMessage"
          class="flex items-start gap-2 rounded-lg border border-rose-500/40 bg-rose-950/50 px-3 py-2 text-xs text-rose-200"
        >
          <AlertTriangle class="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
          <span>{{ errorMessage }}</span>
        </div>

        <!-- Status / Save Banner -->
        <div
          v-if="statusMessage"
          class="flex items-start gap-2 rounded-lg border border-emerald-500/40 bg-emerald-950/40 px-3 py-2 text-xs text-emerald-200"
        >
          <CheckCircle2 class="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
          <span>{{ statusMessage }}</span>
        </div>

        <!-- Sync Result Banner -->
        <div
          v-if="syncResult"
          class="space-y-1 rounded-lg border border-emerald-500/40 bg-emerald-950/40 px-3 py-2.5 text-xs text-emerald-200"
        >
          <div class="flex items-center gap-1.5 font-semibold text-emerald-300">
            <CheckCircle2 class="h-3.5 w-3.5" />
            Synced {{ syncResult.matchedCount }} local student(s) from {{ syncResult.totalRemoteSubmissions }} Canvas submission(s)
          </div>
          <p v-if="syncResult.unmatchedStudentIds.length > 0" class="text-[11px] text-amber-300">
            Unmatched local IDs ({{ syncResult.unmatchedStudentIds.length }}):
            <span class="font-mono">{{ syncResult.unmatchedStudentIds.join(', ') }}</span>
          </p>
        </div>
      </div>

      <!-- Footer -->
      <div class="flex items-center justify-end gap-2 border-t border-slate-800 bg-slate-900/80 px-5 py-3">
        <button
          type="button"
          class="rounded-lg border border-slate-700 bg-slate-800 px-3.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
          :disabled="busy"
          @click="emit('close')"
        >
          {{ syncResult || statusMessage ? 'Done' : 'Cancel' }}
        </button>

        <button
          v-if="isGlobalMode"
          type="button"
          class="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 px-4 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-400 disabled:opacity-50"
          :disabled="!canSaveGlobalToken"
          @click="handleSaveGlobalToken"
        >
          <Loader2 v-if="busy" class="h-3.5 w-3.5 animate-spin" />
          <KeyRound v-else class="h-3.5 w-3.5" />
          {{ busy ? 'Saving...' : 'Save Token' }}
        </button>

        <button
          v-else
          type="button"
          class="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 px-4 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-400 disabled:opacity-50"
          :disabled="!canSubmitSync"
          @click="handleSync"
        >
          <Loader2 v-if="busy" class="h-3.5 w-3.5 animate-spin" />
          <CloudDownload v-else class="h-3.5 w-3.5" />
          {{ busy ? 'Syncing...' : 'Sync Submissions' }}
        </button>
      </div>
    </div>
  </div>
</template>
