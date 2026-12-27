import http, { type Server } from 'node:http';
import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { app } from '../index.js';
import type { AppStatePayload, AssignmentConfig, AssignmentSummary } from '../types.js';

let tmpWorkspaceDir = '';
let server: Server;
let baseUrl = '';
const PREV_WORKSPACE = process.env.TAGHS_WORKSPACE_DIR;

describe('Assignment card notes (PATCH /api/assignments/:id/note)', () => {
  const assignmentId = 'legacy-lab-1';

  beforeAll(async () => {
    tmpWorkspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'taghs-note-test-'));
    process.env.TAGHS_WORKSPACE_DIR = tmpWorkspaceDir;

    const asgDir = path.join(tmpWorkspaceDir, 'assignments', assignmentId);
    await fs.mkdir(asgDir, { recursive: true });
    await fs.writeFile(
      path.join(tmpWorkspaceDir, 'index.json'),
      JSON.stringify({ activeAssignmentId: assignmentId, assignmentIds: [assignmentId] }, null, 2),
      'utf-8'
    );
    const legacyConfig: AssignmentConfig = {
      id: assignmentId,
      name: 'Legacy Lab 1',
      courseName: '953102 — OOP',
      assignmentType: 'coding',
      dueDate: '2026-12-30T16:59:00.000Z',
      maxScore: 10,
      expectedOutput: 'OK',
      authoritativeCsvName: '',
      hasReferenceCsv: false,
      cliArgs: [],
      stdinInput: '',
      timeoutMs: 5000,
      normalizeWhitespace: true,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };
    await fs.writeFile(
      path.join(asgDir, 'assignment.json'),
      JSON.stringify(legacyConfig, null, 2),
      'utf-8'
    );
    await fs.writeFile(path.join(asgDir, 'grades.json'), '{}', 'utf-8');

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

  it('loads legacy assignments without note cleanly, then adds, edits, and deletes notes atomically', async () => {
    // 1. Legacy load (no note field)
    const initialRes = await fetch(`${baseUrl}/api/assignments`);
    expect(initialRes.status).toBe(200);
    const initialBody = (await initialRes.json()) as { assignments: AssignmentSummary[] };
    expect(initialBody.assignments).toHaveLength(1);
    expect(initialBody.assignments[0].note).toBeUndefined();

    // 2. Validation errors
    const badTypeRes = await fetch(`${baseUrl}/api/assignments/${assignmentId}/note`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 12345 }),
    });
    expect(badTypeRes.status).toBe(400);

    const notFoundRes = await fetch(`${baseUrl}/api/assignments/nonexistent/note`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'Hello' }),
    });
    expect(notFoundRes.status).toBe(404);

    // 3. Add multi-line note with trailing spaces/newlines
    const addRes = await fetch(`${baseUrl}/api/assignments/${assignmentId}/note`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'Checked 15/30 students   \r\nAsk Ajarn about Q2\t\n\n' }),
    });
    expect(addRes.status).toBe(200);
    const added = (await addRes.json()) as {
      assignment: AssignmentConfig;
      summary: AssignmentSummary;
    };
    expect(added.assignment.note).toBe('Checked 15/30 students\nAsk Ajarn about Q2');
    expect(added.summary.note).toBe('Checked 15/30 students\nAsk Ajarn about Q2');

    // Verify persisted on disk and returned by GET /api/assignments & GET /api/state
    const diskConfig = JSON.parse(
      await fs.readFile(path.join(tmpWorkspaceDir, 'assignments', assignmentId, 'assignment.json'), 'utf-8')
    ) as AssignmentConfig;
    expect(diskConfig.note).toBe('Checked 15/30 students\nAsk Ajarn about Q2');

    const stateRes = await fetch(`${baseUrl}/api/state`);
    const state = (await stateRes.json()) as AppStatePayload;
    expect(state.assignment?.note).toBe('Checked 15/30 students\nAsk Ajarn about Q2');
    expect(state.assignments[0].note).toBe('Checked 15/30 students\nAsk Ajarn about Q2');

    // 4. Edit note
    const editRes = await fetch(`${baseUrl}/api/assignments/${assignmentId}/note`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'Done grading all 30!' }),
    });
    expect(editRes.status).toBe(200);
    const edited = (await editRes.json()) as { summary: AssignmentSummary };
    expect(edited.summary.note).toBe('Done grading all 30!');

    // 5. Clear note via whitespace-only string
    const clearWsRes = await fetch(`${baseUrl}/api/assignments/${assignmentId}/note`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: '   \n\t  ' }),
    });
    expect(clearWsRes.status).toBe(200);
    const clearedWs = (await clearWsRes.json()) as {
      assignment: AssignmentConfig;
      summary: AssignmentSummary;
    };
    expect(clearedWs.assignment.note).toBeUndefined();
    expect(clearedWs.summary.note).toBeUndefined();

    const listAfterClear = (await (await fetch(`${baseUrl}/api/assignments`)).json()) as {
      assignments: AssignmentSummary[];
    };
    expect(listAfterClear.assignments[0].note).toBeUndefined();

    // 6. Add again then delete with empty string ""
    await fetch(`${baseUrl}/api/assignments/${assignmentId}/note`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'Temp note' }),
    });
    const delRes = await fetch(`${baseUrl}/api/assignments/${assignmentId}/note`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: '' }),
    });
    expect(delRes.status).toBe(200);
    const deleted = (await delRes.json()) as {
      assignment: AssignmentConfig;
      summary: AssignmentSummary;
    };
    expect(deleted.assignment.note).toBeUndefined();
    expect(deleted.summary.note).toBeUndefined();
  });
});
