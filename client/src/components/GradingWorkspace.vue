<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { diffLines } from 'diff';
import Prism from 'prismjs';
import 'prismjs/components/prism-java';
import {
  AlertCircle,
  AlertTriangle,
  Calendar,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Code2,
  Copy,
  FileSpreadsheet,
  Image as ImageIcon,
  Loader2,
  Pencil,
  Play,
  RefreshCw,
  RotateCcw,
  Save,
  SlidersHorizontal,
  Terminal,
  UserX,
  X,
} from 'lucide-vue-next';
import {
  fetchStudentCanvasSubmission,
  fetchStudentSource,
  getStudentFileUrl,
  markStudentFixing,
  renameStudentFile,
  rerunStudent,
  saveStudentSource,
  updateStudentGrade,
} from '../api/client';
import type {
  AssignmentConfig,
  LatePenaltyTier,
  SidebarFilter,
  StudentSubmission,
  SubmissionStatus,
} from '../types';
import {
  applyLatePenalty,
  getLateBadgeLabel,
  syncLateCommentNote,
} from '../utils/late';
import { getStatusMeta } from '../utils/status';
import { formatDateTime24, getTodayBeforeMidnightIso } from '../utils/deadline';
import {
  separatePromptsFromOutputClient,
  splitStdinLines,
} from '../utils/interactiveOutput';
import { assembleStudentJavaCode, copyTextToClipboard } from '../utils/copyCode';
import DeadlinePicker from './DeadlinePicker.vue';
import StudentSidebar from './StudentSidebar.vue';
import WrittenViewer from './WrittenViewer.vue';

const props = defineProps<{
  assignment: AssignmentConfig;
  students: StudentSubmission[];
  selectedStudentId: string | null;
}>();

const emit = defineEmits<{
  (e: 'update:selectedStudentId', id: string | null): void;
  (e: 'student-updated', student: StudentSubmission): void;
  (e: 'open-triage', studentId: string): void;
  (e: 'open-canvas-sync'): void;
  (e: 'open-settings'): void;
}>();

function isVerifiedSubmittedAt(student: StudentSubmission): boolean {
  return Boolean(
    formatDateTime24(student.submittedAt) &&
      (student.submittedAtSource === 'canvas_api' || student.submittedAtSource === 'resubmit')
  );
}

const searchQuery = ref('');
const activeFilter = ref<SidebarFilter>('all');

const isCanvasLinked = computed(() =>
  Boolean(
    (props.assignment.canvasCourseId && props.assignment.canvasAssignmentId) ||
      props.assignment.canvasAssignmentUrl
  )
);
const fetchingCanvasSub = ref(false);
const fetchCanvasNotice = ref<{
  kind: 'found' | 'not-found' | 'warning' | 'error';
  text: string;
} | null>(null);

async function handleFetchStudentSubmission() {
  const student = currentStudent.value;
  if (!student || !isCanvasLinked.value || fetchingCanvasSub.value) return;
  fetchingCanvasSub.value = true;
  fetchCanvasNotice.value = null;
  try {
    const res = await fetchStudentCanvasSubmission(
      props.assignment.id,
      student.studentId
    );
    if (!res.found || !res.student) {
      fetchCanvasNotice.value = {
        kind: 'not-found',
        text: 'Not found — student has not submitted on Mango Canvas yet.',
      };
      return;
    }

    emit('student-updated', res.student);
    if (res.missingRepoUrl) {
      fetchCanvasNotice.value = {
        kind: 'warning',
        text:
          res.message ||
          'Submission found on Mango, but no GitHub repository URL was detected.',
      };
    } else {
      fetchCanvasNotice.value = {
        kind: 'found',
        text: res.student.isCanvasLate
          ? 'Late submission fetched from Mango Canvas.'
          : 'Submission fetched from Mango Canvas.',
      };
    }

    if (!isWrittenAssignment.value && res.student.javaFiles.length > 0) {
      const first = res.student.javaFiles[0];
      activeArtifactTab.value = `java:${first}`;
      await loadJavaFile(res.student.studentId, first);
    }
  } catch (err) {
    fetchCanvasNotice.value = {
      kind: 'error',
      text: (err as Error).message,
    };
  } finally {
    fetchingCanvasSub.value = false;
  }
}

const currentStudent = computed(
  () =>
    props.students.find((s) => s.studentId === props.selectedStudentId) ??
    props.students[0] ??
    null
);

const isWrittenAssignment = computed(
  () => props.assignment.assignmentType === 'written'
);

// Rerun overrides
const showOverrides = ref(false);
const selectedMainClass = ref<string>('');
const customStdinInput = ref<string>('');
const customCliArgsInput = ref<string>('');
const rerunning = ref(false);

// Warnings collapsible
const showStderrBanner = ref(true);

// Output diff view mode ('clean' strips repeated interactive stdin prompts)
const stdoutViewMode = ref<'clean' | 'raw'>('clean');

const effectiveStudentStdin = computed(
  () => currentStudent.value?.customStdin ?? props.assignment.stdinInput ?? ''
);

const isPromptStrippingActive = computed(
  () =>
    effectiveStudentStdin.value.trim().length > 0 &&
    props.assignment.stripInteractivePrompts !== false
);

const resolvedExecutionOutputs = computed(() => {
  const exec = currentStudent.value?.execution;
  if (!exec) {
    return { rawStdout: '', cleanStdout: '', interactiveTranscript: '' };
  }
  const stdin = effectiveStudentStdin.value;
  if (exec.cleanStdout !== undefined) {
    return {
      rawStdout: exec.rawStdout ?? exec.stdout,
      cleanStdout: exec.cleanStdout,
      interactiveTranscript: exec.interactiveTranscript ?? '',
    };
  }
  if (stdin.trim().length > 0) {
    return separatePromptsFromOutputClient(exec.stdout, stdin);
  }
  return {
    rawStdout: exec.rawStdout ?? exec.stdout,
    cleanStdout: exec.stdout,
    interactiveTranscript: exec.interactiveTranscript ?? '',
  };
});

const showStdoutModeToggle = computed(
  () =>
    isPromptStrippingActive.value ||
    Boolean(resolvedExecutionOutputs.value.interactiveTranscript)
);

const stdinLinesDisplay = computed(() => splitStdinLines(effectiveStudentStdin.value));

// Artifact tabs
type ArtifactTab =
  | { kind: 'java'; path: string }
  | { kind: 'screenshots' }
  | { kind: 'csvs' }
  | { kind: 'transcript' };
const activeArtifactTab = ref<string>('');
const sourceCache = ref<Record<string, string>>({});
const loadingSource = ref(false);
const editingSource = ref(false);
const draftSource = ref('');
const savingSource = ref(false);
const zoomedImageUrl = ref<string | null>(null);
const renamingFile = ref<string | null>(null);
const renameDraft = ref('');
const renamingInProgress = ref(false);
const renameError = ref('');
const renameInputRef = ref<HTMLInputElement | HTMLInputElement[] | null>(null);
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
let lastLoadedStudentId: string | null = null;

// Grading dock state
const draftStatus = ref<SubmissionStatus>('PENDING');
const draftScore = ref<number | null>(null);
const draftComment = ref('');
const draftLateTier = ref<LatePenaltyTier>('NONE');
const savingGrade = ref(false);
const gradeFeedback = ref('');
const copiedField = ref<'score' | 'comment' | null>(null);
const dockFixingDeadline = ref('');

const CODING_CHIPS = [
  'Output matches expected format',
  'Logic/calculation mismatch',
  'Unhandled edge case',
  'Incorrect output formatting/whitespace',
  'Compile error - resubmission required',
  'Late submission',
];

const WRITTEN_CHIPS = [
  'Correct solution and clear explanation',
  'Partially correct — missing steps',
  'Incorrect final answer',
  'Illegible / blurry handwriting',
  'No submission',
  'Late submission',
];

const presetChips = computed(() =>
  isWrittenAssignment.value ? WRITTEN_CHIPS : CODING_CHIPS
);

const artifactTabs = computed<ArtifactTab[]>(() => {
  const s = currentStudent.value;
  if (!s) return [];
  const tabs: ArtifactTab[] = s.javaFiles.map((path) => ({ kind: 'java', path }));
  tabs.push({ kind: 'screenshots' });
  if (s.csvFiles.length > 0 || props.assignment.hasReferenceCsv) {
    tabs.push({ kind: 'csvs' });
  }
  if (
    effectiveStudentStdin.value.length > 0 ||
    Boolean(resolvedExecutionOutputs.value.interactiveTranscript)
  ) {
    tabs.push({ kind: 'transcript' });
  }
  return tabs;
});

function normalizeText(text: string, trimWs: boolean): string {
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

interface DiffSideLine {
  lineNum: number | null;
  text: string;
  kind: 'same' | 'removed' | 'added' | 'empty';
}

const sideBySideDiff = computed(() => {
  const expectedRaw = props.assignment.expectedOutput ?? '';
  const useClean = stdoutViewMode.value === 'clean' && isPromptStrippingActive.value;
  const actualRaw = useClean
    ? resolvedExecutionOutputs.value.cleanStdout
    : resolvedExecutionOutputs.value.rawStdout;

  const expected = normalizeText(expectedRaw, props.assignment.normalizeWhitespace);
  const actual = normalizeText(actualRaw, props.assignment.normalizeWhitespace);

  const parts = diffLines(expected, actual);
  const leftLines: DiffSideLine[] = [];
  const rightLines: DiffSideLine[] = [];

  let leftNum = 1;
  let rightNum = 1;

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const lines = part.value.split('\n');
    if (lines[lines.length - 1] === '') lines.pop();

    if (!part.added && !part.removed) {
      for (const line of lines) {
        leftLines.push({ lineNum: leftNum++, text: line, kind: 'same' });
        rightLines.push({ lineNum: rightNum++, text: line, kind: 'same' });
      }
    } else if (part.removed && parts[i + 1]?.added) {
      const nextAdded = parts[i + 1];
      const addedLines = nextAdded.value.split('\n');
      if (addedLines[addedLines.length - 1] === '') addedLines.pop();
      const maxLen = Math.max(lines.length, addedLines.length);

      for (let j = 0; j < maxLen; j++) {
        if (j < lines.length) {
          leftLines.push({ lineNum: leftNum++, text: lines[j], kind: 'removed' });
        } else {
          leftLines.push({ lineNum: null, text: '', kind: 'empty' });
        }
        if (j < addedLines.length) {
          rightLines.push({ lineNum: rightNum++, text: addedLines[j], kind: 'added' });
        } else {
          rightLines.push({ lineNum: null, text: '', kind: 'empty' });
        }
      }
      i++; // Skip paired added part
    } else if (part.removed) {
      for (const line of lines) {
        leftLines.push({ lineNum: leftNum++, text: line, kind: 'removed' });
        rightLines.push({ lineNum: null, text: '', kind: 'empty' });
      }
    } else if (part.added) {
      for (const line of lines) {
        leftLines.push({ lineNum: null, text: '', kind: 'empty' });
        rightLines.push({ lineNum: rightNum++, text: line, kind: 'added' });
      }
    }
  }

  return { leftLines, rightLines };
});

const highlightedLines = computed(() => {
  if (!activeArtifactTab.value.startsWith('java:')) return [];
  const filePath = activeArtifactTab.value.slice(5);
  const code = sourceCache.value[filePath] ?? '';
  const grammar = Prism.languages.java;
  const html = grammar ? Prism.highlight(code, grammar, 'java') : code;
  return html.split('\n');
});

const hasDiagnosticWarning = computed(() => {
  const exec = currentStudent.value?.execution;
  if (!exec) return false;
  return Boolean(
    exec.timedOut ||
      !exec.compileSuccess ||
      exec.compileStderr.trim() ||
      exec.stderr.trim() ||
      (exec.exitCode !== null && exec.exitCode !== 0)
  );
});

watch(
  () => currentStudent.value,
  async (student) => {
    const nextId = student?.studentId ?? null;
    const studentChanged = nextId !== lastLoadedStudentId;
    lastLoadedStudentId = nextId;

    if (!student) {
      sourceLoadToken++;
      loadingSource.value = false;
      sourceCache.value = {};
      activeArtifactTab.value = '';
      gradeFeedback.value = '';
      editingSource.value = false;
      return;
    }

    selectedMainClass.value = student.selectedMainClass ?? '';
    customStdinInput.value = student.customStdin ?? '';
    customCliArgsInput.value = student.customCliArgs?.join(' ') ?? '';

    draftStatus.value = student.status;
    draftScore.value = student.score;
    draftComment.value = student.comment;
    draftLateTier.value =
      student.latePenaltyTier ?? (student.isCanvasLate ? 'WEEK_1' : 'NONE');
    dockFixingDeadline.value =
      student.resubmissionDeadline ?? getTodayBeforeMidnightIso();

    showStderrBanner.value = hasDiagnosticWarning.value;

    if (studentChanged) {
      sourceLoadToken++;
      loadingSource.value = false;
      gradeFeedback.value = '';
      editingSource.value = false;
      renamingFile.value = null;
      renameError.value = '';
      fetchCanvasNotice.value = null;
      resetCopyCodeState();
      sourceCache.value = {};

      if (!isWrittenAssignment.value && student.javaFiles.length > 0) {
        const first = student.javaFiles[0];
        activeArtifactTab.value = `java:${first}`;
        await loadJavaFile(student.studentId, first);
      } else {
        activeArtifactTab.value = 'screenshots';
      }
      return;
    }

    if (isWrittenAssignment.value) {
      return;
    }

    // Same student updated (e.g., after Save & Re-run or grade save): preserve active tab
    const currentTab = activeArtifactTab.value;
    const isValidJava =
      currentTab.startsWith('java:') && student.javaFiles.includes(currentTab.slice(5));
    const isValidSpecial =
      currentTab === 'screenshots' ||
      (currentTab === 'csvs' && (student.csvFiles.length > 0 || props.assignment.hasReferenceCsv)) ||
      (currentTab === 'transcript' &&
        (effectiveStudentStdin.value.length > 0 ||
          Boolean(resolvedExecutionOutputs.value.interactiveTranscript)));

    if (!isValidJava && !isValidSpecial) {
      if (student.javaFiles.length > 0) {
        activeArtifactTab.value = `java:${student.javaFiles[0]}`;
      } else {
        activeArtifactTab.value = 'screenshots';
      }
    }

    if (activeArtifactTab.value.startsWith('java:')) {
      const relPath = activeArtifactTab.value.slice(5);
      if (sourceCache.value[relPath] === undefined) {
        await loadJavaFile(student.studentId, relPath);
      }
    }
  },
  { immediate: true }
);

async function loadJavaFile(studentId: string, relPath: string) {
  if (
    currentStudent.value?.studentId === studentId &&
    sourceCache.value[relPath] !== undefined
  ) {
    return;
  }
  const token = ++sourceLoadToken;
  loadingSource.value = true;
  try {
    const res = await fetchStudentSource(props.assignment.id, studentId, relPath);
    if (token !== sourceLoadToken || currentStudent.value?.studentId !== studentId) {
      return;
    }
    sourceCache.value = { ...sourceCache.value, [relPath]: res.content };
    if (activeArtifactTab.value === `java:${relPath}`) {
      draftSource.value = res.content;
    }
  } catch (err) {
    if (token !== sourceLoadToken || currentStudent.value?.studentId !== studentId) {
      return;
    }
    sourceCache.value = {
      ...sourceCache.value,
      [relPath]: `// Failed to load source: ${(err as Error).message}`,
    };
  } finally {
    if (token === sourceLoadToken) {
      loadingSource.value = false;
    }
  }
}

async function selectTab(tabId: string) {
  editingSource.value = false;
  renameError.value = '';
  activeArtifactTab.value = tabId;
  if (tabId.startsWith('java:') && currentStudent.value) {
    const relPath = tabId.slice(5);
    await loadJavaFile(currentStudent.value.studentId, relPath);
    draftSource.value = sourceCache.value[relPath] ?? '';
  }
}

function getBaseFileName(relPath: string): string {
  const parts = relPath.replace(/\\/g, '/').split('/');
  return parts[parts.length - 1] || relPath;
}

async function startRenameFile(relPath: string) {
  const baseName = getBaseFileName(relPath);
  renamingFile.value = relPath;
  renameDraft.value = baseName;
  renameError.value = '';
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
  renameError.value = '';
}

async function confirmRenameFile() {
  const student = currentStudent.value;
  const oldFile = renamingFile.value;
  if (!student || !oldFile || renamingInProgress.value) return;
  const newName = renameDraft.value.trim();
  if (!newName) {
    renameError.value = 'New filename cannot be empty.';
    return;
  }

  renamingInProgress.value = true;
  renameError.value = '';
  try {
    const { student: updated, newFile } = await renameStudentFile(
      props.assignment.id,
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
    if (activeArtifactTab.value === `java:${oldFile}`) {
      activeArtifactTab.value = `java:${newFile}`;
    }
    renamingFile.value = null;
    renameDraft.value = '';
    emit('student-updated', updated);
    gradeFeedback.value = `Renamed to ${newFile} & re-evaluated (${updated.status}).`;
  } catch (err) {
    renameError.value = (err as Error).message;
  } finally {
    renamingInProgress.value = false;
  }
}

function toggleEditMode() {
  if (!activeArtifactTab.value.startsWith('java:')) return;
  const relPath = activeArtifactTab.value.slice(5);
  draftSource.value = sourceCache.value[relPath] ?? '';
  editingSource.value = !editingSource.value;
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
        const res = await fetchStudentSource(props.assignment.id, studentId, relPath);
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

async function handleSaveEditedJava() {
  if (!currentStudent.value || !activeArtifactTab.value.startsWith('java:')) return;
  const relPath = activeArtifactTab.value.slice(5);
  const targetStudentId = currentStudent.value.studentId;
  const savedContent = draftSource.value;
  savingSource.value = true;
  gradeFeedback.value = '';
  try {
    const { student } = await saveStudentSource(
      props.assignment.id,
      targetStudentId,
      relPath,
      savedContent
    );
    if (currentStudent.value?.studentId === targetStudentId) {
      sourceCache.value = { ...sourceCache.value, [relPath]: savedContent };
      editingSource.value = false;
    }
    emit('student-updated', student);
    gradeFeedback.value = `Saved & re-ran (${student.status}).`;
  } catch (err) {
    gradeFeedback.value = `Error: ${(err as Error).message}`;
  } finally {
    savingSource.value = false;
  }
}

async function handleRerun() {
  if (!currentStudent.value) return;
  rerunning.value = true;
  gradeFeedback.value = '';
  try {
    const { student } = await rerunStudent(props.assignment.id, currentStudent.value.studentId, {
      selectedMainClass: selectedMainClass.value || undefined,
      customStdin: customStdinInput.value.length > 0 ? customStdinInput.value : null,
      customCliArgs: customCliArgsInput.value.trim().length > 0 ? customCliArgsInput.value.trim() : null,
    });
    emit('student-updated', student);
    gradeFeedback.value = `Re-evaluated: ${student.status}.`;
  } catch (err) {
    gradeFeedback.value = `Error: ${(err as Error).message}`;
  } finally {
    rerunning.value = false;
  }
}

function clearOverrides() {
  customStdinInput.value = '';
  customCliArgsInput.value = '';
}

function applyQuickScore(fraction: number) {
  const val = Math.round(props.assignment.maxScore * fraction * 100) / 100;
  draftScore.value = val;
}

function applyLateDeductionToDraft(tier: 'WEEK_1' | 'OVER_WEEK_1') {
  const baseScore =
    draftScore.value === null || (draftScore.value as unknown) === ''
      ? props.assignment.maxScore
      : Number(draftScore.value);
  if (!Number.isFinite(baseScore)) return;
  draftScore.value = applyLatePenalty(baseScore, tier);
  draftLateTier.value = tier;
  draftComment.value = syncLateCommentNote(draftComment.value, tier);
}

async function selectLateTier(tier: LatePenaltyTier) {
  if (!currentStudent.value) return;
  draftLateTier.value = tier;
  draftComment.value = syncLateCommentNote(draftComment.value, tier);
  if (currentStudent.value.status === 'CORRECT') {
    draftScore.value = applyLatePenalty(props.assignment.maxScore, tier);
    await saveGrade();
  }
}

function appendChip(chip: string) {
  if (!draftComment.value.trim()) {
    draftComment.value = chip;
  } else if (!draftComment.value.includes(chip)) {
    draftComment.value = `${draftComment.value.trimEnd()}\n${chip}`;
  }
}

async function saveGrade(canvasSubmittedOverride?: boolean): Promise<boolean> {
  if (!currentStudent.value) return false;
  const prevStatus = currentStudent.value.status;
  savingGrade.value = true;
  gradeFeedback.value = '';
  try {
    if (draftStatus.value === 'FIXING' && dockFixingDeadline.value) {
      await markStudentFixing(
        props.assignment.id,
        currentStudent.value.studentId,
        new Date(dockFixingDeadline.value).toISOString(),
        draftComment.value || 'Resubmission required.'
      );
    }

    const existingTier =
      currentStudent.value.latePenaltyTier ??
      (currentStudent.value.isCanvasLate ? 'WEEK_1' : 'NONE');
    const includeLateTier =
      currentStudent.value.isCanvasLate ||
      draftLateTier.value !== existingTier ||
      draftLateTier.value !== 'NONE';

    const { student } = await updateStudentGrade(
      props.assignment.id,
      currentStudent.value.studentId,
      {
        score: draftScore.value === null || (draftScore.value as unknown) === '' ? null : Number(draftScore.value),
        status: draftStatus.value,
        comment: draftComment.value,
        canvasSubmitted:
          canvasSubmittedOverride !== undefined
            ? canvasSubmittedOverride
            : currentStudent.value.canvasSubmitted,
        ...(includeLateTier ? { latePenaltyTier: draftLateTier.value } : {}),
      }
    );
    emit('student-updated', student);
    if (canvasSubmittedOverride) {
      gradeFeedback.value = 'Saved & marked checked on Canvas.';
    } else if (student.status === 'REVIEWED' && prevStatus === 'PENDING') {
      gradeFeedback.value = 'Saved — marked REVIEWED.';
    } else {
      gradeFeedback.value = 'Grade saved.';
    }
    return true;
  } catch (err) {
    gradeFeedback.value = `Error: ${(err as Error).message}`;
    return false;
  } finally {
    savingGrade.value = false;
  }
}

async function handleMarkCheckedAndNext() {
  if (!currentStudent.value) return;
  const ok = await saveGrade(true);
  if (!ok) return;

  const idx = props.students.findIndex((s) => s.studentId === currentStudent.value?.studentId);
  const after = props.students.slice(idx + 1).find((s) => !s.canvasSubmitted);
  const wrap = props.students.slice(0, idx).find((s) => !s.canvasSubmitted);
  const next = after ?? wrap ?? props.students[idx + 1];
  if (next) {
    emit('update:selectedStudentId', next.studentId);
  }
}

async function toggleCanvasChecked() {
  if (!currentStudent.value) return;
  await saveGrade(!currentStudent.value.canvasSubmitted);
}

async function copyToClipboard(kind: 'score' | 'comment') {
  const text =
    kind === 'score'
      ? draftScore.value === null
        ? ''
        : String(draftScore.value)
      : draftComment.value;
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    copiedField.value = kind;
    setTimeout(() => {
      if (copiedField.value === kind) copiedField.value = null;
    }, 1500);
  } catch {
    gradeFeedback.value = 'Clipboard access denied by browser.';
  }
}

watch(
  () => draftStatus.value,
  (status) => {
    if (status === 'FIXING' && !dockFixingDeadline.value) {
      dockFixingDeadline.value = getTodayBeforeMidnightIso();
    }
  }
);

async function confirmDockFixing() {
  if (!currentStudent.value || !dockFixingDeadline.value) return;
  savingGrade.value = true;
  try {
    const { student } = await markStudentFixing(
      props.assignment.id,
      currentStudent.value.studentId,
      new Date(dockFixingDeadline.value).toISOString(),
      draftComment.value || 'Resubmission required.'
    );
    emit('student-updated', student);
    gradeFeedback.value = 'Marked FIXING with deadline.';
  } catch (err) {
    gradeFeedback.value = `Error: ${(err as Error).message}`;
  } finally {
    savingGrade.value = false;
  }
}

function onKeyDown(e: KeyboardEvent) {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    e.preventDefault();
    void handleMarkCheckedAndNext();
  }
}

onMounted(() => window.addEventListener('keydown', onKeyDown));
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeyDown);
  resetCopyCodeState();
});
</script>

<template>
  <div class="flex min-h-0 flex-1 overflow-hidden">
    <!-- Left Pane: Student Queue -->
    <StudentSidebar
      :students="students"
      :selected-student-id="currentStudent?.studentId ?? null"
      :max-score="assignment.maxScore"
      :search-query="searchQuery"
      :active-filter="activeFilter"
      @select="emit('update:selectedStudentId', $event)"
      @update:search-query="searchQuery = $event"
      @update:active-filter="activeFilter = $event"
    />

    <!-- Center + Right Panes -->
    <template v-if="currentStudent">
      <!-- Center Pane: Diff & Artifacts -->
      <section class="flex min-w-0 flex-1 flex-col overflow-hidden bg-slate-950">
        <!-- Student Toolbar -->
        <div class="border-b border-slate-800 bg-slate-900/50 px-4 py-2.5">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex flex-wrap items-center gap-2">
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
                v-if="currentStudent.isCanvasLate || (currentStudent.latePenaltyTier && currentStudent.latePenaltyTier !== 'NONE')"
                class="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-semibold"
                :class="
                  currentStudent.latePenaltyTier === 'OVER_WEEK_1'
                    ? 'bg-red-500/20 text-red-300'
                    : currentStudent.latePenaltyTier === 'NONE'
                    ? 'bg-slate-700/70 text-slate-300'
                    : 'bg-rose-500/15 text-rose-300'
                "
              >
                <Clock class="h-3 w-3" />
                {{ getLateBadgeLabel(currentStudent.latePenaltyTier, currentStudent.isCanvasLate) }}
              </span>
              <span
                v-if="isVerifiedSubmittedAt(currentStudent)"
                data-testid="student-submitted-at"
                class="inline-flex items-center gap-1 rounded bg-slate-800/80 px-2 py-0.5 font-mono text-[11px] text-slate-300"
                :title="
                  currentStudent.submittedAtSource === 'resubmit'
                    ? `Resubmission time: ${formatDateTime24(currentStudent.submittedAt)}`
                    : `Verified from Mango Canvas: ${formatDateTime24(currentStudent.submittedAt)}`
                "
              >
                <Calendar class="h-3 w-3 text-slate-400" />
                Submitted {{ formatDateTime24(currentStudent.submittedAt) }}
              </span>
              <button
                v-else
                type="button"
                data-testid="sync-canvas-time-btn"
                class="inline-flex items-center gap-1 rounded border border-slate-700/80 bg-slate-800/60 px-2 py-0.5 text-[11px] text-slate-400 hover:border-amber-500/40 hover:text-amber-300"
                title="Archive timestamps only reflect download time. Click to sync exact submission timestamps from Mango Canvas."
                @click="emit('open-canvas-sync')"
              >
                <Calendar class="h-3 w-3" />
                Sync Canvas for submit time
              </button>
              <span
                v-if="!isWrittenAssignment && currentStudent.execution"
                class="rounded bg-slate-800 px-2 py-0.5 font-mono text-[11px] text-slate-300"
              >
                {{ currentStudent.execution.durationMs }}ms · exit
                {{ currentStudent.execution.exitCode ?? '—' }}
              </span>
              <button
                v-if="currentStudent.status === 'MISSING'"
                type="button"
                data-testid="fetch-student-submission-header-btn"
                class="inline-flex items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[11px] font-semibold text-amber-300 hover:bg-amber-500/25 disabled:cursor-not-allowed disabled:opacity-50"
                :disabled="!isCanvasLinked || fetchingCanvasSub"
                :title="
                  isCanvasLinked
                    ? 'Check Mango Canvas for a newly uploaded or late submission'
                    : 'Available only for assignments pulled from Mango Canvas.'
                "
                @click="handleFetchStudentSubmission"
              >
                <Loader2 v-if="fetchingCanvasSub" class="h-3 w-3 animate-spin" />
                <RefreshCw v-else class="h-3 w-3" />
                {{ fetchingCanvasSub ? 'Fetching...' : 'Fetch Submission' }}
              </button>
              <span
                v-if="currentStudent.attempt && currentStudent.attempt > 1"
                class="rounded bg-slate-800 px-2 py-0.5 font-mono text-[11px] text-slate-300"
                title="Multiple submission attempts on Mango Canvas"
              >
                Attempt #{{ currentStudent.attempt }}
              </span>
              <span
                v-if="currentStudent.canvasGroupName"
                class="rounded bg-indigo-500/15 px-2 py-0.5 text-[11px] text-indigo-300"
                title="Mango Canvas Group Submission"
              >
                Group: {{ currentStudent.canvasGroupName }}
              </span>
            </div>

            <div v-if="!isWrittenAssignment" class="flex flex-wrap items-center gap-2">
              <select
                v-if="currentStudent.detectedMainClasses.length > 0"
                v-model="selectedMainClass"
                class="rounded-md border border-slate-700 bg-slate-900 px-2 py-1 font-mono text-xs text-slate-200 focus:border-amber-500 focus:outline-none"
                title="Main class entrypoint"
              >
                <option
                  v-for="cls in currentStudent.detectedMainClasses"
                  :key="cls"
                  :value="cls"
                >
                  {{ cls }}
                </option>
              </select>

              <button
                type="button"
                class="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs text-slate-300 hover:bg-slate-800"
                @click="showOverrides = !showOverrides"
              >
                <SlidersHorizontal class="h-3.5 w-3.5" />
                Overrides
              </button>

              <button
                type="button"
                class="inline-flex items-center gap-1.5 rounded-md bg-amber-500 px-2.5 py-1 text-xs font-semibold text-slate-950 hover:bg-amber-400 disabled:opacity-50"
                :disabled="rerunning"
                @click="handleRerun"
              >
                <Loader2 v-if="rerunning" class="h-3.5 w-3.5 animate-spin" />
                <Play v-else class="h-3.5 w-3.5" />
                Re-run
              </button>

              <button
                v-if="
                  currentStudent.status === 'COMPILE_ERROR' ||
                  currentStudent.status === 'NO_MAIN' ||
                  currentStudent.status === 'FIXING'
                "
                type="button"
                class="rounded-md border border-sky-500/40 bg-sky-500/15 px-2.5 py-1 text-xs font-semibold text-sky-300 hover:bg-sky-500/25"
                @click="emit('open-triage', currentStudent.studentId)"
              >
                Open in Triage
              </button>
            </div>
          </div>

          <!-- Per-Student Rerun Overrides -->
          <div
            v-if="!isWrittenAssignment && showOverrides"
            class="mt-2.5 grid grid-cols-1 gap-2.5 rounded-lg border border-slate-800 bg-slate-950 p-2.5 sm:grid-cols-2"
          >
            <div>
              <label class="mb-1 block text-[11px] text-slate-400">
                Custom CLI Args (leave empty to use assignment default:
                <code class="text-slate-300">{{ assignment.cliArgs.join(' ') || 'none' }}</code>)
              </label>
              <input
                v-model="customCliArgsInput"
                type="text"
                placeholder="e.g. data.csv 5"
                class="w-full rounded border border-slate-700 bg-slate-900 px-2.5 py-1 font-mono text-xs text-slate-100"
              />
            </div>
            <div>
              <div class="mb-1 flex items-center justify-between">
                <label class="text-[11px] text-slate-400">
                  Custom stdin (leave empty for assignment default)
                </label>
                <button
                  type="button"
                  class="inline-flex items-center gap-1 text-[11px] text-slate-400 hover:text-slate-200"
                  @click="clearOverrides"
                >
                  <RotateCcw class="h-3 w-3" />
                  Reset
                </button>
              </div>
              <textarea
                v-model="customStdinInput"
                rows="2"
                placeholder="Custom stdin lines..."
                class="w-full rounded border border-slate-700 bg-slate-900 px-2.5 py-1 font-mono text-xs text-slate-100"
              />
            </div>
          </div>
        </div>

        <!-- Persistent Fetch Status Banner (visible after transitioning from MISSING) -->
        <div
          v-if="fetchCanvasNotice && currentStudent.status !== 'MISSING'"
          data-testid="fetch-canvas-notice"
          class="flex items-center justify-between gap-2 border-b px-4 py-2 text-xs font-medium"
          :class="{
            'border-emerald-500/30 bg-emerald-950/30 text-emerald-300': fetchCanvasNotice.kind === 'found',
            'border-amber-500/30 bg-amber-950/30 text-amber-300': fetchCanvasNotice.kind === 'not-found' || fetchCanvasNotice.kind === 'warning',
            'border-rose-500/30 bg-rose-950/30 text-rose-300': fetchCanvasNotice.kind === 'error',
          }"
        >
          <span>{{ fetchCanvasNotice.text }}</span>
          <button
            type="button"
            class="rounded p-0.5 opacity-70 hover:opacity-100"
            @click="fetchCanvasNotice = null"
          >
            <X class="h-3.5 w-3.5" />
          </button>
        </div>

        <!-- Written / Handwriting Viewer -->
        <WrittenViewer
          v-if="isWrittenAssignment"
          :assignment="assignment"
          :student="currentStudent"
          :can-fetch-canvas="isCanvasLinked"
          :fetching-canvas-submission="fetchingCanvasSub"
          :fetch-canvas-notice="fetchCanvasNotice"
          @open-settings="emit('open-settings')"
          @fetch-student-submission="handleFetchStudentSubmission"
        />

        <!-- Coding Missing Submission State -->
        <div
          v-else-if="currentStudent.status === 'MISSING'"
          data-testid="coding-missing-state"
          class="flex flex-1 flex-col items-center justify-center gap-3 bg-slate-950 p-8 text-center"
        >
          <div class="flex h-14 w-14 items-center justify-center rounded-2xl border border-zinc-700 bg-zinc-900 text-zinc-400">
            <UserX class="h-7 w-7" />
          </div>
          <div class="space-y-1">
            <h3 class="text-sm font-semibold text-slate-200">No Submission on Mango Canvas</h3>
            <p class="max-w-md text-xs text-slate-400">
              This student has not submitted files yet. Fetch directly from Mango Canvas to pull a late submission without recreating this assignment.
            </p>
          </div>
          <div class="flex flex-col items-center gap-2">
            <button
              type="button"
              data-testid="fetch-student-submission-btn"
              class="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/15 px-3.5 py-2 text-xs font-semibold text-amber-300 transition-colors hover:bg-amber-500/25 disabled:cursor-not-allowed disabled:opacity-50"
              :disabled="!isCanvasLinked || fetchingCanvasSub"
              :title="
                isCanvasLinked
                  ? 'Check Mango Canvas for a newly uploaded or late submission'
                  : 'Available only for assignments pulled from Mango Canvas.'
              "
              @click="handleFetchStudentSubmission"
            >
              <Loader2 v-if="fetchingCanvasSub" class="h-3.5 w-3.5 animate-spin" />
              <RefreshCw v-else class="h-3.5 w-3.5" />
              {{ fetchingCanvasSub ? 'Fetching from Mango...' : 'Fetch Student Submission' }}
            </button>
            <p
              v-if="fetchCanvasNotice"
              data-testid="fetch-canvas-notice"
              class="max-w-md rounded-md px-2.5 py-1 text-xs font-medium"
              :class="{
                'bg-emerald-500/15 text-emerald-300': fetchCanvasNotice.kind === 'found',
                'bg-amber-500/15 text-amber-300': fetchCanvasNotice.kind === 'not-found' || fetchCanvasNotice.kind === 'warning',
                'bg-rose-500/15 text-rose-300': fetchCanvasNotice.kind === 'error',
              }"
            >
              {{ fetchCanvasNotice.text }}
            </p>
          </div>
        </div>

        <!-- Coding Diff + Code Inspection -->
        <template v-else>
          <!-- Collapsible stderr / timeout warning -->
          <div
            v-if="hasDiagnosticWarning"
          class="border-b border-rose-500/30 bg-rose-950/35 px-4 py-2"
        >
          <button
            type="button"
            class="flex w-full items-center justify-between text-left text-xs font-semibold text-rose-300"
            @click="showStderrBanner = !showStderrBanner"
          >
            <span class="inline-flex items-center gap-1.5">
              <AlertTriangle class="h-3.5 w-3.5 text-rose-400" />
              {{
                currentStudent.execution?.timedOut
                  ? `Execution Timed Out (killed after ${assignment.timeoutMs}ms)`
                  : !currentStudent.execution?.compileSuccess
                  ? 'Compilation Failed (compileStderr)'
                  : `Runtime Diagnostics / stderr (exit ${currentStudent.execution?.exitCode ?? '—'})`
              }}
            </span>
            <ChevronDown v-if="showStderrBanner" class="h-4 w-4" />
            <ChevronRight v-else class="h-4 w-4" />
          </button>
          <pre
            v-if="showStderrBanner"
            class="mt-2 max-h-28 overflow-auto rounded border border-rose-500/20 bg-slate-950/80 p-2.5 font-mono text-[11px] whitespace-pre-wrap text-rose-200"
          >{{
            currentStudent.execution?.compileStderr ||
            currentStudent.execution?.stderr ||
            (currentStudent.execution?.timedOut ? 'Possible infinite loop or blocking Scanner input.' : '')
          }}</pre>
        </div>

        <!-- Top Half: Side-by-Side Output Diff -->
        <div class="flex min-h-0 flex-1 flex-col border-b border-slate-800">
          <div class="grid grid-cols-2 border-b border-slate-800 bg-slate-900/40 text-[11px] font-semibold tracking-wide text-slate-400 uppercase">
            <div class="border-r border-slate-800 px-3 py-1.5">Expected Outcome</div>
            <div class="flex items-center justify-between gap-2 px-3 py-1">
              <span>Student Actual stdout</span>
              <div
                v-if="showStdoutModeToggle"
                class="inline-flex rounded border border-slate-700 bg-slate-950 p-0.5 text-[10px] font-medium normal-case"
              >
                <button
                  type="button"
                  data-testid="stdout-mode-clean"
                  class="rounded px-2 py-0.5 transition-colors"
                  :class="
                    stdoutViewMode === 'clean'
                      ? 'bg-amber-500 text-slate-950'
                      : 'text-slate-400 hover:text-slate-200'
                  "
                  @click="stdoutViewMode = 'clean'"
                >
                  Clean Output
                </button>
                <button
                  type="button"
                  data-testid="stdout-mode-raw"
                  class="rounded px-2 py-0.5 transition-colors"
                  :class="
                    stdoutViewMode === 'raw'
                      ? 'bg-amber-500 text-slate-950'
                      : 'text-slate-400 hover:text-slate-200'
                  "
                  @click="stdoutViewMode = 'raw'"
                >
                  Raw Stdout
                </button>
              </div>
            </div>
          </div>

          <div class="grid min-h-0 flex-1 grid-cols-2 overflow-auto font-mono text-xs">
            <!-- Expected column -->
            <div class="border-r border-slate-800 bg-slate-950">
              <div
                v-for="(line, idx) in sideBySideDiff.leftLines"
                :key="'l-' + idx"
                class="flex min-h-5 border-b border-slate-900/60"
                :class="{
                  'bg-emerald-500/12 text-emerald-200': line.kind === 'removed',
                  'bg-slate-900/30 text-slate-600': line.kind === 'empty',
                  'text-slate-300': line.kind === 'same',
                }"
              >
                <span class="w-9 shrink-0 select-none border-r border-slate-900 px-1.5 py-0.5 text-right text-[10px] text-slate-600">
                  {{ line.lineNum ?? '' }}
                </span>
                <span class="flex-1 px-2.5 py-0.5 whitespace-pre-wrap break-all">{{ line.text || ' ' }}</span>
              </div>
              <div
                v-if="sideBySideDiff.leftLines.length === 0"
                class="p-3 text-slate-500 italic"
              >
                (empty expected output)
              </div>
            </div>

            <!-- Actual column -->
            <div class="bg-slate-950">
              <div
                v-for="(line, idx) in sideBySideDiff.rightLines"
                :key="'r-' + idx"
                class="flex min-h-5 border-b border-slate-900/60"
                :class="{
                  'bg-rose-500/15 text-rose-200': line.kind === 'added',
                  'bg-slate-900/30 text-slate-600': line.kind === 'empty',
                  'text-slate-300': line.kind === 'same',
                }"
              >
                <span class="w-9 shrink-0 select-none border-r border-slate-900 px-1.5 py-0.5 text-right text-[10px] text-slate-600">
                  {{ line.lineNum ?? '' }}
                </span>
                <span class="flex-1 px-2.5 py-0.5 whitespace-pre-wrap break-all">{{ line.text || ' ' }}</span>
              </div>
              <div
                v-if="sideBySideDiff.rightLines.length === 0"
                class="p-3 text-slate-500 italic"
              >
                (no stdout captured)
              </div>
            </div>
          </div>
        </div>

        <!-- Bottom Half: Artifact Tabs (Java Source + Screenshots + CSVs) -->
        <div class="flex min-h-0 flex-1 flex-col bg-slate-950">
          <div class="flex items-center justify-between gap-2 border-b border-slate-800 bg-slate-900/40 px-3 py-1.5">
            <div class="flex items-center gap-1 overflow-x-auto">
              <template v-for="tab in artifactTabs" :key="tab.kind === 'java' ? 'java:' + tab.path : tab.kind">
                <div
                  v-if="tab.kind === 'java' && renamingFile === tab.path"
                  class="inline-flex shrink-0 items-center gap-1 rounded-md bg-slate-800 px-1.5 py-0.5 ring-1 ring-amber-500/60"
                >
                  <Code2 class="h-3.5 w-3.5 shrink-0 text-amber-400" />
                  <input
                    ref="renameInputRef"
                    v-model="renameDraft"
                    data-testid="rename-file-input"
                    type="text"
                    class="w-40 bg-slate-950 px-1.5 py-0.5 font-mono text-xs text-slate-100 focus:outline-none"
                    :disabled="renamingInProgress"
                    @keydown.enter.prevent="confirmRenameFile"
                    @keydown.esc.prevent="cancelRenameFile"
                  />
                  <button
                    type="button"
                    data-testid="rename-file-confirm"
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
                    data-testid="rename-file-cancel"
                    class="rounded p-0.5 text-slate-400 hover:bg-slate-700 hover:text-slate-100 disabled:opacity-50"
                    title="Cancel rename"
                    :disabled="renamingInProgress"
                    @click="cancelRenameFile"
                  >
                    <X class="h-3.5 w-3.5" />
                  </button>
                </div>

                <div
                  v-else-if="tab.kind === 'java'"
                  class="inline-flex shrink-0 items-center gap-0.5 rounded-md transition-colors"
                  :class="
                    activeArtifactTab === 'java:' + tab.path
                      ? 'bg-amber-500/20 text-amber-300 ring-1 ring-amber-500/40'
                      : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
                  "
                >
                  <button
                    type="button"
                    class="inline-flex items-center gap-1.5 py-1 pl-2.5 pr-1 font-mono text-xs"
                    title="Double-click to rename file"
                    @click="selectTab('java:' + tab.path)"
                    @dblclick.stop="startRenameFile(tab.path)"
                  >
                    <Code2 class="h-3.5 w-3.5" />
                    {{ tab.path }}
                  </button>
                  <button
                    type="button"
                    data-testid="rename-file-btn"
                    class="mr-1 rounded p-0.5 opacity-60 hover:bg-slate-700/60 hover:opacity-100"
                    title="Rename file"
                    @click.stop="startRenameFile(tab.path)"
                  >
                    <Pencil class="h-3 w-3" />
                  </button>
                </div>

                <button
                  v-else-if="tab.kind === 'screenshots'"
                  type="button"
                  class="inline-flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1 text-xs transition-colors"
                  :class="
                    activeArtifactTab === 'screenshots'
                      ? 'bg-amber-500/20 text-amber-300 ring-1 ring-amber-500/40'
                      : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
                  "
                  @click="selectTab('screenshots')"
                >
                  <ImageIcon class="h-3.5 w-3.5" />
                  Screenshots ({{ currentStudent.imageFiles.length }})
                </button>

                <button
                  v-else-if="tab.kind === 'csvs'"
                  type="button"
                  class="inline-flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1 text-xs transition-colors"
                  :class="
                    activeArtifactTab === 'csvs'
                      ? 'bg-amber-500/20 text-amber-300 ring-1 ring-amber-500/40'
                      : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
                  "
                  @click="selectTab('csvs')"
                >
                  <FileSpreadsheet class="h-3.5 w-3.5" />
                  CSVs ({{ currentStudent.csvFiles.length }})
                </button>

                <button
                  v-else-if="tab.kind === 'transcript'"
                  type="button"
                  data-testid="tab-transcript"
                  class="inline-flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1 text-xs transition-colors"
                  :class="
                    activeArtifactTab === 'transcript'
                      ? 'bg-amber-500/20 text-amber-300 ring-1 ring-amber-500/40'
                      : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
                  "
                  @click="selectTab('transcript')"
                >
                  <Terminal class="h-3.5 w-3.5" />
                  Interactive Input / Terminal Transcript
                </button>
              </template>
            </div>

            <div class="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                data-testid="copy-all-code-btn"
                class="inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50"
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

              <template v-if="activeArtifactTab.startsWith('java:')">
                <button
                  v-if="editingSource"
                  type="button"
                  class="inline-flex items-center gap-1 rounded-md bg-emerald-500 px-2.5 py-1 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
                  :disabled="savingSource"
                  @click="handleSaveEditedJava"
                >
                  <Loader2 v-if="savingSource" class="h-3.5 w-3.5 animate-spin" />
                  <Save v-else class="h-3.5 w-3.5" />
                  Save &amp; Re-run
                </button>
                <button
                  type="button"
                  class="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs text-slate-300 hover:bg-slate-800"
                  @click="toggleEditMode"
                >
                  <Pencil class="h-3.5 w-3.5" />
                  {{ editingSource ? 'Cancel Edit' : 'Edit & Re-run' }}
                </button>
              </template>
            </div>
          </div>

          <div
            v-if="renameError"
            data-testid="rename-error"
            class="flex items-center justify-between gap-2 border-b border-rose-500/40 bg-rose-950/40 px-3 py-1.5 text-xs text-rose-300"
          >
            <span>{{ renameError }}</span>
            <button
              type="button"
              class="rounded p-0.5 text-rose-300 hover:bg-rose-500/20"
              @click="renameError = ''"
            >
              <X class="h-3.5 w-3.5" />
            </button>
          </div>

          <div class="min-h-0 flex-1 overflow-auto">
            <!-- Java Source Viewer / Editor -->
            <template v-if="activeArtifactTab.startsWith('java:')">
              <div
                v-if="loadingSource"
                class="flex h-full items-center justify-center text-xs text-slate-400"
              >
                <Loader2 class="mr-2 h-4 w-4 animate-spin" />
                Loading source...
              </div>
              <textarea
                v-else-if="editingSource"
                v-model="draftSource"
                spellcheck="false"
                class="h-full w-full resize-none bg-slate-950 p-4 font-mono text-[13px] leading-relaxed text-slate-100 focus:outline-none"
              />
              <div v-else class="p-2 font-mono text-[13px] leading-relaxed">
                <div
                  v-for="(lineHtml, i) in highlightedLines"
                  :key="i"
                  class="flex hover:bg-slate-900/60"
                >
                  <span class="w-11 shrink-0 select-none pr-3 text-right text-[11px] text-slate-600">
                    {{ i + 1 }}
                  </span>
                  <pre class="language-java flex-1 whitespace-pre"><code class="language-java" v-html="lineHtml || ' '"></code></pre>
                </div>
              </div>
            </template>

            <!-- Screenshots Gallery -->
            <div v-else-if="activeArtifactTab === 'screenshots'" class="p-4">
              <div
                v-if="currentStudent.imageFiles.length === 0"
                class="py-8 text-center text-xs text-slate-500"
              >
                No screenshot images (.png, .jpg, .webp) were submitted by this student.
              </div>
              <div v-else class="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div
                  v-for="img in currentStudent.imageFiles"
                  :key="img"
                  class="overflow-hidden rounded-lg border border-slate-800 bg-slate-900"
                >
                  <div class="border-b border-slate-800 px-3 py-1.5 font-mono text-[11px] text-slate-300">
                    {{ img }}
                  </div>
                  <img
                    :src="getStudentFileUrl(assignment.id, currentStudent.studentId, img)"
                    :alt="img"
                    class="max-h-72 w-full cursor-zoom-in bg-slate-950 object-contain p-2"
                    @click="zoomedImageUrl = getStudentFileUrl(assignment.id, currentStudent.studentId, img)"
                  />
                </div>
              </div>
            </div>

            <!-- CSV Anti-Tamper Info -->
            <div v-else-if="activeArtifactTab === 'csvs'" class="space-y-3 p-4 text-xs text-slate-300">
              <div class="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-3 text-emerald-200">
                <p class="font-semibold">CSV Anti-Tamper Active</p>
                <p class="mt-1 text-emerald-300/90">
                  Before executing this student's code, the runner injects the authoritative reference CSV
                  (<code class="font-mono">{{ assignment.authoritativeCsvName || 'reference.csv' }}</code>)
                  and overwrites any student-submitted CSVs or hardcoded <code class="font-mono">*.csv</code> string paths inside their sandbox.
                </p>
              </div>
              <div>
                <h4 class="mb-1.5 text-[11px] font-semibold text-slate-400 uppercase">
                  CSV Files Found in Student Archive
                </h4>
                <ul v-if="currentStudent.csvFiles.length > 0" class="list-disc space-y-1 pl-5 font-mono text-slate-300">
                  <li v-for="csv in currentStudent.csvFiles" :key="csv">{{ csv }}</li>
                </ul>
                <p v-else class="text-slate-500">None submitted directly by student.</p>
              </div>
            </div>

            <!-- Interactive Input / Terminal Transcript -->
            <div
              v-else-if="activeArtifactTab === 'transcript'"
              data-testid="transcript-panel"
              class="grid grid-cols-1 gap-4 p-4 text-xs lg:grid-cols-3"
            >
              <div class="rounded-lg border border-slate-800 bg-slate-900/60 p-3">
                <h4 class="mb-2 text-[11px] font-semibold tracking-wide text-sky-300 uppercase">
                  Fed stdin Input ({{ stdinLinesDisplay.length }} line{{ stdinLinesDisplay.length === 1 ? '' : 's' }})
                </h4>
                <div v-if="stdinLinesDisplay.length > 0" class="space-y-1 font-mono text-[11px]">
                  <div
                    v-for="(line, idx) in stdinLinesDisplay"
                    :key="idx"
                    class="flex items-center gap-2 rounded bg-slate-950/80 px-2 py-1"
                  >
                    <span class="w-5 shrink-0 text-right text-slate-600">{{ idx + 1 }}</span>
                    <span
                      v-if="line.trim() === ''"
                      class="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-amber-300"
                    >
                      &lt;Enter&gt;
                    </span>
                    <span v-else class="break-all text-slate-200">{{ line }}</span>
                  </div>
                </div>
                <p v-else class="text-slate-500 italic">No stdin lines configured.</p>
              </div>

              <div class="rounded-lg border border-slate-800 bg-slate-900/60 p-3 lg:col-span-2">
                <h4 class="mb-2 text-[11px] font-semibold tracking-wide text-emerald-300 uppercase">
                  Reconstructed Terminal Transcript
                </h4>
                <pre
                  v-if="resolvedExecutionOutputs.interactiveTranscript"
                  data-testid="transcript-output"
                  class="max-h-72 overflow-auto rounded border border-slate-800 bg-slate-950 p-3 font-mono text-[12px] leading-relaxed whitespace-pre-wrap text-slate-200"
                >{{ resolvedExecutionOutputs.interactiveTranscript }}</pre>
                <p v-else class="text-slate-500 italic">
                  No interactive transcript captured for this execution.
                </p>
              </div>
            </div>
          </div>
        </div>
        </template>
      </section>

      <!-- Right Pane: Evaluation & Mango Canvas Sync Dock -->
      <aside class="flex w-84 shrink-0 flex-col border-l border-slate-800 bg-slate-900/70">
        <div class="border-b border-slate-800 px-4 py-3">
          <h3 class="text-xs font-semibold tracking-wide text-slate-200 uppercase">
            Evaluation &amp; Canvas Sync
          </h3>
        </div>

        <div class="flex-1 space-y-4 overflow-y-auto p-4">
          <!-- Status Selector -->
          <div>
            <label class="mb-1.5 block text-xs font-medium text-slate-300">Submission Status</label>
            <select
              v-model="draftStatus"
              class="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs font-semibold text-slate-100 focus:border-amber-500 focus:outline-none"
            >
              <option value="CORRECT">CORRECT</option>
              <option value="PENDING">PENDING</option>
              <option value="REVIEWED">REVIEWED</option>
              <option value="MISSING">MISSING</option>
              <option value="FIXING">FIXING</option>
              <option value="ZERO_LATE">ZERO_LATE</option>
              <option v-if="!isWrittenAssignment" value="COMPILE_ERROR">COMPILE_ERROR</option>
              <option v-if="!isWrittenAssignment" value="NO_MAIN">NO_MAIN</option>
              <option v-if="!isWrittenAssignment" value="COMPILED">COMPILED</option>
            </select>
            <p
              v-if="currentStudent.status === 'FIXING' && currentStudent.resubmissionDeadline"
              class="mt-1 text-[11px] text-sky-300"
            >
              Active deadline: {{ new Date(currentStudent.resubmissionDeadline).toLocaleString() }}
            </p>
          </div>

          <div
            v-if="draftStatus === 'FIXING'"
            class="space-y-2 rounded-lg border border-sky-500/30 bg-sky-950/30 p-2.5"
          >
            <label class="block text-[11px] font-medium text-sky-200">
              Set Fixing Deadline (24h)
            </label>
            <DeadlinePicker v-model="dockFixingDeadline" compact />
            <div class="flex justify-end">
              <button
                type="button"
                class="rounded bg-sky-500 px-2.5 py-1 text-[11px] font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-50"
                :disabled="savingGrade || !dockFixingDeadline"
                @click="confirmDockFixing"
              >
                Apply FIXING
              </button>
            </div>
          </div>

          <!-- Late Penalty Tier -->
          <div
            v-if="currentStudent.isCanvasLate || draftLateTier !== 'NONE'"
            class="space-y-1.5 rounded-lg border border-rose-500/25 bg-rose-950/20 p-2.5"
          >
            <div class="flex items-center justify-between">
              <span class="inline-flex items-center gap-1 text-[11px] font-semibold text-rose-200">
                <Clock class="h-3 w-3" />
                Late Judgement
              </span>
              <span
                v-if="isVerifiedSubmittedAt(currentStudent)"
                data-testid="late-submitted-at"
                class="font-mono text-[10px] text-slate-400"
                :title="`Submitted: ${formatDateTime24(currentStudent.submittedAt)}`"
              >
                {{ formatDateTime24(currentStudent.submittedAt) }}
              </span>
              <button
                v-else
                type="button"
                class="text-[10px] text-slate-400 underline hover:text-amber-300"
                @click="emit('open-canvas-sync')"
              >
                Sync Canvas time
              </button>
            </div>
            <div class="grid grid-cols-3 gap-1">
              <button
                type="button"
                class="rounded border px-1.5 py-1 text-[10px] font-medium transition-colors"
                :class="
                  draftLateTier === 'NONE'
                    ? 'border-emerald-500/50 bg-emerald-500/20 text-emerald-200'
                    : 'border-slate-700 bg-slate-950 text-slate-300 hover:bg-slate-800'
                "
                @click="selectLateTier('NONE')"
              >
                Waive (0%)
              </button>
              <button
                type="button"
                class="rounded border px-1.5 py-1 text-[10px] font-medium transition-colors"
                :class="
                  draftLateTier === 'WEEK_1'
                    ? 'border-amber-500/50 bg-amber-500/20 text-amber-200'
                    : 'border-slate-700 bg-slate-950 text-slate-300 hover:bg-slate-800'
                "
                @click="selectLateTier('WEEK_1')"
              >
                ≤1 wk (-25%)
              </button>
              <button
                type="button"
                class="rounded border px-1.5 py-1 text-[10px] font-medium transition-colors"
                :class="
                  draftLateTier === 'OVER_WEEK_1'
                    ? 'border-rose-500/50 bg-rose-500/20 text-rose-200'
                    : 'border-slate-700 bg-slate-950 text-slate-300 hover:bg-slate-800'
                "
                @click="selectLateTier('OVER_WEEK_1')"
              >
                &gt;1 wk (-50%)
              </button>
            </div>
          </div>

          <!-- Score Input -->
          <div>
            <div class="mb-1.5 flex items-center justify-between gap-1">
              <label class="text-xs font-medium text-slate-300">
                Score (0 – {{ assignment.maxScore }})
              </label>
              <div class="flex flex-wrap gap-1">
                <button
                  type="button"
                  class="rounded border border-slate-700 bg-slate-950 px-1.5 py-0.5 text-[11px] text-slate-300 hover:bg-slate-800"
                  @click="applyQuickScore(0)"
                >
                  0
                </button>
                <button
                  type="button"
                  class="rounded border border-slate-700 bg-slate-950 px-1.5 py-0.5 text-[11px] text-slate-300 hover:bg-slate-800"
                  @click="applyQuickScore(0.5)"
                >
                  Half
                </button>
                <button
                  type="button"
                  class="rounded border border-slate-700 bg-slate-950 px-1.5 py-0.5 text-[11px] text-emerald-300 hover:bg-slate-800"
                  @click="applyQuickScore(1)"
                >
                  Full
                </button>
                <button
                  type="button"
                  class="rounded border border-amber-500/35 bg-amber-500/10 px-1.5 py-0.5 text-[11px] font-medium text-amber-300 hover:bg-amber-500/20"
                  title="Deduct 25% from current score (or Max Score if blank)"
                  @click="applyLateDeductionToDraft('WEEK_1')"
                >
                  -25%
                </button>
                <button
                  type="button"
                  class="rounded border border-rose-500/35 bg-rose-500/10 px-1.5 py-0.5 text-[11px] font-medium text-rose-300 hover:bg-rose-500/20"
                  title="Deduct 50% from current score (or Max Score if blank)"
                  @click="applyLateDeductionToDraft('OVER_WEEK_1')"
                >
                  -50%
                </button>
              </div>
            </div>
            <input
              v-model.number="draftScore"
              type="number"
              min="0"
              :max="assignment.maxScore"
              step="any"
              placeholder="Unscored"
              class="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-sm font-semibold text-slate-100 placeholder-slate-500 focus:border-amber-500 focus:outline-none"
            />
          </div>

          <!-- Feedback Comment & Quick Chips -->
          <div>
            <label class="mb-1.5 block text-xs font-medium text-slate-300">TA Comment</label>
            <textarea
              v-model="draftComment"
              rows="5"
              placeholder="Feedback for student on Mango Canvas..."
              class="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs leading-relaxed text-slate-100 placeholder-slate-500 focus:border-amber-500 focus:outline-none"
            />
            <div class="mt-2 flex flex-wrap gap-1.5">
              <button
                v-for="chip in presetChips"
                :key="chip"
                type="button"
                class="rounded-md border border-slate-700/80 bg-slate-950 px-2 py-1 text-[11px] text-slate-300 transition-colors hover:border-amber-500/50 hover:text-amber-200"
                @click="appendChip(chip)"
              >
                + {{ chip }}
              </button>
            </div>
          </div>

          <button
            type="button"
            class="flex w-full items-center justify-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-semibold text-slate-100 hover:bg-slate-700 disabled:opacity-50"
            :disabled="savingGrade"
            @click="saveGrade()"
          >
            <Loader2 v-if="savingGrade" class="h-3.5 w-3.5 animate-spin" />
            <Save v-else class="h-3.5 w-3.5" />
            Save Grade &amp; Comment
          </button>

          <p
            v-if="gradeFeedback"
            class="text-xs"
            :class="gradeFeedback.startsWith('Error') ? 'text-rose-400' : 'text-emerald-400'"
          >
            {{ gradeFeedback }}
          </p>
        </div>

        <!-- Mango Canvas Sync Footer -->
        <div class="space-y-2 border-t border-slate-800 bg-slate-950/80 p-4">
          <div class="grid grid-cols-2 gap-2">
            <button
              type="button"
              class="inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800"
              @click="copyToClipboard('score')"
            >
              <Check v-if="copiedField === 'score'" class="h-3.5 w-3.5 text-emerald-400" />
              <Copy v-else class="h-3.5 w-3.5 text-slate-400" />
              {{ copiedField === 'score' ? 'Copied!' : 'Copy Score' }}
            </button>

            <button
              type="button"
              class="inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800"
              @click="copyToClipboard('comment')"
            >
              <Check v-if="copiedField === 'comment'" class="h-3.5 w-3.5 text-emerald-400" />
              <Copy v-else class="h-3.5 w-3.5 text-slate-400" />
              {{ copiedField === 'comment' ? 'Copied!' : 'Copy Comment' }}
            </button>
          </div>

          <button
            type="button"
            class="flex w-full items-center justify-center gap-2 rounded-lg bg-emerald-500 px-3 py-2.5 text-xs font-bold text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
            :disabled="savingGrade"
            @click="handleMarkCheckedAndNext"
          >
            <CheckCircle2 class="h-4 w-4" />
            Mark Checked on Canvas &amp; Next (Ctrl+Enter)
          </button>

          <button
            v-if="currentStudent.canvasSubmitted"
            type="button"
            class="w-full text-center text-[11px] text-slate-400 hover:text-slate-200"
            @click="toggleCanvasChecked"
          >
            Currently checked on Canvas · Click to uncheck
          </button>
        </div>
      </aside>
    </template>

    <div
      v-else
      class="flex flex-1 items-center justify-center text-sm text-slate-500"
    >
      No student submissions found in this assignment.
    </div>

    <!-- Image Lightbox -->
    <div
      v-if="zoomedImageUrl"
      class="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-6"
      @click="zoomedImageUrl = null"
    >
      <button
        type="button"
        class="absolute top-4 right-4 rounded-full bg-slate-800 p-2 text-slate-200 hover:bg-slate-700"
        @click="zoomedImageUrl = null"
      >
        <X class="h-5 w-5" />
      </button>
      <img
        :src="zoomedImageUrl"
        alt="Zoomed student screenshot"
        class="max-h-full max-w-full rounded-lg border border-slate-700 object-contain"
        @click.stop
      />
    </div>
  </div>
</template>
