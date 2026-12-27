import fs from 'node:fs/promises';
import path from 'node:path';
import {
  getReferenceCsvPath,
  getStudentRawDir,
  getStudentSandboxDir,
} from './store.js';
import type { AssignmentConfig, StudentSubmission } from './types.js';

const PACKAGE_REGEX = /\bpackage\s+([\w.]+)\s*;/;
const MAIN_METHOD_REGEX =
  /\b(?:public\s+static|static\s+public)\s+void\s+main\s*\(\s*(?:final\s+)?String(?:\s*\[\s*\]\s*\w+|\s+\w+\s*\[\s*\]|\s*\.\.\.\s*\w+)/;
const PUBLIC_TYPE_REGEX =
  /\bpublic\s+(?:(?:final|abstract|sealed|non-sealed|static)\s+)*(?:class|interface|enum|record)\s+([A-Za-z_$][\w$]*)\b/;
const CSV_LITERAL_REGEX = /"((?:\\.|[^"\\])*?\.csv)"/gi;

function scoreJavaSourcePath(relPath: string): number {
  const norm = relPath.replace(/\\/g, '/').toLowerCase();
  let score = 0;
  if (norm.split('/').includes('src')) score += 10;
  if (!/(^|\/)(backup|old|copy|temp|tmp)\b/.test(norm)) score += 5;
  return score;
}

function isVsCodeBoilerplateApp(fqcn: string, strippedSource: string): boolean {
  if (fqcn !== 'App') return false;
  if (!/"Hello,\s*World!"/.test(strippedSource)) return false;
  return !/\b(Scanner|File|Files|BufferedReader|FileReader|args\[)/.test(strippedSource);
}

function unescapeCsvLiteral(rawLiteral: string): string {
  return rawLiteral.replace(/\\\\/g, '/').replace(/\\(["'])/g, '$1');
}

/**
 * Strips /* ... * / block comments and // line comments while preserving
 * string and character literals so commented-out packages/main/csv strings are ignored.
 */
export function stripJavaComments(source: string): string {
  return source.replace(
    /("(?:\\.|[^"\\])*")|('(?:\\.|[^'\\])*')|\/\*[\s\S]*?\*\/|\/\/.*$/gm,
    (_match, strLiteral: string | undefined, charLiteral: string | undefined) => {
      if (strLiteral) return strLiteral;
      if (charLiteral) return charLiteral;
      return ' ';
    }
  );
}

function maskLiteralsKeepLength(strippedSource: string): string {
  return strippedSource.replace(
    /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g,
    (match) => ' '.repeat(match.length)
  );
}

export function extractPublicTypeName(strippedSource: string): string | null {
  const masked = maskLiteralsKeepLength(strippedSource);
  const match = masked.match(PUBLIC_TYPE_REGEX);
  return match?.[1] ?? null;
}

/**
 * Finds the enclosing `class`/`enum`/`record` name for the `main(String[])`
 * method inside comment-stripped Java source, falling back to `fallbackClassName`
 * if no enclosing declaration can be determined.
 */
export function extractMainClassName(
  strippedSource: string,
  fallbackClassName: string
): string {
  const masked = maskLiteralsKeepLength(strippedSource);
  const mainMatch = MAIN_METHOD_REGEX.exec(masked);
  if (!mainMatch) return fallbackClassName;

  const limit = mainMatch.index;
  const classTokenRegex = /\b(?:class|enum|record)\s+([A-Za-z_$][\w$]*)\b/g;
  const stack: Array<{ name: string; depth: number }> = [];
  let pendingClassName: string | null = null;
  let braceDepth = 0;

  let i = 0;
  while (i < limit) {
    classTokenRegex.lastIndex = i;
    const ch = masked[i];
    if (ch === '{') {
      braceDepth++;
      if (pendingClassName) {
        stack.push({ name: pendingClassName, depth: braceDepth });
        pendingClassName = null;
      }
      i++;
      continue;
    }
    if (ch === '}') {
      while (stack.length > 0 && stack[stack.length - 1].depth === braceDepth) {
        stack.pop();
      }
      braceDepth = Math.max(0, braceDepth - 1);
      i++;
      continue;
    }
    if (ch === ';') {
      pendingClassName = null;
      i++;
      continue;
    }
    const nextMatch = classTokenRegex.exec(masked);
    if (nextMatch && nextMatch.index === i && nextMatch.index < limit) {
      // Skip `Foo.class` literal references
      const prevChar = i > 0 ? masked[i - 1] : '';
      if (prevChar !== '.') {
        pendingClassName = nextMatch[1];
      }
      i = nextMatch.index + nextMatch[0].length;
      continue;
    }
    i++;
  }

  return stack.length > 0 ? stack[stack.length - 1].name : fallbackClassName;
}

export interface PreparedSandbox {
  sandboxDir: string;
  srcDir: string;
  outDir: string;
  javaFilePaths: string[];
  detectedMainClasses: string[];
  csvLiterals: string[];
}

export async function prepareStudentSandbox(
  assignmentId: string,
  student: StudentSubmission
): Promise<PreparedSandbox> {
  const rawDir = getStudentRawDir(assignmentId, student.studentId);
  const sandboxDir = getStudentSandboxDir(assignmentId, student.studentId);
  const srcDir = path.join(sandboxDir, 'src');
  const outDir = path.join(sandboxDir, 'out');

  await fs.rm(srcDir, { recursive: true, force: true });
  await fs.rm(outDir, { recursive: true, force: true });
  await fs.mkdir(srcDir, { recursive: true });
  await fs.mkdir(outDir, { recursive: true });

  const writtenTargets = new Map<string, number>();
  const detectedBoilerplate = new Map<string, boolean>();
  const csvLiteralSet = new Set<string>();

  for (const relJavaPath of student.javaFiles) {
    const rawFilePath = path.join(rawDir, relJavaPath);
    let content: string;
    try {
      content = await fs.readFile(rawFilePath, 'utf-8');
    } catch {
      continue;
    }

    const stripped = stripJavaComments(content);
    const pkgMatch = stripped.match(PACKAGE_REGEX);
    const pkgName = pkgMatch?.[1] ?? '';

    const originalFileName = path.posix.basename(relJavaPath.replace(/\\/g, '/'));
    const fallbackClassName = originalFileName.replace(/\.java$/i, '');
    const publicTypeName = extractPublicTypeName(stripped);
    const sandboxFileName = publicTypeName ? `${publicTypeName}.java` : originalFileName;

    const targetDir = pkgName ? path.join(srcDir, ...pkgName.split('.')) : srcDir;
    await fs.mkdir(targetDir, { recursive: true });

    const targetFilePath = path.join(targetDir, sandboxFileName);
    const candidateScore = scoreJavaSourcePath(relJavaPath);
    const prevScore = writtenTargets.get(targetFilePath);
    if (prevScore === undefined || candidateScore > prevScore) {
      await fs.writeFile(targetFilePath, content, 'utf-8');
      writtenTargets.set(targetFilePath, candidateScore);
    }

    if (MAIN_METHOD_REGEX.test(stripped)) {
      const mainClassName = extractMainClassName(stripped, fallbackClassName);
      const fqcn = pkgName ? `${pkgName}.${mainClassName}` : mainClassName;
      const isBoilerplate = isVsCodeBoilerplateApp(fqcn, stripped);
      const prevFlag = detectedBoilerplate.get(fqcn);
      if (prevFlag === undefined) {
        detectedBoilerplate.set(fqcn, isBoilerplate);
      } else {
        detectedBoilerplate.set(fqcn, prevFlag && isBoilerplate);
      }
    }

    let csvMatch: RegExpExecArray | null;
    CSV_LITERAL_REGEX.lastIndex = 0;
    while ((csvMatch = CSV_LITERAL_REGEX.exec(stripped)) !== null) {
      if (csvMatch[1]) {
        csvLiteralSet.add(unescapeCsvLiteral(csvMatch[1]));
      }
    }
  }

  const javaFilePaths = Array.from(writtenTargets.keys());
  const detectedMainClasses = Array.from(detectedBoilerplate.entries())
    .sort(([a, aBoilerplate], [b, bBoilerplate]) => {
      if (aBoilerplate !== bBoilerplate) return aBoilerplate ? 1 : -1;
      return a.localeCompare(b);
    })
    .map(([fqcn]) => fqcn);
  student.detectedMainClasses = detectedMainClasses;
  if (
    !student.selectedMainClass ||
    !detectedMainClasses.includes(student.selectedMainClass)
  ) {
    student.selectedMainClass = detectedMainClasses[0] ?? null;
  }

  return {
    sandboxDir,
    srcDir,
    outDir,
    javaFilePaths,
    detectedMainClasses,
    csvLiterals: Array.from(csvLiteralSet),
  };
}

function isSafeRelativeSubpath(candidate: string): string | null {
  const normalized = candidate.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized || normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    return null;
  }
  const parts = normalized.split('/').filter((p) => p !== '' && p !== '.');
  if (parts.length === 0 || parts.some((p) => p === '..')) {
    return null;
  }
  return parts.join('/');
}

async function copyRefCsvTarget(
  referenceCsvPath: string,
  sandboxDir: string,
  candidatePath: string
): Promise<void> {
  const basename = path.posix.basename(candidatePath.replace(/\\/g, '/'));
  if (basename && basename !== '.' && basename !== '..') {
    await fs.copyFile(referenceCsvPath, path.join(sandboxDir, basename));
  }

  const safeRel = isSafeRelativeSubpath(candidatePath);
  if (safeRel && safeRel.includes('/')) {
    const target = path.resolve(sandboxDir, safeRel);
    const resolvedSandbox = path.resolve(sandboxDir);
    if (target.startsWith(resolvedSandbox + path.sep)) {
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.copyFile(referenceCsvPath, target);
    }
  }
}

/**
 * Overwrites/injects the authoritative reference CSV into the student's sandbox
 * under assignment.authoritativeCsvName, all student-submitted CSV filenames,
 * and all hardcoded *.csv string literals discovered in their Java sources.
 */
export async function injectAuthoritativeCsv(
  assignmentId: string,
  student: StudentSubmission,
  assignment: AssignmentConfig,
  discoveredCsvLiterals: string[] = []
): Promise<void> {
  if (!assignment.hasReferenceCsv) return;

  const refPath = getReferenceCsvPath(assignmentId);
  try {
    await fs.access(refPath);
  } catch {
    return;
  }

  const sandboxDir = getStudentSandboxDir(assignmentId, student.studentId);
  await fs.mkdir(sandboxDir, { recursive: true });

  const targets = new Set<string>();
  if (assignment.authoritativeCsvName.trim()) {
    targets.add(assignment.authoritativeCsvName.trim());
  }

  for (const csvFile of student.csvFiles) {
    targets.add(csvFile);
  }

  for (const literal of discoveredCsvLiterals) {
    targets.add(literal);
  }

  // Also scan raw java files if discoveredCsvLiterals wasn't passed
  if (discoveredCsvLiterals.length === 0 && student.javaFiles.length > 0) {
    const rawDir = getStudentRawDir(assignmentId, student.studentId);
    for (const relJava of student.javaFiles) {
      try {
        const content = await fs.readFile(path.join(rawDir, relJava), 'utf-8');
        const stripped = stripJavaComments(content);
        let match: RegExpExecArray | null;
        CSV_LITERAL_REGEX.lastIndex = 0;
        while ((match = CSV_LITERAL_REGEX.exec(stripped)) !== null) {
          if (match[1]) targets.add(unescapeCsvLiteral(match[1]));
        }
      } catch {
        // Ignore unreadable file
      }
    }
  }

  for (const target of targets) {
    await copyRefCsvTarget(refPath, sandboxDir, target);
  }
}
