import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

const EXCLUDED_DIRS = new Set(['.git', 'node_modules', 'dist', '.next', '.cache', 'build', 'out', 'coverage']);

function runGit(cwd: string, args: string[], timeoutMs = 15_000): Promise<{ stdout: string; code: number | null }> {
  return new Promise((resolve) => {
    const child = spawn('git', args, {
      cwd,
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout: Buffer.concat(chunks).toString('utf-8'), code });
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore
      }
      finish(null);
    }, timeoutMs);
    child.stdout?.on('data', (c: Buffer) => chunks.push(c));
    child.on('error', () => finish(null));
    child.on('close', (code) => finish(code));
  });
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export async function listCandidateSubfolders(
  repoPath: string,
  maxDepth = 3
): Promise<string[]> {
  const results = new Set<string>(['.']);

  async function walk(relDir: string, depth: number) {
    if (depth >= maxDepth) return;
    const absDir = relDir === '.' ? repoPath : path.join(repoPath, relDir);
    let entries: Array<{ name: string; isDirectory(): boolean }> = [];
    try {
      entries = await fs.readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const lower = entry.name.toLowerCase();
      if (EXCLUDED_DIRS.has(lower) || entry.name.startsWith('.')) continue;
      const childRel = relDir === '.' ? entry.name : `${relDir}/${entry.name}`;
      results.add(childRel);
      await walk(childRel, depth + 1);
    }
  }

  await walk('.', 0);
  return Array.from(results).sort((a, b) => {
    if (a === '.') return -1;
    if (b === '.') return 1;
    return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
  });
}

function buildFuzzyTokens(labKeyword: string): string[] {
  const raw = labKeyword.trim().toLowerCase();
  if (!raw) return [];
  const compact = raw.replace(/[^a-z0-9]/g, '');
  const tokens = new Set<string>([raw, compact]);

  const numMatch = raw.match(/(lab|week|wk|hw|assignment|ex|exercise|tutorial|tut)[\s_-]*0*(\d+)/i);
  if (numMatch) {
    const num = numMatch[2];
    const padded = num.padStart(2, '0');
    for (const prefix of ['lab', 'week', 'wk', 'hw', 'ex', 'tutorial', 'tut']) {
      tokens.add(`${prefix}${num}`);
      tokens.add(`${prefix}${padded}`);
    }
  } else {
    const justNum = raw.match(/^0*(\d+)$/);
    if (justNum) {
      const num = justNum[1];
      const padded = num.padStart(2, '0');
      for (const prefix of ['lab', 'week', 'wk', 'hw']) {
        tokens.add(`${prefix}${num}`);
        tokens.add(`${prefix}${padded}`);
      }
    }
  }
  return Array.from(tokens).filter(Boolean);
}

function scoreFolderKeywordMatch(relPath: string, labKeyword: string): number {
  if (relPath === '.') return 0;
  const tokens = buildFuzzyTokens(labKeyword);
  if (tokens.length === 0) return 0;
  const leaf = path.posix.basename(relPath).toLowerCase();
  const leafCompact = leaf.replace(/[^a-z0-9]/g, '');
  const fullCompact = relPath.toLowerCase().replace(/[^a-z0-9]/g, '');
  const rawCompact = labKeyword.trim().toLowerCase().replace(/[^a-z0-9]/g, '');

  if (rawCompact && leafCompact === rawCompact) return 100;
  if (tokens.includes(leafCompact)) return 90;
  if (rawCompact && leafCompact.includes(rawCompact)) return 75;
  for (const token of tokens) {
    if (token.length >= 3 && leafCompact.includes(token)) return 60;
  }
  if (rawCompact && fullCompact.includes(rawCompact)) return 40;
  return 0;
}

export async function detectLabSubfolder(
  repoPath: string,
  options: {
    labKeyword: string;
    urlHint?: string | null;
    labStartDate: string;
    lateDeadline: string;
  }
): Promise<{ selectedSubfolder: string; candidateSubfolders: string[] }> {
  const candidates = await listCandidateSubfolders(repoPath, 3);

  // 1. URL subfolder hint
  if (options.urlHint) {
    const normalizedHint = options.urlHint.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const exactMatch = candidates.find(
      (c) => c.toLowerCase() === normalizedHint.toLowerCase()
    );
    if (exactMatch) {
      return { selectedSubfolder: exactMatch, candidateSubfolders: candidates };
    }
    const hintAbs = path.join(repoPath, normalizedHint);
    if (await exists(hintAbs)) {
      const merged = [...candidates, normalizedHint];
      return { selectedSubfolder: normalizedHint, candidateSubfolders: merged };
    }
  }

  // 2. Fuzzy match against labKeyword
  if (options.labKeyword.trim()) {
    let bestFolder: string | null = null;
    let bestScore = 0;
    for (const rel of candidates) {
      const score = scoreFolderKeywordMatch(rel, options.labKeyword);
      if (score <= 0) continue;
      const abs = rel === '.' ? repoPath : path.join(repoPath, rel);
      const hasPkgOrHtml =
        (await exists(path.join(abs, 'package.json'))) ||
        (await exists(path.join(abs, 'index.html')));
      const total = score + (hasPkgOrHtml ? 15 : 0);
      if (total > bestScore) {
        bestScore = total;
        bestFolder = rel;
      }
    }
    if (bestFolder) {
      return { selectedSubfolder: bestFolder, candidateSubfolders: candidates };
    }
  }

  // 3. Most recently committed dir with package.json or index.html inside [labStartDate, lateDeadline]
  const startMs = Date.parse(options.labStartDate);
  const endMs = Date.parse(options.lateDeadline);
  let mostRecentInWindow: { rel: string; ts: number } | null = null;
  let firstProjectDir: string | null = null;

  for (const rel of candidates) {
    const abs = rel === '.' ? repoPath : path.join(repoPath, rel);
    const hasPkgOrHtml =
      (await exists(path.join(abs, 'package.json'))) ||
      (await exists(path.join(abs, 'index.html')));
    if (!hasPkgOrHtml) continue;
    if (firstProjectDir === null && rel !== '.') firstProjectDir = rel;

    const gitArgs =
      rel === '.'
        ? ['log', '-1', '--format=%cI']
        : ['log', '-1', '--format=%cI', '--', rel];
    const { stdout, code } = await runGit(repoPath, gitArgs);
    if (code !== 0 || !stdout.trim()) continue;
    const ts = Date.parse(stdout.trim());
    if (!Number.isFinite(ts)) continue;
    if (
      (!Number.isFinite(startMs) || ts >= startMs) &&
      (!Number.isFinite(endMs) || ts <= endMs)
    ) {
      if (!mostRecentInWindow || ts > mostRecentInWindow.ts) {
        mostRecentInWindow = { rel, ts };
      }
    }
  }

  if (mostRecentInWindow) {
    return { selectedSubfolder: mostRecentInWindow.rel, candidateSubfolders: candidates };
  }

  if (firstProjectDir) {
    return { selectedSubfolder: firstProjectDir, candidateSubfolders: candidates };
  }

  return { selectedSubfolder: '.', candidateSubfolders: candidates };
}
