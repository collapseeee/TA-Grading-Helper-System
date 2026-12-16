import AdmZip from 'adm-zip';
import crypto from 'node:crypto';
import http, { type Server } from 'node:http';
import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  downloadCanvasAttachmentSafe,
  isBlockedPrivateHost,
} from '../canvasSync.js';
import { app } from '../index.js';
import type {
  AppStatePayload,
  CanvasAssignmentSummary,
  CanvasCourseSummary,
  StudentProvenanceManifest,
} from '../types.js';

let tmpWorkspaceDir = '';
let appServer: Server;
let appBaseUrl = '';
let mockCanvasServer: Server;
let mockCanvasOrigin = '';
let mockS3Server: Server;
let mockS3Origin = '';

const VALID_TOKEN = 'direct-pull-secret-token-9999';
let s3SawAuthHeader = false;

const PDF_BYTES = Buffer.from('%PDF-1.4\n%Mock handwritten PDF\n%%EOF\n', 'utf-8');
const JPG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const INNER_PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JAVA_BYTES = Buffer.from(
  `public class Main {
  public static void main(String[] args) {
    System.out.println("DIRECT_OK");
  }
}
`,
  'utf-8'
);

function buildWrittenZip(): Buffer {
  const zip = new AdmZip();
  zip.addFile('scans/page1.png', INNER_PNG_BYTES);
  return zip.toBuffer();
}

describe('Direct Canvas API Pull, S3 Token Shield & Written Exercise Mode', () => {
  beforeAll(async () => {
    tmpWorkspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'taghs-canvas-pull-test-'));
    process.env.TAGHS_WORKSPACE_DIR = tmpWorkspaceDir;

    await new Promise<void>((resolve) => {
      appServer = app.listen(0, '127.0.0.1', () => resolve());
    });
    appBaseUrl = `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`;

    // Cross-origin mock S3 server (verifies Authorization header is NEVER forwarded on 302 redirect)
    await new Promise<void>((resolve) => {
      mockS3Server = http.createServer((req, res) => {
        if (req.headers.authorization) {
          s3SawAuthHeader = true;
        }
        const url = new URL(req.url || '/', mockS3Origin);
        if (url.pathname === '/blobs/handwriting.pdf') {
          res.writeHead(200, { 'Content-Type': 'application/pdf' });
          res.end(PDF_BYTES);
          return;
        }
        if (url.pathname === '/blobs/photo.jpg') {
          res.writeHead(200, { 'Content-Type': 'image/jpeg' });
          res.end(JPG_BYTES);
          return;
        }
        if (url.pathname === '/blobs/archive.zip') {
          res.writeHead(200, { 'Content-Type': 'application/zip' });
          res.end(buildWrittenZip());
          return;
        }
        if (url.pathname === '/blobs/Main.java') {
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end(JAVA_BYTES);
          return;
        }
        if (url.pathname === '/blobs/oversized.bin') {
          const big = Buffer.alloc(1024, 0x41);
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(big.byteLength),
          });
          res.end(big);
          return;
        }
        res.writeHead(404);
        res.end('Missing blob');
      });
      mockS3Server.listen(0, '127.0.0.1', () => {
        mockS3Origin = `http://127.0.0.1:${(mockS3Server.address() as AddressInfo).port}`;
        resolve();
      });
    });

    // Mock Canvas server
    await new Promise<void>((resolve) => {
      mockCanvasServer = http.createServer((req, res) => {
        const auth = req.headers.authorization;
        if (auth !== `Bearer ${VALID_TOKEN}`) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ errors: [{ message: 'Invalid token' }] }));
          return;
        }

        const url = new URL(req.url || '/', mockCanvasOrigin);

        if (url.pathname === '/api/v1/courses') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify([
              {
                id: 501,
                name: 'Object Oriented Programming',
                course_code: '953102',
                enrollments: [{ type: 'ta', role: 'TaEnrollment' }],
                term: { name: '2/2569' },
              },
              {
                id: 503,
                name: 'TA Role Course',
                course_code: '953201',
                enrollments: [{ role: 'TaEnrollment' }],
              },
              {
                id: 502,
                name: 'Enrolled As Student Only',
                course_code: '001101',
                enrollments: [{ type: 'student', role: 'StudentEnrollment' }],
              },
            ])
          );
          return;
        }

        if (url.pathname === '/api/v1/courses/501') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 501,
              name: 'Object Oriented Programming',
              course_code: '953102',
            })
          );
          return;
        }

        if (url.pathname === '/api/v1/courses/501/assignments') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify([
              {
                id: 801,
                name: 'Exercise 3 — Handwriting Diagram',
                due_at: '2026-12-10T16:59:00.000Z',
                points_possible: 15,
                submission_types: ['online_upload'],
                html_url: `${mockCanvasOrigin}/courses/501/assignments/801`,
              },
            ])
          );
          return;
        }

        if (url.pathname === '/api/v1/courses/501/assignments/801') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 801,
              name: 'Exercise 3 — Handwriting Diagram',
              due_at: '2026-12-10T16:59:00.000Z',
              points_possible: 15,
              submission_types: ['online_upload'],
            })
          );
          return;
        }

        // Redirects Canvas attachment URL -> cross-origin Mock S3
        if (url.pathname.startsWith('/files/')) {
          const blobPath = url.pathname.replace('/files', '/blobs');
          res.writeHead(302, { Location: `${mockS3Origin}${blobPath}` });
          res.end();
          return;
        }

        // Written Exercise submissions
        if (url.pathname === '/api/v1/courses/501/assignments/801/submissions') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify([
              {
                user_id: 10001,
                attempt: 2,
                submission_type: 'online_upload',
                submitted_at: '2026-12-09T10:00:00.000Z',
                late: false,
                seconds_late: 0,
                workflow_state: 'submitted',
                group: { id: 77, name: 'Team Alpha' },
                user: { id: 10001, name: 'Alice', sis_user_id: '692115001' },
                attachments: [
                  {
                    id: 901,
                    display_name: 'answers.pdf',
                    url: `${mockCanvasOrigin}/files/handwriting.pdf`,
                  },
                  {
                    id: 902,
                    display_name: 'sheet1.jpg',
                    url: `${mockCanvasOrigin}/files/photo.jpg`,
                  },
                ],
              },
              {
                user_id: 10002,
                attempt: 1,
                submission_type: 'online_upload',
                submitted_at: '2026-12-20T12:00:00.000Z',
                late: true,
                seconds_late: 9 * 24 * 60 * 60,
                workflow_state: 'submitted',
                user: { id: 10002, name: '692115002 Suda' },
                attachments: [
                  {
                    id: 903,
                    display_name: 'handwriting_scans.zip',
                    url: `${mockCanvasOrigin}/files/archive.zip`,
                  },
                ],
              },
              {
                user_id: 10003,
                attempt: 1,
                submission_type: 'online_text_entry',
                body: '<p>My proof:<br>x &gt; 0</p>',
                submitted_at: '2026-12-09T14:00:00.000Z',
                late: false,
                seconds_late: 0,
                workflow_state: 'submitted',
                user: { id: 10003, name: 'Bob', sis_user_id: '692115003' },
                attachments: [],
              },
              {
                user_id: 10004,
                attempt: 1,
                submission_type: 'online_url',
                url: 'https://example.com/my-answer',
                submitted_at: '2026-12-09T15:00:00.000Z',
                late: false,
                seconds_late: 0,
                workflow_state: 'submitted',
                user: { id: 10004, name: 'Carol', sis_user_id: '692115004' },
                attachments: [],
              },
              {
                user_id: 10005,
                submission_type: null,
                submitted_at: null,
                late: false,
                missing: true,
                workflow_state: 'unsubmitted',
                user: { id: 10005, name: 'Dave Missing', sis_user_id: '692115005' },
                attachments: [],
              },
              // Fake Test Student must be filtered out
              {
                user_id: 99999,
                workflow_state: 'unsubmitted',
                user: { id: 99999, name: 'Test Student' },
                attachments: [],
              },
            ])
          );
          return;
        }

        // Coding Assignment submissions
        if (url.pathname === '/api/v1/courses/501/assignments/802/submissions') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify([
              {
                user_id: 20001,
                attempt: 1,
                submission_type: 'online_upload',
                submitted_at: '2026-12-09T10:00:00.000Z',
                late: false,
                seconds_late: 0,
                workflow_state: 'submitted',
                user: { id: 20001, name: 'Eve Coder', sis_user_id: '692115010' },
                attachments: [
                  {
                    id: 910,
                    display_name: 'Main.java',
                    url: `${mockCanvasOrigin}/files/Main.java`,
                  },
                ],
              },
              {
                user_id: 20002,
                workflow_state: 'unsubmitted',
                submitted_at: null,
                user: { id: 20002, name: 'Frank Missing', sis_user_id: '692115011' },
                attachments: [],
              },
            ])
          );
          return;
        }

        res.writeHead(404);
        res.end();
      });
      mockCanvasServer.listen(0, '127.0.0.1', () => {
        mockCanvasOrigin = `http://127.0.0.1:${(mockCanvasServer.address() as AddressInfo).port}`;
        resolve();
      });
    });
  }, 30_000);

  afterAll(async () => {
    await Promise.all([
      new Promise<void>((resolve) => (appServer ? appServer.close(() => resolve()) : resolve())),
      new Promise<void>((resolve) =>
        mockCanvasServer ? mockCanvasServer.close(() => resolve()) : resolve()
      ),
      new Promise<void>((resolve) =>
        mockS3Server ? mockS3Server.close(() => resolve()) : resolve()
      ),
    ]);
    delete process.env.TAGHS_WORKSPACE_DIR;
    if (tmpWorkspaceDir) {
      await fs.rm(tmpWorkspaceDir, { recursive: true, force: true });
    }
  });

  it('blocks private/loopback/metadata IPs via isBlockedPrivateHost and enforces attachment maxBytes cap', async () => {
    expect(isBlockedPrivateHost('localhost')).toBe(true);
    expect(isBlockedPrivateHost('127.0.0.1')).toBe(true);
    expect(isBlockedPrivateHost('169.254.169.254')).toBe(true);
    expect(isBlockedPrivateHost('10.0.0.5')).toBe(true);
    expect(isBlockedPrivateHost('172.16.4.2')).toBe(true);
    expect(isBlockedPrivateHost('192.168.1.10')).toBe(true);
    expect(isBlockedPrivateHost('::1')).toBe(true);
    expect(isBlockedPrivateHost('fe80::1')).toBe(true);
    expect(isBlockedPrivateHost('s3.ap-southeast-1.amazonaws.com')).toBe(false);

    // Oversized blob rejected via maxBytes without leaking token to S3
    await expect(
      downloadCanvasAttachmentSafe({
        url: `${mockCanvasOrigin}/files/oversized.bin`,
        expectedCanvasOrigin: mockCanvasOrigin,
        apiToken: VALID_TOKEN,
        maxBytes: 256,
      })
    ).rejects.toThrow(/exceeds maximum allowed size/i);
    expect(s3SawAuthHeader).toBe(false);
  });

  it('supports Course & Assignment picker routes and Written Exercise pull with S3 token shield & provenance', async () => {
    s3SawAuthHeader = false;

    // 1. Save global token + baseUrl
    const saveRes = await fetch(`${appBaseUrl}/api/canvas/credentials`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        apiToken: VALID_TOKEN,
        canvasBaseUrl: mockCanvasOrigin,
      }),
    });
    expect(saveRes.status).toBe(200);

    // 2. Fetch courses (filters to TA/teacher role including TaEnrollment) & assignments & assignment-meta
    const coursesRes = await fetch(`${appBaseUrl}/api/canvas/courses`);
    expect(coursesRes.status).toBe(200);
    const { courses } = (await coursesRes.json()) as { courses: CanvasCourseSummary[] };
    expect(courses.map((c) => c.id)).toEqual(['501', '503']);

    const assignListRes = await fetch(`${appBaseUrl}/api/canvas/courses/501/assignments`);
    expect(assignListRes.status).toBe(200);
    const { assignments } = (await assignListRes.json()) as {
      assignments: CanvasAssignmentSummary[];
    };
    expect(assignments[0].name).toBe('Exercise 3 — Handwriting Diagram');

    const metaRes = await fetch(
      `${appBaseUrl}/api/canvas/assignment-meta?url=${encodeURIComponent(
        `${mockCanvasOrigin}/courses/501/assignments/801`
      )}`
    );
    expect(metaRes.status).toBe(200);
    const meta = (await metaRes.json()) as CanvasAssignmentSummary;
    expect(meta.pointsPossible).toBe(15);

    // 3. Create Written assignment via POST /api/setup/canvas using saved token
    const form = new FormData();
    form.append('name', meta.name);
    form.append('assignmentType', 'written');
    form.append('dueDate', meta.dueAt!);
    form.append('maxScore', String(meta.pointsPossible));
    form.append('canvasAssignmentUrl', `${mockCanvasOrigin}/courses/501/assignments/801`);

    const setupRes = await fetch(`${appBaseUrl}/api/setup/canvas`, {
      method: 'POST',
      body: form,
    });
    expect(setupRes.status).toBe(200);
    const state = (await setupRes.json()) as AppStatePayload;

    // Cross-origin S3 server must NEVER receive Authorization header
    expect(s3SawAuthHeader).toBe(false);

    expect(state.assignment!.assignmentType).toBe('written');
    // Test Student must be excluded -> 5 real students
    expect(state.students).toHaveLength(5);

    const byId = Object.fromEntries(state.students.map((s) => [s.studentId, s]));

    // 001: PDF + JPG downloaded via S3 redirect, PENDING in written mode, group + attempt captured
    expect(byId['692115001'].status).toBe('PENDING');
    expect(byId['692115001'].pdfFiles).toEqual(['answers.pdf']);
    expect(byId['692115001'].imageFiles).toEqual(['sheet1.jpg']);
    expect(byId['692115001'].attempt).toBe(2);
    expect(byId['692115001'].canvasGroupName).toBe('Team Alpha');
    expect(byId['692115001'].provenanceAvailable).toBe(true);

    // Verify provenance.json SHA-256 matches downloaded PDF/JPG bytes & contains NO token
    const provRaw = await fs.readFile(
      path.join(
        tmpWorkspaceDir,
        'assignments',
        state.assignment!.id,
        'students',
        '692115001',
        'provenance.json'
      ),
      'utf-8'
    );
    expect(provRaw).not.toContain(VALID_TOKEN);
    const prov = JSON.parse(provRaw) as StudentProvenanceManifest;
    const expectedPdfHash = crypto.createHash('sha256').update(PDF_BYTES).digest('hex');
    expect(prov.attachments.find((a) => a.attachmentId === '901')?.sha256).toBe(expectedPdfHash);

    // 002: Zip extracted in Written mode -> page1.png visible, OVER_WEEK_1 tier
    expect(byId['692115002'].status).toBe('PENDING');
    expect(byId['692115002'].studentName).toBe('Suda');
    expect(byId['692115002'].imageFiles).toEqual(['page1.png']);
    expect(byId['692115002'].latePenaltyTier).toBe('OVER_WEEK_1');

    // 003: HTML online_text_entry converted safely to plain text
    expect(byId['692115003'].status).toBe('PENDING');
    expect(byId['692115003'].submittedText).toBe('My proof:\nx > 0');

    // 004: online_url captured
    expect(byId['692115004'].status).toBe('PENDING');
    expect(byId['692115004'].submittedUrl).toBe('https://example.com/my-answer');

    // 005: Unsubmitted -> MISSING
    expect(byId['692115005'].status).toBe('MISSING');
    expect(byId['692115005'].submittedAt).toBeNull();
  }, 30_000);

  it('pulls Coding assignments directly from Canvas, compiles & auto-grades, and skips MISSING students', async () => {
    s3SawAuthHeader = false;

    const form = new FormData();
    form.append('name', 'Direct Pull Coding Lab');
    form.append('assignmentType', 'coding');
    form.append('dueDate', '2026-12-10T16:59:00.000Z');
    form.append('maxScore', '10');
    form.append('expectedOutput', 'DIRECT_OK');
    form.append('canvasAssignmentUrl', `${mockCanvasOrigin}/courses/501/assignments/802`);

    const setupRes = await fetch(`${appBaseUrl}/api/setup/canvas`, {
      method: 'POST',
      body: form,
    });
    expect(setupRes.status).toBe(200);
    const state = (await setupRes.json()) as AppStatePayload;
    expect(s3SawAuthHeader).toBe(false);
    expect(state.assignment?.courseName).toBe('953102 — Object Oriented Programming');
    expect(
      state.assignments.find((a) => a.id === state.assignment?.id)?.courseName
    ).toBe('953102 — Object Oriented Programming');

    // Assignment meta endpoint also includes formatted courseName
    const metaRes = await fetch(
      `${appBaseUrl}/api/canvas/assignment-meta?url=${encodeURIComponent(`${mockCanvasOrigin}/courses/501/assignments/801`)}`
    );
    expect(metaRes.status).toBe(200);
    const metaBody = (await metaRes.json()) as { courseName?: string };
    expect(metaBody.courseName).toBe('953102 — Object Oriented Programming');

    // PATCH /api/assignments/:id allows editing courseName on both assignment and summary list
    const patchCourseRes = await fetch(
      `${appBaseUrl}/api/assignments/${state.assignment!.id}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ courseName: '953102 — OOP Section 1' }),
      }
    );
    expect(patchCourseRes.status).toBe(200);
    const patchedState = (await patchCourseRes.json()) as AppStatePayload;
    expect(patchedState.assignment?.courseName).toBe('953102 — OOP Section 1');
    expect(
      patchedState.assignments.find((a) => a.id === state.assignment?.id)?.courseName
    ).toBe('953102 — OOP Section 1');

    const byId = Object.fromEntries(state.students.map((s) => [s.studentId, s]));
    expect(byId['692115010'].status).toBe('CORRECT');
    expect(byId['692115010'].score).toBe(10);
    expect(byId['692115010'].execution?.stdout.trim()).toBe('DIRECT_OK');
    expect(byId['692115011'].status).toBe('MISSING');
    expect(byId['692115011'].score).toBeNull();
  }, 30_000);

  it('infers canvasBaseUrl from existing assignments when saved credentials lack canvasBaseUrl', async () => {
    // Save token WITHOUT canvasBaseUrl (simulating credentials created before host field existed)
    const putNoHost = await fetch(`${appBaseUrl}/api/canvas/credentials`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiToken: VALID_TOKEN }),
    });
    expect(putNoHost.status).toBe(200);
    // Re-write credentials cleanly without canvasBaseUrl via DELETE + PUT
    await fetch(`${appBaseUrl}/api/canvas/credentials`, { method: 'DELETE' });
    const resetRes = await fetch(`${appBaseUrl}/api/canvas/credentials`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiToken: VALID_TOKEN }),
    });
    const resetStatus = (await resetRes.json()) as {
      hasSavedToken: boolean;
      canvasBaseUrl: string | null;
    };
    expect(resetStatus.hasSavedToken).toBe(true);
    expect(resetStatus.canvasBaseUrl).toBe(mockCanvasOrigin);

    // GET /api/canvas/courses succeeds with NO ?baseUrl query param because it infers from assignments
    const coursesRes = await fetch(`${appBaseUrl}/api/canvas/courses`);
    expect(coursesRes.status).toBe(200);
    const body = (await coursesRes.json()) as { courses: CanvasCourseSummary[]; baseUrl: string };
    expect(body.baseUrl).toBe(mockCanvasOrigin);
    expect(body.courses.map((c) => c.id)).toEqual(['501', '503']);

    // PUT /api/canvas/credentials with only canvasBaseUrl updates host without clearing token
    const updateHostRes = await fetch(`${appBaseUrl}/api/canvas/credentials`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ canvasBaseUrl: mockCanvasOrigin }),
    });
    expect(updateHostRes.status).toBe(200);
    const updatedStatus = (await updateHostRes.json()) as { hasSavedToken: boolean };
    expect(updatedStatus.hasSavedToken).toBe(true);
  }, 30_000);

  it('stores, serves, and updates written Answer Key text and PDF/image files', async () => {
    const form = new FormData();
    form.append('name', 'Written With Key');
    form.append('assignmentType', 'written');
    form.append('dueDate', '2026-12-10T16:59:00.000Z');
    form.append('maxScore', '15');
    form.append('canvasAssignmentUrl', `${mockCanvasOrigin}/courses/501/assignments/801`);
    form.append('answerKeyText', 'Initial key rubric line');
    form.append('answerKeyFiles', new Blob([PDF_BYTES], { type: 'application/pdf' }), 'key.pdf');
    form.append('answerKeyFiles', new Blob([JPG_BYTES], { type: 'image/jpeg' }), 'key-photo.jpg');

    const setupRes = await fetch(`${appBaseUrl}/api/setup/canvas`, {
      method: 'POST',
      body: form,
    });
    expect(setupRes.status).toBe(200);
    const state = (await setupRes.json()) as AppStatePayload;
    const asgId = state.assignment!.id;

    expect(state.assignment!.answerKeyText).toBe('Initial key rubric line');
    expect(state.assignment!.answerKeyFiles).toEqual(['key.pdf', 'key-photo.jpg']);

    // Verify key PDF file is served via /files/:id/answer-key/:name
    const keyFileRes = await fetch(`${appBaseUrl}/files/${asgId}/answer-key/key.pdf`);
    expect(keyFileRes.status).toBe(200);
    const downloadedPdf = Buffer.from(await keyFileRes.arrayBuffer());
    expect(downloadedPdf).toEqual(PDF_BYTES);

    // Update text, remove key.pdf, and add key-diagram.png via POST /api/assignments/:id/answer-key
    const updateForm = new FormData();
    updateForm.append('answerKeyText', 'Updated key rubric line');
    updateForm.append('removeFiles', JSON.stringify(['key.pdf']));
    updateForm.append(
      'answerKeyFiles',
      new Blob([INNER_PNG_BYTES], { type: 'image/png' }),
      'key-diagram.png'
    );

    const updateRes = await fetch(`${appBaseUrl}/api/assignments/${asgId}/answer-key`, {
      method: 'POST',
      body: updateForm,
    });
    expect(updateRes.status).toBe(200);
    const updatedState = (await updateRes.json()) as AppStatePayload;
    expect(updatedState.assignment!.answerKeyText).toBe('Updated key rubric line');
    expect(updatedState.assignment!.answerKeyFiles).toEqual(['key-photo.jpg', 'key-diagram.png']);

    // Removed key.pdf returns 404
    const removedRes = await fetch(`${appBaseUrl}/files/${asgId}/answer-key/key.pdf`);
    expect(removedRes.status).toBe(404);
  }, 30_000);

  it('backfills missing courseName on existing Canvas-linked assignments during GET /api/state without changing updatedAt', async () => {
    const initialStateRes = await fetch(`${appBaseUrl}/api/state`);
    expect(initialStateRes.status).toBe(200);
    const initialState = (await initialStateRes.json()) as AppStatePayload;
    const targetId = initialState.activeAssignmentId!;
    const asgPath = path.join(tmpWorkspaceDir, 'assignments', targetId, 'assignment.json');
    const raw = JSON.parse(await fs.readFile(asgPath, 'utf-8')) as Record<string, unknown>;

    const fixedUpdatedAt = '2026-12-01T12:34:56.000Z';
    delete raw.courseName;
    raw.updatedAt = fixedUpdatedAt;
    await fs.writeFile(asgPath, JSON.stringify(raw, null, 2), 'utf-8');

    const stateRes = await fetch(`${appBaseUrl}/api/state`);
    expect(stateRes.status).toBe(200);
    const state = (await stateRes.json()) as AppStatePayload;

    expect(state.assignment?.courseName).toBe('953102 — Object Oriented Programming');
    expect(state.assignments.find((a) => a.id === targetId)?.courseName).toBe(
      '953102 — Object Oriented Programming'
    );

    const persisted = JSON.parse(await fs.readFile(asgPath, 'utf-8')) as Record<string, unknown>;
    expect(persisted.courseName).toBe('953102 — Object Oriented Programming');
    expect(persisted.updatedAt).toBe(fixedUpdatedAt);
  }, 30_000);
});
