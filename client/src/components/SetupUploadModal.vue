<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import {
  CloudDownload,
  Code2,
  FileArchive,
  FileSpreadsheet,
  FolderOpen,
  Globe,
  Loader2,
  PenTool,
  Plus,
  RefreshCw,
  Settings2,
  ShieldCheck,
  Trash2,
  Upload,
  X,
} from 'lucide-vue-next';
import {
  fetchCanvasAssignmentMeta,
  fetchCanvasAssignments,
  fetchCanvasCourses,
  fetchCanvasWebSubmissionsPreview,
  fetchCourseRosters,
  setupAssignment,
  setupCanvasAssignment,
  setupWebAssignment,
  updateAssignment,
  updateAssignmentAnswerKey,
} from '../api/client';
import type {
  AppStatePayload,
  AssignmentConfig,
  AssignmentType,
  CanvasAssignmentSummary,
  CanvasCourseSummary,
  CanvasWebSubmissionsPreviewResponse,
  CourseRosterSummary,
  NpmScriptStep,
  RubricCriterion,
} from '../types';
import { getTodayBeforeMidnightIso } from '../utils/deadline';
import { sanitizeStdinInput, splitStdinLines } from '../utils/interactiveOutput';
import DeadlinePicker from './DeadlinePicker.vue';

const props = defineProps<{
  open: boolean;
  mode: 'create' | 'edit';
  assignment: AssignmentConfig | null;
  hasSavedCanvasToken?: boolean;
  savedCanvasBaseUrl?: string | null;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'completed', payload: AppStatePayload): void;
  (e: 'open-canvas-settings'): void;
}>();

const name = ref('');
const courseName = ref('');
const assignmentType = ref<AssignmentType>('coding');
const runnerMode = ref<'java-cli' | 'web-repo'>('java-cli');
const dueDate = ref('');
const maxScore = ref(10);

// Web Dev (GitHub Repo) setup state
const webCourseId = ref('');
const webLabKeyword = ref('');
const webLabStartDate = ref('');
const webLateDeadline = ref('');
const webMinCommits = ref(3);
const webPreviewCommand = ref('npm start');
const webAutoCleanupNodeModules = ref(true);
const webPipelineCommands = ref<NpmScriptStep[]>([]);
const webRubric = ref<RubricCriterion[]>([]);
const webSourceMode = ref<'zip' | 'csv' | 'reuse' | 'canvas'>('zip');
const webSubmissionZip = ref<File | null>(null);
const webRosterCsv = ref<File | null>(null);
const webReuseCourseId = ref('');
const savedCourseRosters = ref<CourseRosterSummary[]>([]);
const webCanvasPreview = ref<CanvasWebSubmissionsPreviewResponse | null>(null);
const loadingWebCanvasPreview = ref(false);
const webCanvasPreviewError = ref('');
const webPreviewExpanded = ref(false);
const webRepoOverrides = ref<Record<string, string>>({});

function defaultWebPipeline(): NpmScriptStep[] {
  return [
    { id: 'warmup', label: 'Warmup', command: 'npm run warmup', timeoutMs: 30000, required: true },
    { id: 'slow', label: 'Slow', command: 'npm run slow', timeoutMs: 30000, required: true },
    { id: 'test', label: 'Test', command: 'npm test', timeoutMs: 30000, required: true },
  ];
}

function defaultWebRubric(): RubricCriterion[] {
  return [
    { id: 'lab-achievement', label: 'Lab Achievement', maxScore: 8 },
    { id: 'github-usage', label: 'GitHub Usage', maxScore: 1 },
    { id: 'in-class-explanation', label: 'In-Class Explanation', maxScore: 1 },
  ];
}

function addWebScriptStep() {
  webPipelineCommands.value = [
    ...webPipelineCommands.value,
    {
      id: `step-${Date.now()}`,
      label: '',
      command: 'npm run ',
      timeoutMs: 30000,
      required: true,
    },
  ];
}

function removeWebScriptStep(idx: number) {
  webPipelineCommands.value = webPipelineCommands.value.filter((_, i) => i !== idx);
}

function addRubricCriterion() {
  webRubric.value = [
    ...webRubric.value,
    { id: `crit-${Date.now()}`, label: '', maxScore: 1 },
  ];
}

function removeRubricCriterion(idx: number) {
  webRubric.value = webRubric.value.filter((_, i) => i !== idx);
}

const webRubricTotal = computed(() =>
  webRubric.value.reduce((sum, r) => sum + (Number(r.maxScore) || 0), 0)
);

function onWebZipSelected(event: Event) {
  const input = event.target as HTMLInputElement;
  webSubmissionZip.value = input.files?.[0] ?? null;
}

function onWebCsvSelected(event: Event) {
  const input = event.target as HTMLInputElement;
  webRosterCsv.value = input.files?.[0] ?? null;
}

async function loadSavedCourseRosters() {
  try {
    const res = await fetchCourseRosters();
    savedCourseRosters.value = res.courses;
    if (!webReuseCourseId.value && res.courses.length > 0) {
      webReuseCourseId.value = res.courses[0].courseId;
    }
  } catch {
    // Non-fatal
  }
}
const expectedOutput = ref('');
const authoritativeCsvName = ref('data.csv');
const cliArgs = ref('');
const stdinInput = ref('');
const timeoutMs = ref(5000);
const normalizeWhitespace = ref(true);
const stripInteractivePrompts = ref(false);
let stripPromptsManuallyToggled = false;
const canvasAssignmentUrl = ref('');
const answerKeyText = ref('');
const answerKeyPendingFiles = ref<File[]>([]);
const existingAnswerKeyFiles = ref<string[]>([]);
const removedAnswerKeyFiles = ref<string[]>([]);
const rerunAllOnSave = ref(true);

const submissionMode = ref<'canvas' | 'zip' | 'folder'>('zip');
const submissionZip = ref<File | null>(null);
const submissionFolderFiles = ref<File[]>([]);
const referenceCsv = ref<File | null>(null);

// Canvas Direct Pull Picker state
const canvasBaseUrl = ref('');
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

const stdinPreviewLines = computed(() =>
  splitStdinLines(sanitizeStdinInput(stdinInput.value))
);

const stdinEndsWithBlankLine = computed(
  () =>
    stdinPreviewLines.value.length > 0 &&
    stdinPreviewLines.value[stdinPreviewLines.value.length - 1] === ''
);

function appendBlankEnterLine() {
  if (!stdinInput.value) {
    stdinInput.value = '\n';
    return;
  }
  const base = sanitizeStdinInput(stdinInput.value);
  stdinInput.value = `${base}\n`;
}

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
      courseName.value = existing.courseName ?? '';
      assignmentType.value = existing.assignmentType ?? 'coding';
      dueDate.value = existing.dueDate;
      maxScore.value = existing.maxScore;
      expectedOutput.value = existing.expectedOutput;
      authoritativeCsvName.value = existing.authoritativeCsvName;
      cliArgs.value = existing.cliArgs.join(' ');
      stdinInput.value = existing.stdinInput;
      timeoutMs.value = existing.timeoutMs;
      normalizeWhitespace.value = existing.normalizeWhitespace;
      stripInteractivePrompts.value =
        existing.stripInteractivePrompts ?? existing.stdinInput.trim().length > 0;
      stripPromptsManuallyToggled = existing.stripInteractivePrompts !== undefined;
      answerKeyText.value = existing.answerKeyText ?? '';
      existingAnswerKeyFiles.value = [...(existing.answerKeyFiles ?? [])];
      answerKeyPendingFiles.value = [];
      removedAnswerKeyFiles.value = [];
      rerunAllOnSave.value = true;
    } else {
      name.value = '';
      courseName.value = '';
      assignmentType.value = 'coding';
      runnerMode.value = 'java-cli';
      submissionMode.value = props.hasSavedCanvasToken ? 'canvas' : 'zip';
      dueDate.value = getTodayBeforeMidnightIso();
      const baseDueMs = Date.parse(dueDate.value) || Date.now();
      webCourseId.value = '';
      webLabKeyword.value = '';
      webLabStartDate.value = new Date(baseDueMs - 7 * 24 * 60 * 60 * 1000).toISOString();
      webLateDeadline.value = new Date(baseDueMs + 7 * 24 * 60 * 60 * 1000).toISOString();
      webMinCommits.value = 3;
      webPreviewCommand.value = 'npm start';
      webAutoCleanupNodeModules.value = true;
      webPipelineCommands.value = defaultWebPipeline();
      webRubric.value = defaultWebRubric();
      webSourceMode.value = 'zip';
      webSubmissionZip.value = null;
      webRosterCsv.value = null;
      webReuseCourseId.value = '';
      webCanvasPreview.value = null;
      webCanvasPreviewError.value = '';
      webPreviewExpanded.value = false;
      webRepoOverrides.value = {};
      void loadSavedCourseRosters();
      maxScore.value = 10;
      expectedOutput.value = '';
      authoritativeCsvName.value = '';
      cliArgs.value = '';
      stdinInput.value = '';
      timeoutMs.value = 5000;
      normalizeWhitespace.value = true;
      stripInteractivePrompts.value = false;
      stripPromptsManuallyToggled = false;
      answerKeyText.value = '';
      existingAnswerKeyFiles.value = [];
      answerKeyPendingFiles.value = [];
      removedAnswerKeyFiles.value = [];
      canvasAssignmentUrl.value = '';
      canvasBaseUrl.value = props.savedCanvasBaseUrl ?? '';
      canvasInlineToken.value = '';
      saveInlineToken.value = true;
      canvasAssignments.value = [];
      selectedCourseId.value = '';
      selectedCanvasAssignmentId.value = '';
      pickerNotice.value = '';
      if (props.hasSavedCanvasToken && canvasBaseUrl.value && canvasCourses.value.length === 0) {
        void loadCanvasCoursesList();
      }
    }
  },
  { immediate: true }
);

watch(stdinInput, (val) => {
  if (!stripPromptsManuallyToggled) {
    stripInteractivePrompts.value = val.trim().length > 0;
  }
});

watch(
  () => [props.hasSavedCanvasToken, props.savedCanvasBaseUrl] as const,
  ([hasToken, baseUrl]) => {
    if (baseUrl && !canvasBaseUrl.value.trim()) {
      canvasBaseUrl.value = baseUrl;
    }
    if (
      props.open &&
      hasToken &&
      canvasBaseUrl.value.trim() &&
      canvasCourses.value.length === 0 &&
      (submissionMode.value === 'canvas' || webSourceMode.value === 'canvas')
    ) {
      void loadCanvasCoursesList();
    }
  }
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

function onAnswerKeyFilesSelected(event: Event) {
  const input = event.target as HTMLInputElement;
  const selected = input.files ? Array.from(input.files) : [];
  if (selected.length > 0) {
    answerKeyPendingFiles.value = [...answerKeyPendingFiles.value, ...selected];
  }
  input.value = '';
}

function removeExistingAnswerKeyFile(fileName: string) {
  existingAnswerKeyFiles.value = existingAnswerKeyFiles.value.filter((f) => f !== fileName);
  if (!removedAnswerKeyFiles.value.includes(fileName)) {
    removedAnswerKeyFiles.value = [...removedAnswerKeyFiles.value, fileName];
  }
}

function removePendingAnswerKeyFile(idx: number) {
  answerKeyPendingFiles.value = answerKeyPendingFiles.value.filter((_, i) => i !== idx);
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

function formatCanvasCourseLabel(course: CanvasCourseSummary): string {
  if (course.courseCode && course.name && !course.name.includes(course.courseCode)) {
    return `${course.courseCode} — ${course.name}`;
  }
  return course.name || course.courseCode;
}

async function onCourseSelected(event: Event) {
  const courseId = (event.target as HTMLSelectElement).value;
  selectedCourseId.value = courseId;
  selectedCanvasAssignmentId.value = '';
  canvasAssignments.value = [];
  if (!courseId) return;

  const selectedCourse = canvasCourses.value.find((c) => c.id === courseId);
  if (selectedCourse) {
    courseName.value = formatCanvasCourseLabel(selectedCourse);
    if (runnerMode.value === 'web-repo' && !webCourseId.value.trim()) {
      webCourseId.value = selectedCourse.courseCode || selectedCourse.id;
    }
  }
  webCanvasPreview.value = null;
  webCanvasPreviewError.value = '';
  webRepoOverrides.value = {};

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

function applyCanvasMetaToForm(
  meta: CanvasAssignmentSummary & { htmlUrl?: string; normalizedUrl?: string; courseName?: string }
) {
  if (meta.name) name.value = meta.name;
  if (meta.courseName) courseName.value = meta.courseName;
  if (meta.dueAt) {
    const ts = Date.parse(meta.dueAt);
    if (!Number.isNaN(ts)) {
      dueDate.value = new Date(ts).toISOString();
      if (runnerMode.value === 'web-repo') {
        webLabStartDate.value = new Date(ts - 7 * 24 * 60 * 60 * 1000).toISOString();
        webLateDeadline.value = new Date(ts + 7 * 24 * 60 * 60 * 1000).toISOString();
      }
    }
  }
  if (meta.pointsPossible && meta.pointsPossible > 0) {
    maxScore.value = meta.pointsPossible;
  }
  const url = meta.normalizedUrl || meta.htmlUrl;
  if (url) {
    canvasAssignmentUrl.value = url;
    try {
      canvasBaseUrl.value = new URL(url).origin;
    } catch {
      // Ignore invalid URL
    }
  }
}

async function loadWebCanvasPreview() {
  if (!props.hasSavedCanvasToken || !selectedCourseId.value || !selectedCanvasAssignmentId.value) {
    webCanvasPreview.value = null;
    webCanvasPreviewError.value = '';
    return;
  }
  loadingWebCanvasPreview.value = true;
  webCanvasPreviewError.value = '';
  webRepoOverrides.value = {};
  try {
    const res = await fetchCanvasWebSubmissionsPreview({
      courseId: selectedCourseId.value,
      assignmentId: selectedCanvasAssignmentId.value,
      baseUrl: canvasBaseUrl.value.trim() || undefined,
      localCourseId: webCourseId.value.trim() || undefined,
      labKeyword: webLabKeyword.value.trim() || undefined,
    });
    webCanvasPreview.value = res;
    webPreviewExpanded.value = res.summary.multipleLinks > 0;
  } catch (err) {
    webCanvasPreview.value = null;
    webCanvasPreviewError.value = (err as Error).message;
  } finally {
    loadingWebCanvasPreview.value = false;
  }
}

function setWebRepoOverride(studentId: string, repoUrl: string) {
  webRepoOverrides.value = {
    ...webRepoOverrides.value,
    [studentId]: repoUrl,
  };
}

function onCanvasAssignmentSelected(event: Event) {
  const id = (event.target as HTMLSelectElement).value;
  selectedCanvasAssignmentId.value = id;
  const chosen = canvasAssignments.value.find((a) => a.id === id);
  if (chosen) {
    applyCanvasMetaToForm(chosen);
  }
  if (runnerMode.value === 'web-repo' && webSourceMode.value === 'canvas' && id) {
    void loadWebCanvasPreview();
  } else {
    webCanvasPreview.value = null;
    webCanvasPreviewError.value = '';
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
    if (props.mode === 'create' && runnerMode.value === 'web-repo') {
      if (!webCourseId.value.trim()) {
        errorMessage.value = 'Course ID is required for Web Dev mode.';
        submitting.value = false;
        return;
      }
      if (webSourceMode.value === 'zip' && !webSubmissionZip.value) {
        errorMessage.value = 'Please select Mango Canvas submission.zip.';
        submitting.value = false;
        return;
      }
      if (webSourceMode.value === 'csv' && !webRosterCsv.value) {
        errorMessage.value = 'Please select a roster CSV file.';
        submitting.value = false;
        return;
      }
      if (webSourceMode.value === 'reuse' && !webReuseCourseId.value) {
        errorMessage.value = 'Select a saved course roster to reuse.';
        submitting.value = false;
        return;
      }
      if (webSourceMode.value === 'canvas') {
        if (!props.hasSavedCanvasToken) {
          errorMessage.value = 'Connect your Mango Canvas access token in settings first.';
          submitting.value = false;
          return;
        }
        if (!selectedCourseId.value || !selectedCanvasAssignmentId.value) {
          errorMessage.value = 'Select a Mango Canvas course and assignment.';
          submitting.value = false;
          return;
        }
      }
      const dueMs = Date.parse(isoDueDate) || Date.now();
      const result = await setupWebAssignment({
        name: name.value.trim(),
        courseId: webCourseId.value.trim(),
        courseName: courseName.value.trim() || undefined,
        labKeyword: webLabKeyword.value.trim(),
        labStartDate:
          webLabStartDate.value || new Date(dueMs - 7 * 24 * 60 * 60 * 1000).toISOString(),
        dueDate: isoDueDate,
        lateDeadline:
          webLateDeadline.value || new Date(dueMs + 7 * 24 * 60 * 60 * 1000).toISOString(),
        minCommits: Number(webMinCommits.value) || 3,
        pipelineCommands: webPipelineCommands.value.filter((s) => s.command.trim()),
        previewCommand: webPreviewCommand.value.trim() || 'npm start',
        autoCleanupNodeModules: webAutoCleanupNodeModules.value,
        rubric: webRubric.value.filter((r) => r.label.trim()),
        webSourceMode: webSourceMode.value,
        submissionZip: webSourceMode.value === 'zip' ? webSubmissionZip.value : null,
        rosterCsv: webSourceMode.value === 'csv' ? webRosterCsv.value : null,
        reuseCourseId: webSourceMode.value === 'reuse' ? webReuseCourseId.value : undefined,
        canvasBaseUrl: webSourceMode.value === 'canvas' ? canvasBaseUrl.value.trim() || undefined : undefined,
        canvasCourseId: webSourceMode.value === 'canvas' ? selectedCourseId.value : undefined,
        canvasAssignmentId: webSourceMode.value === 'canvas' ? selectedCanvasAssignmentId.value : undefined,
        canvasAssignmentUrl:
          webSourceMode.value === 'canvas' ? canvasAssignmentUrl.value.trim() || undefined : undefined,
        repoOverrides: webSourceMode.value === 'canvas' ? webRepoOverrides.value : undefined,
      });
      emit('completed', result);
      return;
    }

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
          courseName: courseName.value.trim() || undefined,
          assignmentType: assignmentType.value,
          dueDate: isoDueDate,
          maxScore: Number(maxScore.value),
          expectedOutput: expectedOutput.value,
          authoritativeCsvName: authoritativeCsvName.value.trim(),
          cliArgs: cliArgs.value,
          stdinInput: stdinInput.value,
          timeoutMs: Number(timeoutMs.value),
          normalizeWhitespace: normalizeWhitespace.value,
          stripInteractivePrompts: stripInteractivePrompts.value,
          answerKeyText: assignmentType.value === 'written' ? answerKeyText.value : undefined,
          answerKeyFiles: assignmentType.value === 'written' ? answerKeyPendingFiles.value : undefined,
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
        courseName: courseName.value.trim() || undefined,
        assignmentType: assignmentType.value,
        dueDate: isoDueDate,
        maxScore: Number(maxScore.value),
        expectedOutput: expectedOutput.value,
        authoritativeCsvName: authoritativeCsvName.value.trim(),
        cliArgs: cliArgs.value,
        stdinInput: stdinInput.value,
        timeoutMs: Number(timeoutMs.value),
        normalizeWhitespace: normalizeWhitespace.value,
        stripInteractivePrompts: stripInteractivePrompts.value,
        answerKeyText: assignmentType.value === 'written' ? answerKeyText.value : undefined,
        answerKeyFiles: assignmentType.value === 'written' ? answerKeyPendingFiles.value : undefined,
        canvasAssignmentUrl: canvasAssignmentUrl.value.trim() || undefined,
        submissionZip: submissionMode.value === 'zip' ? submissionZip.value : null,
        submissionFolderFiles:
          submissionMode.value === 'folder' ? submissionFolderFiles.value : undefined,
        referenceCsv: assignmentType.value === 'coding' ? referenceCsv.value : null,
      });
      emit('completed', result);
    } else if (props.assignment) {
      let result = await updateAssignment(props.assignment.id, {
        name: name.value.trim(),
        courseName: courseName.value.trim(),
        dueDate: isoDueDate,
        maxScore: Number(maxScore.value),
        expectedOutput: expectedOutput.value,
        authoritativeCsvName: authoritativeCsvName.value.trim(),
        cliArgs: cliArgs.value,
        stdinInput: stdinInput.value,
        timeoutMs: Number(timeoutMs.value),
        normalizeWhitespace: normalizeWhitespace.value,
        stripInteractivePrompts: stripInteractivePrompts.value,
        ...(assignmentType.value === 'written' ? { answerKeyText: answerKeyText.value } : {}),
        rerunAll: rerunAllOnSave.value,
      });
      if (
        assignmentType.value === 'written' &&
        (answerKeyPendingFiles.value.length > 0 || removedAnswerKeyFiles.value.length > 0)
      ) {
        result = await updateAssignmentAnswerKey(props.assignment.id, {
          answerKeyText: answerKeyText.value,
          addFiles: answerKeyPendingFiles.value,
          removeFiles: removedAnswerKeyFiles.value,
        });
      }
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

        <div v-if="mode === 'create'" class="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
          <button
            type="button"
            class="flex items-center gap-2.5 rounded-xl border px-3.5 py-2.5 text-left transition-colors"
            :class="
              runnerMode === 'java-cli' && assignmentType === 'coding'
                ? 'border-amber-500/60 bg-amber-500/15 text-amber-200'
                : 'border-slate-700 bg-slate-950/70 text-slate-300 hover:bg-slate-800/60'
            "
            @click="runnerMode = 'java-cli'; assignmentType = 'coding'"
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
              runnerMode === 'java-cli' && assignmentType === 'written'
                ? 'border-amber-500/60 bg-amber-500/15 text-amber-200'
                : 'border-slate-700 bg-slate-950/70 text-slate-300 hover:bg-slate-800/60'
            "
            @click="runnerMode = 'java-cli'; assignmentType = 'written'"
          >
            <PenTool class="h-4 w-4 shrink-0 text-amber-400" />
            <div>
              <div class="text-xs font-semibold">Handwriting / Written</div>
              <div class="text-[11px] text-slate-400">PDFs, photos, text &amp; Answer Key</div>
            </div>
          </button>

          <button
            type="button"
            data-testid="mode-web-repo-btn"
            class="flex items-center gap-2.5 rounded-xl border px-3.5 py-2.5 text-left transition-colors"
            :class="
              runnerMode === 'web-repo'
                ? 'border-indigo-500/60 bg-indigo-500/15 text-indigo-200'
                : 'border-slate-700 bg-slate-950/70 text-slate-300 hover:bg-slate-800/60'
            "
            @click="runnerMode = 'web-repo'; assignmentType = 'coding'"
          >
            <Globe class="h-4 w-4 shrink-0 text-indigo-400" />
            <div>
              <div class="text-xs font-semibold">Web Dev (GitHub Repo)</div>
              <div class="text-[11px] text-slate-400">Clone/pull, npm scripts, preview &amp; rubric</div>
            </div>
          </button>
        </div>

        <div class="grid grid-cols-1 gap-4 sm:grid-cols-12">
          <div class="sm:col-span-5">
            <label class="mb-1 block text-xs font-medium text-slate-300">Assignment Name *</label>
            <input
              v-model="name"
              type="text"
              placeholder="e.g. Lab 04 — Linked List & CSV Loader"
              class="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder-slate-500 focus:border-amber-500 focus:outline-none"
              required
            />
          </div>
          <div class="sm:col-span-5">
            <label class="mb-1 block text-xs font-medium text-slate-300">
              Course Name (Optional)
            </label>
            <input
              v-model="courseName"
              type="text"
              placeholder="e.g. 953102 — OOP"
              class="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder-slate-500 focus:border-amber-500 focus:outline-none"
            />
          </div>
          <div class="sm:col-span-2">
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
          <div :class="assignmentType === 'coding' && runnerMode !== 'web-repo' ? 'sm:col-span-6' : 'sm:col-span-12'">
            <label class="mb-1 block text-xs font-medium text-slate-300">
              Due Date (24h)
            </label>
            <DeadlinePicker v-model="dueDate" compact direction="past" />
          </div>
          <div v-if="assignmentType === 'coding' && runnerMode !== 'web-repo'" class="sm:col-span-4">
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
          <div v-if="assignmentType === 'coding' && runnerMode !== 'web-repo'" class="sm:col-span-2">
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

        <!-- Web Dev (GitHub Repo) Setup Form -->
        <template v-if="mode === 'create' && runnerMode === 'web-repo'">
          <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label class="mb-1 block text-xs font-medium text-slate-300">Course ID *</label>
              <input
                v-model="webCourseId"
                type="text"
                placeholder="e.g. 953214-2569"
                class="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
                required
              />
            </div>
            <div>
              <label class="mb-1 block text-xs font-medium text-slate-300">Lab Keyword</label>
              <input
                v-model="webLabKeyword"
                type="text"
                placeholder="e.g. lab03 or week3"
                class="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
              />
            </div>
            <div>
              <label class="mb-1 block text-xs font-medium text-slate-300">Min Commits</label>
              <input
                v-model.number="webMinCommits"
                type="number"
                min="0"
                class="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
              />
            </div>
          </div>

          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label class="mb-1 block text-xs font-medium text-slate-300">Lab Start Date (24h)</label>
              <DeadlinePicker v-model="webLabStartDate" compact direction="past" />
            </div>
            <div>
              <label class="mb-1 block text-xs font-medium text-slate-300">Late Deadline (24h)</label>
              <DeadlinePicker v-model="webLateDeadline" compact />
            </div>
          </div>

          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label class="mb-1 block text-xs font-medium text-slate-300">Preview Command</label>
              <input
                v-model="webPreviewCommand"
                type="text"
                placeholder="npm start"
                class="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
              />
            </div>
            <label class="flex cursor-pointer items-center gap-2 self-end pb-2 text-xs text-slate-300">
              <input
                v-model="webAutoCleanupNodeModules"
                type="checkbox"
                class="h-4 w-4 rounded border-slate-600 bg-slate-950 accent-indigo-500"
              />
              Auto-delete <code>node_modules</code> when student is checked
            </label>
          </div>

          <!-- Web Repo Ingestion Source -->
          <div class="space-y-2.5 rounded-xl border border-slate-800 bg-slate-950/70 p-3.5">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="text-xs font-semibold text-slate-200">Repository Roster Source *</span>
              <div class="inline-flex flex-wrap rounded-md border border-slate-700 bg-slate-900 p-0.5 text-[11px]">
                <button
                  type="button"
                  data-testid="web-source-tab-canvas"
                  class="inline-flex items-center gap-1 rounded px-2.5 py-1 font-medium"
                  :class="webSourceMode === 'canvas' ? 'bg-amber-500 text-slate-950' : 'text-slate-400 hover:text-slate-200'"
                  @click="
                    webSourceMode = 'canvas';
                    if (hasSavedCanvasToken && canvasBaseUrl.trim() && canvasCourses.length === 0) void loadCanvasCoursesList();
                  "
                >
                  <CloudDownload class="h-3 w-3" />
                  Mango API
                </button>
                <button
                  type="button"
                  class="rounded px-2.5 py-1 font-medium"
                  :class="webSourceMode === 'zip' ? 'bg-indigo-500 text-white' : 'text-slate-400 hover:text-slate-200'"
                  @click="webSourceMode = 'zip'"
                >
                  Mango submission.zip
                </button>
                <button
                  type="button"
                  class="rounded px-2.5 py-1 font-medium"
                  :class="webSourceMode === 'csv' ? 'bg-indigo-500 text-white' : 'text-slate-400 hover:text-slate-200'"
                  @click="webSourceMode = 'csv'"
                >
                  CSV Roster
                </button>
                <button
                  type="button"
                  class="rounded px-2.5 py-1 font-medium"
                  :class="webSourceMode === 'reuse' ? 'bg-indigo-500 text-white' : 'text-slate-400 hover:text-slate-200'"
                  @click="webSourceMode = 'reuse'; loadSavedCourseRosters()"
                >
                  Reuse Course Roster
                </button>
              </div>
            </div>

            <!-- Web Dev Mango API Pull Panel -->
            <div v-if="webSourceMode === 'canvas'" class="space-y-2.5 rounded-lg border border-amber-500/30 bg-slate-950/90 p-3">
              <div class="flex items-start gap-2 rounded-lg border border-emerald-500/30 bg-emerald-950/25 px-3 py-2 text-[11px] text-emerald-200">
                <ShieldCheck class="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
                <div class="space-y-0.5">
                  <span
                    data-testid="canvas-readonly-badge"
                    class="inline-flex items-center rounded-full border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5 font-mono text-[10px] font-semibold text-emerald-300"
                  >
                    Read-Only (GET only)
                  </span>
                  <p class="leading-relaxed text-emerald-200/80">
                    TA-GHS only reads courses, assignments, and submissions from Mango Canvas. It never writes grades, comments, or changes back to Canvas.
                  </p>
                </div>
              </div>

              <div v-if="!hasSavedCanvasToken" class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-950/20 px-3 py-2 text-[11px] text-amber-200">
                <span>No saved Mango Canvas access token yet.</span>
                <button
                  type="button"
                  class="rounded-md border border-amber-500/40 bg-amber-500/20 px-2.5 py-1 font-medium text-amber-200 hover:bg-amber-500/30"
                  @click="emit('open-canvas-settings')"
                >
                  Open Mango Canvas Settings
                </button>
              </div>

              <div v-else class="space-y-2.5">
                <div class="space-y-1">
                  <label class="block text-[11px] font-medium text-slate-300">
                    Mango Canvas Host URL
                  </label>
                  <div class="flex gap-2">
                    <input
                      v-model="canvasBaseUrl"
                      type="url"
                      placeholder="https://mango-cmu.instructure.com"
                      class="min-w-0 flex-1 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 font-mono text-xs text-slate-100 placeholder-slate-500 focus:border-amber-500 focus:outline-none"
                    />
                    <button
                      type="button"
                      class="inline-flex shrink-0 items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-[11px] font-medium text-amber-300 hover:bg-slate-700 disabled:opacity-50"
                      :disabled="loadingCourses || !canvasBaseUrl.trim()"
                      @click="loadCanvasCoursesList"
                    >
                      <RefreshCw class="h-3 w-3" :class="{ 'animate-spin': loadingCourses }" />
                      {{ loadingCourses ? 'Loading...' : 'Load Courses' }}
                    </button>
                  </div>
                </div>

                <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <div>
                    <label class="mb-1 block text-[11px] font-medium text-slate-300">Course</label>
                    <select
                      :value="selectedCourseId"
                      class="w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-100 focus:border-amber-500 focus:outline-none"
                      @change="onCourseSelected"
                    >
                      <option value="">
                        {{
                          loadingCourses
                            ? 'Loading courses...'
                            : canvasCourses.length === 0
                            ? 'Enter host & click Load Courses...'
                            : 'Select course...'
                        }}
                      </option>
                      <option v-for="c in canvasCourses" :key="c.id" :value="c.id">
                        {{ formatCanvasCourseLabel(c) }}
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

                <p v-if="pickerNotice" class="text-[11px] text-rose-300">{{ pickerNotice }}</p>

                <!-- Preview Summary & Multi-Link Resolver -->
                <div v-if="loadingWebCanvasPreview" class="flex items-center gap-2 rounded-lg border border-slate-800 bg-slate-900/70 px-3 py-2 text-[11px] text-slate-300">
                  <Loader2 class="h-3.5 w-3.5 animate-spin text-amber-400" />
                  Scanning submissions for GitHub repository links...
                </div>

                <p v-else-if="webCanvasPreviewError" class="rounded-lg border border-rose-500/30 bg-rose-950/30 px-3 py-2 text-[11px] text-rose-300">
                  {{ webCanvasPreviewError }}
                </p>

                <div v-else-if="webCanvasPreview" class="space-y-2 rounded-lg border border-slate-800 bg-slate-900/60 p-2.5">
                  <div class="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                    <span class="font-medium text-slate-200">
                      {{ webCanvasPreview.summary.singleRepo }} single repo •
                      <span :class="webCanvasPreview.summary.multipleLinks > 0 ? 'text-amber-300 font-semibold' : 'text-slate-400'">
                        {{ webCanvasPreview.summary.multipleLinks }} multiple links
                      </span>
                      •
                      <span :class="(webCanvasPreview.summary.missingUrl + webCanvasPreview.summary.unsubmitted) > 0 ? 'text-rose-300' : 'text-slate-400'">
                        {{ webCanvasPreview.summary.missingUrl + webCanvasPreview.summary.unsubmitted }} missing
                      </span>
                    </span>
                    <div class="flex items-center gap-2">
                      <button
                        type="button"
                        class="text-[11px] text-amber-300 hover:underline"
                        @click="loadWebCanvasPreview"
                      >
                        Refresh
                      </button>
                      <button
                        type="button"
                        class="text-[11px] text-indigo-300 hover:underline"
                        @click="webPreviewExpanded = !webPreviewExpanded"
                      >
                        {{ webPreviewExpanded ? 'Hide list' : 'Show list' }}
                      </button>
                    </div>
                  </div>

                  <div v-if="webPreviewExpanded" class="max-h-56 space-y-1.5 overflow-y-auto pr-1">
                    <div
                      v-for="stu in webCanvasPreview.students"
                      :key="stu.studentId"
                      class="rounded border border-slate-800 bg-slate-950/80 px-2.5 py-2 text-[11px]"
                    >
                      <div class="flex flex-wrap items-center justify-between gap-2">
                        <div class="min-w-0">
                          <span class="font-mono text-slate-300">{{ stu.studentId }}</span>
                          <span class="ml-1.5 text-slate-100">{{ stu.studentName }}</span>
                        </div>
                        <span
                          class="rounded-full px-2 py-0.5 font-mono text-[10px] font-semibold"
                          :class="{
                            'bg-emerald-500/15 text-emerald-300': stu.status === 'SINGLE_REPO',
                            'bg-amber-500/20 text-amber-300': stu.status === 'MULTIPLE_LINKS',
                            'bg-rose-500/15 text-rose-300': stu.status === 'MISSING_URL' || stu.status === 'UNSUBMITTED',
                          }"
                        >
                          {{ stu.status }}
                        </span>
                      </div>

                      <div v-if="stu.hasMultipleRepoLinks" class="mt-1.5">
                        <select
                          :value="webRepoOverrides[stu.studentId] ?? stu.selectedRepoUrl ?? ''"
                          class="w-full rounded border border-amber-500/40 bg-slate-900 px-2 py-1 font-mono text-[11px] text-slate-100 focus:border-amber-400 focus:outline-none"
                          @change="setWebRepoOverride(stu.studentId, ($event.target as HTMLSelectElement).value)"
                        >
                          <option v-for="cand in stu.candidateRepoUrls" :key="cand.repoUrl" :value="cand.repoUrl">
                            {{ cand.repoUrl }} ({{ cand.source }}{{ cand.subfolderHint ? ` • ${cand.subfolderHint}` : '' }})
                          </option>
                        </select>
                      </div>
                      <div v-else-if="stu.selectedRepoUrl" class="mt-1 truncate font-mono text-[10px] text-slate-400">
                        {{ stu.selectedRepoUrl }}
                      </div>
                      <div v-if="stu.otherLinks.length > 0" class="mt-1 truncate text-[10px] text-slate-500">
                        Other links: {{ stu.otherLinks.join(', ') }}
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <label
              v-else-if="webSourceMode === 'zip'"
              class="flex cursor-pointer items-center gap-2 rounded-lg border border-dashed border-slate-600 bg-slate-900/70 px-3 py-2 text-xs text-slate-300 hover:border-indigo-400"
            >
              <FileArchive class="h-4 w-4 text-indigo-400" />
              <span>{{ webSubmissionZip ? webSubmissionZip.name : 'Choose Mango Canvas submission.zip (.html / .txt URL files)...' }}</span>
              <input type="file" accept=".zip" class="hidden" @change="onWebZipSelected" />
            </label>

            <label
              v-else-if="webSourceMode === 'csv'"
              class="flex cursor-pointer items-center gap-2 rounded-lg border border-dashed border-slate-600 bg-slate-900/70 px-3 py-2 text-xs text-slate-300 hover:border-indigo-400"
            >
              <FileSpreadsheet class="h-4 w-4 text-emerald-400" />
              <span>{{ webRosterCsv ? webRosterCsv.name : 'Choose CSV (studentId,studentName,repoUrl)...' }}</span>
              <input type="file" accept=".csv,text/csv" class="hidden" @change="onWebCsvSelected" />
            </label>

            <select
              v-else
              v-model="webReuseCourseId"
              class="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-slate-100"
            >
              <option value="">Select saved course roster...</option>
              <option v-for="c in savedCourseRosters" :key="c.courseId" :value="c.courseId">
                {{ c.courseId }} ({{ c.repoCount }} student repos)
              </option>
            </select>
          </div>

          <!-- Pipeline Commands -->
          <div class="space-y-2 rounded-xl border border-slate-800 bg-slate-950/70 p-3.5">
            <div class="flex items-center justify-between">
              <span class="text-xs font-semibold text-slate-200">NPM Pipeline Commands</span>
              <button
                type="button"
                class="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 py-0.5 text-[11px] text-amber-300 hover:bg-slate-800"
                @click="addWebScriptStep"
              >
                <Plus class="h-3 w-3" />
                Add Step
              </button>
            </div>
            <div v-for="(step, idx) in webPipelineCommands" :key="step.id" class="flex items-center gap-2">
              <input
                v-model="step.label"
                placeholder="Label"
                class="w-28 rounded border border-slate-700 bg-slate-900 px-2 py-1 text-xs text-slate-100"
              />
              <input
                v-model="step.command"
                placeholder="npm run test"
                class="min-w-0 flex-1 rounded border border-slate-700 bg-slate-900 px-2 py-1 font-mono text-xs text-slate-100"
              />
              <input
                v-model.number="step.timeoutMs"
                type="number"
                min="1000"
                step="1000"
                class="w-24 rounded border border-slate-700 bg-slate-900 px-2 py-1 font-mono text-xs text-slate-100"
                title="Timeout (ms)"
              />
              <button
                type="button"
                class="rounded p-1 text-slate-500 hover:bg-rose-500/15 hover:text-rose-300"
                @click="removeWebScriptStep(idx)"
              >
                <Trash2 class="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          <!-- Rubric Builder -->
          <div class="space-y-2 rounded-xl border border-indigo-500/30 bg-indigo-950/15 p-3.5">
            <div class="flex items-center justify-between">
              <span class="text-xs font-semibold text-indigo-200">
                Editable Rubric (Total: {{ webRubricTotal }} pts)
              </span>
              <button
                type="button"
                class="inline-flex items-center gap-1 rounded border border-indigo-500/40 bg-indigo-500/15 px-2 py-0.5 text-[11px] text-indigo-200 hover:bg-indigo-500/25"
                @click="addRubricCriterion"
              >
                <Plus class="h-3 w-3" />
                Add Criterion
              </button>
            </div>
            <div v-for="(crit, idx) in webRubric" :key="crit.id" class="flex items-center gap-2">
              <input
                v-model="crit.label"
                placeholder="Criterion label"
                class="min-w-0 flex-1 rounded border border-slate-700 bg-slate-900 px-2 py-1 text-xs text-slate-100"
              />
              <input
                v-model.number="crit.maxScore"
                type="number"
                min="0.5"
                step="0.5"
                class="w-20 rounded border border-slate-700 bg-slate-900 px-2 py-1 font-mono text-xs text-slate-100"
                title="Max Score"
              />
              <button
                type="button"
                class="rounded p-1 text-slate-500 hover:bg-rose-500/15 hover:text-rose-300"
                @click="removeRubricCriterion(idx)"
              >
                <Trash2 class="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        </template>

        <div v-else-if="mode === 'create'" class="space-y-3">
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
                  if (hasSavedCanvasToken && canvasBaseUrl.trim() && canvasCourses.length === 0) void loadCanvasCoursesList();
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
            <div class="flex items-start gap-2 rounded-lg border border-emerald-500/30 bg-emerald-950/25 px-3 py-2 text-[11px] text-emerald-200">
              <ShieldCheck class="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
              <div class="space-y-0.5">
                <span
                  data-testid="canvas-readonly-badge"
                  class="inline-flex items-center rounded-full border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5 font-mono text-[10px] font-semibold text-emerald-300"
                >
                  Read-Only (GET only)
                </span>
                <p class="leading-relaxed text-emerald-200/80">
                  TA-GHS only reads courses, assignments, and submissions from Mango Canvas. It never writes grades, comments, or changes back to Canvas.
                </p>
              </div>
            </div>

            <div v-if="hasSavedCanvasToken" class="space-y-2.5">
              <div class="space-y-1">
                <label class="block text-[11px] font-medium text-slate-300">
                  Mango Canvas Host URL
                </label>
                <div class="flex gap-2">
                  <input
                    v-model="canvasBaseUrl"
                    type="url"
                    placeholder="https://mango-cmu.instructure.com"
                    class="min-w-0 flex-1 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 font-mono text-xs text-slate-100 placeholder-slate-500 focus:border-amber-500 focus:outline-none"
                  />
                  <button
                    type="button"
                    class="inline-flex shrink-0 items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-[11px] font-medium text-amber-300 hover:bg-slate-700 disabled:opacity-50"
                    :disabled="loadingCourses || !canvasBaseUrl.trim()"
                    @click="loadCanvasCoursesList"
                  >
                    <RefreshCw class="h-3 w-3" :class="{ 'animate-spin': loadingCourses }" />
                    {{ loadingCourses ? 'Loading...' : 'Load Courses' }}
                  </button>
                </div>
              </div>

              <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div>
                  <label class="mb-1 block text-[11px] font-medium text-slate-300">Course</label>
                  <select
                    :value="selectedCourseId"
                    class="w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-100 focus:border-amber-500 focus:outline-none"
                    @change="onCourseSelected"
                  >
                    <option value="">
                      {{
                        loadingCourses
                          ? 'Loading courses...'
                          : canvasCourses.length === 0
                          ? 'Enter host & click Load Courses...'
                          : 'Select course...'
                      }}
                    </option>
                    <option v-for="c in canvasCourses" :key="c.id" :value="c.id">
                      {{ formatCanvasCourseLabel(c) }}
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
            </div>

            <div class="space-y-1">
              <label class="block text-[11px] font-medium text-slate-300">
                Mango Canvas Assignment URL *
              </label>
              <div class="flex gap-2">
                <input
                  v-model="canvasAssignmentUrl"
                  type="url"
                  placeholder="https://mango-cmu.instructure.com/courses/12345/assignments/67890"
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
              placeholder="https://mango-cmu.instructure.com/courses/12345/assignments/67890"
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

        <template v-if="runnerMode === 'java-cli' && assignmentType === 'coding'">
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

              <label class="flex cursor-pointer items-center gap-2 text-xs text-slate-300">
                <input
                  v-model="stripInteractivePrompts"
                  data-testid="strip-interactive-prompts-checkbox"
                  type="checkbox"
                  class="h-4 w-4 rounded border-slate-600 bg-slate-950 accent-amber-500"
                  @change="stripPromptsManuallyToggled = true"
                />
                Separate interactive stdin prompts from final output before comparing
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
              <div class="mb-1 flex items-center justify-between gap-2">
                <label class="block text-xs font-medium text-slate-300">
                  Simulated <code class="text-sky-300">stdin</code> Input (for Scanner)
                </label>
                <button
                  type="button"
                  data-testid="add-blank-enter-btn"
                  class="rounded border border-slate-700 bg-slate-900 px-2 py-0.5 text-[10px] font-medium text-amber-300 hover:border-amber-500/50 hover:bg-slate-800"
                  title="Append an empty Enter line to stop Scanner loops"
                  @click="appendBlankEnterLine"
                >
                  + Blank &lt;Enter&gt; line
                </button>
              </div>
              <textarea
                v-model="stdinInput"
                rows="5"
                placeholder="1&#10;2&#10;exit"
                class="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 placeholder-slate-500 focus:border-amber-500 focus:outline-none"
              />
              <div
                v-if="stdinPreviewLines.length > 0"
                data-testid="stdin-preview-bar"
                class="mt-1.5 flex flex-wrap items-center gap-2 text-[11px]"
              >
                <span class="font-mono text-slate-300">
                  {{ stdinPreviewLines.length }} line{{ stdinPreviewLines.length === 1 ? '' : 's' }} sent
                </span>
                <span
                  v-if="stdinEndsWithBlankLine"
                  class="rounded border border-emerald-500/35 bg-emerald-500/15 px-1.5 py-0.5 font-medium text-emerald-300"
                >
                  Ends with &lt;Enter&gt;
                </span>
                <span
                  v-else
                  class="rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 font-medium text-slate-400"
                >
                  No trailing &lt;Enter&gt;
                </span>
              </div>
              <p class="mt-1 text-[11px] text-slate-400">
                Trailing spaces on each line are automatically trimmed; leave a blank line at the end to simulate pressing Enter to stop.
              </p>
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

        <!-- Written / Handwriting Answer Key -->
        <div
          v-else-if="runnerMode === 'java-cli' && assignmentType === 'written'"
          class="space-y-3 rounded-xl border border-indigo-500/30 bg-indigo-950/15 p-3.5"
        >
          <div>
            <h3 class="text-xs font-semibold text-indigo-200">Answer Key (Optional)</h3>
            <p class="text-[11px] text-slate-400">
              Shown side-by-side next to each student’s handwritten solution or PDF while grading.
            </p>
          </div>

          <div>
            <label class="mb-1 block text-[11px] font-medium text-slate-300">
              Key Answer Text / Rubric Notes
            </label>
            <textarea
              v-model="answerKeyText"
              rows="4"
              placeholder="Write solution steps, expected numerical answers, or grading rubric..."
              class="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs leading-relaxed text-slate-100 placeholder-slate-500 focus:border-indigo-400 focus:outline-none"
            />
          </div>

          <div class="space-y-2">
            <label class="block text-[11px] font-medium text-slate-300">
              Upload Key Picture / PDF (.pdf, .png, .jpg, .webp)
            </label>
            <label
              class="flex cursor-pointer items-center gap-2.5 rounded-lg border border-dashed border-slate-600 bg-slate-950/80 px-3 py-2 text-xs hover:border-indigo-400/70"
            >
              <Upload class="h-4 w-4 shrink-0 text-indigo-400" />
              <span class="text-slate-300">
                Choose key image(s) or PDF(s)...
              </span>
              <input
                type="file"
                accept=".pdf,.png,.jpg,.jpeg,.webp,.gif"
                multiple
                class="hidden"
                @change="onAnswerKeyFilesSelected"
              />
            </label>

            <div
              v-if="existingAnswerKeyFiles.length > 0 || answerKeyPendingFiles.length > 0"
              class="flex flex-wrap gap-1.5"
            >
              <span
                v-for="fname in existingAnswerKeyFiles"
                :key="'existing-' + fname"
                class="inline-flex items-center gap-1.5 rounded-md border border-indigo-500/40 bg-indigo-500/15 px-2 py-1 font-mono text-[11px] text-indigo-200"
              >
                {{ fname }}
                <button
                  type="button"
                  class="text-indigo-300 hover:text-white"
                  title="Remove file"
                  @click="removeExistingAnswerKeyFile(fname)"
                >
                  <X class="h-3 w-3" />
                </button>
              </span>
              <span
                v-for="(file, idx) in answerKeyPendingFiles"
                :key="'pending-' + idx"
                class="inline-flex items-center gap-1.5 rounded-md border border-amber-500/40 bg-amber-500/15 px-2 py-1 font-mono text-[11px] text-amber-200"
              >
                {{ file.name }}
                <button
                  type="button"
                  class="text-amber-300 hover:text-white"
                  title="Remove pending upload"
                  @click="removePendingAnswerKeyFile(idx)"
                >
                  <X class="h-3 w-3" />
                </button>
              </span>
            </div>
          </div>
        </div>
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
