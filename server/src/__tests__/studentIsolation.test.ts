import AdmZip from 'adm-zip';
import fs from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { app } from '../index.js';
import {
  getGradesJsonPath,
  getStudentRawDir,
  getStudentSandboxDir,
} from '../store.js';
import type { AppStatePayload, GradesDatabase, StudentSubmission } from '../types.js';

let tmpWorkspaceDir = '';
let server: Server;
let baseUrl = '';

function makePng(tag: string): Buffer {
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    Buffer.from(tag, 'utf-8'),
  ]);
}

function makeStudentJava(marker: string, printOutput: string): string {
  return `public class Main {
  // ${marker}
  public static void main(String[] args) {
    System.out.println("${printOutput}");
  }
}
`;
}

function makeHelperJava(marker: string): string {
  return `public class Helper {
  public static String id() { return "${marker}"; }
}
`;
}

function buildMultiStudentZip(): Buffer {
  const outer = new AdmZip();

  // Student 1: flat Canvas filenames
  outer.addFile(
    'submissions/692115001Alice_101_201_Main.java',
    Buffer.from(makeStudentJava('STUDENT_1_MAIN', 'EXPECTED_OUT'), 'utf-8')
  );
  outer.addFile(
    'submissions/692115001Alice_101_202_Helper.java',
    Buffer.from(makeHelperJava('HELPER_1'), 'utf-8')
  );
  outer.addFile(
    'submissions/692115001Alice_101_203_output.png',
    makePng('PNG_STUDENT_1')
  );

  // Student 2: nested ZIP with identical filenames (Main.java, Helper.java, output.png)
  const nested2 = new AdmZip();
  nested2.addFile(
    'Project2/src/Main.java',
    Buffer.from(makeStudentJava('STUDENT_2_MAIN', 'WRONG_OUT_2'), 'utf-8')
  );
  nested2.addFile(
    'Project2/src/Helper.java',
    Buffer.from(makeHelperJava('HELPER_2'), 'utf-8')
  );
  nested2.addFile('Project2/output.png', makePng('PNG_STUDENT_2'));
  outer.addFile('submissions/692115002Bob_102_204_Archive.zip', nested2.toBuffer());

  // Student 3: omitted student name format with identical filenames
  outer.addFile(
    'submissions/692115003_103_205_Main.java',
    Buffer.from(makeStudentJava('STUDENT_3_MAIN', 'WRONG_OUT_3'), 'utf-8')
  );
  outer.addFile(
    'submissions/692115003_103_206_Helper.java',
    Buffer.from(makeHelperJava('HELPER_3'), 'utf-8')
  );
  outer.addFile(
    'submissions/692115003_103_207_output.png',
    makePng('PNG_STUDENT_3')
  );

  return outer.toBuffer();
}

describe('Per-student file separation, grade persistence, and isolation', () => {
  let zipAssignmentId = '';

  beforeAll(async () => {
    tmpWorkspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'taghs-test-'));
    process.env.TAGHS_WORKSPACE_DIR = tmpWorkspaceDir;

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }, 30_000);

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      if (!server) {
        resolve();
        return;
      }
      server.close(() => resolve());
    });
    delete process.env.TAGHS_WORKSPACE_DIR;
    if (tmpWorkspaceDir) {
      await fs.rm(tmpWorkspaceDir, { recursive: true, force: true });
    }
  });

  it('separates identically named files per student during ZIP ingestion on disk and via API', async () => {
    const form = new FormData();
    form.append('name', 'Isolation Zip Lab');
    form.append('dueDate', new Date().toISOString());
    form.append('maxScore', '10');
    form.append('expectedOutput', 'EXPECTED_OUT');
    form.append('cliArgs', '');
    form.append('stdinInput', '');
    form.append('timeoutMs', '5000');
    form.append('normalizeWhitespace', 'true');
    form.append('submissionZip', new Blob([buildMultiStudentZip()]), 'submissions.zip');

    const res = await fetch(`${baseUrl}/api/setup`, { method: 'POST', body: form });
    expect(res.status).toBe(200);
    const state = (await res.json()) as AppStatePayload;
    zipAssignmentId = state.assignment!.id;

    expect(state.students.map((s) => s.studentId)).toEqual([
      '692115001',
      '692115002',
      '692115003',
    ]);

    const expectedMarkers = [
      {
        id: '692115001',
        mainRel: 'Main.java',
        helperRel: 'Helper.java',
        mainMarker: 'STUDENT_1_MAIN',
        helperMarker: 'HELPER_1',
        pngTag: 'PNG_STUDENT_1',
      },
      {
        id: '692115002',
        mainRel: 'src/Main.java',
        helperRel: 'src/Helper.java',
        mainMarker: 'STUDENT_2_MAIN',
        helperMarker: 'HELPER_2',
        pngTag: 'PNG_STUDENT_2',
      },
      {
        id: '692115003',
        mainRel: 'Main.java',
        helperRel: 'Helper.java',
        mainMarker: 'STUDENT_3_MAIN',
        helperMarker: 'HELPER_3',
        pngTag: 'PNG_STUDENT_3',
      },
    ];

    const byId = Object.fromEntries(state.students.map((s) => [s.studentId, s]));

    for (const item of expectedMarkers) {
      const student = byId[item.id];
      expect(student.javaFiles).toEqual([item.helperRel, item.mainRel]);
      expect(student.imageFiles).toEqual(['output.png']);

      const rawDir = getStudentRawDir(zipAssignmentId, item.id);
      const mainDisk = await fs.readFile(path.join(rawDir, item.mainRel), 'utf-8');
      expect(mainDisk).toContain(item.mainMarker);

      const sandboxSrc = path.join(getStudentSandboxDir(zipAssignmentId, item.id), 'src', 'Main.java');
      const sandboxDisk = await fs.readFile(sandboxSrc, 'utf-8');
      expect(sandboxDisk).toContain(item.mainMarker);

      const otherMarkers = expectedMarkers
        .filter((o) => o.id !== item.id)
        .map((o) => o.mainMarker);
      for (const other of otherMarkers) {
        expect(mainDisk).not.toContain(other);
        expect(sandboxDisk).not.toContain(other);
      }

      const apiMain = await fetch(
        `${baseUrl}/api/students/${item.id}/source?assignmentId=${zipAssignmentId}&file=${encodeURIComponent(
          item.mainRel
        )}`
      );
      expect(apiMain.status).toBe(200);
      const apiMainJson = (await apiMain.json()) as { file: string; content: string };
      expect(apiMainJson.content).toContain(item.mainMarker);

      const apiHelper = await fetch(
        `${baseUrl}/api/students/${item.id}/source?assignmentId=${zipAssignmentId}&file=${encodeURIComponent(
          item.helperRel
        )}`
      );
      expect(apiHelper.status).toBe(200);
      const apiHelperJson = (await apiHelper.json()) as { file: string; content: string };
      expect(apiHelperJson.content).toContain(item.helperMarker);

      const apiPng = await fetch(
        `${baseUrl}/files/${zipAssignmentId}/students/${item.id}/output.png`
      );
      expect(apiPng.status).toBe(200);
      const pngBuf = Buffer.from(await apiPng.arrayBuffer());
      expect(pngBuf.toString('utf-8')).toContain(item.pngTag);
    }

    // Path traversal attempt from student 1 into student 2's directory must be rejected
    const traversal = await fetch(
      `${baseUrl}/api/students/692115001/source?assignmentId=${zipAssignmentId}&file=${encodeURIComponent(
        '../../692115002/raw/Main.java'
      )}`
    );
    expect(traversal.status).toBe(400);
  }, 30_000);

  it('separates identically named files per student during unzipped folder ingestion', async () => {
    const form = new FormData();
    form.append('name', 'Isolation Folder Lab');
    form.append('dueDate', new Date().toISOString());
    form.append('maxScore', '10');
    form.append('expectedOutput', 'FOLDER_A');
    form.append('cliArgs', '');
    form.append('stdinInput', '');
    form.append('timeoutMs', '5000');

    const paths = [
      'unzipped-submissions/692115011_111_211_Main.java',
      'unzipped-submissions/692115012_112_212_Main.java',
    ];
    form.append('submissionPaths', JSON.stringify(paths));
    form.append(
      'submissionFiles',
      new Blob([Buffer.from(makeStudentJava('FOLDER_STUDENT_11', 'FOLDER_A'), 'utf-8')]),
      'Main.java'
    );
    form.append(
      'submissionFiles',
      new Blob([Buffer.from(makeStudentJava('FOLDER_STUDENT_12', 'FOLDER_B'), 'utf-8')]),
      'Main.java'
    );

    const res = await fetch(`${baseUrl}/api/setup`, { method: 'POST', body: form });
    expect(res.status).toBe(200);
    const state = (await res.json()) as AppStatePayload;
    const folderId = state.assignment!.id;

    const src11 = await (
      await fetch(`${baseUrl}/api/students/692115011/source?assignmentId=${folderId}&file=Main.java`)
    ).json();
    const src12 = await (
      await fetch(`${baseUrl}/api/students/692115012/source?assignmentId=${folderId}&file=Main.java`)
    ).json();

    expect(src11.content).toContain('FOLDER_STUDENT_11');
    expect(src11.content).not.toContain('FOLDER_STUDENT_12');
    expect(src12.content).toContain('FOLDER_STUDENT_12');
    expect(src12.content).not.toContain('FOLDER_STUDENT_11');
  }, 30_000);

  it('isolates file edits and resubmissions to the targeted student only', async () => {
    const editedMain1 = makeStudentJava('EDITED_STUDENT_1', 'EXPECTED_OUT');
    const editRes = await fetch(`${baseUrl}/api/students/692115001/source`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        assignmentId: zipAssignmentId,
        file: 'Main.java',
        content: editedMain1,
      }),
    });
    expect(editRes.status).toBe(200);

    // Edited student returns newly saved file; other students remain untouched
    const fetch1 = await (
      await fetch(
        `${baseUrl}/api/students/692115001/source?assignmentId=${zipAssignmentId}&file=Main.java`
      )
    ).json();
    const fetch2 = await (
      await fetch(
        `${baseUrl}/api/students/692115002/source?assignmentId=${zipAssignmentId}&file=${encodeURIComponent(
          'src/Main.java'
        )}`
      )
    ).json();
    const fetch3 = await (
      await fetch(
        `${baseUrl}/api/students/692115003/source?assignmentId=${zipAssignmentId}&file=Main.java`
      )
    ).json();

    expect(fetch1.content).toContain('EDITED_STUDENT_1');
    expect(fetch2.content).toContain('STUDENT_2_MAIN');
    expect(fetch2.content).not.toContain('EDITED_STUDENT_1');
    expect(fetch3.content).toContain('STUDENT_3_MAIN');
    expect(fetch3.content).not.toContain('EDITED_STUDENT_1');

    // Mark 692115002 FIXING and resubmit only 692115002
    const futureDeadline = new Date(Date.now() + 60_000).toISOString();
    const markRes = await fetch(`${baseUrl}/api/students/692115002/mark-fixing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assignmentId: zipAssignmentId, deadline: futureDeadline }),
    });
    expect(markRes.status).toBe(200);

    const resubForm = new FormData();
    resubForm.append('assignmentId', zipAssignmentId);
    resubForm.append(
      'files',
      new Blob([Buffer.from(makeStudentJava('RESUBMITTED_2', 'WRONG_RESUB_2'), 'utf-8')]),
      'Main.java'
    );
    const resubRes = await fetch(`${baseUrl}/api/students/692115002/resubmit`, {
      method: 'POST',
      body: resubForm,
    });
    expect(resubRes.status).toBe(200);
    const resubJson = (await resubRes.json()) as { student: StudentSubmission };
    expect(resubJson.student.status).toBe('PENDING');

    const after1 = await (
      await fetch(
        `${baseUrl}/api/students/692115001/source?assignmentId=${zipAssignmentId}&file=Main.java`
      )
    ).json();
    const after2 = await (
      await fetch(
        `${baseUrl}/api/students/692115002/source?assignmentId=${zipAssignmentId}&file=Main.java`
      )
    ).json();
    const after3 = await (
      await fetch(
        `${baseUrl}/api/students/692115003/source?assignmentId=${zipAssignmentId}&file=Main.java`
      )
    ).json();

    expect(after1.content).toContain('EDITED_STUDENT_1');
    expect(after2.content).toContain('RESUBMITTED_2');
    expect(after3.content).toContain('STUDENT_3_MAIN');
  }, 30_000);

  it('records scores and comments to each exact student without clobbering under concurrent saves', async () => {
    const patches = [
      {
        id: '692115001',
        body: {
          assignmentId: zipAssignmentId,
          score: 9,
          comment: 'Comment specifically for 692115001',
          canvasSubmitted: true,
        },
      },
      {
        id: '692115002',
        body: {
          assignmentId: zipAssignmentId,
          score: 6.5,
          status: 'PENDING',
          comment: 'Comment specifically for 692115002',
          canvasSubmitted: false,
        },
      },
      {
        id: '692115003',
        body: {
          assignmentId: zipAssignmentId,
          score: 4,
          status: 'PENDING',
          comment: 'Comment specifically for 692115003',
          canvasSubmitted: true,
        },
      },
    ];

    const responses = await Promise.all(
      patches.map((p) =>
        fetch(`${baseUrl}/api/students/${p.id}/grade`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(p.body),
        })
      )
    );
    for (const res of responses) {
      expect(res.status).toBe(200);
    }

    // Verify directly in persisted grades.json on disk
    const gradesOnDisk = JSON.parse(
      await fs.readFile(getGradesJsonPath(zipAssignmentId), 'utf-8')
    ) as GradesDatabase;

    expect(gradesOnDisk['692115001'].score).toBe(9);
    expect(gradesOnDisk['692115001'].status).toBe('CORRECT');
    expect(gradesOnDisk['692115001'].comment).toBe('Comment specifically for 692115001');
    expect(gradesOnDisk['692115001'].canvasSubmitted).toBe(true);

    expect(gradesOnDisk['692115002'].score).toBe(6.5);
    expect(gradesOnDisk['692115002'].status).toBe('REVIEWED');
    expect(gradesOnDisk['692115002'].comment).toBe('Comment specifically for 692115002');
    expect(gradesOnDisk['692115002'].canvasSubmitted).toBe(false);

    expect(gradesOnDisk['692115003'].score).toBe(4);
    expect(gradesOnDisk['692115003'].status).toBe('REVIEWED');
    expect(gradesOnDisk['692115003'].comment).toBe('Comment specifically for 692115003');
    expect(gradesOnDisk['692115003'].canvasSubmitted).toBe(true);

    // Verify GET /api/state returns the exact same per-student grades and comments
    const stateRes = await fetch(`${baseUrl}/api/state?assignmentId=${zipAssignmentId}`);
    expect(stateRes.status).toBe(200);
    const state = (await stateRes.json()) as AppStatePayload;
    const byId = Object.fromEntries(state.students.map((s) => [s.studentId, s]));

    expect(byId['692115001'].score).toBe(9);
    expect(byId['692115001'].comment).toBe('Comment specifically for 692115001');
    expect(byId['692115002'].score).toBe(6.5);
    expect(byId['692115002'].comment).toBe('Comment specifically for 692115002');
    expect(byId['692115003'].score).toBe(4);
    expect(byId['692115003'].comment).toBe('Comment specifically for 692115003');
  });
});
