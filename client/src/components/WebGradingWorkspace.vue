<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import DOMPurify from 'dompurify';
import { marked } from 'marked';
import Prism from 'prismjs';
import 'prismjs/components/prism-javascript';
import 'prismjs/components/prism-typescript';
import 'prismjs/components/prism-css';
import 'prismjs/components/prism-json';
import 'prismjs/components/prism-markup';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Code2,
  Copy,
  ExternalLink,
  FileText,
  Folder,
  FolderGit2,
  FolderOpen,
  GitCommitHorizontal,
  Globe,
  HardDrive,
  Loader2,
  Monitor,
  Play,
  RefreshCw,
  Search,
  Smartphone,
  Square,
  Terminal,
  Trash2,
} from 'lucide-vue-next';
import {
  fetchPreviewStatus,
  fetchStorageUsage,
  fetchStudentCanvasSubmission,
  fetchWebFileContent,
  fetchWebFiles,
  fetchWebReadme,
  getWebRepoAssetUrl,
  getWebStudentLogStreamUrl,
  pullWebAssignmentRepos,
  purgeAssignmentNodeModules,
  runAllWebScripts,
  runWebStudentScripts,
  startWebPreview,
  stopWebPreview,
  updateStudentGrade,
  updateWebStudentSubfolder,
} from '../api/client';
import type {
  ActivePreviewInfo,
  AppStatePayload,
  AssignmentConfig,
  ExplanationStatus,
  StorageUsageStats,
  StudentSubmission,
} from '../types';
import { formatDateTime24 } from '../utils/deadline';

const props = defineProps<{
  assignment: AssignmentConfig;
  students: StudentSubmission[];
  selectedStudentId: string | null;
}>();

const emit = defineEmits<{
  (e: 'update:selectedStudentId', id: string | null): void;
  (e: 'student-updated', student: StudentSubmission): void;
  (e: 'state-updated', state: AppStatePayload): void;
}>();

type WebFilter = 'all' | 'grace' | 'pending' | 'low-commits' | 'unchecked-excel' | 'unchecked-mango';
type CenterTab = 'preview' | 'scripts' | 'github' | 'source';

const webConfig = computed(() => props.assignment.webConfig!);
const rubric = computed(() => webConfig.value?.rubric ?? []);

const searchQuery = ref('');
const activeFilter = ref<WebFilter>('all');
const activeTab = ref<CenterTab>('github');
const viewportMode = ref<'desktop' | 'mobile'>('desktop');
const iframeKey = ref(0);

// Top status bar state
const activePreview = ref<ActivePreviewInfo | null>(null);
const previewBusy = ref(false);
const storageUsage = ref<StorageUsageStats | null>(null);
const pullingRepos = ref(false);
const runningAll = ref(false);
const purging = ref(false);
const actionError = ref('');
const actionMessage = ref('');
const previewErrorLogs = ref('');
const fetchingCanvasSub = ref(false);
const fetchCanvasNotice = ref<{
  kind: 'found' | 'not-found' | 'warning' | 'error';
  text: string;
} | null>(null);

const isCanvasLinked = computed(() =>
  Boolean(
    (props.assignment.canvasCourseId && props.assignment.canvasAssignmentId) ||
      props.assignment.canvasAssignmentUrl
  )
);

// Per-student dynamic inspection state
const runningScripts = ref(false);
const liveLogLines = ref<string[]>([]);
const expandedScripts = ref<Record<string, boolean>>({});
let logEventSource: EventSource | null = null;

const readmeContent = ref('');
const readmePath = ref<string | null>(null);
const loadingReadme = ref(false);

const repoFiles = ref<string[]>([]);
const expandedRepoDirs = ref<Record<string, boolean>>({});
const selectedSourceFile = ref('');
const sourceContent = ref('');
const loadingSource = ref(false);

interface RepoTreeNode {
  name: string;
  path: string;
  type: 'dir' | 'file';
  children: RepoTreeNode[];
  fileCount: number;
}

interface VisibleTreeRow {
  name: string;
  path: string;
  type: 'dir' | 'file';
  depth: number;
  expanded: boolean;
  fileCount: number;
}

const repoTree = computed<RepoTreeNode[]>(() => {
  const roots: RepoTreeNode[] = [];
  const dirMap = new Map<string, RepoTreeNode>();

  const ensureDir = (dirPath: string, name: string, parentChildren: RepoTreeNode[]): RepoTreeNode => {
    const existing = dirMap.get(dirPath);
    if (existing) return existing;
    const node: RepoTreeNode = { name, path: dirPath, type: 'dir', children: [], fileCount: 0 };
    dirMap.set(dirPath, node);
    parentChildren.push(node);
    return node;
  };

  for (const raw of repoFiles.value) {
    const normalized = raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!normalized) continue;
    const parts = normalized.split('/').filter(Boolean);
    let currentChildren = roots;
    const ancestors: RepoTreeNode[] = [];

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const isLast = i === parts.length - 1;
      const curPath = parts.slice(0, i + 1).join('/');
      if (isLast) {
        currentChildren.push({ name: part, path: normalized, type: 'file', children: [], fileCount: 1 });
        for (const anc of ancestors) anc.fileCount++;
      } else {
        const dirNode = ensureDir(curPath, part, currentChildren);
        ancestors.push(dirNode);
        currentChildren = dirNode.children;
      }
    }
  }

  const sortNodes = (nodes: RepoTreeNode[]) => {
    nodes.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const n of nodes) {
      if (n.type === 'dir') sortNodes(n.children);
    }
  };
  sortNodes(roots);
  return roots;
});

const allRepoDirPaths = computed<string[]>(() => {
  const dirs: string[] = [];
  const walk = (nodes: RepoTreeNode[]) => {
    for (const n of nodes) {
      if (n.type === 'dir') {
        dirs.push(n.path);
        walk(n.children);
      }
    }
  };
  walk(repoTree.value);
  return dirs;
});

const visibleRepoTreeRows = computed<VisibleTreeRow[]>(() => {
  const rows: VisibleTreeRow[] = [];
  const walk = (nodes: RepoTreeNode[], depth: number) => {
    for (const n of nodes) {
      const expanded = n.type === 'dir' && Boolean(expandedRepoDirs.value[n.path]);
      rows.push({
        name: n.name,
        path: n.path,
        type: n.type,
        depth,
        expanded,
        fileCount: n.fileCount,
      });
      if (n.type === 'dir' && expanded) {
        walk(n.children, depth + 1);
      }
    }
  };
  walk(repoTree.value, 0);
  return rows;
});

function toggleRepoDir(dirPath: string) {
  expandedRepoDirs.value = {
    ...expandedRepoDirs.value,
    [dirPath]: !expandedRepoDirs.value[dirPath],
  };
}

function expandAllRepoDirs() {
  const next: Record<string, boolean> = {};
  for (const d of allRepoDirPaths.value) {
    next[d] = true;
  }
  expandedRepoDirs.value = next;
}

function collapseAllRepoDirs() {
  expandedRepoDirs.value = {};
}

function expandAncestorsOfFile(filePath: string) {
  const normalized = filePath.replace(/\\/g, '/');
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length <= 1) return;
  const next: Record<string, boolean> = { ...expandedRepoDirs.value };
  for (let i = 1; i < parts.length; i++) {
    next[parts.slice(0, i).join('/')] = true;
  }
  expandedRepoDirs.value = next;
}

function initializeRepoTreeExpansion(activeFile: string) {
  const topDirs = repoTree.value.filter((n) => n.type === 'dir');
  const next: Record<string, boolean> = {};
  if (topDirs.length <= 2) {
    for (const d of topDirs) {
      next[d.path] = true;
    }
  }
  expandedRepoDirs.value = next;
  if (activeFile) {
    expandAncestorsOfFile(activeFile);
  }
}

interface SubfolderOption {
  value: string;
  label: string;
}

const subfolderTreeOptions = computed<SubfolderOption[]>(() => {
  const rawList = currentStudent.value?.webEval?.candidateSubfolders ?? ['.'];
  const nonRoot = Array.from(
    new Set(
      rawList
        .map((p) => p.replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''))
        .filter((p) => p && p !== '.')
    )
  );

  interface DirTreeNode {
    name: string;
    path: string;
    children: Map<string, DirTreeNode>;
  }

  const rootChildren = new Map<string, DirTreeNode>();
  for (const fullPath of nonRoot) {
    const parts = fullPath.split('/').filter(Boolean);
    let currentMap = rootChildren;
    for (let i = 0; i < parts.length; i++) {
      const seg = parts[i];
      const curPath = parts.slice(0, i + 1).join('/');
      let node = currentMap.get(seg);
      if (!node) {
        node = { name: seg, path: curPath, children: new Map() };
        currentMap.set(seg, node);
      }
      currentMap = node.children;
    }
  }

  const options: SubfolderOption[] = [{ value: '.', label: '/ (repo root)' }];

  const walk = (map: Map<string, DirTreeNode>, prefix: string) => {
    const sorted = Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name));
    sorted.forEach((node, idx) => {
      const isLast = idx === sorted.length - 1;
      const connector = isLast ? '└─\u00A0' : '├─\u00A0';
      options.push({
        value: node.path,
        label: `${prefix}${connector}${node.name}`,
      });
      if (node.children.size > 0) {
        const childPrefix = `${prefix}${isLast ? '\u00A0\u00A0\u00A0' : '│\u00A0\u00A0'}`;
        walk(node.children, childPrefix);
      }
    });
  };

  walk(rootChildren, '');
  return options;
});

// Right Dock state
const draftRubricScores = ref<Record<string, number | null>>({});
const draftExplanationStatus = ref<ExplanationStatus>('PENDING');
const draftComment = ref('');
const draftExcelChecked = ref(false);
const draftCanvasSubmitted = ref(false);
const savingGrade = ref(false);
const copiedField = ref<'score' | 'comment' | null>(null);

const currentStudent = computed(
  () =>
    props.students.find((s) => s.studentId === props.selectedStudentId) ??
    props.students[0] ??
    null
);

const filteredStudents = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  return props.students.filter((s) => {
    const ev = s.webEval;
    if (activeFilter.value === 'grace' && ev?.explanationStatus !== 'ABSENT_GRACE') {
      return false;
    }
    if (activeFilter.value === 'pending' && s.score !== null) {
      return false;
    }
    if (activeFilter.value === 'low-commits' && ev?.gitMetrics?.meetsMinCommits !== false) {
      return false;
    }
    if (activeFilter.value === 'unchecked-excel' && ev?.excelChecked) {
      return false;
    }
    if (activeFilter.value === 'unchecked-mango' && (ev?.canvasSubmitted || s.canvasSubmitted)) {
      return false;
    }
    if (!q) return true;
    return (
      s.studentId.toLowerCase().includes(q) ||
      s.studentName.toLowerCase().includes(q) ||
      (ev?.repoUrl?.toLowerCase().includes(q) ?? false)
    );
  });
});

const rubricTotalMax = computed(() =>
  rubric.value.reduce((sum, crit) => sum + crit.maxScore, 0)
);

const rubricDraftTotal = computed(() => {
  let sum = 0;
  let hasAny = false;
  for (const crit of rubric.value) {
    const val = draftRubricScores.value[crit.id];
    if (typeof val === 'number' && Number.isFinite(val)) {
      sum += val;
      hasAny = true;
    }
  }
  return hasAny ? Math.round(sum * 100) / 100 : null;
});

const isPreviewActiveForCurrent = computed(
  () =>
    activePreview.value !== null &&
    activePreview.value.assignmentId === props.assignment.id &&
    activePreview.value.studentId === currentStudent.value?.studentId
);

const isCurrentStudentMissing = computed(() => {
  const s = currentStudent.value;
  if (!s) return false;
  return s.status === 'MISSING' || !s.webEval?.repoUrl;
});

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
      await loadStudentArtifacts(res.student);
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

const aiKeywordsFound = computed(() => {
  const text = readmeContent.value;
  if (!text) return [];
  const candidates = ['AI', 'ChatGPT', 'Claude', 'Gemini', 'Copilot'];
  return candidates.filter((kw) => new RegExp(`\\b${kw}\\b`, 'i').test(text));
});

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

function formatShortDate(ms: number): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate()
  ).padStart(2, '0')}`;
}

interface GroupedCommitItem {
  hash: string;
  date: string;
  author: string;
  message: string;
  isLate: boolean;
  touchesSelectedFolder: boolean;
  statusLabel: 'On-Time' | 'Late' | 'Earlier' | 'After';
  statusClass: string;
  sortMs: number;
}

interface CommitWeekGroup {
  key: string;
  weekOffset: number;
  rangeLabel: string;
  isAssignmentWeek: boolean;
  isLateWeek: boolean;
  commits: GroupedCommitItem[];
}

const allDisplayedCommits = computed(() => {
  const metrics = currentStudent.value?.webEval?.gitMetrics;
  if (!metrics) return [];
  return metrics.allCommits && metrics.allCommits.length > 0
    ? metrics.allCommits
    : metrics.commitsInWindow;
});

const commitWeekGroups = computed<CommitWeekGroup[]>(() => {
  const list = allDisplayedCommits.value;
  if (list.length === 0) return [];

  const parsedDue = Date.parse(webConfig.value.dueDate);
  const parsedStart = Date.parse(webConfig.value.labStartDate);
  const parsedLate = Date.parse(webConfig.value.lateDeadline);
  const anchorStartMs = Number.isFinite(parsedStart)
    ? parsedStart
    : Number.isFinite(parsedDue)
    ? parsedDue - WEEK_MS
    : Date.now() - WEEK_MS;
  const dueMs = Number.isFinite(parsedDue) ? parsedDue : anchorStartMs + WEEK_MS;
  const lateMs = Number.isFinite(parsedLate) ? parsedLate : dueMs + WEEK_MS;

  const groupMap = new Map<number, CommitWeekGroup>();

  for (const commit of list) {
    const commitMs = Date.parse(commit.date);
    const validMs = Number.isFinite(commitMs) ? commitMs : anchorStartMs;
    const weekOffset = Math.floor((validMs - anchorStartMs) / WEEK_MS);

    let statusLabel: GroupedCommitItem['statusLabel'];
    let statusClass: string;
    if (validMs < anchorStartMs) {
      statusLabel = 'Earlier';
      statusClass = 'bg-slate-800 text-slate-400';
    } else if (validMs <= dueMs) {
      statusLabel = 'On-Time';
      statusClass = 'bg-emerald-500/20 text-emerald-300';
    } else if (validMs <= lateMs) {
      statusLabel = 'Late';
      statusClass = 'bg-rose-500/20 text-rose-300';
    } else {
      statusLabel = 'After';
      statusClass = 'bg-slate-800 text-slate-400';
    }

    let group = groupMap.get(weekOffset);
    if (!group) {
      const bucketStart = anchorStartMs + weekOffset * WEEK_MS;
      const bucketEnd =
        weekOffset === 0 ? dueMs : bucketStart + WEEK_MS - 1;
      group = {
        key: `week-${weekOffset}`,
        weekOffset,
        rangeLabel: `${formatShortDate(bucketStart)} → ${formatShortDate(bucketEnd)}`,
        isAssignmentWeek: weekOffset === 0,
        isLateWeek: weekOffset === 1,
        commits: [],
      };
      groupMap.set(weekOffset, group);
    }

    group.commits.push({
      ...commit,
      statusLabel,
      statusClass,
      sortMs: validMs,
    });
  }

  const groups = Array.from(groupMap.values()).sort((a, b) => b.weekOffset - a.weekOffset);
  for (const g of groups) {
    g.commits.sort((a, b) => b.sortMs - a.sortMs);
  }
  return groups;
});

const renderedReadmeHtml = computed(() => {
  if (!readmeContent.value) return '';
  const rawHtml = marked.parse(readmeContent.value, { async: false }) as string;
  const sanitized = DOMPurify.sanitize(rawHtml);

  const student = currentStudent.value;
  if (!student || !webConfig.value) return sanitized;

  const readmeDir =
    readmePath.value && readmePath.value.includes('/')
      ? readmePath.value.split('/').slice(0, -1).join('/')
      : '';

  // Rewrite relative <img src="..."> URLs to /files/web-repos/:courseId/:studentId/...
  return sanitized.replace(
    /(<img\b[^>]*\bsrc=["'])([^"']+)(["'])/gi,
    (_full, prefix: string, src: string, suffix: string) => {
      if (/^(https?:|data:|\/)/i.test(src)) return _full;
      const cleanRel = src.replace(/^\.\//, '');
      const joined = readmeDir ? `${readmeDir}/${cleanRel}` : cleanRel;
      // Resolve simple ../ segments safely
      const parts: string[] = [];
      for (const seg of joined.split('/')) {
        if (!seg || seg === '.') continue;
        if (seg === '..') {
          parts.pop();
        } else {
          parts.push(seg);
        }
      }
      const rewritten = getWebRepoAssetUrl(
        webConfig.value.courseId,
        student.studentId,
        parts.join('/')
      );
      return `${prefix}${rewritten}${suffix}`;
    }
  );
});

const highlightedSourceHtml = computed(() => {
  const code = sourceContent.value;
  if (!code) return '';
  const ext = selectedSourceFile.value.split('.').pop()?.toLowerCase() ?? '';
  const langMap: Record<string, string> = {
    js: 'javascript',
    mjs: 'javascript',
    cjs: 'javascript',
    jsx: 'javascript',
    ts: 'typescript',
    tsx: 'typescript',
    css: 'css',
    html: 'markup',
    htm: 'markup',
    xml: 'markup',
    svg: 'markup',
    json: 'json',
  };
  const lang = langMap[ext] ?? 'javascript';
  const grammar = Prism.languages[lang] ?? Prism.languages.javascript;
  return grammar ? Prism.highlight(code, grammar, lang) : code;
});

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

function scriptSummaryBadge(student: StudentSubmission): {
  label: string;
  className: string;
} {
  const results = student.webEval?.scriptResults ?? [];
  if (results.length === 0) {
    return { label: 'Not run', className: 'bg-slate-800 text-slate-400' };
  }
  const passed = results.filter((r) => r.exitCode === 0 && !r.timedOut).length;
  if (passed === results.length) {
    return {
      label: `${passed}/${results.length} pass`,
      className: 'bg-emerald-500/15 text-emerald-300',
    };
  }
  return {
    label: `${passed}/${results.length} pass`,
    className: 'bg-rose-500/15 text-rose-300',
  };
}

function closeLogStream() {
  if (logEventSource) {
    logEventSource.close();
    logEventSource = null;
  }
}

async function refreshGlobalStatus() {
  try {
    const [usage, previewRes] = await Promise.all([
      fetchStorageUsage(),
      fetchPreviewStatus(),
    ]);
    storageUsage.value = usage;
    activePreview.value = previewRes.preview;
  } catch {
    // Non-fatal
  }
}

async function loadStudentArtifacts(student: StudentSubmission) {
  const subfolder = student.webEval?.selectedSubfolder || '.';
  loadingReadme.value = true;
  try {
    const [rm, filesRes] = await Promise.all([
      fetchWebReadme(props.assignment.id, student.studentId, subfolder),
      fetchWebFiles(props.assignment.id, student.studentId, subfolder),
    ]);
    readmeContent.value = rm.content;
    readmePath.value = rm.readmePath;
    repoFiles.value = filesRes.files;
    if (filesRes.files.length > 0 && !filesRes.files.includes(selectedSourceFile.value)) {
      const first = filesRes.files[0];
      selectedSourceFile.value = first;
      initializeRepoTreeExpansion(first);
      await loadSourceFile(student.studentId, subfolder, first);
    } else if (filesRes.files.length === 0) {
      selectedSourceFile.value = '';
      sourceContent.value = '';
      expandedRepoDirs.value = {};
    } else {
      initializeRepoTreeExpansion(selectedSourceFile.value);
    }
  } catch {
    readmeContent.value = '';
    readmePath.value = null;
    repoFiles.value = [];
    expandedRepoDirs.value = {};
  } finally {
    loadingReadme.value = false;
  }
}

async function loadSourceFile(studentId: string, subfolder: string, relFile: string) {
  loadingSource.value = true;
  try {
    const fullRel = subfolder && subfolder !== '.' ? `${subfolder}/${relFile}` : relFile;
    const res = await fetchWebFileContent(props.assignment.id, studentId, fullRel);
    sourceContent.value = res.content;
  } catch (err) {
    sourceContent.value = `// Failed to load file: ${(err as Error).message}`;
  } finally {
    loadingSource.value = false;
  }
}

watch(
  () => currentStudent.value,
  (student) => {
    closeLogStream();
    liveLogLines.value = [];
    actionError.value = '';
    actionMessage.value = '';
    previewErrorLogs.value = '';
    fetchCanvasNotice.value = null;
    if (!student) return;

    const scores: Record<string, number | null> = {};
    for (const crit of rubric.value) {
      scores[crit.id] = student.webEval?.rubricScores?.[crit.id] ?? null;
    }
    draftRubricScores.value = scores;
    draftExplanationStatus.value = student.webEval?.explanationStatus ?? 'PENDING';
    draftComment.value = student.comment ?? '';
    draftExcelChecked.value = Boolean(student.webEval?.excelChecked);
    draftCanvasSubmitted.value = Boolean(
      student.webEval?.canvasSubmitted ?? student.canvasSubmitted
    );

    const nextExpanded: Record<string, boolean> = {};
    for (const step of student.webEval?.scriptResults ?? []) {
      nextExpanded[step.stepId] = step.exitCode !== 0 || step.timedOut;
    }
    expandedScripts.value = nextExpanded;

    if (!student.webEval?.cloneError) {
      void loadStudentArtifacts(student);
    } else {
      readmeContent.value = '';
      readmePath.value = null;
      repoFiles.value = [];
      sourceContent.value = '';
    }
  },
  { immediate: true }
);

async function handleSubfolderChange(event: Event) {
  const student = currentStudent.value;
  if (!student) return;
  const subfolder = (event.target as HTMLSelectElement).value;
  actionError.value = '';
  actionMessage.value = '';
  try {
    const { student: updated } = await updateWebStudentSubfolder(
      props.assignment.id,
      student.studentId,
      subfolder
    );
    emit('student-updated', updated);
    await loadStudentArtifacts(updated);
    actionMessage.value = `Switched subfolder to "${subfolder}". Git metrics and README refreshed.`;
  } catch (err) {
    actionError.value = (err as Error).message;
  }
}

async function handleRunScripts() {
  const student = currentStudent.value;
  if (!student || runningScripts.value) return;
  runningScripts.value = true;
  activeTab.value = 'scripts';
  liveLogLines.value = [];
  actionError.value = '';
  actionMessage.value = '';

  closeLogStream();
  try {
    const es = new EventSource(
      getWebStudentLogStreamUrl(props.assignment.id, student.studentId)
    );
    logEventSource = es;
    es.onmessage = (ev) => {
      try {
        const parsed = JSON.parse(ev.data) as { type: string; data: string };
        liveLogLines.value = [...liveLogLines.value, parsed.data];
        if (parsed.type === 'done' || parsed.type === 'failed') {
          closeLogStream();
        }
      } catch {
        // Ignore malformed SSE event
      }
    };
  } catch {
    // EventSource unavailable in some test environments
  }

  try {
    const { student: updated } = await runWebStudentScripts(
      props.assignment.id,
      student.studentId
    );
    emit('student-updated', updated);
    actionMessage.value = 'Scripts completed.';
    await refreshGlobalStatus();
  } catch (err) {
    actionError.value = (err as Error).message;
  } finally {
    runningScripts.value = false;
    closeLogStream();
  }
}

async function handleStartPreview() {
  const student = currentStudent.value;
  if (!student || previewBusy.value) return;
  previewBusy.value = true;
  actionError.value = '';
  previewErrorLogs.value = '';
  try {
    const { preview } = await startWebPreview(props.assignment.id, student.studentId);
    activePreview.value = preview;
    activeTab.value = 'preview';
    iframeKey.value++;
    actionMessage.value = `Preview running on ${preview.url} (${preview.mode}).`;
    await refreshGlobalStatus();
  } catch (err) {
    const typed = err as Error & { logs?: string };
    actionError.value = typed.message;
    previewErrorLogs.value = typed.logs ?? '';
    activeTab.value = 'preview';
  } finally {
    previewBusy.value = false;
  }
}

async function handleStopPreview() {
  previewBusy.value = true;
  actionError.value = '';
  try {
    await stopWebPreview();
    activePreview.value = null;
    actionMessage.value = 'Preview server stopped.';
  } catch (err) {
    actionError.value = (err as Error).message;
  } finally {
    previewBusy.value = false;
  }
}

async function handlePullAllRepos() {
  pullingRepos.value = true;
  actionError.value = '';
  actionMessage.value = '';
  try {
    const state = await pullWebAssignmentRepos(props.assignment.id);
    emit('state-updated', state);
    actionMessage.value = 'Pulled latest commits for all student repos.';
    await refreshGlobalStatus();
  } catch (err) {
    actionError.value = (err as Error).message;
  } finally {
    pullingRepos.value = false;
  }
}

async function handleRunAllScripts() {
  runningAll.value = true;
  actionError.value = '';
  actionMessage.value = '';
  try {
    const { state, usage } = await runAllWebScripts(props.assignment.id, true);
    storageUsage.value = usage;
    emit('state-updated', state);
    actionMessage.value = 'Batch scripts complete (node_modules cleaned after each student).';
  } catch (err) {
    actionError.value = (err as Error).message;
  } finally {
    runningAll.value = false;
  }
}

async function handlePurgeAllNodeModules() {
  purging.value = true;
  actionError.value = '';
  try {
    const { freedBytes, purgedCount, usage, state } = await purgeAssignmentNodeModules(
      props.assignment.id
    );
    storageUsage.value = usage;
    emit('state-updated', state);
    actionMessage.value = `Purged ${purgedCount} node_modules folder(s), freeing ${formatBytes(freedBytes)}.`;
  } catch (err) {
    actionError.value = (err as Error).message;
  } finally {
    purging.value = false;
  }
}

function findExplanationCriterion() {
  return rubric.value.find((c) => /explan|explain/i.test(c.label));
}

function setExplanationQuickStatus(status: ExplanationStatus) {
  draftExplanationStatus.value = status;
  const explainCrit = findExplanationCriterion();
  if (!explainCrit) return;
  if (status === 'EXPLAINED') {
    draftRubricScores.value = {
      ...draftRubricScores.value,
      [explainCrit.id]: explainCrit.maxScore,
    };
  } else if (status === 'MISSED_ZERO') {
    draftRubricScores.value = {
      ...draftRubricScores.value,
      [explainCrit.id]: 0,
    };
  } else if (status === 'PENDING' || status === 'ABSENT_GRACE') {
    draftRubricScores.value = {
      ...draftRubricScores.value,
      [explainCrit.id]: null,
    };
  }
}

function buildRubricSummaryText(): string {
  const parts = rubric.value.map((crit) => {
    const shortLabel = crit.label.split(' ')[0];
    const val = draftRubricScores.value[crit.id];
    return `${shortLabel}: ${val ?? '-'}/${crit.maxScore}`;
  });
  const total = rubricDraftTotal.value ?? 0;
  return `${parts.join(' | ')} — Total: ${total}/${rubricTotalMax.value}`;
}

function autoFillRubricSummary() {
  const summary = buildRubricSummaryText();
  draftComment.value = draftComment.value.trim()
    ? `${draftComment.value.trimEnd()}\n${summary}`
    : summary;
}

async function saveWebGrade(overrides?: {
  excelChecked?: boolean;
  canvasSubmitted?: boolean;
}) {
  const student = currentStudent.value;
  if (!student) return;
  savingGrade.value = true;
  actionError.value = '';
  try {
    const nextExcel = overrides?.excelChecked ?? draftExcelChecked.value;
    const nextCanvas = overrides?.canvasSubmitted ?? draftCanvasSubmitted.value;
    const { student: updated } = await updateStudentGrade(
      props.assignment.id,
      student.studentId,
      {
        rubricScores: { ...draftRubricScores.value },
        score: rubricDraftTotal.value,
        explanationStatus: draftExplanationStatus.value,
        comment: draftComment.value,
        excelChecked: nextExcel,
        canvasSubmitted: nextCanvas,
      }
    );
    draftExcelChecked.value = Boolean(updated.webEval?.excelChecked);
    draftCanvasSubmitted.value = Boolean(updated.webEval?.canvasSubmitted ?? updated.canvasSubmitted);
    emit('student-updated', updated);
    actionMessage.value = 'Grade saved.';
    if (nextCanvas && webConfig.value?.autoCleanupNodeModules) {
      void refreshGlobalStatus();
    }
  } catch (err) {
    actionError.value = (err as Error).message;
  } finally {
    savingGrade.value = false;
  }
}

async function copyField(kind: 'score' | 'comment') {
  const text =
    kind === 'score'
      ? rubricDraftTotal.value === null
        ? ''
        : String(rubricDraftTotal.value)
      : draftComment.value;
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    copiedField.value = kind;
    setTimeout(() => {
      if (copiedField.value === kind) copiedField.value = null;
    }, 1500);
  } catch {
    actionError.value = 'Clipboard access denied by browser.';
  }
}

onMounted(() => {
  void refreshGlobalStatus();
});

onBeforeUnmount(() => {
  closeLogStream();
});
</script>

<template>
  <div class="flex min-h-0 flex-1 flex-col overflow-hidden bg-slate-950">
    <!-- Top Status Bar: Active Preview Server + Disk Usage + Repo Actions -->
    <div class="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-slate-900/70 px-4 py-2 text-xs">
      <div class="flex flex-wrap items-center gap-2">
        <span
          v-if="activePreview"
          data-testid="active-preview-banner"
          class="inline-flex items-center gap-1.5 rounded-md border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1 font-mono text-emerald-200"
        >
          <span class="h-2 w-2 rounded-full bg-emerald-400" />
          Running: {{ activePreview.studentId }} on :{{ activePreview.port }}
          <button
            type="button"
            class="ml-1 inline-flex items-center gap-0.5 rounded bg-emerald-950/60 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-200 hover:bg-rose-500/30 hover:text-rose-200"
            @click="handleStopPreview"
          >
            <Square class="h-2.5 w-2.5" />
            Stop
          </button>
        </span>
        <span
          v-else
          class="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-950 px-2.5 py-1 text-slate-400"
        >
          <Globe class="h-3.5 w-3.5" />
          Preview idle (max 1 active server)
        </span>

        <span
          v-if="storageUsage"
          data-testid="disk-usage-badge"
          class="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-950 px-2.5 py-1 font-mono text-slate-300"
        >
          <HardDrive class="h-3.5 w-3.5 text-sky-400" />
          Disk: {{ formatBytes(storageUsage.totalBytes) }}
          <span class="text-slate-600">|</span>
          node_modules: {{ formatBytes(storageUsage.nodeModulesBytes) }}
          <button
            type="button"
            data-testid="purge-node-modules-btn"
            class="ml-1 inline-flex items-center gap-0.5 rounded border border-rose-500/30 bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-rose-300 hover:bg-rose-500/25 disabled:opacity-50"
            :disabled="purging"
            @click="handlePurgeAllNodeModules"
          >
            <Trash2 class="h-2.5 w-2.5" />
            {{ purging ? 'Purging...' : 'Purge All' }}
          </button>
        </span>
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <button
          type="button"
          class="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1 font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-50"
          :disabled="pullingRepos"
          @click="handlePullAllRepos"
        >
          <RefreshCw class="h-3.5 w-3.5" :class="{ 'animate-spin': pullingRepos }" />
          Pull Latest Repos
        </button>

        <button
          type="button"
          class="inline-flex items-center gap-1.5 rounded-md bg-amber-500 px-2.5 py-1 font-semibold text-slate-950 hover:bg-amber-400 disabled:opacity-50"
          :disabled="runningAll"
          @click="handleRunAllScripts"
        >
          <Loader2 v-if="runningAll" class="h-3.5 w-3.5 animate-spin" />
          <Play v-else class="h-3.5 w-3.5" />
          Run All Scripts
        </button>
      </div>
    </div>

    <!-- Main 3-Pane Workspace -->
    <div class="flex min-h-0 flex-1 overflow-hidden">
      <!-- Left Sidebar -->
      <aside class="flex w-76 shrink-0 flex-col border-r border-slate-800 bg-slate-900/60">
        <div class="space-y-2 border-b border-slate-800 p-3">
          <div class="relative">
            <Search class="pointer-events-none absolute top-2 left-2.5 h-3.5 w-3.5 text-slate-500" />
            <input
              v-model="searchQuery"
              type="text"
              placeholder="Search student or repo..."
              class="w-full rounded-md border border-slate-700 bg-slate-950 py-1.5 pr-2.5 pl-8 text-xs text-slate-100 placeholder-slate-500 focus:border-amber-500 focus:outline-none"
            />
          </div>

          <div class="flex flex-wrap gap-1">
            <button
              v-for="tab in [
                { id: 'all', label: 'All' },
                { id: 'grace', label: 'Grace' },
                { id: 'low-commits', label: '< Commits' },
                { id: 'unchecked-excel', label: 'No Excel' },
                { id: 'unchecked-mango', label: 'No Mango' },
              ]"
              :key="tab.id"
              type="button"
              class="rounded px-2 py-0.5 text-[10px] font-medium transition-colors"
              :class="
                activeFilter === tab.id
                  ? 'bg-amber-500 text-slate-950'
                  : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
              "
              @click="activeFilter = tab.id as WebFilter"
            >
              {{ tab.label }}
            </button>
          </div>
        </div>

        <div class="flex-1 divide-y divide-slate-800/70 overflow-y-auto">
          <button
            v-for="student in filteredStudents"
            :key="student.studentId"
            type="button"
            class="flex w-full flex-col gap-1 px-3 py-2.5 text-left transition-colors"
            :class="
              currentStudent?.studentId === student.studentId
                ? 'bg-slate-800/90 ring-1 ring-inset ring-amber-500/50'
                : 'hover:bg-slate-800/40'
            "
            @click="emit('update:selectedStudentId', student.studentId)"
          >
            <div class="flex items-center justify-between gap-2">
              <span class="font-mono text-xs font-semibold text-slate-100">
                {{ student.studentId }}
              </span>
              <div class="flex items-center gap-1">
                <span
                  class="rounded px-1 text-[9px] font-bold"
                  :class="
                    student.webEval?.excelChecked
                      ? 'bg-emerald-500/20 text-emerald-300'
                      : 'bg-slate-800 text-slate-500'
                  "
                  title="Checked in Excel"
                >
                  XLS
                </span>
                <span
                  class="rounded px-1 text-[9px] font-bold"
                  :class="
                    student.webEval?.canvasSubmitted || student.canvasSubmitted
                      ? 'bg-amber-500/20 text-amber-300'
                      : 'bg-slate-800 text-slate-500'
                  "
                  title="Checked in Mango Canvas"
                >
                  MGO
                </span>
              </div>
            </div>

            <div class="flex items-center justify-between gap-2">
              <span class="truncate text-xs text-slate-400">{{ student.studentName }}</span>
              <span class="font-mono text-[11px] font-semibold text-slate-200">
                {{ student.score !== null ? `${student.score}/${rubricTotalMax}` : '—' }}
              </span>
            </div>

            <div class="flex flex-wrap items-center gap-1 text-[10px]">
              <span class="rounded px-1.5 py-0.5 font-medium" :class="scriptSummaryBadge(student).className">
                {{ scriptSummaryBadge(student).label }}
              </span>
              <span
                v-if="student.webEval?.gitMetrics"
                class="rounded px-1.5 py-0.5 font-mono"
                :class="
                  student.webEval.gitMetrics.meetsMinCommits
                    ? 'bg-sky-500/15 text-sky-300'
                    : 'bg-rose-500/15 text-rose-300'
                "
              >
                {{
                  student.webEval.gitMetrics.commitCountOnTime +
                  student.webEval.gitMetrics.commitCountLate
                }}/{{ webConfig.minCommits }} commits
              </span>
              <span
                v-if="student.webEval?.explanationStatus === 'ABSENT_GRACE'"
                class="rounded bg-purple-500/20 px-1.5 py-0.5 font-semibold text-purple-300"
              >
                Grace
              </span>
              <span
                v-else-if="student.webEval?.explanationStatus === 'EXPLAINED'"
                class="rounded bg-emerald-500/15 px-1.5 py-0.5 font-semibold text-emerald-300"
              >
                Done
              </span>
            </div>
          </button>
        </div>
      </aside>

      <!-- Center Pane: Tabbed Inspection -->
      <section v-if="currentStudent" class="flex min-w-0 flex-1 flex-col overflow-hidden">
        <!-- Student Header & Controls -->
        <div class="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-slate-900/50 px-4 py-2.5">
          <div class="flex flex-wrap items-center gap-2">
            <span class="font-mono text-sm font-bold text-slate-100">
              {{ currentStudent.studentId }}
            </span>
            <span class="text-sm text-slate-300">{{ currentStudent.studentName }}</span>

            <select
              data-testid="web-subfolder-select"
              :value="currentStudent.webEval?.selectedSubfolder || '.'"
              :title="currentStudent.webEval?.selectedSubfolder || '.'"
              class="rounded-md border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-xs text-slate-200 focus:border-amber-500 focus:outline-none"
              @change="handleSubfolderChange"
            >
              <option
                v-for="opt in subfolderTreeOptions"
                :key="opt.value"
                :value="opt.value"
              >
                {{ opt.label }}
              </option>
            </select>

            <a
              v-if="currentStudent.webEval?.repoUrl"
              :href="currentStudent.webEval.repoUrl"
              target="_blank"
              rel="noopener noreferrer"
              class="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-900 px-2 py-1 text-xs text-sky-300 hover:bg-slate-800"
            >
              <FolderGit2 class="h-3.5 w-3.5" />
              GitHub
              <ExternalLink class="h-3 w-3" />
            </a>

            <button
              v-if="isCurrentStudentMissing"
              type="button"
              data-testid="fetch-student-submission-btn"
              class="inline-flex items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/15 px-2 py-1 text-xs font-semibold text-amber-300 hover:bg-amber-500/25 disabled:cursor-not-allowed disabled:opacity-50"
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
          </div>

          <div class="flex items-center gap-2">
            <button
              type="button"
              data-testid="web-run-scripts-btn"
              class="inline-flex items-center gap-1.5 rounded-md bg-amber-500 px-2.5 py-1 text-xs font-semibold text-slate-950 hover:bg-amber-400 disabled:opacity-50"
              :disabled="runningScripts"
              @click="handleRunScripts"
            >
              <Loader2 v-if="runningScripts" class="h-3.5 w-3.5 animate-spin" />
              <Terminal v-else class="h-3.5 w-3.5" />
              Run Scripts
            </button>

            <button
              v-if="isPreviewActiveForCurrent"
              type="button"
              data-testid="web-stop-preview-btn"
              class="inline-flex items-center gap-1.5 rounded-md border border-rose-500/40 bg-rose-500/15 px-2.5 py-1 text-xs font-semibold text-rose-300 hover:bg-rose-500/25"
              :disabled="previewBusy"
              @click="handleStopPreview"
            >
              <Square class="h-3.5 w-3.5" />
              Stop Preview
            </button>
            <button
              v-else
              type="button"
              data-testid="web-start-preview-btn"
              class="inline-flex items-center gap-1.5 rounded-md border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1 text-xs font-semibold text-emerald-300 hover:bg-emerald-500/25 disabled:opacity-50"
              :disabled="previewBusy"
              @click="handleStartPreview"
            >
              <Loader2 v-if="previewBusy" class="h-3.5 w-3.5 animate-spin" />
              <Globe v-else class="h-3.5 w-3.5" />
              Start Live Preview
            </button>
          </div>
        </div>

        <div
          v-if="actionError || actionMessage || fetchCanvasNotice || currentStudent.webEval?.cloneError"
          class="space-y-1 border-b border-slate-800 px-4 py-1.5 text-xs empty:hidden"
        >
          <div
            v-if="fetchCanvasNotice"
            data-testid="fetch-canvas-notice"
            class="font-medium"
            :class="{
              'text-emerald-300': fetchCanvasNotice.kind === 'found',
              'text-amber-300': fetchCanvasNotice.kind === 'not-found' || fetchCanvasNotice.kind === 'warning',
              'text-rose-300': fetchCanvasNotice.kind === 'error',
            }"
          >
            {{ fetchCanvasNotice.text }}
          </div>
          <div v-if="currentStudent.webEval?.cloneError" class="flex items-center gap-1.5 text-rose-300">
            <AlertCircle class="h-3.5 w-3.5 shrink-0" />
            Git clone/pull error: {{ currentStudent.webEval.cloneError }}
          </div>
          <div v-if="actionError" class="text-rose-300">{{ actionError }}</div>
          <div v-if="actionMessage" class="text-emerald-300">{{ actionMessage }}</div>
        </div>

        <!-- Tabs Bar -->
        <div class="flex items-center gap-1 border-b border-slate-800 bg-slate-900/40 px-4 py-1.5">
          <button
            v-for="t in [
              { id: 'preview', label: 'Live Web Preview', icon: Globe },
              { id: 'scripts', label: 'NPM Scripts Output', icon: Terminal },
              { id: 'github', label: 'GitHub & README', icon: GitCommitHorizontal },
              { id: 'source', label: 'Source Code', icon: Code2 },
            ]"
            :key="t.id"
            type="button"
            :data-testid="`web-tab-${t.id}`"
            class="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors"
            :class="
              activeTab === t.id
                ? 'bg-amber-500/20 text-amber-300 ring-1 ring-amber-500/40'
                : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
            "
            @click="activeTab = t.id as CenterTab"
          >
            <component :is="t.icon" class="h-3.5 w-3.5" />
            {{ t.label }}
          </button>
        </div>

        <!-- Tab Content -->
        <div class="min-h-0 flex-1 overflow-auto">
          <!-- Tab 1: Live Web Preview -->
          <div v-if="activeTab === 'preview'" class="flex h-full flex-col">
            <div class="flex items-center justify-between border-b border-slate-800 bg-slate-900/40 px-4 py-1.5 text-xs">
              <div class="flex items-center gap-1.5">
                <button
                  type="button"
                  class="inline-flex items-center gap-1 rounded px-2 py-0.5"
                  :class="viewportMode === 'desktop' ? 'bg-amber-500 text-slate-950 font-semibold' : 'bg-slate-800 text-slate-300'"
                  @click="viewportMode = 'desktop'"
                >
                  <Monitor class="h-3.5 w-3.5" />
                  1280px
                </button>
                <button
                  type="button"
                  class="inline-flex items-center gap-1 rounded px-2 py-0.5"
                  :class="viewportMode === 'mobile' ? 'bg-amber-500 text-slate-950 font-semibold' : 'bg-slate-800 text-slate-300'"
                  @click="viewportMode = 'mobile'"
                >
                  <Smartphone class="h-3.5 w-3.5" />
                  375px
                </button>
              </div>
              <div v-if="isPreviewActiveForCurrent && activePreview" class="flex items-center gap-2">
                <button
                  type="button"
                  class="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 py-0.5 text-slate-300 hover:bg-slate-800"
                  @click="iframeKey++"
                >
                  <RefreshCw class="h-3 w-3" />
                  Reload
                </button>
                <a
                  :href="activePreview.url"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 py-0.5 text-sky-300 hover:bg-slate-800"
                >
                  Open Tab
                  <ExternalLink class="h-3 w-3" />
                </a>
              </div>
            </div>

            <div class="flex flex-1 items-center justify-center overflow-auto bg-slate-950 p-4">
              <iframe
                v-if="isPreviewActiveForCurrent && activePreview"
                :key="iframeKey"
                :src="activePreview.url"
                class="h-full rounded-lg border border-slate-700 bg-white shadow-xl transition-all"
                :style="{ width: viewportMode === 'mobile' ? '375px' : '1280px', maxWidth: '100%' }"
              />
              <div v-else class="flex max-w-2xl flex-col items-center gap-3 text-center text-xs text-slate-400">
                <Globe class="h-8 w-8 text-slate-600" />
                <p>No active preview server for {{ currentStudent.studentId }}.</p>
                <div
                  v-if="actionError || previewErrorLogs"
                  data-testid="preview-error-panel"
                  class="w-full rounded-lg border border-rose-500/40 bg-rose-950/25 p-3 text-left"
                >
                  <p v-if="actionError" class="font-medium text-rose-300">{{ actionError }}</p>
                  <pre
                    v-if="previewErrorLogs"
                    class="mt-2 max-h-60 overflow-auto rounded border border-slate-800 bg-slate-950 p-2.5 font-mono text-[11px] whitespace-pre-wrap text-slate-200"
                  >{{ previewErrorLogs }}</pre>
                </div>
                <button
                  type="button"
                  class="rounded-md bg-emerald-500 px-3 py-1.5 font-semibold text-slate-950 hover:bg-emerald-400"
                  @click="handleStartPreview"
                >
                  Start Live Preview
                </button>
              </div>
            </div>
          </div>

          <!-- Tab 2: NPM Scripts Output -->
          <div v-else-if="activeTab === 'scripts'" class="space-y-3 p-4">
            <div
              v-if="liveLogLines.length > 0 && runningScripts"
              class="rounded-lg border border-amber-500/30 bg-slate-900/80 p-3"
            >
              <div class="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold text-amber-300">
                <Loader2 class="h-3.5 w-3.5 animate-spin" />
                Live Output Stream
              </div>
              <pre class="max-h-48 overflow-auto font-mono text-[11px] whitespace-pre-wrap text-slate-200">{{ liveLogLines.join('') }}</pre>
            </div>

            <div
              v-if="(currentStudent.webEval?.scriptResults ?? []).length === 0"
              class="rounded-xl border border-slate-800 bg-slate-900/50 py-12 text-center text-xs text-slate-500"
            >
              Click <strong>Run Scripts</strong> to execute configured npm pipeline steps in this subfolder.
            </div>

            <div
              v-for="step in currentStudent.webEval?.scriptResults ?? []"
              :key="step.stepId"
              data-testid="script-result-card"
              class="overflow-hidden rounded-lg border border-slate-800 bg-slate-900/70"
            >
              <button
                type="button"
                class="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-xs hover:bg-slate-800/50"
                @click="expandedScripts[step.stepId] = !expandedScripts[step.stepId]"
              >
                <div class="flex items-center gap-2">
                  <ChevronDown v-if="expandedScripts[step.stepId]" class="h-4 w-4 text-slate-400" />
                  <ChevronRight v-else class="h-4 w-4 text-slate-400" />
                  <span class="font-semibold text-slate-100">{{ step.label }}</span>
                  <code class="rounded bg-slate-950 px-1.5 py-0.5 font-mono text-[11px] text-slate-400">
                    {{ step.command }}
                  </code>
                </div>
                <div class="flex items-center gap-2 font-mono text-[11px]">
                  <span class="text-slate-400">{{ step.durationMs }}ms</span>
                  <span
                    class="rounded px-2 py-0.5 font-semibold"
                    :class="
                      step.exitCode === 0 && !step.timedOut
                        ? 'bg-emerald-500/20 text-emerald-300'
                        : 'bg-rose-500/20 text-rose-300'
                    "
                  >
                    {{ step.timedOut ? 'TIMEOUT' : step.exitCode === 0 ? 'PASS' : `FAIL (${step.exitCode})` }}
                  </span>
                </div>
              </button>
              <div v-if="expandedScripts[step.stepId]" class="space-y-2 border-t border-slate-800 bg-slate-950 p-3">
                <div v-if="step.stdout">
                  <div class="mb-1 text-[10px] font-semibold text-slate-500 uppercase">stdout</div>
                  <pre class="max-h-60 overflow-auto font-mono text-[11px] whitespace-pre-wrap text-slate-200">{{ step.stdout }}</pre>
                </div>
                <div v-if="step.stderr">
                  <div class="mb-1 text-[10px] font-semibold text-rose-400 uppercase">stderr</div>
                  <pre class="max-h-48 overflow-auto font-mono text-[11px] whitespace-pre-wrap text-rose-200">{{ step.stderr }}</pre>
                </div>
              </div>
            </div>
          </div>

          <!-- Tab 3: GitHub & README -->
          <div v-else-if="activeTab === 'github'" class="grid grid-cols-1 gap-4 p-4 xl:grid-cols-2">
            <!-- Commit Audit Table -->
            <div class="flex flex-col rounded-xl border border-slate-800 bg-slate-900/60">
              <div class="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 px-3.5 py-2.5 text-xs">
                <div class="flex items-center gap-2">
                  <span class="font-semibold text-slate-200">Commit History Audit</span>
                  <span v-if="allDisplayedCommits.length > 0" class="font-mono text-[10px] text-slate-400">
                    ({{ allDisplayedCommits.length }} total)
                  </span>
                </div>
                <span
                  v-if="currentStudent.webEval?.gitMetrics"
                  data-testid="commit-summary-badge"
                  class="rounded px-2 py-0.5 font-mono text-[11px] font-semibold"
                  :class="
                    currentStudent.webEval.gitMetrics.meetsMinCommits
                      ? 'bg-emerald-500/20 text-emerald-300'
                      : 'bg-rose-500/20 text-rose-300'
                  "
                >
                  {{ currentStudent.webEval.gitMetrics.commitCountOnTime }} on-time ·
                  {{ currentStudent.webEval.gitMetrics.commitCountLate }} late (min {{ webConfig.minCommits }})
                </span>
              </div>

              <div class="max-h-96 overflow-auto">
                <table v-if="commitWeekGroups.length > 0" class="w-full text-left text-xs">
                  <thead class="sticky top-0 z-10 bg-slate-900 text-[10px] text-slate-400 uppercase">
                    <tr>
                      <th class="px-3 py-2">Status</th>
                      <th class="px-3 py-2">Date</th>
                      <th class="px-3 py-2">Message</th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-slate-800/70">
                    <template v-for="group in commitWeekGroups" :key="group.key">
                      <tr
                        data-testid="commit-week-header"
                        :class="
                          group.isAssignmentWeek
                            ? 'border-l-2 border-amber-400 bg-amber-500/15'
                            : group.isLateWeek
                            ? 'border-l-2 border-rose-400/70 bg-rose-500/10'
                            : 'bg-slate-800/60'
                        "
                      >
                        <td colspan="3" class="px-3 py-1.5">
                          <div class="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                            <div class="flex items-center gap-2">
                              <span class="font-mono font-semibold text-slate-200">
                                {{ group.rangeLabel }}
                              </span>
                              <span
                                v-if="group.isAssignmentWeek"
                                data-testid="assignment-week-badge"
                                class="rounded bg-amber-500/25 px-1.5 py-0.5 text-[10px] font-bold text-amber-300 ring-1 ring-amber-400/40"
                              >
                                Assignment Week
                              </span>
                              <span
                                v-else-if="group.isLateWeek"
                                class="rounded bg-rose-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-rose-300"
                              >
                                Late Window
                              </span>
                            </div>
                            <span class="font-mono text-[10px] text-slate-400">
                              {{ group.commits.length }} commit{{ group.commits.length === 1 ? '' : 's' }}
                            </span>
                          </div>
                        </td>
                      </tr>
                      <tr
                        v-for="commit in group.commits"
                        :key="commit.hash"
                        data-testid="commit-row"
                        :class="
                          group.isAssignmentWeek
                            ? 'border-l-2 border-amber-400/70 bg-amber-500/[0.06]'
                            : ''
                        "
                      >
                        <td class="whitespace-nowrap px-3 py-2">
                          <span
                            class="rounded px-1.5 py-0.5 text-[10px] font-semibold"
                            :class="commit.statusClass"
                          >
                            {{ commit.statusLabel }}
                          </span>
                        </td>
                        <td class="whitespace-nowrap px-3 py-2 font-mono text-[10px] text-slate-400">
                          {{ formatDateTime24(commit.date) }}
                        </td>
                        <td class="px-3 py-2 text-slate-200">
                          <span class="mr-1.5 font-mono text-[10px] text-slate-500">{{ commit.hash }}</span>
                          {{ commit.message }}
                        </td>
                      </tr>
                    </template>
                  </tbody>
                </table>
                <div v-else class="px-4 py-8 text-center text-xs text-slate-500">
                  No commits found in this repository.
                </div>
              </div>
            </div>

            <!-- Rendered README -->
            <div class="flex flex-col rounded-xl border border-slate-800 bg-slate-900/60">
              <div class="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 px-3.5 py-2.5 text-xs">
                <span class="inline-flex items-center gap-1.5 font-semibold text-slate-200">
                  <FileText class="h-3.5 w-3.5 text-sky-400" />
                  {{ readmePath || 'README.md' }}
                </span>
                <div class="flex items-center gap-1.5">
                  <span
                    v-if="aiKeywordsFound.length > 0"
                    data-testid="ai-usage-badge"
                    class="rounded border border-indigo-500/40 bg-indigo-500/15 px-2 py-0.5 text-[10px] font-semibold text-indigo-300"
                  >
                    AI mention: {{ aiKeywordsFound.join(', ') }}
                  </span>
                </div>
              </div>

              <div class="max-h-96 overflow-auto p-4">
                <div v-if="loadingReadme" class="flex items-center text-xs text-slate-400">
                  <Loader2 class="mr-2 h-4 w-4 animate-spin" />
                  Loading README...
                </div>
                <div
                  v-else-if="renderedReadmeHtml"
                  data-testid="rendered-readme"
                  class="prose prose-invert prose-sm max-w-none text-xs leading-relaxed text-slate-200 [&_img]:max-h-72 [&_img]:rounded-lg [&_img]:border [&_img]:border-slate-700 [&_pre]:rounded-lg [&_pre]:bg-slate-950 [&_pre]:p-3 [&_code]:rounded [&_code]:bg-slate-950 [&_code]:px-1"
                  v-html="renderedReadmeHtml"
                />
                <p v-else class="text-xs text-slate-500 italic">No README.md found.</p>
              </div>
            </div>
          </div>

          <!-- Tab 4: Source Code -->
          <div v-else-if="activeTab === 'source'" class="flex h-full min-h-0">
            <div class="flex w-64 shrink-0 flex-col overflow-hidden border-r border-slate-800 bg-slate-900/40">
              <div class="flex items-center justify-between gap-2 border-b border-slate-800/80 px-2.5 py-1.5 text-[10px]">
                <span class="truncate font-mono font-semibold text-slate-300" :title="currentStudent.webEval?.selectedSubfolder || '.'">
                  {{ currentStudent.webEval?.selectedSubfolder || '.' }}
                </span>
                <div v-if="allRepoDirPaths.length > 0" class="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    data-testid="repo-tree-expand-all"
                    class="rounded px-1.5 py-0.5 text-slate-400 hover:bg-slate-800 hover:text-slate-200"
                    @click="expandAllRepoDirs"
                  >
                    Expand
                  </button>
                  <button
                    type="button"
                    data-testid="repo-tree-collapse-all"
                    class="rounded px-1.5 py-0.5 text-slate-400 hover:bg-slate-800 hover:text-slate-200"
                    @click="collapseAllRepoDirs"
                  >
                    Collapse
                  </button>
                </div>
              </div>
              <div class="flex-1 overflow-y-auto p-1.5">
                <template v-for="row in visibleRepoTreeRows" :key="`${row.type}:${row.path}`">
                  <button
                    v-if="row.type === 'dir'"
                    type="button"
                    data-testid="repo-tree-dir"
                    :title="row.path"
                    class="flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left font-mono text-[11px] text-slate-300 hover:bg-slate-800/80 hover:text-slate-100"
                    :style="{ paddingLeft: `${8 + row.depth * 14}px` }"
                    @click="toggleRepoDir(row.path)"
                  >
                    <ChevronDown v-if="row.expanded" class="h-3 w-3 shrink-0 text-slate-500" />
                    <ChevronRight v-else class="h-3 w-3 shrink-0 text-slate-500" />
                    <FolderOpen v-if="row.expanded" class="h-3.5 w-3.5 shrink-0 text-amber-400" />
                    <Folder v-else class="h-3.5 w-3.5 shrink-0 text-sky-400" />
                    <span class="min-w-0 flex-1 truncate">{{ row.name }}</span>
                    <span class="shrink-0 text-[10px] text-slate-500">{{ row.fileCount }}</span>
                  </button>
                  <button
                    v-else
                    type="button"
                    data-testid="repo-tree-file"
                    :title="row.path"
                    class="flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left font-mono text-[11px]"
                    :class="
                      selectedSourceFile === row.path
                        ? 'bg-amber-500/20 text-amber-300'
                        : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
                    "
                    :style="{ paddingLeft: `${8 + row.depth * 14 + 18}px` }"
                    @click="
                      selectedSourceFile = row.path;
                      loadSourceFile(
                        currentStudent.studentId,
                        currentStudent.webEval?.selectedSubfolder || '.',
                        row.path
                      );
                    "
                  >
                    <FileText class="h-3.5 w-3.5 shrink-0 text-slate-500" />
                    <span class="min-w-0 flex-1 truncate">{{ row.name }}</span>
                  </button>
                </template>
                <p v-if="repoFiles.length === 0" class="p-2 text-xs text-slate-500 italic">
                  No files listed.
                </p>
              </div>
            </div>
            <div class="min-w-0 flex-1 overflow-auto bg-slate-950 p-4">
              <div v-if="loadingSource" class="flex items-center text-xs text-slate-400">
                <Loader2 class="mr-2 h-4 w-4 animate-spin" />
                Loading file...
              </div>
              <pre v-else class="font-mono text-xs leading-relaxed text-slate-200"><code v-html="highlightedSourceHtml"></code></pre>
            </div>
          </div>
        </div>
      </section>

      <!-- Right Dock: Rubric Scoring & Excel/Mango Sync -->
      <aside v-if="currentStudent" class="flex w-84 shrink-0 flex-col border-l border-slate-800 bg-slate-900/70">
        <div class="flex items-center justify-between border-b border-slate-800 px-4 py-3">
          <h3 class="text-xs font-semibold tracking-wide text-slate-200 uppercase">
            Rubric &amp; Sync Dock
          </h3>
          <span
            data-testid="rubric-total-display"
            class="rounded bg-amber-500/15 px-2 py-0.5 font-mono text-xs font-bold text-amber-300"
          >
            {{ rubricDraftTotal ?? 0 }} / {{ rubricTotalMax }}
          </span>
        </div>

        <div class="flex-1 space-y-4 overflow-y-auto p-4 text-xs">
          <!-- Rubric Inputs -->
          <div class="space-y-2.5">
            <div v-for="crit in rubric" :key="crit.id" class="space-y-1">
              <div class="flex items-center justify-between">
                <label class="font-medium text-slate-300">{{ crit.label }}</label>
                <span class="font-mono text-[11px] text-slate-500">max {{ crit.maxScore }}</span>
              </div>
              <input
                v-model.number="draftRubricScores[crit.id]"
                :data-testid="`rubric-input-${crit.id}`"
                type="number"
                min="0"
                :max="crit.maxScore"
                step="0.5"
                placeholder="—"
                class="w-full rounded-md border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-slate-100 focus:border-amber-500 focus:outline-none"
              />
            </div>
          </div>

          <!-- In-Class Explanation Quick Selector -->
          <div class="space-y-1.5 rounded-lg border border-purple-500/25 bg-purple-950/15 p-2.5">
            <div class="flex items-center gap-1.5 text-[11px] font-semibold text-purple-200">
              <Clock class="h-3.5 w-3.5" />
              In-Class Explanation
            </div>
            <div class="grid grid-cols-2 gap-1.5">
              <button
                v-for="opt in [
                  { id: 'PENDING', label: 'Pending' },
                  { id: 'EXPLAINED', label: 'Explained (+1)' },
                  { id: 'ABSENT_GRACE', label: 'Absent — Grace' },
                  { id: 'MISSED_ZERO', label: 'Missed (0)' },
                ]"
                :key="opt.id"
                type="button"
                :data-testid="`explain-btn-${opt.id}`"
                class="rounded border px-2 py-1 text-[10px] font-semibold transition-colors"
                :class="
                  draftExplanationStatus === opt.id
                    ? 'border-purple-400 bg-purple-500/25 text-purple-100'
                    : 'border-slate-700 bg-slate-950 text-slate-400 hover:text-slate-200'
                "
                @click="setExplanationQuickStatus(opt.id as ExplanationStatus)"
              >
                {{ opt.label }}
              </button>
            </div>
          </div>

          <!-- Comment Box + Auto-fill -->
          <div class="space-y-1.5">
            <div class="flex items-center justify-between">
              <label class="font-medium text-slate-300">Comment</label>
              <button
                type="button"
                data-testid="autofill-rubric-btn"
                class="text-[11px] text-amber-400 hover:underline"
                @click="autoFillRubricSummary"
              >
                Auto-fill Rubric Summary
              </button>
            </div>
            <textarea
              v-model="draftComment"
              rows="4"
              placeholder="Grading notes or rubric breakdown..."
              class="w-full rounded-md border border-slate-700 bg-slate-950 px-2.5 py-2 text-xs text-slate-100 focus:border-amber-500 focus:outline-none"
            />
          </div>

          <!-- Copy Score / Comment -->
          <div class="grid grid-cols-2 gap-2">
            <button
              type="button"
              class="inline-flex items-center justify-center gap-1 rounded-md border border-slate-700 bg-slate-900 px-2 py-1.5 font-medium text-slate-200 hover:bg-slate-800"
              @click="copyField('score')"
            >
              <Check v-if="copiedField === 'score'" class="h-3.5 w-3.5 text-emerald-400" />
              <Copy v-else class="h-3.5 w-3.5" />
              {{ copiedField === 'score' ? 'Copied' : 'Copy Score' }}
            </button>
            <button
              type="button"
              class="inline-flex items-center justify-center gap-1 rounded-md border border-slate-700 bg-slate-900 px-2 py-1.5 font-medium text-slate-200 hover:bg-slate-800"
              @click="copyField('comment')"
            >
              <Check v-if="copiedField === 'comment'" class="h-3.5 w-3.5 text-emerald-400" />
              <Copy v-else class="h-3.5 w-3.5" />
              {{ copiedField === 'comment' ? 'Copied' : 'Copy Comment' }}
            </button>
          </div>

          <!-- Dual Sync Checkboxes -->
          <div class="space-y-2 rounded-lg border border-slate-800 bg-slate-950/70 p-3">
            <label class="flex cursor-pointer items-center gap-2 text-slate-200">
              <input
                v-model="draftExcelChecked"
                data-testid="excel-checked-checkbox"
                type="checkbox"
                class="h-4 w-4 rounded border-slate-600 accent-emerald-500"
                @change="saveWebGrade({ excelChecked: draftExcelChecked })"
              />
              <CheckCircle2 class="h-3.5 w-3.5 text-emerald-400" />
              Checked in Excel
            </label>
            <label class="flex cursor-pointer items-center gap-2 text-slate-200">
              <input
                v-model="draftCanvasSubmitted"
                data-testid="mango-checked-checkbox"
                type="checkbox"
                class="h-4 w-4 rounded border-slate-600 accent-amber-500"
                @change="saveWebGrade({ canvasSubmitted: draftCanvasSubmitted })"
              />
              <CheckCircle2 class="h-3.5 w-3.5 text-amber-400" />
              Checked in Mango Canvas
            </label>
          </div>
        </div>

        <div class="border-t border-slate-800 bg-slate-950/70 p-3">
          <button
            type="button"
            data-testid="save-web-grade-btn"
            class="flex w-full items-center justify-center gap-2 rounded-lg bg-amber-500 px-3 py-2 text-xs font-semibold text-slate-950 hover:bg-amber-400 disabled:opacity-50"
            :disabled="savingGrade"
            @click="saveWebGrade()"
          >
            <Loader2 v-if="savingGrade" class="h-4 w-4 animate-spin" />
            Save Rubric Grade
          </button>
        </div>
      </aside>
    </div>
  </div>
</template>
