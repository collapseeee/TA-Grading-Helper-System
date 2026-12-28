import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { WebGitCommit, WebGitMetrics } from '../types.js';

function runGit(
  cwd: string,
  args: string[],
  timeoutMs = 15_000
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve) => {
    const child = spawn('git', args, {
      cwd,
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        stdout: Buffer.concat(outChunks).toString('utf-8'),
        stderr: Buffer.concat(errChunks).toString('utf-8'),
        code,
      });
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore
      }
      finish(null);
    }, timeoutMs);
    child.stdout?.on('data', (c: Buffer) => outChunks.push(c));
    child.stderr?.on('data', (c: Buffer) => errChunks.push(c));
    child.on('error', () => finish(null));
    child.on('close', (code) => finish(code));
  });
}

function normalizeSubfolder(subfolder: string | null | undefined): string {
  if (!subfolder) return '.';
  const cleaned = subfolder.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  return cleaned || '.';
}

const COMMIT_MARKER = '___TAGHS_COMMIT___';

export async function findReadmeInRepo(
  repoPath: string,
  selectedSubfolder: string | null
): Promise<{ readmePath: string | null; content: string; hasImages: boolean }> {
  const folder = normalizeSubfolder(selectedSubfolder);
  const dirsToCheck = folder === '.' ? ['.'] : [folder, '.'];

  for (const relDir of dirsToCheck) {
    const absDir = relDir === '.' ? repoPath : path.join(repoPath, relDir);
    let entries: string[] = [];
    try {
      entries = await fs.readdir(absDir);
    } catch {
      continue;
    }
    const readmeEntry = entries.find((e) => e.toLowerCase() === 'readme.md');
    if (!readmeEntry) continue;
    const relPath = relDir === '.' ? readmeEntry : `${relDir}/${readmeEntry}`;
    try {
      const content = await fs.readFile(path.join(absDir, readmeEntry), 'utf-8');
      const hasImages =
        /!\[[^\]]*\]\([^)]+\)/.test(content) || /<img\s+[^>]*src\s*=/i.test(content);
      return { readmePath: relPath, content, hasImages };
    } catch {
      continue;
    }
  }

  return { readmePath: null, content: '', hasImages: false };
}

export async function inspectStudentGitAndReadme(
  repoPath: string,
  selectedSubfolder: string | null,
  options: {
    labStartDate: string;
    dueDate: string;
    lateDeadline: string;
    minCommits: number;
  }
): Promise<{
  gitMetrics: WebGitMetrics;
  readmePath: string | null;
  readmeHasImages: boolean;
}> {
  const folder = normalizeSubfolder(selectedSubfolder);
  const folderPrefix = folder === '.' ? '' : `${folder}/`;
  const dueMs = Date.parse(options.dueDate);
  const startMs = Date.parse(options.labStartDate);
  const lateMs = Date.parse(options.lateDeadline);

  // Fetch recent history and filter strictly by [labStartDate, lateDeadline] in JS so
  // rebased/cherry-picked or out-of-order commit timestamps are never hidden by git's --since walk cutoff.
  const { stdout, code } = await runGit(repoPath, [
    'log',
    '-n',
    '500',
    '--date=iso-strict',
    `--pretty=format:${COMMIT_MARKER}%n%H|%cI|%an|%s`,
    '--name-only',
  ]);

  const allCommits: WebGitCommit[] = [];
  const commitsInWindow: WebGitCommit[] = [];
  let commitCountOnTime = 0;
  let commitCountLate = 0;

  if (code === 0 && stdout.trim()) {
    const blocks = stdout.split(COMMIT_MARKER).map((b) => b.trim()).filter(Boolean);
    for (const block of blocks) {
      const lines = block.split(/\r?\n/);
      const header = lines[0];
      if (!header) continue;
      const parts = header.split('|');
      if (parts.length < 4) continue;
      const hash = parts[0].trim();
      const dateStr = parts[1].trim();
      const author = parts[2].trim();
      const message = parts.slice(3).join('|').trim();
      const files = lines
        .slice(1)
        .map((f) => f.trim().replace(/\\/g, '/'))
        .filter(Boolean);

      const commitMs = Date.parse(dateStr);
      const isLate =
        Number.isFinite(dueMs) && Number.isFinite(commitMs) ? commitMs > dueMs : false;
      const touchesSelectedFolder =
        folder === '.'
          ? true
          : files.some((f) => f === folder || f.startsWith(folderPrefix));

      const commitEntry: WebGitCommit = {
        hash: hash.slice(0, 7),
        date: Number.isFinite(commitMs) ? new Date(commitMs).toISOString() : dateStr,
        author,
        message,
        isLate,
        touchesSelectedFolder,
      };
      allCommits.push(commitEntry);

      if (Number.isFinite(startMs) && Number.isFinite(commitMs) && commitMs < startMs) {
        continue;
      }
      if (Number.isFinite(lateMs) && Number.isFinite(commitMs) && commitMs > lateMs) {
        continue;
      }

      if (isLate) {
        commitCountLate++;
      } else {
        commitCountOnTime++;
      }

      commitsInWindow.push(commitEntry);
    }
  }

  const totalCommits = commitCountOnTime + commitCountLate;
  const readme = await findReadmeInRepo(repoPath, folder);

  return {
    gitMetrics: {
      commitCountOnTime,
      commitCountLate,
      commitsInWindow,
      allCommits,
      meetsMinCommits: totalCommits >= Math.max(0, options.minCommits),
    },
    readmePath: readme.readmePath,
    readmeHasImages: readme.hasImages,
  };
}
