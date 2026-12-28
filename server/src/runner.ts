import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { evaluateOutput, resolveLatePenaltyTier } from './evaluator.js';
import { injectAuthoritativeCsv, prepareStudentSandbox } from './javaAnalyzer.js';
import { getStudentSandboxDir } from './store.js';
import type { AssignmentConfig, StudentSubmission } from './types.js';
import path from 'node:path';

const MAX_OUTPUT_BYTES = 2 * 1024 * 1024; // 2 MB cap per stream to prevent infinite print OOM

export interface LiveStdinTurn {
  stdoutBefore: string;
  stdinLine: string;
}

export interface LiveStdinCapture {
  preFinalStdout: string;
  postFinalStdout: string;
  turns: LiveStdinTurn[];
}

export interface SeparatedStdout {
  rawStdout: string;
  cleanStdout: string;
  interactiveTranscript: string;
}

interface SpawnCaptureResult {
  stdout: string;
  preFinalStdout: string;
  postFinalStdout: string;
  turns: LiveStdinTurn[];
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
}

export function sanitizeStdinInput(raw: string): string {
  if (!raw) return '';
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const hadTrailingNewline = normalized.endsWith('\n');
  const sanitized = normalized
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n');
  return hadTrailingNewline ? sanitized : `${sanitized}\n`;
}

export function splitStdinLines(stdinInput: string): string[] {
  if (!stdinInput) return [];
  const normalized = stdinInput.replace(/\r\n/g, '\n');
  const trimmedOneTrailing = normalized.endsWith('\n')
    ? normalized.slice(0, -1)
    : normalized;
  return trimmedOneTrailing.split('\n');
}

function formatInputDisplay(line: string): string {
  return line.trim() === '' ? '<Enter>' : line;
}

/**
 * Separates repeated interactive input prompts (including Java's buffered
 * `System.out.print()` prompts) from the final program output and constructs
 * a readable line-by-line terminal transcript paired with `stdinInput`.
 */
export function separatePromptsFromOutput(
  rawStdout: string,
  stdinInput: string,
  liveCapture?: LiveStdinCapture
): SeparatedStdout {
  if (!stdinInput || stdinInput.length === 0) {
    return {
      rawStdout,
      cleanStdout: rawStdout,
      interactiveTranscript: '',
    };
  }

  const normalizedRaw = rawStdout.replace(/\r\n/g, '\n');
  const stdinLines = splitStdinLines(stdinInput);

  // Strategy 1: Repeated consecutive prompt prefix at the start of stdout
  // Handles Java System.out.print(...) buffering where all prompts flush at once.
  const maxPrefixLen = Math.min(80, Math.floor(normalizedRaw.length / 2));
  for (let len = 3; len <= maxPrefixLen; len++) {
    const unit = normalizedRaw.slice(0, len);
    if (!/\p{L}/u.test(unit)) {
      continue;
    }
    if (unit.endsWith('\n') && !/[:?>=\])]$/.test(unit.trimEnd())) {
      continue;
    }

    let count = 1;
    while (normalizedRaw.startsWith(unit, count * len)) {
      count++;
    }
    if (count < 2) {
      continue;
    }

    const remainder = normalizedRaw.slice(count * len);
    const cleanStdout = remainder.trim();
    const promptDisplay = unit.replace(/\n+$/, '');
    const transcriptLines: string[] = [];

    for (let i = 0; i < count; i++) {
      if (i < stdinLines.length) {
        const sep = promptDisplay.endsWith(' ') ? '' : ' ';
        transcriptLines.push(`${promptDisplay}${sep}${formatInputDisplay(stdinLines[i])}`);
      } else {
        transcriptLines.push(promptDisplay);
      }
    }

    if (cleanStdout) {
      transcriptLines.push(cleanStdout);
    }

    return {
      rawStdout,
      cleanStdout,
      interactiveTranscript: transcriptLines.join('\n'),
    };
  }

  // Strategy 2: Live flushed prompts captured before the final stdin line
  if (liveCapture && liveCapture.preFinalStdout.length > 0) {
    const transcriptLines: string[] = [];
    for (const turn of liveCapture.turns) {
      const before = turn.stdoutBefore.replace(/\r\n/g, '\n').replace(/\n+$/, '');
      const inputStr = formatInputDisplay(turn.stdinLine);
      if (before) {
        const sep = before.endsWith(' ') ? '' : ' ';
        transcriptLines.push(`${before}${sep}${inputStr}`);
      } else {
        transcriptLines.push(inputStr);
      }
    }
    const postClean = liveCapture.postFinalStdout.replace(/\r\n/g, '\n').trim();
    if (postClean) {
      transcriptLines.push(postClean);
    }
    return {
      rawStdout,
      cleanStdout: postClean || rawStdout,
      interactiveTranscript: transcriptLines.join('\n'),
    };
  }

  // Strategy 3: Fallback when no repeated prompts or pre-stdin flushed output were detected
  const fallbackClean = liveCapture?.postFinalStdout?.trim()
    ? liveCapture.postFinalStdout.trim()
    : rawStdout;
  const fallbackParts: string[] = [];
  if (stdinLines.length > 0) {
    fallbackParts.push(`[stdin] ${stdinLines.map(formatInputDisplay).join(' | ')}`);
  }
  const normalizedTrimmed = normalizedRaw.trim();
  if (normalizedTrimmed) {
    fallbackParts.push(normalizedTrimmed);
  }
  return {
    rawStdout,
    cleanStdout: fallbackClean,
    interactiveTranscript: fallbackParts.join('\n'),
  };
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
    const preFinalStdoutChunks: Buffer[] = [];
    const postFinalStdoutChunks: Buffer[] = [];
    let currentTurnChunks: Buffer[] = [];
    const turns: LiveStdinTurn[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let outputTruncated = false;
    let timedOut = false;
    let settled = false;
    let feedTimer: ReturnType<typeof setTimeout> | null = null;
    let stdinClosed = false;

    const sanitizedStdin =
      stdinData && stdinData.length > 0 ? sanitizeStdinInput(stdinData) : '';
    const stdinLines = sanitizedStdin.length > 0 ? splitStdinLines(sanitizedStdin) : [];
    let allStdinSent = stdinLines.length === 0;
    let nextLineIdx = 0;

    const effectiveTimeoutMs = Math.max(100, timeoutMs);
    const totalFeedBudgetMs = Math.max(200, Math.floor(effectiveTimeoutMs * 0.45));
    const idleFallbackMs =
      stdinLines.length > 0
        ? Math.min(100, Math.max(15, Math.floor(totalFeedBudgetMs / stdinLines.length)))
        : 0;
    const afterStdoutMs = Math.min(50, idleFallbackMs);

    const clearFeedTimer = () => {
      if (feedTimer !== null) {
        clearTimeout(feedTimer);
        feedTimer = null;
      }
    };

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearFeedTimer();
      let stderrText = Buffer.concat(stderrChunks).toString('utf-8');
      if (outputTruncated) {
        stderrText += '\n[System] Process terminated: output exceeded 2 MB safety limit.';
      }
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString('utf-8'),
        preFinalStdout: Buffer.concat(preFinalStdoutChunks).toString('utf-8'),
        postFinalStdout: Buffer.concat(postFinalStdoutChunks).toString('utf-8'),
        turns,
        stderr: stderrText,
        exitCode,
        timedOut,
        durationMs: Date.now() - start,
      });
    };

    const sendNextStdinLine = () => {
      clearFeedTimer();
      if (settled || stdinClosed || !child.stdin || allStdinSent) return;

      const line = stdinLines[nextLineIdx++];
      const turnStdout = Buffer.concat(currentTurnChunks).toString('utf-8');
      currentTurnChunks = [];
      turns.push({ stdoutBefore: turnStdout, stdinLine: line });

      try {
        child.stdin.write(`${line}\n`);
      } catch {
        // Process may have closed stdin early
        allStdinSent = true;
        return;
      }

      if (nextLineIdx >= stdinLines.length) {
        allStdinSent = true;
        try {
          child.stdin.end();
        } catch {
          // Ignore close race
        }
        return;
      }

      feedTimer = setTimeout(sendNextStdinLine, idleFallbackMs);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      clearFeedTimer();
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore kill race
      }
    }, effectiveTimeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes < MAX_OUTPUT_BYTES) {
        const remaining = MAX_OUTPUT_BYTES - stdoutBytes;
        const slice = chunk.subarray(0, remaining);
        stdoutChunks.push(slice);
        stdoutBytes += chunk.length;

        if (!allStdinSent) {
          preFinalStdoutChunks.push(slice);
          currentTurnChunks.push(slice);
          clearFeedTimer();
          feedTimer = setTimeout(sendNextStdinLine, afterStdoutMs);
        } else {
          postFinalStdoutChunks.push(slice);
        }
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
        stdinClosed = true;
        clearFeedTimer();
      });
      if (stdinLines.length === 0) {
        child.stdin.end();
      } else {
        feedTimer = setTimeout(sendNextStdinLine, idleFallbackMs);
      }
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
      rawStdout: '',
      cleanStdout: '',
      interactiveTranscript: '',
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
      rawStdout: '',
      cleanStdout: '',
      interactiveTranscript: '',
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
      rawStdout: '',
      cleanStdout: '',
      interactiveTranscript: '',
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
    rawStdout: '',
    cleanStdout: '',
    interactiveTranscript: '',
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
  const stdinInput = sanitizeStdinInput(student.customStdin ?? assignment.stdinInput ?? '');

  const res = await runProcessWithTimeout(
    'java',
    ['-Dfile.encoding=UTF-8', '-cp', outDir, student.selectedMainClass, ...cliArgs],
    sandboxDir,
    stdinInput,
    assignment.timeoutMs || 5000
  );

  const separated = separatePromptsFromOutput(res.stdout, stdinInput, {
    preFinalStdout: res.preFinalStdout,
    postFinalStdout: res.postFinalStdout,
    turns: res.turns,
  });

  student.execution = {
    compileSuccess: true,
    compileStderr: student.execution?.compileStderr ?? '',
    stdout: res.stdout,
    rawStdout: separated.rawStdout,
    cleanStdout: separated.cleanStdout,
    interactiveTranscript: separated.interactiveTranscript,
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
