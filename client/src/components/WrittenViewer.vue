<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import {
  Download,
  ExternalLink,
  FileText,
  Globe,
  Image as ImageIcon,
  Loader2,
  RotateCcw,
  RotateCw,
  UserX,
  ZoomIn,
} from 'lucide-vue-next';
import { fetchStudentSource, getStudentFileUrl } from '../api/client';
import type { StudentSubmission } from '../types';

const props = defineProps<{
  assignmentId: string;
  student: StudentSubmission;
}>();

type WrittenTab =
  | { kind: 'pdf'; path: string }
  | { kind: 'image'; path: string }
  | { kind: 'doc'; path: string }
  | { kind: 'canvas_text' }
  | { kind: 'canvas_url' };

const tabs = computed<WrittenTab[]>(() => {
  const s = props.student;
  const list: WrittenTab[] = [];
  for (const p of s.pdfFiles ?? []) {
    list.push({ kind: 'pdf', path: p });
  }
  for (const p of s.imageFiles ?? []) {
    list.push({ kind: 'image', path: p });
  }
  for (const p of s.documentFiles ?? []) {
    list.push({ kind: 'doc', path: p });
  }
  if (s.submittedText && s.submittedText.trim()) {
    list.push({ kind: 'canvas_text' });
  }
  if (s.submittedUrl) {
    list.push({ kind: 'canvas_url' });
  }
  return list;
});

function tabKey(tab: WrittenTab): string {
  if (tab.kind === 'canvas_text') return 'canvas_text';
  if (tab.kind === 'canvas_url') return 'canvas_url';
  return `${tab.kind}:${tab.path}`;
}

const activeKey = ref('');
const rotationDeg = ref(0);
const zoomPreset = ref<'fit' | '100' | '150' | '200'>('fit');
const textFileCache = ref<Record<string, string>>({});
const loadingText = ref(false);

function isPlainTextDoc(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  return lower.endsWith('.txt') || lower.endsWith('.md');
}

async function ensureDocLoaded(relPath: string) {
  if (!isPlainTextDoc(relPath)) return;
  const cacheKey = `${props.student.studentId}:${relPath}`;
  if (textFileCache.value[cacheKey] !== undefined) return;
  loadingText.value = true;
  try {
    const res = await fetchStudentSource(props.assignmentId, props.student.studentId, relPath);
    textFileCache.value[cacheKey] = res.content;
  } catch {
    textFileCache.value[cacheKey] = '[Failed to load document preview]';
  } finally {
    loadingText.value = false;
  }
}

watch(
  () => props.student.studentId,
  () => {
    rotationDeg.value = 0;
    zoomPreset.value = 'fit';
    const first = tabs.value[0];
    activeKey.value = first ? tabKey(first) : '';
    if (first && first.kind === 'doc') {
      void ensureDocLoaded(first.path);
    }
  },
  { immediate: true }
);

watch(
  () => tabs.value.map(tabKey).join('|'),
  () => {
    if (!tabs.value.some((t) => tabKey(t) === activeKey.value)) {
      const first = tabs.value[0];
      activeKey.value = first ? tabKey(first) : '';
    }
  }
);

const activeTab = computed<WrittenTab | null>(
  () => tabs.value.find((t) => tabKey(t) === activeKey.value) ?? tabs.value[0] ?? null
);

function selectTab(tab: WrittenTab) {
  activeKey.value = tabKey(tab);
  rotationDeg.value = 0;
  zoomPreset.value = 'fit';
  if (tab.kind === 'doc') {
    void ensureDocLoaded(tab.path);
  }
}

function rotateLeft() {
  rotationDeg.value = (rotationDeg.value - 90 + 360) % 360;
}

function rotateRight() {
  rotationDeg.value = (rotationDeg.value + 90) % 360;
}

function resetImageTransform() {
  rotationDeg.value = 0;
  zoomPreset.value = 'fit';
}

const imageStyle = computed(() => {
  const scaleMap: Record<'fit' | '100' | '150' | '200', number> = {
    fit: 1,
    '100': 1,
    '150': 1.5,
    '200': 2,
  };
  const scale = scaleMap[zoomPreset.value];
  return {
    transform: `rotate(${rotationDeg.value}deg) scale(${scale})`,
    transformOrigin: 'center center',
    transition: 'transform 150ms ease',
  };
});

function fileUrl(relPath: string): string {
  return getStudentFileUrl(props.assignmentId, props.student.studentId, relPath);
}
</script>

<template>
  <div class="flex min-h-0 flex-1 flex-col bg-slate-950" data-testid="written-viewer">
    <!-- Missing Submission State -->
    <div
      v-if="student.status === 'MISSING'"
      data-testid="written-missing-state"
      class="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center"
    >
      <div class="flex h-14 w-14 items-center justify-center rounded-2xl border border-zinc-700 bg-zinc-900 text-zinc-400">
        <UserX class="h-7 w-7" />
      </div>
      <div class="space-y-1">
        <h3 class="text-sm font-semibold text-slate-200">No Submission on Mango Canvas</h3>
        <p class="max-w-md text-xs text-slate-400">
          This student has not uploaded any files, text entry, or link for this assignment yet. You can assign a 0 score or leave a note on the right panel.
        </p>
      </div>
    </div>

    <!-- Empty Submission State -->
    <div
      v-else-if="tabs.length === 0"
      class="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center text-xs text-slate-500"
    >
      <FileText class="h-8 w-8 text-slate-600" />
      <p>No viewable PDF, handwriting image, text entry, or URL found for this student.</p>
    </div>

    <!-- Main Tabbed Document / Handwriting Viewer -->
    <template v-else>
      <div class="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-slate-900/50 px-3 py-1.5">
        <div class="flex items-center gap-1 overflow-x-auto">
          <button
            v-for="tab in tabs"
            :key="tabKey(tab)"
            type="button"
            class="inline-flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1 text-xs transition-colors"
            :class="
              activeTab && tabKey(activeTab) === tabKey(tab)
                ? 'bg-amber-500/20 text-amber-300 ring-1 ring-amber-500/40'
                : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
            "
            @click="selectTab(tab)"
          >
            <FileText v-if="tab.kind === 'pdf' || tab.kind === 'doc' || tab.kind === 'canvas_text'" class="h-3.5 w-3.5" />
            <ImageIcon v-else-if="tab.kind === 'image'" class="h-3.5 w-3.5" />
            <Globe v-else class="h-3.5 w-3.5" />
            <span class="max-w-52 truncate font-mono">
              {{
                tab.kind === 'canvas_text'
                  ? 'Canvas Text Entry'
                  : tab.kind === 'canvas_url'
                  ? 'Canvas Submitted URL'
                  : tab.path
              }}
            </span>
          </button>
        </div>

        <!-- Contextual Controls -->
        <div v-if="activeTab?.kind === 'image'" class="flex items-center gap-1.5">
          <button
            type="button"
            data-testid="rotate-left-btn"
            class="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 py-1 text-[11px] text-slate-300 hover:bg-slate-800"
            title="Rotate 90° counter-clockwise"
            @click="rotateLeft"
          >
            <RotateCcw class="h-3 w-3" />
            -90°
          </button>
          <button
            type="button"
            data-testid="rotate-right-btn"
            class="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 py-1 text-[11px] text-slate-300 hover:bg-slate-800"
            title="Rotate 90° clockwise"
            @click="rotateRight"
          >
            <RotateCw class="h-3 w-3" />
            +90°
          </button>
          <div class="inline-flex items-center gap-0.5 rounded border border-slate-700 bg-slate-900 p-0.5">
            <ZoomIn class="mx-1 h-3 w-3 text-slate-500" />
            <button
              v-for="preset in (['fit', '100', '150', '200'] as const)"
              :key="preset"
              type="button"
              class="rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors"
              :class="
                zoomPreset === preset
                  ? 'bg-amber-500 text-slate-950'
                  : 'text-slate-300 hover:bg-slate-800'
              "
              @click="zoomPreset = preset"
            >
              {{ preset === 'fit' ? 'Fit' : `${preset}%` }}
            </button>
          </div>
          <button
            v-if="rotationDeg !== 0 || zoomPreset !== 'fit'"
            type="button"
            class="rounded border border-slate-700 bg-slate-900 px-2 py-1 text-[11px] text-slate-300 hover:bg-slate-800"
            @click="resetImageTransform"
          >
            Reset
          </button>
          <a
            :href="fileUrl(activeTab.path)"
            target="_blank"
            rel="noopener noreferrer"
            class="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 py-1 text-[11px] text-slate-300 hover:bg-slate-800"
          >
            <ExternalLink class="h-3 w-3" />
            Open
          </a>
        </div>

        <div v-else-if="activeTab?.kind === 'pdf'" class="flex items-center gap-1.5">
          <a
            :href="fileUrl(activeTab.path)"
            target="_blank"
            rel="noopener noreferrer"
            class="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 py-1 text-[11px] text-slate-300 hover:bg-slate-800"
          >
            <ExternalLink class="h-3 w-3" />
            Open PDF in Tab
          </a>
        </div>
      </div>

      <!-- Content Area -->
      <div class="min-h-0 flex-1 overflow-auto bg-slate-950">
        <!-- PDF -->
        <iframe
          v-if="activeTab?.kind === 'pdf'"
          :src="fileUrl(activeTab.path)"
          data-testid="written-pdf-frame"
          class="h-full w-full border-0 bg-slate-900"
          :title="activeTab.path"
        />

        <!-- Handwriting / Photo Image -->
        <div
          v-else-if="activeTab?.kind === 'image'"
          class="flex min-h-full items-center justify-center overflow-auto p-6"
        >
          <img
            :src="fileUrl(activeTab.path)"
            :alt="activeTab.path"
            data-testid="written-image"
            :style="imageStyle"
            class="rounded-lg border border-slate-800 bg-slate-900 shadow-lg"
            :class="zoomPreset === 'fit' ? 'max-h-[75vh] max-w-full object-contain' : 'max-w-none'"
          />
        </div>

        <!-- Text / Office Document -->
        <div v-else-if="activeTab?.kind === 'doc'" class="p-5">
          <template v-if="isPlainTextDoc(activeTab.path)">
            <div v-if="loadingText" class="flex items-center gap-2 text-xs text-slate-400">
              <Loader2 class="h-4 w-4 animate-spin text-amber-400" />
              Loading document...
            </div>
            <pre
              v-else
              class="rounded-xl border border-slate-800 bg-slate-900/70 p-4 font-mono text-xs leading-relaxed whitespace-pre-wrap text-slate-200"
            >{{ textFileCache[`${student.studentId}:${activeTab.path}`] || '' }}</pre>
          </template>
          <div
            v-else
            class="mx-auto flex max-w-md flex-col items-center gap-3 rounded-xl border border-slate-800 bg-slate-900/60 p-6 text-center"
          >
            <FileText class="h-8 w-8 text-amber-400" />
            <p class="font-mono text-xs text-slate-200">{{ activeTab.path }}</p>
            <p class="text-[11px] text-slate-400">
              In-browser preview is not available for this document format. Download to open locally.
            </p>
            <a
              :href="fileUrl(activeTab.path)"
              target="_blank"
              rel="noopener noreferrer"
              download
              class="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 px-3.5 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-400"
            >
              <Download class="h-3.5 w-3.5" />
              Download File
            </a>
          </div>
        </div>

        <!-- Canvas Online Text Entry (strictly plain-text rendering, never v-html) -->
        <div v-else-if="activeTab?.kind === 'canvas_text'" class="p-5">
          <div class="mb-2 text-[11px] font-semibold tracking-wide text-slate-400 uppercase">
            Mango Canvas Text Entry
          </div>
          <pre
            data-testid="written-canvas-text"
            class="rounded-xl border border-slate-800 bg-slate-900/70 p-4 text-sm leading-relaxed whitespace-pre-wrap text-slate-100"
          >{{ student.submittedText }}</pre>
        </div>

        <!-- Canvas Online URL -->
        <div v-else-if="activeTab?.kind === 'canvas_url' && student.submittedUrl" class="p-6">
          <div class="mx-auto max-w-lg space-y-3 rounded-xl border border-slate-800 bg-slate-900/70 p-5">
            <div class="flex items-center gap-2 text-xs font-semibold text-slate-200">
              <Globe class="h-4 w-4 text-amber-400" />
              Student Submitted Link
            </div>
            <p class="break-all font-mono text-xs text-sky-300">
              {{ student.submittedUrl }}
            </p>
            <a
              :href="student.submittedUrl"
              target="_blank"
              rel="noopener noreferrer"
              class="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 px-3.5 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-400"
            >
              <ExternalLink class="h-3.5 w-3.5" />
              Open Link in New Tab
            </a>
          </div>
        </div>
      </div>
    </template>
  </div>
</template>
