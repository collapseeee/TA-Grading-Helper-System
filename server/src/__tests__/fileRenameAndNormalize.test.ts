import AdmZip from 'adm-zip';
import http, { type Server } from 'node:http';
import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { app } from '../index.js';
import { normalizeCanvasJavaSuffixes } from '../ingestor.js';
import {
  extractMainClassName,
  extractPublicTypeName,
  prepareStudentSandbox,
} from '../javaAnalyzer.js';
import { compileAndEvaluateStudent } from '../runner.js';
import type { AppStatePayload, AssignmentConfig, StudentSubmission } from '../types.js';

let tmpWorkspaceDir = '';
let server: Server;
let baseUrl = '';
const PREV_WORKSPACE = process.env.TAGHS_WORKSPACE_DIR;

function makeStudent(overrides: Partial<StudentSubmission>): StudentSubmission {
  return {
    studentId: '692115001',
    studentName: 'Test Student',
    isCanvasLate: false,
    latePenaltyTier: 'NONE',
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
    updatedAt: '2026-12-27T00:00:00.000Z',
    ...overrides,
  };
}

describe('Canvas duplicate suffix normalization, class detection, and manual file rename', () => {
  beforeAll(async () => {
    tmpWorkspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'taghs-rename-test-'));
    process.env.TAGHS_WORKSPACE_DIR = tmpWorkspaceDir;
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (PREV_WORKSPACE === undefined) {
      delete process.env.TAGHS_WORKSPACE_DIR;
    } else {
      process.env.TAGHS_WORKSPACE_DIR = PREV_WORKSPACE;
    }
    if (tmpWorkspaceDir) {
      await fs.rm(tmpWorkspaceDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('auto-normalizes Tutorial3(1).java and Tutorial3 (2).java (both public and package-private) without overwriting collisions', async () => {
    const testDir = path.join(tmpWorkspaceDir, 'normalize-unit');
    const dirA = path.join(testDir, 'a');
    const dirB = path.join(testDir, 'b');
    const dirCollision = path.join(testDir, 'collision');
    await fs.mkdir(dirA, { recursive: true });
    await fs.mkdir(dirB, { recursive: true });
    await fs.mkdir(dirCollision, { recursive: true });

    await fs.writeFile(
      path.join(dirA, 'Tutorial3(1).java'),
      'class Tutorial3 { public static void main(String[] args) { System.out.println("OK_A"); } }',
      'utf-8'
    );
    await fs.writeFile(
      path.join(dirB, 'Tutorial3 (2).java'),
      'public class Tutorial3 { public static void main(String[] args) { System.out.println("OK_B"); } }',
      'utf-8'
    );
    await fs.writeFile(
      path.join(dirCollision, 'Main.java'),
      'public class Main { public static void main(String[] args) {} }',
      'utf-8'
    );
    await fs.writeFile(
      path.join(dirCollision, 'Main-1.java'),
      'public class Main { public static void main(String[] args) { System.out.println("DUP"); } }',
      'utf-8'
    );

    await normalizeCanvasJavaSuffixes(dirA);
    await normalizeCanvasJavaSuffixes(dirB);
    await normalizeCanvasJavaSuffixes(dirCollision);

    expect(await fs.readdir(dirA)).toEqual(['Tutorial3.java']);
    expect(await fs.readdir(dirB)).toEqual(['Tutorial3.java']);

    const collisionFiles = (await fs.readdir(dirCollision)).sort();
    expect(collisionFiles).toEqual(['Main-1.java', 'Main.java']);
  });

  it('names sandbox files by public class and detects enclosing class name for main()', async () => {
    const publicSrc = `public class Tutorial3 {
  public static void main(String[] args) {
    System.out.println("PUB_OK");
  }
}`;
    const pkgPrivateSrc = `class Helper {}
class Tutorial3 {
  public static void main(String[] args) {
    System.out.println("PKG_OK");
  }
}`;
    expect(extractPublicTypeName(publicSrc)).toBe('Tutorial3');
    expect(extractPublicTypeName(pkgPrivateSrc)).toBeNull();
    expect(extractMainClassName(pkgPrivateSrc, 'WeirdName(1)')).toBe('Tutorial3');

    const asg: AssignmentConfig = {
      id: 'analyzer-asg',
      name: 'Analyzer Test',
      assignmentType: 'coding',
      dueDate: '2026-12-30T16:59:00.000Z',
      maxScore: 10,
      expectedOutput: 'PKG_OK',
      authoritativeCsvName: '',
      hasReferenceCsv: false,
      cliArgs: [],
      stdinInput: '',
      timeoutMs: 5000,
      normalizeWhitespace: true,
      createdAt: '2026-12-27T00:00:00.000Z',
      updatedAt: '2026-12-27T00:00:00.000Z',
    };

    const rawDir = path.join(
      tmpWorkspaceDir,
      'assignments',
      asg.id,
      'students',
      '692115001',
      'raw'
    );
    await fs.mkdir(rawDir, { recursive: true });
    await fs.writeFile(path.join(rawDir, 'WeirdName(1).java'), pkgPrivateSrc, 'utf-8');

    const pkgStudent = makeStudent({
      studentId: '692115001',
      javaFiles: ['WeirdName(1).java'],
    });
    const prepared = await prepareStudentSandbox(asg.id, pkgStudent);
    expect(prepared.detectedMainClasses).toEqual(['Tutorial3']);
    await compileAndEvaluateStudent(asg.id, pkgStudent, asg);
    expect(pkgStudent.status).toBe('CORRECT');
    expect(pkgStudent.selectedMainClass).toBe('Tutorial3');

    const pubRawDir = path.join(
      tmpWorkspaceDir,
      'assignments',
      asg.id,
      'students',
      '692115002',
      'raw'
    );
    await fs.mkdir(pubRawDir, { recursive: true });
    await fs.writeFile(path.join(pubRawDir, 'WeirdPub(1).java'), publicSrc, 'utf-8');

    const pubStudent = makeStudent({
      studentId: '692115002',
      javaFiles: ['WeirdPub(1).java'],
    });
    const pubPrepared = await prepareStudentSandbox(asg.id, pubStudent);
    expect(pubPrepared.javaFilePaths.some((p) => p.endsWith('Tutorial3.java'))).toBe(true);
    expect(pubPrepared.detectedMainClasses).toEqual(['Tutorial3']);
  }, 30_000);

  it('renames files via PATCH /api/students/:id/files/rename, validates paths/conflicts, and re-evaluates', async () => {
    const zip = new AdmZip();
    zip.addFile(
      '692115010Alice_100_200_BrokenName.java',
      Buffer.from(
        'public class Main { public static void main(String[] args) { System.out.println("FIXED_OK"); } }',
        'utf-8'
      )
    );
    zip.addFile(
      '692115010Alice_100_201_Helper.java',
      Buffer.from('class Helper {}', 'utf-8')
    );
    zip.addFile(
      '692115011Bob_101_202_Tutorial3(1).java',
      Buffer.from(
        'class Tutorial3 { public static void main(String[] args) { System.out.println("FIXED_OK"); } }',
        'utf-8'
      )
    );

    const form = new FormData();
    form.append('name', 'Rename API Lab');
    form.append('assignmentType', 'coding');
    form.append('dueDate', '2026-12-30T16:59:00.000Z');
    form.append('maxScore', '10');
    form.append('expectedOutput', 'FIXED_OK');
    form.append('normalizeWhitespace', 'true');
    form.append(
      'submissionZip',
      new Blob([new Uint8Array(zip.toBuffer())], { type: 'application/zip' }),
      'submissions.zip'
    );

    const setupRes = await fetch(`${baseUrl}/api/setup`, { method: 'POST', body: form });
    expect(setupRes.status).toBe(200);
    const state = (await setupRes.json()) as AppStatePayload;
    const asgId = state.assignment!.id;

    // Verify Bob's Tutorial3(1).java was auto-normalized on ingestion and graded CORRECT
    const bob = state.students.find((s) => s.studentId === '692115011')!;
    expect(bob.javaFiles).toEqual(['Tutorial3.java']);
    expect(bob.selectedMainClass).toBe('Tutorial3');
    expect(bob.status).toBe('CORRECT');

    // Invalid names -> 400
    for (const badName of ['../hack.java', 'sub/Main.java', '   ', 'bad*name.java']) {
      const badRes = await fetch(`${baseUrl}/api/students/692115010/files/rename`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assignmentId: asgId, oldFile: 'BrokenName.java', newName: badName }),
      });
      expect(badRes.status).toBe(400);
    }

    // Conflict with existing file -> 409
    const conflictRes = await fetch(`${baseUrl}/api/students/692115010/files/rename`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assignmentId: asgId, oldFile: 'BrokenName.java', newName: 'Helper.java' }),
    });
    expect(conflictRes.status).toBe(409);

    // Valid rename omitting .java extension auto-appends .java, updates raw/, grades.json, sandbox/
    const okRes = await fetch(`${baseUrl}/api/students/692115010/files/rename`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assignmentId: asgId, oldFile: 'BrokenName.java', newName: 'Main' }),
    });
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as {
      student: StudentSubmission;
      oldFile: string;
      newFile: string;
    };
    expect(okBody.oldFile).toBe('BrokenName.java');
    expect(okBody.newFile).toBe('Main.java');
    expect(okBody.student.javaFiles).toEqual(['Main.java', 'Helper.java']);
    expect(okBody.student.status).toBe('CORRECT');

    const rawDir = path.join(tmpWorkspaceDir, 'assignments', asgId, 'students', '692115010', 'raw');
    const rawFiles = (await fs.readdir(rawDir)).sort();
    expect(rawFiles).toEqual(['Helper.java', 'Main.java']);

    const gradesPath = path.join(tmpWorkspaceDir, 'assignments', asgId, 'grades.json');
    const grades = JSON.parse(await fs.readFile(gradesPath, 'utf-8')) as Record<
      string,
      StudentSubmission
    >;
    expect(grades['692115010'].javaFiles).toEqual(['Main.java', 'Helper.java']);
    expect(grades['692115010'].status).toBe('CORRECT');
  }, 30_000);
});
