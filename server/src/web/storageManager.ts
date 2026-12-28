import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getCourseReposRoot, getCoursesRoot, getWorkspaceRoot } from '../store.js';
import type { StorageUsageStats } from '../types.js';

async function getDirectorySizeBytes(dirPath: string): Promise<number> {
  let total = 0;
  let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }> = [];
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return 0;
  }

  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      total += await getDirectorySizeBytes(full);
    } else if (entry.isFile()) {
      try {
        const stat = await fs.stat(full);
        total += stat.size;
      } catch {
        // Ignore vanished file
      }
    }
  }
  return total;
}

async function scanReposSizes(dirPath: string): Promise<{ sourceBytes: number; nodeModulesBytes: number }> {
  let sourceBytes = 0;
  let nodeModulesBytes = 0;
  let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }> = [];
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return { sourceBytes: 0, nodeModulesBytes: 0 };
  }

  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') {
        nodeModulesBytes += await getDirectorySizeBytes(full);
      } else {
        const sub = await scanReposSizes(full);
        sourceBytes += sub.sourceBytes;
        nodeModulesBytes += sub.nodeModulesBytes;
      }
    } else if (entry.isFile()) {
      try {
        const stat = await fs.stat(full);
        sourceBytes += stat.size;
      } catch {
        // Ignore
      }
    }
  }

  return { sourceBytes, nodeModulesBytes };
}

export async function getWorkspaceStorageUsage(): Promise<StorageUsageStats> {
  const workspaceRoot = getWorkspaceRoot();
  const coursesRoot = getCoursesRoot();

  const repoStats = await scanReposSizes(coursesRoot);
  const totalBytes = await getDirectorySizeBytes(workspaceRoot);
  const reposTotal = repoStats.sourceBytes + repoStats.nodeModulesBytes;
  const otherWorkspaceBytes = Math.max(0, totalBytes - reposTotal);

  return {
    totalBytes,
    reposSourceBytes: repoStats.sourceBytes,
    nodeModulesBytes: repoStats.nodeModulesBytes,
    otherWorkspaceBytes,
  };
}

function runNpmCommand(
  cwd: string,
  args: string[],
  timeoutMs = 120_000,
  onLog?: (chunk: string) => void
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const child = spawn(npmBin, args, {
      cwd,
      shell: process.platform === 'win32',
      windowsHide: true,
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let settled = false;

    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode: code,
        stdout: Buffer.concat(outChunks).toString('utf-8'),
        stderr: Buffer.concat(errChunks).toString('utf-8'),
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

    child.stdout?.on('data', (chunk: Buffer) => {
      outChunks.push(chunk);
      onLog?.(chunk.toString('utf-8'));
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      errChunks.push(chunk);
      onLog?.(chunk.toString('utf-8'));
    });
    child.on('error', (err) => {
      errChunks.push(Buffer.from(err.message, 'utf-8'));
      finish(null);
    });
    child.on('close', (code) => finish(code));
  });
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export async function ensureNodeModulesInstalled(
  folderPath: string,
  onLog?: (chunk: string) => void
): Promise<{ installed: boolean; skippedNoPackageJson: boolean; error?: string }> {
  const pkgPath = path.join(folderPath, 'package.json');
  if (!(await fileExists(pkgPath))) {
    return { installed: false, skippedNoPackageJson: true };
  }

  const nmPath = path.join(folderPath, 'node_modules');
  if (await fileExists(nmPath)) {
    return { installed: true, skippedNoPackageJson: false };
  }

  const hasLockfile = await fileExists(path.join(folderPath, 'package-lock.json'));
  const args = hasLockfile
    ? ['ci', '--prefer-offline', '--no-audit', '--no-fund']
    : ['install', '--prefer-offline', '--no-audit', '--no-fund'];

  onLog?.(`[TA-GHS] Running npm ${args.join(' ')}...\n`);
  let res = await runNpmCommand(folderPath, args, 120_000, onLog);

  // Fallback to npm install if lockfile is out of sync
  if (res.exitCode !== 0 && hasLockfile) {
    onLog?.('[TA-GHS] npm ci failed; falling back to npm install...\n');
    res = await runNpmCommand(
      folderPath,
      ['install', '--prefer-offline', '--no-audit', '--no-fund'],
      120_000,
      onLog
    );
  }

  if (res.exitCode === 0) {
    return { installed: true, skippedNoPackageJson: false };
  }
  return {
    installed: false,
    skippedNoPackageJson: false,
    error: res.stderr.trim() || res.stdout.trim() || `npm exited with code ${res.exitCode}`,
  };
}

export async function cleanupStudentNodeModules(
  repoPath: string,
  selectedSubfolder?: string | null
): Promise<number> {
  const targets = new Set<string>([path.join(repoPath, 'node_modules')]);
  if (selectedSubfolder && selectedSubfolder !== '.') {
    targets.add(path.join(repoPath, selectedSubfolder, 'node_modules'));
  }

  let freed = 0;
  for (const target of targets) {
    if (!(await fileExists(target))) continue;
    freed += await getDirectorySizeBytes(target);
    await fs.rm(target, { recursive: true, force: true });
  }
  return freed;
}

async function purgeNodeModulesInTree(dirPath: string): Promise<{ freedBytes: number; count: number }> {
  let freedBytes = 0;
  let count = 0;
  let entries: Array<{ name: string; isDirectory(): boolean }> = [];
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return { freedBytes: 0, count: 0 };
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name === '.git') continue;
    const full = path.join(dirPath, entry.name);
    if (entry.name === 'node_modules') {
      freedBytes += await getDirectorySizeBytes(full);
      await fs.rm(full, { recursive: true, force: true });
      count++;
    } else {
      const sub = await purgeNodeModulesInTree(full);
      freedBytes += sub.freedBytes;
      count += sub.count;
    }
  }
  return { freedBytes, count };
}

export async function purgeAllNodeModules(
  courseId?: string
): Promise<{ freedBytes: number; purgedCount: number }> {
  const root = courseId ? getCourseReposRoot(courseId) : getCoursesRoot();
  const res = await purgeNodeModulesInTree(root);
  return { freedBytes: res.freedBytes, purgedCount: res.count };
}
