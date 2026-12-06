import type { AssignmentConfig, StudentSubmission } from './types.js';

export function normalizeOutput(text: string, trimWs: boolean): string {
  let out = text.replace(/\r\n/g, '\n');
  if (trimWs) {
    out = out
      .split('\n')
      .map((line) => line.replace(/[ \t]+$/g, ''))
      .join('\n')
      .replace(/\n+$/g, '');
  }
  return out;
}

export function evaluateOutput(
  student: StudentSubmission,
  assignment: AssignmentConfig
): void {
  const exec = student.execution;
  if (!exec || !exec.compileSuccess) {
    return;
  }

  const actualNormalized = normalizeOutput(exec.stdout, assignment.normalizeWhitespace);
  const expectedNormalized = normalizeOutput(
    assignment.expectedOutput,
    assignment.normalizeWhitespace
  );

  if (!exec.timedOut && exec.exitCode === 0 && actualNormalized === expectedNormalized) {
    student.status = 'CORRECT';
    student.score = assignment.maxScore;
  } else {
    student.status = 'PENDING';
    student.score = null;
  }
  student.updatedAt = new Date().toISOString();
}
