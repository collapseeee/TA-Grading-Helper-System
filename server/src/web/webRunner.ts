import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import http, { type Server as HttpServer } from 'node:http';
import net from 'node:net';
import path from 'node:path';
import treeKill from 'tree-kill';
import type {
  ActivePreviewInfo,
  AssignmentConfig,
  StudentSubmission,
  WebScriptResult,
} from '../types.js';
import { ensureNodeModulesInstalled } from './storageManager.js';

const MAX_SCRIPT_OUTPUT_BYTES = 1024 * 1024;
const MAX_PREVIEW_LOG_BYTES = 64 * 1024;
const PREVIEW_PORT_MIN = 4100;
const PREVIEW_PORT_MAX = 4199;
const RESERVED_PORTS = new Set([3001, 5173]);

export class PreviewStartError extends Error {
  readonly statusCode: number;
  readonly logs: string;
  readonly exitCode: number | null;

  constructor(
    message: string,
    options?: { statusCode?: number; logs?: string; exitCode?: number | null }
  ) {
    super(message);
    this.name = 'PreviewStartError';
    this.statusCode = options?.statusCode ?? 422;
    this.logs = options?.logs ?? '';
    this.exitCode = options?.exitCode ?? null;
  }
}

export interface LogEvent {
  type: 'stdout' | 'stderr' | 'step-start' | 'step-end' | 'done' | 'info';
  stepId?: string;
  label?: string;
  data: string;
  timestamp: string;
}

type LogListener = (event: LogEvent) => void;
const logListeners = new Map<string, Set<LogListener>>();

function logChannelKey(assignmentId: string, studentId: string): string {
  return `${assignmentId}::${studentId}`;
}

export function subscribeStudentLogs(
  assignmentId: string,
  studentId: string,
  listener: LogListener
): () => void {
  const key = logChannelKey(assignmentId, studentId);
  let set = logListeners.get(key);
  if (!set) {
    set = new Set();
    logListeners.set(key, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0) {
      logListeners.delete(key);
    }
  };
}

export function emitStudentLog(
  assignmentId: string,
  studentId: string,
  event: Omit<LogEvent, 'timestamp'>
): void {
  const set = logListeners.get(logChannelKey(assignmentId, studentId));
  if (!set || set.size === 0) return;
  const full: LogEvent = { ...event, timestamp: new Date().toISOString() };
  for (const listener of set) {
    listener(full);
  }
}

export function killProcessTree(pid: number | undefined | null): Promise<void> {
  if (!pid) return Promise.resolve();
  return new Promise((resolve) => {
    treeKill(pid, 'SIGKILL', () => resolve());
  });
}

function runCommandWithTimeout(
  command: string,
  cwd: string,
  timeoutMs: number,
  onStdout?: (text: string) => void,
  onStderr?: (text: string) => void
): Promise<{
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
}> {
  return new Promise((resolve) => {
    const start = Date.now();
    const child = spawn(command, {
      cwd,
      shell: true,
      windowsHide: true,
      env: { ...process.env, CI: 'true', FORCE_COLOR: '0' },
    });

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let timedOut = false;
    let settled = false;

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        stdout: Buffer.concat(outChunks).toString('utf-8'),
        stderr: Buffer.concat(errChunks).toString('utf-8'),
        exitCode,
        timedOut,
        durationMs: Date.now() - start,
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      void killProcessTree(child.pid).finally(() => finish(null));
    }, Math.max(1000, timeoutMs));

    child.stdout?.on('data', (chunk: Buffer) => {
      if (outBytes < MAX_SCRIPT_OUTPUT_BYTES) {
        const slice = chunk.subarray(0, MAX_SCRIPT_OUTPUT_BYTES - outBytes);
        outChunks.push(slice);
        outBytes += slice.length;
      }
      onStdout?.(chunk.toString('utf-8'));
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (errBytes < MAX_SCRIPT_OUTPUT_BYTES) {
        const slice = chunk.subarray(0, MAX_SCRIPT_OUTPUT_BYTES - errBytes);
        errChunks.push(slice);
        errBytes += slice.length;
      }
      onStderr?.(chunk.toString('utf-8'));
    });

    child.on('error', (err) => {
      errChunks.push(Buffer.from(err.message, 'utf-8'));
      finish(null);
    });
    child.on('close', (code) => finish(code));
  });
}

export async function runStudentScripts(
  assignmentId: string,
  student: StudentSubmission,
  assignment: AssignmentConfig,
  repoPath: string
): Promise<WebScriptResult[]> {
  const webConfig = assignment.webConfig;
  const webEval = student.webEval;
  if (!webConfig || !webEval) {
    return [];
  }

  const folder = webEval.selectedSubfolder || '.';
  const cwd = folder === '.' ? repoPath : path.join(repoPath, folder);

  emitStudentLog(assignmentId, student.studentId, {
    type: 'info',
    data: `Preparing dependencies in ${folder}...`,
  });

  const installRes = await ensureNodeModulesInstalled(cwd, (chunk) => {
    emitStudentLog(assignmentId, student.studentId, { type: 'stdout', data: chunk });
  });
  webEval.nodeModulesInstalled = installRes.installed;

  if (!installRes.skippedNoPackageJson && !installRes.installed) {
    const failedStep: WebScriptResult = {
      stepId: 'npm-install',
      label: 'Install Dependencies',
      command: 'npm ci / npm install',
      exitCode: 1,
      timedOut: false,
      durationMs: 0,
      stdout: '',
      stderr: installRes.error || 'Failed to install dependencies.',
    };
    webEval.scriptResults = [failedStep];
    emitStudentLog(assignmentId, student.studentId, {
      type: 'stderr',
      data: failedStep.stderr,
    });
    emitStudentLog(assignmentId, student.studentId, { type: 'done', data: 'failed' });
    return webEval.scriptResults;
  }

  const results: WebScriptResult[] = [];
  for (const step of webConfig.pipelineCommands) {
    emitStudentLog(assignmentId, student.studentId, {
      type: 'step-start',
      stepId: step.id,
      label: step.label,
      data: `$ ${step.command}\n`,
    });

    const res = await runCommandWithTimeout(
      step.command,
      cwd,
      step.timeoutMs || 30_000,
      (text) => emitStudentLog(assignmentId, student.studentId, { type: 'stdout', stepId: step.id, data: text }),
      (text) => emitStudentLog(assignmentId, student.studentId, { type: 'stderr', stepId: step.id, data: text })
    );

    const record: WebScriptResult = {
      stepId: step.id,
      label: step.label,
      command: step.command,
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      durationMs: res.durationMs,
      stdout: res.stdout,
      stderr: res.stderr,
    };
    results.push(record);

    emitStudentLog(assignmentId, student.studentId, {
      type: 'step-end',
      stepId: step.id,
      label: step.label,
      data: res.timedOut
        ? `Timed out after ${step.timeoutMs}ms`
        : `Exited with code ${res.exitCode} (${res.durationMs}ms)`,
    });
  }

  webEval.scriptResults = results;
  emitStudentLog(assignmentId, student.studentId, { type: 'done', data: 'complete' });
  return results;
}

// ============================================================
// Strict Single-Active-Server Preview Manager
// ============================================================

let activePreview: {
  info: ActivePreviewInfo;
  child: ChildProcess | null;
  staticServer: HttpServer | null;
} | null = null;

export function getActivePreviewStatus(): ActivePreviewInfo | null {
  return activePreview?.info ?? null;
}

export async function stopActivePreview(): Promise<void> {
  if (!activePreview) return;
  const current = activePreview;
  activePreview = null;

  if (current.child?.pid) {
    await killProcessTree(current.child.pid);
  }
  if (current.staticServer) {
    await new Promise<void>((resolve) => {
      current.staticServer!.close(() => resolve());
    });
  }
}

function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const tester = net.createServer();
    tester.once('error', () => resolve(false));
    tester.once('listening', () => {
      tester.close(() => resolve(true));
    });
    tester.listen(port, '127.0.0.1');
  });
}

async function findFreePreviewPort(): Promise<number> {
  for (let port = PREVIEW_PORT_MIN; port <= PREVIEW_PORT_MAX; port++) {
    if (await isPortFree(port)) return port;
  }
  throw new Error(`No free preview port available in range ${PREVIEW_PORT_MIN}-${PREVIEW_PORT_MAX}.`);
}

function extractDetectedPorts(text: string): number[] {
  const found: number[] = [];
  const urlRegex = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{2,5})/gi;
  for (const m of text.matchAll(urlRegex)) {
    const p = Number(m[1]);
    if (Number.isInteger(p) && p >= 1 && p <= 65535 && !RESERVED_PORTS.has(p)) {
      found.push(p);
    }
  }
  const portRegex = /\bport\s*[:=]?\s*(\d{2,5})\b/gi;
  for (const m of text.matchAll(portRegex)) {
    const p = Number(m[1]);
    if (Number.isInteger(p) && p >= 1024 && p <= 65535 && !RESERVED_PORTS.has(p)) {
      found.push(p);
    }
  }
  return found;
}

function probeHttpOnce(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get(url, (res) => {
      res.resume();
      resolve(true);
    });
    req.setTimeout(800, () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
  });
}

async function waitForAnyHttpReady(
  getCandidates: () => Array<{ url: string; port: number }>,
  isExited: () => boolean,
  timeoutMs = 15_000
): Promise<{ url: string; port: number } | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isExited()) {
      // Allow a brief flush so final stdout/stderr lines are captured
      await new Promise((r) => setTimeout(r, 100));
      return null;
    }
    const candidates = getCandidates();
    for (const candidate of candidates) {
      if (isExited()) {
        await new Promise((r) => setTimeout(r, 100));
        return null;
      }
      if (await probeHttpOnce(candidate.url)) {
        return candidate;
      }
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return null;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

function startStaticFallbackServer(rootDir: string, port: number): Promise<HttpServer> {
  return new Promise((resolve, reject) => {
    const resolvedRoot = path.resolve(rootDir);
    const server = http.createServer(async (req, res) => {
      try {
        const reqPath = decodeURIComponent((req.url || '/').split('?')[0]);
        let target = path.resolve(resolvedRoot, reqPath.replace(/^\/+/, ''));
        if (target !== resolvedRoot && !target.startsWith(resolvedRoot + path.sep)) {
          res.writeHead(403);
          res.end('Forbidden');
          return;
        }
        try {
          const stat = await fs.stat(target);
          if (stat.isDirectory()) {
            target = path.join(target, 'index.html');
          }
        } catch {
          const rootIndex = path.join(resolvedRoot, 'index.html');
          const publicIndex = path.join(resolvedRoot, 'public', 'index.html');
          try {
            await fs.access(rootIndex);
            target = rootIndex;
          } catch {
            try {
              await fs.access(publicIndex);
              target = publicIndex;
            } catch {
              target = rootIndex;
            }
          }
        }
        try {
          await fs.access(target);
        } catch {
          const publicFallback = path.join(resolvedRoot, 'public', reqPath.replace(/^\/+/, ''));
          if (
            publicFallback.startsWith(path.join(resolvedRoot, 'public') + path.sep)
          ) {
            try {
              const pubStat = await fs.stat(publicFallback);
              target = pubStat.isDirectory()
                ? path.join(publicFallback, 'index.html')
                : publicFallback;
            } catch {
              // Keep original target so 404 is returned below
            }
          }
        }
        const data = await fs.readFile(target);
        const ext = path.extname(target).toLowerCase();
        res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
        res.end(data);
      } catch {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
      }
    });
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

function buildPreviewCommand(baseCommand: string, pkgScripts: Record<string, string>, port: number): string {
  const trimmed = baseCommand.trim();
  const scriptMatch = trimmed.match(/^npm\s+(?:run\s+)?([a-zA-Z0-9:_-]+)$/);
  const scriptName = scriptMatch?.[1] === 'start' ? 'start' : scriptMatch?.[1];
  const scriptBody = scriptName ? (pkgScripts[scriptName] ?? '') : '';

  if (/\b(vite|astro|next|nuxt|http-server)\b/i.test(scriptBody) && !trimmed.includes('--port')) {
    if (/\bhttp-server\b/i.test(scriptBody)) {
      return `${trimmed} -- -p ${port} -a 127.0.0.1`;
    }
    return `${trimmed} -- --port ${port} --host 127.0.0.1`;
  }
  return trimmed;
}

export async function startStudentPreview(params: {
  assignmentId: string;
  studentId: string;
  folderPath: string;
  previewCommand: string;
}): Promise<ActivePreviewInfo> {
  // Always terminate any previously active preview server first
  await stopActivePreview();

  const port = await findFreePreviewPort();
  const url = `http://127.0.0.1:${port}`;
  const pkgPath = path.join(params.folderPath, 'package.json');

  let pkgScripts: Record<string, string> = {};
  let hasPkg = false;
  try {
    const rawPkg = JSON.parse(await fs.readFile(pkgPath, 'utf-8')) as {
      scripts?: Record<string, string>;
    };
    pkgScripts = rawPkg.scripts ?? {};
    hasPkg = true;
  } catch {
    hasPkg = false;
  }

  const wantsNpmScript = /^npm\s+/i.test(params.previewCommand.trim());
  const requestedScript = params.previewCommand.trim().match(/^npm\s+(?:run\s+)?([a-zA-Z0-9:_-]+)$/)?.[1];
  const canRunNpmPreview =
    hasPkg &&
    params.previewCommand.trim().length > 0 &&
    (!wantsNpmScript || (requestedScript !== undefined && requestedScript in pkgScripts));

  if (!canRunNpmPreview) {
    const staticServer = await startStaticFallbackServer(params.folderPath, port);
    const info: ActivePreviewInfo = {
      assignmentId: params.assignmentId,
      studentId: params.studentId,
      port,
      pid: null,
      url,
      startedAt: new Date().toISOString(),
      mode: 'static',
    };
    activePreview = { info, child: null, staticServer };
    return info;
  }

  const installRes = await ensureNodeModulesInstalled(params.folderPath);
  if (!installRes.skippedNoPackageJson && !installRes.installed) {
    throw new PreviewStartError(
      'Failed to install dependencies before starting preview.',
      { statusCode: 422, logs: installRes.error || '' }
    );
  }

  const cmd = buildPreviewCommand(params.previewCommand, pkgScripts, port);
  const child = spawn(cmd, {
    cwd: params.folderPath,
    shell: true,
    windowsHide: true,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      BROWSER: 'none',
    },
  });

  const info: ActivePreviewInfo = {
    assignmentId: params.assignmentId,
    studentId: params.studentId,
    port,
    pid: child.pid ?? null,
    url,
    startedAt: new Date().toISOString(),
    mode: 'process',
  };
  activePreview = { info, child, staticServer: null };

  const outChunks: Buffer[] = [];
  let capturedBytes = 0;
  const detectedPorts = new Set<number>();

  const captureChunk = (chunk: Buffer) => {
    const text = chunk.toString('utf-8');
    for (const p of extractDetectedPorts(text)) {
      detectedPorts.add(p);
    }
    if (capturedBytes < MAX_PREVIEW_LOG_BYTES) {
      const slice = chunk.subarray(0, MAX_PREVIEW_LOG_BYTES - capturedBytes);
      outChunks.push(slice);
      capturedBytes += slice.length;
    }
  };

  child.stdout?.on('data', captureChunk);
  child.stderr?.on('data', captureChunk);

  let exited = false;
  let exitCode: number | null = null;
  let spawnError: string | null = null;

  child.on('error', (err) => {
    spawnError = err.message;
    exited = true;
    if (activePreview?.child === child) {
      activePreview = null;
    }
  });

  child.on('exit', (code) => {
    exited = true;
    exitCode = code;
    if (activePreview?.child === child) {
      activePreview = null;
    }
  });

  const getCandidates = (): Array<{ url: string; port: number }> => {
    const list: Array<{ url: string; port: number }> = [
      { url: `http://127.0.0.1:${port}`, port },
      { url: `http://localhost:${port}`, port },
    ];
    for (const dp of detectedPorts) {
      if (dp !== port) {
        list.push({ url: `http://127.0.0.1:${dp}`, port: dp });
        list.push({ url: `http://localhost:${dp}`, port: dp });
      }
    }
    return list;
  };

  const matched = await waitForAnyHttpReady(getCandidates, () => exited, 15_000);
  const combinedOutput = (
    Buffer.concat(outChunks).toString('utf-8') +
    (spawnError ? `\n${spawnError}` : '')
  ).trim();

  if (matched) {
    info.url = matched.url;
    info.port = matched.port;
    return info;
  }

  if (exited) {
    const message =
      exitCode === 0
        ? "Preview command exited with code 0 without starting a web server (this may be a CLI script — use 'Run Scripts' to view its output)."
        : `Preview command crashed with exit code ${exitCode ?? 'unknown'}.`;
    throw new PreviewStartError(message, {
      statusCode: 422,
      logs: combinedOutput,
      exitCode,
    });
  }

  if (activePreview?.child === child) {
    await stopActivePreview();
  }
  throw new PreviewStartError(
    `Preview server failed to respond on ${url} within 15s.`,
    {
      statusCode: 422,
      logs: combinedOutput,
      exitCode: null,
    }
  );
}

let shutdownHooksRegistered = false;
export function registerPreviewShutdownHooks(): void {
  if (shutdownHooksRegistered) return;
  shutdownHooksRegistered = true;
  const cleanup = () => {
    void stopActivePreview().finally(() => process.exit(0));
  };
  process.once('SIGINT', cleanup);
  process.once('SIGTERM', cleanup);
}
