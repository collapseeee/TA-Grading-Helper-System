import AdmZip from 'adm-zip';
import { createExtractorFromData } from 'node-unrar-js';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { getStudentRawDir } from './store.js';
import type { StudentSubmission } from './types.js';

const require = createRequire(import.meta.url);
let cachedUnrarWasm: ArrayBuffer | null = null;

async function getUnrarWasmBinary(): Promise<ArrayBuffer> {
  if (!cachedUnrarWasm) {
    const wasmPath = require.resolve('node-unrar-js/dist/js/unrar.wasm');
    const buf = await fs.readFile(wasmPath);
    cachedUnrarWasm = new Uint8Array(buf).buffer;
  }
  return cachedUnrarWasm;
}

// Case 1: 9-digit student ID with NO student name, e.g. 692115042_109858_6785138_Tutorial1.zip
const CANVAS_NO_NAME_REGEX =
  /^(?<studentId>\d{9})(?<late>_LATE)?_(?<subId>\d+)_(?<fileId>\d+)_(?<actualName>.+)$/;

// Case 2: 9-digit student ID directly followed by student name, e.g. 692115041sukonpatpaowan_119470_6779_Main.java
const CANVAS_FILE_REGEX =
  /^(?<studentId>\d{9})(?<studentName>[^_]+)(?<late>_LATE)?_(?<subId>\d+)_(?<fileId>\d+)_(?<actualName>.+)$/;

// Case 3: 9-digit student ID separated by underscore from student name, e.g. 692115041_Somchai_119470_6779_Main.java
const CANVAS_UNDERSCORE_ID_REGEX =
  /^(?<studentId>\d{9})_(?<studentName>[^_]+?)(?<late>_LATE)?_(?<subId>\d+)_(?<fileId>\d+)_(?<actualName>.+)$/;

// Fallback 1: variable-length numeric student ID + name
const CANVAS_LEGACY_NUMERIC_REGEX =
  /^(?<studentId>\d+)(?<studentName>[^_\d][^_]*)(?<late>_LATE)?_(?<subId>\d+)_(?<fileId>\d+)_(?<actualName>.+)$/;

// Fallback 2: arbitrary Canvas key (e.g. non-numeric username or numeric ID with underscore)
const CANVAS_KEY_REGEX =
  /^(?<studentKey>.+?)(?<late>_LATE)?_(?<subId>\d+)_(?<fileId>\d+)_(?<actualName>.+)$/;

const ALWAYS_IGNORED_SEGMENTS = new Set([
  '__macosx',
  '.idea',
  '.vscode',
  '.git',
  'node_modules',
]);

const BUILD_OUTPUT_SEGMENTS = new Set(['bin', 'target', 'build']);

const IGNORED_FILENAMES = new Set(['.ds_store', 'thumbs.db']);
const IGNORED_EXTENSIONS = new Set(['.class', '.jar']);

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const DOCUMENT_EXTENSIONS = new Set(['.txt', '.md', '.docx', '.pptx', '.xlsx', '.rtf', '.heic']);

export interface ParsedCanvasEntry {
  studentId: string;
  studentName: string;
  canvasUserId?: string;
  isCanvasLate: boolean;
  actualName: string;
}

export interface IngestResult {
  students: Record<string, StudentSubmission>;
  unparsedFiles: string[];
}

export interface UploadedRawFile {
  originalname: string;
  buffer: Buffer;
}

export function isIgnoredPath(entryPath: string): boolean {
  const normalized = entryPath.replace(/\\/g, '/');
  const segments = normalized.split('/').filter(Boolean);
  if (segments.length === 0) return true;

  const fileName = segments[segments.length - 1].toLowerCase();
  if (fileName.startsWith('._')) return true;
  if (IGNORED_FILENAMES.has(fileName)) return true;

  const ext = path.posix.extname(fileName);
  if (IGNORED_EXTENSIONS.has(ext)) return true;

  const isJavaFile = ext === '.java';

  for (const seg of segments) {
    const lowerSeg = seg.toLowerCase();
    if (ALWAYS_IGNORED_SEGMENTS.has(lowerSeg)) {
      return true;
    }
    if (!isJavaFile && BUILD_OUTPUT_SEGMENTS.has(lowerSeg)) {
      return true;
    }
  }

  return false;
}

function sanitizeSafeRelativePath(relPath: string): string | null {
  const posix = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!posix || posix.includes('\0')) return null;
  const rawSegments = posix.split('/').filter((s) => s !== '' && s !== '.');
  if (rawSegments.length === 0) return null;

  const sanitized: string[] = [];
  for (let i = 0; i < rawSegments.length; i++) {
    let seg = rawSegments[i];
    if (seg === '..') return null;
    if (i < rawSegments.length - 1) {
      seg = seg.replace(/[\s.]+$/g, '');
    }
    if (!seg || seg === '.' || seg === '..') return null;
    sanitized.push(seg);
  }
  return sanitized.join('/');
}

function sanitizeStudentId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^_+|_+$/g, '') || 'unknown';
}

export function parseCanvasEntryPath(relPath: string): ParsedCanvasEntry | null {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const segments = normalized.split('/').filter(Boolean);
  if (segments.length === 0) return null;

  const baseName = segments[segments.length - 1];

  // 1. Fixed 9-digit student ID with NO student name: 692115042(_LATE)?_109858_6785138_Tutorial1.zip
  const noNameMatch = baseName.match(CANVAS_NO_NAME_REGEX);
  if (noNameMatch?.groups) {
    return {
      studentId: noNameMatch.groups.studentId,
      studentName: '-',
      canvasUserId: noNameMatch.groups.subId,
      isCanvasLate: Boolean(noNameMatch.groups.late),
      actualName: noNameMatch.groups.actualName,
    };
  }

  // 2. Primary Canvas format (fixed 9-digit student ID + name): 692115041sukonpatpaowan(_LATE)?_119470_6779_Main.java
  const primary = baseName.match(CANVAS_FILE_REGEX);
  if (primary?.groups) {
    return {
      studentId: primary.groups.studentId,
      studentName: primary.groups.studentName.trim() || '-',
      canvasUserId: primary.groups.subId,
      isCanvasLate: Boolean(primary.groups.late),
      actualName: primary.groups.actualName,
    };
  }

  // 3. Underscore between fixed 9-digit ID and name: 692115041_Somchai(_LATE)?_119470_6779_Main.java
  const underscoreId = baseName.match(CANVAS_UNDERSCORE_ID_REGEX);
  if (underscoreId?.groups) {
    return {
      studentId: underscoreId.groups.studentId,
      studentName: underscoreId.groups.studentName.replace(/_/g, ' ').trim() || '-',
      canvasUserId: underscoreId.groups.subId,
      isCanvasLate: Boolean(underscoreId.groups.late),
      actualName: underscoreId.groups.actualName,
    };
  }

  // 4. Fallback: variable-length numeric ID + name
  const legacyNumeric = baseName.match(CANVAS_LEGACY_NUMERIC_REGEX);
  if (legacyNumeric?.groups) {
    return {
      studentId: legacyNumeric.groups.studentId,
      studentName: legacyNumeric.groups.studentName.trim() || '-',
      canvasUserId: legacyNumeric.groups.subId,
      isCanvasLate: Boolean(legacyNumeric.groups.late),
      actualName: legacyNumeric.groups.actualName,
    };
  }

  // 5. Fallback: non-numeric Canvas user key: somchai_jaidee(_LATE)?_12345_67890_Main.java
  const keyMatch = baseName.match(CANVAS_KEY_REGEX);
  if (keyMatch?.groups) {
    const key = keyMatch.groups.studentKey;
    const isPureDigits = /^\d+$/.test(key);
    return {
      studentId: isPureDigits ? key : sanitizeStudentId(key),
      studentName: isPureDigits ? '-' : key.replace(/_/g, ' ').trim() || '-',
      canvasUserId: keyMatch.groups.subId,
      isCanvasLate: Boolean(keyMatch.groups.late),
      actualName: keyMatch.groups.actualName,
    };
  }

  // 6. Fallback: Per-student subdirectory layout: <studentFolder>/<file...>
  if (segments.length >= 2) {
    const folder = segments[0];
    const cleanFolder = folder.replace(/_LATE/gi, '');
    const fixedMatch = cleanFolder.match(/^(?<id>\d{9})[\s_-]*(?<name>.*)$/);
    const anyNumMatch = fixedMatch ?? cleanFolder.match(/^(?<id>\d+)[\s_-]*(?<name>.*)$/);
    const studentId = anyNumMatch?.groups?.id
      ? anyNumMatch.groups.id
      : sanitizeStudentId(cleanFolder);
    const extractedName = anyNumMatch?.groups?.name?.replace(/_/g, ' ').trim();
    const studentName = anyNumMatch?.groups?.id
      ? extractedName || '-'
      : cleanFolder.replace(/_/g, ' ').trim() || '-';
    const actualName = segments.slice(1).join('/');
    return {
      studentId,
      studentName,
      isCanvasLate: /_LATE/i.test(folder) || /_LATE/i.test(baseName),
      actualName,
    };
  }

  return null;
}

export async function writeSafeFile(baseDir: string, relPath: string, content: Buffer): Promise<void> {
  const safeRel = sanitizeSafeRelativePath(relPath);
  if (!safeRel || isIgnoredPath(safeRel)) return;

  const target = path.resolve(baseDir, safeRel);
  const resolvedBase = path.resolve(baseDir);
  if (!target.startsWith(resolvedBase + path.sep)) {
    return;
  }

  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content);
}

const ARCHIVE_EXTENSIONS = ['.zip', '.rar', '.7z', '.tar', '.tgz', '.tar.gz', '.tbz2', '.tar.bz2'];

export function isArchiveFilename(name: string): boolean {
  const lower = name.toLowerCase();
  return ARCHIVE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export function detectArchiveMagic(buf: Buffer): 'zip' | 'rar' | '7z' | null {
  if (buf.length < 4) return null;
  // ZIP: PK\x03\x04, PK\x05\x06, PK\x07\x08
  if (
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    ((buf[2] === 0x03 && buf[3] === 0x04) ||
      (buf[2] === 0x05 && buf[3] === 0x06) ||
      (buf[2] === 0x07 && buf[3] === 0x08))
  ) {
    return 'zip';
  }
  // RAR4 / RAR5: Rar!\x1a\x07
  if (
    buf.length >= 6 &&
    buf[0] === 0x52 &&
    buf[1] === 0x61 &&
    buf[2] === 0x72 &&
    buf[3] === 0x21 &&
    buf[4] === 0x1a &&
    buf[5] === 0x07
  ) {
    return 'rar';
  }
  // 7z: 7z\xbc\xaf\x27\x1c
  if (
    buf.length >= 6 &&
    buf[0] === 0x37 &&
    buf[1] === 0x7a &&
    buf[2] === 0xbc &&
    buf[3] === 0xaf &&
    buf[4] === 0x27 &&
    buf[5] === 0x1c
  ) {
    return '7z';
  }
  return null;
}

function getSafeArchiveExt(fileNameHint: string): string {
  const lower = fileNameHint.toLowerCase();
  for (const ext of ARCHIVE_EXTENSIONS) {
    if (lower.endsWith(ext)) return ext;
  }
  return '.zip';
}

function runBsdtarExtract(archivePath: string, outDir: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn('tar', ['-xf', archivePath, '-C', outDir], {
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore
      }
      resolve(false);
    }, 15_000);

    child.on('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0);
    });
  });
}

async function extractWithBsdtar(
  archiveBuffer: Buffer,
  fileNameHint: string,
  destDir: string,
  subPrefix: string,
  depth: number
): Promise<boolean> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'taghs-arc-'));
  try {
    const ext = getSafeArchiveExt(fileNameHint);
    const archivePath = path.join(tmpDir, `archive${ext}`);
    const outDir = path.join(tmpDir, 'out');
    await fs.mkdir(outDir, { recursive: true });
    await fs.writeFile(archivePath, archiveBuffer);

    const ok = await runBsdtarExtract(archivePath, outDir);
    if (!ok) return false;

    const extractedFiles = await collectFilesRecursive(outDir);
    if (extractedFiles.length === 0) return false;

    for (const rel of extractedFiles) {
      const normalizedRel = rel.replace(/\\/g, '/');
      const combinedRel = subPrefix ? `${subPrefix}/${normalizedRel}` : normalizedRel;
      if (isIgnoredPath(combinedRel)) continue;

      const safeRel = sanitizeSafeRelativePath(combinedRel);
      if (!safeRel) continue;

      const data = await fs.readFile(path.join(outDir, rel));
      if (isArchiveFilename(safeRel) || detectArchiveMagic(data) !== null) {
        const parentDir = path.posix.dirname(safeRel);
        const nextPrefix = parentDir === '.' ? '' : parentDir;
        await extractArchiveBufferRecursively(data, destDir, safeRel, nextPrefix, depth + 1);
      } else {
        await writeSafeFile(destDir, safeRel, data);
      }
    }
    return true;
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function extractWithUnrar(
  archiveBuffer: Buffer,
  destDir: string,
  subPrefix: string,
  depth: number
): Promise<boolean> {
  try {
    const wasmBinary = await getUnrarWasmBinary();
    const data = new Uint8Array(archiveBuffer).buffer;
    const extractor = await createExtractorFromData({ wasmBinary, data });
    const extracted = extractor.extract();

    let extractedCount = 0;
    for (const file of extracted.files) {
      if (file.fileHeader.flags.directory || !file.extraction) continue;
      const entryName = file.fileHeader.name.replace(/\\/g, '/');
      const combinedRel = subPrefix ? `${subPrefix}/${entryName}` : entryName;
      if (isIgnoredPath(combinedRel)) continue;

      const safeRel = sanitizeSafeRelativePath(combinedRel);
      if (!safeRel) continue;

      const fileBuf = Buffer.from(file.extraction);
      if (isArchiveFilename(safeRel) || detectArchiveMagic(fileBuf) !== null) {
        const parentDir = path.posix.dirname(safeRel);
        const nextPrefix = parentDir === '.' ? '' : parentDir;
        const nestedOk = await extractArchiveBufferRecursively(
          fileBuf,
          destDir,
          safeRel,
          nextPrefix,
          depth + 1
        );
        if (nestedOk) extractedCount++;
      } else {
        await writeSafeFile(destDir, safeRel, fileBuf);
        extractedCount++;
      }
    }
    return extractedCount > 0;
  } catch {
    return false;
  }
}

export async function extractArchiveBufferRecursively(
  archiveBuffer: Buffer,
  destDir: string,
  fileNameHint = 'archive.zip',
  subPrefix = '',
  depth = 0
): Promise<boolean> {
  if (depth > 10 || archiveBuffer.length === 0) return false;

  const magic = detectArchiveMagic(archiveBuffer);
  const lowerHint = fileNameHint.toLowerCase();

  // RAR4 / RAR5 archives (including misnamed .rar files): use official unrar WASM first
  if (magic === 'rar' || (lowerHint.endsWith('.rar') && magic !== 'zip' && magic !== '7z')) {
    const ok = await extractWithUnrar(archiveBuffer, destDir, subPrefix, depth);
    if (ok) return true;
    return extractWithBsdtar(archiveBuffer, fileNameHint, destDir, subPrefix, depth);
  }

  const tryAdmZipFirst =
    (lowerHint.endsWith('.zip') && magic !== '7z') || magic === 'zip';

  if (tryAdmZipFirst) {
    let hadError = false;
    let extractedCount = 0;

    try {
      const zip = new AdmZip(archiveBuffer);
      const entries = zip.getEntries();
      for (const entry of entries) {
        if (entry.isDirectory) continue;
        const entryName = entry.entryName.replace(/\\/g, '/');
        const combinedRel = subPrefix ? `${subPrefix}/${entryName}` : entryName;

        if (isIgnoredPath(combinedRel)) continue;

        const safeRel = sanitizeSafeRelativePath(combinedRel);
        if (!safeRel) continue;

        let data: Buffer;
        try {
          data = entry.getData();
        } catch {
          hadError = true;
          continue;
        }

        if (isArchiveFilename(safeRel) || detectArchiveMagic(data) !== null) {
          const parentDir = path.posix.dirname(safeRel);
          const nextPrefix = parentDir === '.' ? '' : parentDir;
          const nestedOk = await extractArchiveBufferRecursively(
            data,
            destDir,
            safeRel,
            nextPrefix,
            depth + 1
          );
          if (nestedOk) extractedCount++;
        } else {
          await writeSafeFile(destDir, safeRel, data);
          extractedCount++;
        }
      }
    } catch {
      hadError = true;
    }

    if (!hadError && extractedCount > 0) {
      return true;
    }
  }

  // Fallback for .7z, .tar.gz, misnamed archives, or ZIP methods unsupported by AdmZip
  const tarOk = await extractWithBsdtar(archiveBuffer, fileNameHint, destDir, subPrefix, depth);
  if (tarOk) return true;

  if (magic === null) {
    return extractWithUnrar(archiveBuffer, destDir, subPrefix, depth);
  }
  return false;
}

async function collectFilesRecursive(dir: string, prefix = ''): Promise<string[]> {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const results: string[] = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const nested = await collectFilesRecursive(fullPath, rel);
      results.push(...nested);
    } else if (entry.isFile()) {
      results.push(rel);
    }
  }
  return results;
}

/**
 * Checks whether a folder name looks like the root of a declared Java package
 * inside any .java file underneath it.
 */
async function folderIsDeclaredPackageRoot(folderPath: string, folderName: string): Promise<boolean> {
  const files = await collectFilesRecursive(folderPath);
  const pkgRegex = new RegExp(`^\\s*package\\s+${escapeRegExp(folderName)}(?:\\.|\\s*;)`, 'm');

  for (const rel of files) {
    if (!rel.toLowerCase().endsWith('.java')) continue;
    const content = await fs.readFile(path.join(folderPath, rel), 'utf-8');
    if (pkgRegex.test(stripCommentsForScan(content))) {
      return true;
    }
  }
  return false;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Flattens redundant single-child wrapper folders inside rawDir
 * (e.g. raw/Assignment1/src/Main.java -> raw/Main.java) while preserving
 * legitimate Java package directories (e.g. raw/com/example/Main.java).
 */
export async function flattenRedundantFolders(rawDir: string): Promise<void> {
  for (let pass = 0; pass < 32; pass++) {
    const entries = await fs.readdir(rawDir, { withFileTypes: true });
    const visible = entries.filter((e) =>
      e.isDirectory() ? !ALWAYS_IGNORED_SEGMENTS.has(e.name.toLowerCase()) : !isIgnoredPath(e.name)
    );
    if (visible.length !== 1 || !visible[0].isDirectory()) {
      break;
    }

    const singleDirName = visible[0].name;
    const singleDirPath = path.join(rawDir, singleDirName);
    if (await folderIsDeclaredPackageRoot(singleDirPath, singleDirName)) {
      break;
    }

    const tempMoveDir = path.join(rawDir, `__flatten_tmp_${Date.now()}`);
    await fs.rename(singleDirPath, tempMoveDir);

    const children = await fs.readdir(tempMoveDir, { withFileTypes: true });
    for (const child of children) {
      const src = path.join(tempMoveDir, child.name);
      const dst = path.join(rawDir, child.name);
      await fs.rename(src, dst);
    }
    await fs.rm(tempMoveDir, { recursive: true, force: true });
  }
}

function stripCommentsForScan(source: string): string {
  return source.replace(/("(?:\\.|[^"\\])*")|\/\*[\s\S]*?\*\/|\/\/.*$/gm, (match, str) => {
    return str ? str : ' ';
  });
}

/**
 * Strips Canvas-appended duplicate suffixes (e.g. Tutorial3(1).java -> Tutorial3.java,
 * Tutorial3 (2).java -> Tutorial3.java, Main-2.java -> Main.java) as long as the
 * cleaned target does not collide with an existing distinct .java file.
 */
export async function normalizeCanvasJavaSuffixes(rawDir: string): Promise<void> {
  const files = await collectFilesRecursive(rawDir);
  for (const rel of files) {
    if (!rel.toLowerCase().endsWith('.java')) continue;

    const dirName = path.posix.dirname(rel);
    const base = path.posix.basename(rel);
    const cleanedBase = base.replace(/\s*(?:\(\d+\)|-\d+)(?=\.java$)/i, '').trim();
    if (!cleanedBase || cleanedBase === base) continue;
    const stem = cleanedBase.replace(/\.java$/i, '').trim();
    if (!stem) continue;

    const cleanRel = dirName === '.' ? cleanedBase : `${dirName}/${cleanedBase}`;
    const fullOldPath = path.join(rawDir, rel);
    const fullNewPath = path.join(rawDir, cleanRel);

    if (rel.toLowerCase() !== cleanRel.toLowerCase()) {
      try {
        await fs.access(fullNewPath);
        // Distinct target already exists; avoid overwriting student code
        continue;
      } catch {
        // Safe to rename
      }
      await fs.rename(fullOldPath, fullNewPath);
    } else if (rel !== cleanRel) {
      const tmpPath = path.join(
        path.dirname(fullOldPath),
        `__rename_tmp_${Date.now()}_${Math.random().toString(36).slice(2)}.java`
      );
      await fs.rename(fullOldPath, tmpPath);
      await fs.rename(tmpPath, fullNewPath);
    }
  }
}

export async function classifyStudentAssets(rawDir: string): Promise<{
  javaFiles: string[];
  csvFiles: string[];
  imageFiles: string[];
  pdfFiles: string[];
  documentFiles: string[];
}> {
  const allFiles = (await collectFilesRecursive(rawDir))
    .map((f) => f.replace(/\\/g, '/'))
    .filter((f) => !isIgnoredPath(f))
    .sort((a, b) => a.localeCompare(b));

  const javaFiles: string[] = [];
  const csvFiles: string[] = [];
  const imageFiles: string[] = [];
  const pdfFiles: string[] = [];
  const documentFiles: string[] = [];

  for (const rel of allFiles) {
    const ext = path.posix.extname(rel).toLowerCase();
    if (ext === '.java') {
      javaFiles.push(rel);
    } else if (ext === '.csv') {
      csvFiles.push(rel);
    } else if (IMAGE_EXTENSIONS.has(ext)) {
      imageFiles.push(rel);
    } else if (ext === '.pdf') {
      pdfFiles.push(rel);
    } else if (DOCUMENT_EXTENSIONS.has(ext)) {
      documentFiles.push(rel);
    }
  }

  return { javaFiles, csvFiles, imageFiles, pdfFiles, documentFiles };
}

/**
 * Strips a single top-level wrapper folder from archive entries if every
 * non-ignored entry shares the exact same first path segment (e.g. `submissions/...`)
 * AND that first segment does not itself look like a student folder containing files.
 */
function stripCommonWrapperPrefix(entryNames: string[]): string[] {
  if (entryNames.length === 0) return entryNames;
  const split = entryNames.map((n) => n.replace(/\\/g, '/').replace(/^\/+/, '').split('/').filter(Boolean));
  if (split.some((parts) => parts.length < 2)) return entryNames;

  const first = split[0][0];
  if (!split.every((parts) => parts[0] === first)) return entryNames;

  // If the first segment itself looks like a studentId folder and all files are inside one student,
  // don't strip unless the inner names match Canvas flattened naming.
  const allInnerMatchCanvas = split.every((parts) => {
    const leaf = parts[parts.length - 1];
    return (
      CANVAS_NO_NAME_REGEX.test(leaf) ||
      CANVAS_FILE_REGEX.test(leaf) ||
      CANVAS_UNDERSCORE_ID_REGEX.test(leaf) ||
      CANVAS_LEGACY_NUMERIC_REGEX.test(leaf) ||
      CANVAS_KEY_REGEX.test(leaf)
    );
  });

  if (allInnerMatchCanvas || !/^\d+/.test(first)) {
    return split.map((parts) => parts.slice(1).join('/'));
  }

  return entryNames;
}

export interface IngestEntry {
  relPath: string;
  buffer: Buffer;
  lastModifiedMs?: number;
}

function toValidSubmittedIso(ms?: number): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null;
  // Ignore DOS ZIP epoch placeholder (1980-01-01) and invalid pre-2000 dates
  if (ms < Date.UTC(2000, 0, 1)) return null;
  return new Date(ms).toISOString();
}

export async function ingestSubmissionEntries(
  assignmentId: string,
  entries: IngestEntry[]
): Promise<IngestResult> {
  const validEntries = entries.filter((e) => !isIgnoredPath(e.relPath));
  const strippedNames = stripCommonWrapperPrefix(validEntries.map((e) => e.relPath));

  const students: Record<string, StudentSubmission> = {};
  const unparsedFiles: string[] = [];
  const now = new Date().toISOString();

  for (let i = 0; i < validEntries.length; i++) {
    const entry = validEntries[i];
    const relName = strippedNames[i];
    const parsed = parseCanvasEntryPath(relName);

    if (!parsed) {
      unparsedFiles.push(entry.relPath);
      continue;
    }

    const { studentId, studentName, canvasUserId, isCanvasLate, actualName } = parsed;
    const entrySubmittedIso = toValidSubmittedIso(entry.lastModifiedMs);
    if (!students[studentId]) {
      students[studentId] = {
        studentId,
        studentName,
        ...(canvasUserId ? { canvasUserId } : {}),
        isCanvasLate,
        latePenaltyTier: isCanvasLate ? 'WEEK_1' : 'NONE',
        submittedAt: entrySubmittedIso,
        ...(entrySubmittedIso ? { submittedAtSource: 'file_mtime' as const } : {}),
        status: 'UNCOMPILED',
        javaFiles: [],
        csvFiles: [],
        imageFiles: [],
        detectedMainClasses: [],
        selectedMainClass: null,
        execution: null,
        resubmissionDeadline: null,
        score: null,
        comment: '',
        canvasSubmitted: false,
        updatedAt: now,
      };
    } else {
      if (!students[studentId].canvasUserId && canvasUserId) {
        students[studentId].canvasUserId = canvasUserId;
      }
      if (isCanvasLate) {
        students[studentId].isCanvasLate = true;
        if (students[studentId].latePenaltyTier === 'NONE') {
          students[studentId].latePenaltyTier = 'WEEK_1';
        }
      }
      if (
        entrySubmittedIso &&
        (!students[studentId].submittedAt ||
          Date.parse(entrySubmittedIso) > Date.parse(students[studentId].submittedAt!))
      ) {
        students[studentId].submittedAt = entrySubmittedIso;
        students[studentId].submittedAtSource = 'file_mtime';
      }
      if (students[studentId].studentName === '-' && studentName !== '-') {
        students[studentId].studentName = studentName;
      }
    }

    const rawDir = getStudentRawDir(assignmentId, studentId);
    await fs.mkdir(rawDir, { recursive: true });

    if (isArchiveFilename(actualName) || detectArchiveMagic(entry.buffer) !== null) {
      const ok = await extractArchiveBufferRecursively(entry.buffer, rawDir, actualName);
      if (!ok) {
        const note = `[System: Failed to extract archive "${path.posix.basename(actualName)}" — archive may be corrupt, encrypted, or unsupported]`;
        if (!students[studentId].comment.includes(note)) {
          students[studentId].comment = students[studentId].comment.trim()
            ? `${students[studentId].comment.trim()}\n${note}`
            : note;
        }
      }
    } else {
      await writeSafeFile(rawDir, actualName, entry.buffer);
    }
  }

  for (const student of Object.values(students)) {
    const rawDir = getStudentRawDir(assignmentId, student.studentId);
    await flattenRedundantFolders(rawDir);
    await normalizeCanvasJavaSuffixes(rawDir);
    const assets = await classifyStudentAssets(rawDir);
    student.javaFiles = assets.javaFiles;
    student.csvFiles = assets.csvFiles;
    student.imageFiles = assets.imageFiles;
    student.pdfFiles = assets.pdfFiles;
    student.documentFiles = assets.documentFiles;
  }

  return { students, unparsedFiles };
}

export async function ingestCanvasSubmissionZip(
  assignmentId: string,
  submissionZipBuffer: Buffer
): Promise<IngestResult> {
  const zip = new AdmZip(submissionZipBuffer);
  const rawEntries = zip.getEntries().filter((e) => !e.isDirectory);
  return ingestSubmissionEntries(
    assignmentId,
    rawEntries.map((e) => ({
      relPath: e.entryName,
      buffer: e.getData(),
      lastModifiedMs:
        e.header?.time instanceof Date && !Number.isNaN(e.header.time.getTime())
          ? e.header.time.getTime()
          : undefined,
    }))
  );
}

export async function ingestCanvasSubmissionFiles(
  assignmentId: string,
  entries: IngestEntry[]
): Promise<IngestResult> {
  return ingestSubmissionEntries(assignmentId, entries);
}

export async function ingestStudentResubmission(
  assignmentId: string,
  studentId: string,
  files: UploadedRawFile[]
): Promise<{
  javaFiles: string[];
  csvFiles: string[];
  imageFiles: string[];
  pdfFiles: string[];
  documentFiles: string[];
}> {
  const rawDir = getStudentRawDir(assignmentId, studentId);
  await fs.rm(rawDir, { recursive: true, force: true });
  await fs.mkdir(rawDir, { recursive: true });

  for (const file of files) {
    const original = file.originalname.replace(/\\/g, '/');
    // If the student re-uploaded a Canvas-named file directly, extract actualName if possible
    const parsed = parseCanvasEntryPath(original);
    const targetName = parsed ? parsed.actualName : path.posix.basename(original);

    if (isArchiveFilename(targetName) || detectArchiveMagic(file.buffer) !== null) {
      await extractArchiveBufferRecursively(file.buffer, rawDir, targetName);
    } else {
      await writeSafeFile(rawDir, targetName, file.buffer);
    }
  }

  await flattenRedundantFolders(rawDir);
  await normalizeCanvasJavaSuffixes(rawDir);
  return classifyStudentAssets(rawDir);
}
