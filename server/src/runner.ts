import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { evaluateOutput, resolveLatePenaltyTier } from './evaluator.js';
import { injectAuthoritativeCsv, prepareStudentSandbox } from './javaAnalyzer.js';
import { getStudentSandboxDir } from './store.js';
import type { AssignmentConfig, StudentSubmission } from './types.js';
import path from 'node:path';

const MAX_OUTPUT_BYTES = 2 * 1024 * 1024; // 2 MB cap per stream to prevent infinite print OOM

interface SpawnCaptureResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
}

function runProcessWithTimeout(
  command: string,
  args: string[],
  cwd: string,
  stdinData: string | null,
  timeoutMs: number
): Promise<SpawnCaptureResult> {
  return new Promise((resolve) => {
    const start = Date.now();
    const child = spawn(command, args, {
      cwd,
      windowsHide: true,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let outputTruncated = false;
    let timedOut = false;
    let settled = false;

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      let stderrText = Buffer.concat(stderrChunks).toString('utf-8');
      if (outputTruncated) {
        stderrText += '\n[System] Process terminated: output exceeded 2 MB safety limit.';
      }
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString('utf-8'),
        stderr: stderrText,
        exitCode,
        timedOut,
        durationMs: Date.now() - start,
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore kill race
      }
    }, Math.max(100, timeoutMs));

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes < MAX_OUTPUT_BYTES) {
        const remaining = MAX_OUTPUT_BYTES - stdoutBytes;
        stdoutChunks.push(chunk.subarray(0, remaining));
        stdoutBytes += chunk.length;
      } else if (!outputTruncated) {
        outputTruncated = true;
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore
        }
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes < MAX_OUTPUT_BYTES) {
        const remaining = MAX_OUTPUT_BYTES - stderrBytes;
        stderrChunks.push(chunk.subarray(0, remaining));
        stderrBytes += chunk.length;
      } else if (!outputTruncated) {
        outputTruncated = true;
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore
        }
      }
    });

    child.on('error', (err) => {
      stderrChunks.push(Buffer.from(`Process spawn error: ${err.message}`, 'utf-8'));
      finish(null);
    });

    child.on('close', (code) => {
      finish(code);
    });

    if (child.stdin) {
      child.stdin.on('error', () => {
        // Process may exit before reading stdin; ignore EPIPE
      });
      if (stdinData && stdinData.length > 0) {
        child.stdin.write(stdinData);
      }
      child.stdin.end();
    }
  });
}

export async function compileStudent(
  assignmentId: string,
  student: StudentSubmission
): Promise<string[]> {
  const prepared = await prepareStudentSandbox(assignmentId, student);
  const now = new Date().toISOString();

  if (prepared.javaFilePaths.length === 0) {
    student.status = 'COMPILE_ERROR';
    student.execution = {
      compileSuccess: false,
      compileStderr: 'No .java files found in student submission.',
      stdout: '',
      stderr: '',
      exitCode: null,
      timedOut: false,
      durationMs: 0,
      executedAt: now,
    };
    student.updatedAt = now;
    return prepared.csvLiterals;
  }

  const res = await runProcessWithTimeout(
    'javac',
    ['-encoding', 'UTF-8', '-d', prepared.outDir, ...prepared.javaFilePaths],
    prepared.sandboxDir,
    null,
    30000
  );

  if (res.exitCode !== 0 || res.timedOut) {
    student.status = 'COMPILE_ERROR';
    student.execution = {
      compileSuccess: false,
      compileStderr: res.stderr || res.stdout || 'javac exited with non-zero status.',
      stdout: '',
      stderr: '',
      exitCode: null,
      timedOut: res.timedOut,
      durationMs: res.durationMs,
      executedAt: now,
    };
    student.updatedAt = now;
    return prepared.csvLiterals;
  }

  if (student.detectedMainClasses.length === 0 || !student.selectedMainClass) {
    student.status = 'NO_MAIN';
    student.execution = {
      compileSuccess: true,
      compileStderr: res.stderr,
      stdout: '',
      stderr: '',
      exitCode: null,
      timedOut: false,
      durationMs: res.durationMs,
      executedAt: now,
    };
    student.updatedAt = now;
    return prepared.csvLiterals;
  }

  student.status = 'COMPILED';
  student.execution = {
    compileSuccess: true,
    compileStderr: res.stderr,
    stdout: '',
    stderr: '',
    exitCode: null,
    timedOut: false,
    durationMs: res.durationMs,
    executedAt: now,
  };
  student.updatedAt = now;
  return prepared.csvLiterals;
}

export async function executeStudent(
  assignmentId: string,
  student: StudentSubmission,
  assignment: AssignmentConfig,
  discoveredCsvLiterals: string[] = []
): Promise<void> {
  if (student.status !== 'COMPILED' || !student.selectedMainClass) {
    return;
  }

  const sandboxDir = getStudentSandboxDir(assignmentId, student.studentId);
  const outDir = path.join(sandboxDir, 'out');
  await fs.mkdir(outDir, { recursive: true });

  await injectAuthoritativeCsv(assignmentId, student, assignment, discoveredCsvLiterals);

  const cliArgs = student.customCliArgs ?? assignment.cliArgs;
  const stdinInput = student.customStdin ?? assignment.stdinInput;

  const res = await runProcessWithTimeout(
    'java',
    ['-Dfile.encoding=UTF-8', '-cp', outDir, student.selectedMainClass, ...cliArgs],
    sandboxDir,
    stdinInput,
    assignment.timeoutMs || 5000
  );

  student.execution = {
    compileSuccess: true,
    compileStderr: student.execution?.compileStderr ?? '',
    stdout: res.stdout,
    stderr: res.stderr,
    exitCode: res.exitCode,
    timedOut: res.timedOut,
    durationMs: res.durationMs,
    executedAt: new Date().toISOString(),
  };

  evaluateOutput(student, assignment);
}

export async function compileAndEvaluateStudent(
  assignmentId: string,
  student: StudentSubmission,
  assignment: AssignmentConfig
): Promise<void> {
  const wasReviewed = student.status === 'REVIEWED';
  const prevScore = student.score;
  student.latePenaltyTier = resolveLatePenaltyTier(student, assignment.dueDate);
  const csvLiterals = await compileStudent(assignmentId, student);
  if (student.status === 'COMPILED') {
    await executeStudent(assignmentId, student, assignment, csvLiterals);
  }
  if (wasReviewed) {
    student.status = 'REVIEWED';
    student.score = prevScore;
  }
}

/**
 * Compiles and executes multiple students with bounded concurrency so the host
 * CPU stays responsive even on large classes.
 */
export async function compileAndEvaluateAll(
  assignmentId: string,
  students: StudentSubmission[],
  assignment: AssignmentConfig,
  concurrency = 4
): Promise<void> {
  let index = 0;
  const workers = Array.from({ length: Math.min(concurrency, Math.max(1, students.length)) }, async () => {
    while (index < students.length) {
      const current = students[index++];
      await compileAndEvaluateStudent(assignmentId, current, assignment);
    }
  });
  await Promise.all(workers);
}
