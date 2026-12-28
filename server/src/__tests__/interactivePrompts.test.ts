import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  compileAndEvaluateStudent,
  sanitizeStdinInput,
  separatePromptsFromOutput,
  splitStdinLines,
} from '../runner.js';
import type { AssignmentConfig, StudentSubmission } from '../types.js';

let tmpWorkspaceDir = '';
const PREV_WORKSPACE = process.env.TAGHS_WORKSPACE_DIR;

function makeStudent(overrides: Partial<StudentSubmission>): StudentSubmission {
  return {
    studentId: '692115001',
    studentName: 'Test Student',
    isCanvasLate: false,
    latePenaltyTier: 'NONE',
    status: 'UNCOMPILED',
    javaFiles: ['Main.java'],
    csvFiles: [],
    imageFiles: [],
    detectedMainClasses: [],
    selectedMainClass: null,
    execution: null,
    resubmissionDeadline: null,
    score: null,
    comment: '',
    canvasSubmitted: false,
    updatedAt: '2026-12-27T00:00:00.000Z',
    ...overrides,
  };
}

function makeAssignment(overrides: Partial<AssignmentConfig> = {}): AssignmentConfig {
  return {
    id: 'interactive-lab',
    name: 'Interactive Scanner Lab',
    assignmentType: 'coding',
    dueDate: '2026-12-30T16:59:00.000Z',
    maxScore: 10,
    expectedOutput: '$> Sorted array is: [25, 12, 4, 4, 2, 0, -3, -7, -10]',
    authoritativeCsvName: '',
    hasReferenceCsv: false,
    cliArgs: [],
    stdinInput: '4\n-3\n12\n0\n2\n-10\n4\n-7\n25\n\n',
    timeoutMs: 5000,
    normalizeWhitespace: true,
    stripInteractivePrompts: true,
    createdAt: '2026-12-27T00:00:00.000Z',
    updatedAt: '2026-12-27T00:00:00.000Z',
    ...overrides,
  };
}

describe('Interactive stdin prompt separation & real JDK execution', () => {
  beforeAll(async () => {
    tmpWorkspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'taghs-interactive-test-'));
    process.env.TAGHS_WORKSPACE_DIR = tmpWorkspaceDir;
  });

  afterAll(async () => {
    if (PREV_WORKSPACE === undefined) {
      delete process.env.TAGHS_WORKSPACE_DIR;
    } else {
      process.env.TAGHS_WORKSPACE_DIR = PREV_WORKSPACE;
    }
    if (tmpWorkspaceDir) {
      await fs.rm(tmpWorkspaceDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('sanitizes trailing spaces/tabs per line while preserving intentional blank Enter lines', () => {
    expect(sanitizeStdinInput('')).toBe('');
    expect(sanitizeStdinInput('4\n-3\n25\n ')).toBe('4\n-3\n25\n\n');
    expect(sanitizeStdinInput('4\n-3\n25\n\n')).toBe('4\n-3\n25\n\n');
    expect(sanitizeStdinInput('4 \n-3\t\n25')).toBe('4\n-3\n25\n');
    expect(sanitizeStdinInput('4 \r\n-3\t\r\n25\r\n ')).toBe('4\n-3\n25\n\n');
  });

  it('splits stdinInput lines while preserving intentional trailing blank line for <Enter>', () => {
    expect(splitStdinLines('')).toEqual([]);
    expect(splitStdinLines('4\n-3\n\n')).toEqual(['4', '-3', '']);
    expect(splitStdinLines('4\n-3\n')).toEqual(['4', '-3']);
    expect(splitStdinLines('4\r\n-3\r\n\r\n')).toEqual(['4', '-3', '']);
    expect(splitStdinLines('4\n-3')).toEqual(['4', '-3']);
  });

  it('separates buffered repeated System.out.print prompts and pairs them with stdin lines', () => {
    const prompt = '$> Enter the numbers: ';
    const stdin = '4\n-3\n12\n0\n2\n-10\n4\n-7\n25\n\n';
    const finalLine = '$> Sorted array is: [25, 12, 4, 4, 2, 0, -3, -7, -10]';
    const raw = `${prompt.repeat(10)}${finalLine}`;

    const result = separatePromptsFromOutput(raw, stdin);
    expect(result.rawStdout).toBe(raw);
    expect(result.cleanStdout).toBe(finalLine);
    expect(result.interactiveTranscript).toBe(
      [
        '$> Enter the numbers: 4',
        '$> Enter the numbers: -3',
        '$> Enter the numbers: 12',
        '$> Enter the numbers: 0',
        '$> Enter the numbers: 2',
        '$> Enter the numbers: -10',
        '$> Enter the numbers: 4',
        '$> Enter the numbers: -7',
        '$> Enter the numbers: 25',
        '$> Enter the numbers: <Enter>',
        finalLine,
      ].join('\n')
    );
  });

  it('handles repeated println prompts ending with punctuation without stripping normal repeated output lines', () => {
    const printlnPromptResult = separatePromptsFromOutput(
      'Enter value:\nEnter value:\nSum = 7\n',
      '3\n4\n'
    );
    expect(printlnPromptResult.cleanStdout).toBe('Sum = 7');
    expect(printlnPromptResult.interactiveTranscript).toBe(
      'Enter value: 3\nEnter value: 4\nSum = 7'
    );

    const repeatedOutputResult = separatePromptsFromOutput('OK\nOK\nDone\n', '1\n');
    expect(repeatedOutputResult.cleanStdout).toBe('OK\nOK\nDone\n');

    const bannerResult = separatePromptsFromOutput('======\nHello\n', '1\n');
    expect(bannerResult.cleanStdout).toBe('======\nHello\n');
  });

  it('uses live captured pre-stdin turns when prompts are distinct and flushed interactively', () => {
    const result = separatePromptsFromOutput(
      'First name: Last name: Hello Ada Lovelace\n',
      'Ada\nLovelace\n',
      {
        preFinalStdout: 'First name: Last name: ',
        postFinalStdout: 'Hello Ada Lovelace\n',
        turns: [
          { stdoutBefore: 'First name: ', stdinLine: 'Ada' },
          { stdoutBefore: 'Last name: ', stdinLine: 'Lovelace' },
        ],
      }
    );
    expect(result.cleanStdout).toBe('Hello Ada Lovelace');
    expect(result.interactiveTranscript).toBe(
      'First name: Ada\nLast name: Lovelace\nHello Ada Lovelace'
    );
  });

  it('returns rawStdout unchanged and empty transcript when stdinInput is empty', () => {
    const result = separatePromptsFromOutput('OK\nOK\nRESULT', '');
    expect(result.rawStdout).toBe('OK\nOK\nRESULT');
    expect(result.cleanStdout).toBe('OK\nOK\nRESULT');
    expect(result.interactiveTranscript).toBe('');
  });

  it('compiles & runs real Java Scanner loop with System.out.print prompts and grades CORRECT via cleanStdout', async () => {
    const javaSource = `
import java.util.*;

public class Main {
  public static void main(String[] args) {
    Scanner sc = new Scanner(System.in);
    List<Integer> nums = new ArrayList<>();
    while (true) {
      System.out.print("$> Enter the numbers: ");
      if (!sc.hasNextLine()) break;
      String line = sc.nextLine().trim();
      if (line.isEmpty()) break;
      nums.add(Integer.parseInt(line));
    }
    nums.sort(Collections.reverseOrder());
    System.out.println("$> Sorted array is: " + nums);
  }
}
`;
    const asg = makeAssignment();
    const rawDir = path.join(tmpWorkspaceDir, 'assignments', asg.id, 'students', '692115001', 'raw');
    await fs.mkdir(rawDir, { recursive: true });
    await fs.writeFile(path.join(rawDir, 'Main.java'), javaSource, 'utf-8');

    const student = makeStudent({ studentId: '692115001' });
    await compileAndEvaluateStudent(asg.id, student, asg);

    expect(student.execution?.compileSuccess).toBe(true);
    expect(student.execution?.timedOut).toBe(false);
    expect(student.execution?.exitCode).toBe(0);
    expect(student.status).toBe('CORRECT');
    expect(student.score).toBe(10);
    expect(student.execution?.cleanStdout).toBe(
      '$> Sorted array is: [25, 12, 4, 4, 2, 0, -3, -7, -10]'
    );
    expect(student.execution?.rawStdout).toContain('$> Enter the numbers: $> Enter the numbers: ');
    expect(student.execution?.interactiveTranscript).toContain('$> Enter the numbers: 4\n');
    expect(student.execution?.interactiveTranscript).toContain('$> Enter the numbers: <Enter>\n');
    expect(student.execution?.interactiveTranscript).toContain(
      '$> Sorted array is: [25, 12, 4, 4, 2, 0, -3, -7, -10]'
    );

    // Disabling stripInteractivePrompts falls back to rawStdout -> PENDING mismatch
    const rawModeAsg = makeAssignment({ stripInteractivePrompts: false });
    const rawModeStudent = makeStudent({ studentId: '692115001' });
    await compileAndEvaluateStudent(rawModeAsg.id, rawModeStudent, rawModeAsg);
    expect(rawModeStudent.status).toBe('PENDING');
    expect(rawModeStudent.score).toBeNull();
  }, 30_000);

  it('keeps non-interactive assignments (empty stdinInput) behaving identically', async () => {
    const javaSource = `
public class Main {
  public static void main(String[] args) {
    System.out.println("Line 1");
    System.out.println("Line 2");
  }
}
`;
    const asg = makeAssignment({
      id: 'non-interactive-lab',
      stdinInput: '',
      expectedOutput: 'Line 1\nLine 2',
      stripInteractivePrompts: false,
    });
    const rawDir = path.join(tmpWorkspaceDir, 'assignments', asg.id, 'students', '692115002', 'raw');
    await fs.mkdir(rawDir, { recursive: true });
    await fs.writeFile(path.join(rawDir, 'Main.java'), javaSource, 'utf-8');

    const student = makeStudent({ studentId: '692115002' });
    await compileAndEvaluateStudent(asg.id, student, asg);

    expect(student.status).toBe('CORRECT');
    expect(student.score).toBe(10);
    expect(student.execution?.cleanStdout).toBe(student.execution?.rawStdout);
    expect(student.execution?.interactiveTranscript).toBe('');
  }, 30_000);

  it('terminates cleanly on line.isEmpty() when stdinInput ends with a whitespace-only line', async () => {
    const javaSource = `
import java.util.*;

public class Main {
  public static void main(String[] args) {
    Scanner sc = new Scanner(System.in);
    List<Integer> nums = new ArrayList<>();
    while (true) {
      System.out.print("$> Enter the numbers: ");
      String line = sc.nextLine();
      if (line.isEmpty()) break;
      nums.add(Integer.parseInt(line));
    }
    nums.sort(Collections.reverseOrder());
    System.out.println("$> Sorted array is: " + nums);
  }
}
`;
    const asg = makeAssignment({
      id: 'whitespace-enter-lab',
      stdinInput: '4\n-3\n25\n ',
      expectedOutput: '$> Sorted array is: [25, 4, -3]',
      stripInteractivePrompts: true,
    });
    const rawDir = path.join(tmpWorkspaceDir, 'assignments', asg.id, 'students', '692115003', 'raw');
    await fs.mkdir(rawDir, { recursive: true });
    await fs.writeFile(path.join(rawDir, 'Main.java'), javaSource, 'utf-8');

    const student = makeStudent({ studentId: '692115003' });
    await compileAndEvaluateStudent(asg.id, student, asg);

    expect(student.execution?.compileSuccess).toBe(true);
    expect(student.execution?.timedOut).toBe(false);
    expect(student.execution?.exitCode).toBe(0);
    expect(student.execution?.stderr).toBe('');
    expect(student.status).toBe('CORRECT');
    expect(student.score).toBe(10);
    expect(student.execution?.cleanStdout).toBe('$> Sorted array is: [25, 4, -3]');
    expect(student.execution?.interactiveTranscript).toContain('$> Enter the numbers: <Enter>');
  }, 30_000);
});
