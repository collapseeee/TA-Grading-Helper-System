import AdmZip from 'adm-zip';
import fs from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyLatePenalty } from '../evaluator.js';
import { app } from '../index.js';
import type { AppStatePayload, StudentSubmission } from '../types.js';

let tmpWorkspaceDir = '';
let server: Server;
let baseUrl = '';

function makeJava(output: string): string {
  return `public class Main {
  public static void main(String[] args) {
    System.out.println("${output}");
  }
}
`;
}

describe('Automatic late judgement (-25% <= 1 week, -50% > 1 week)', () => {
  const dueDate = new Date('2026-12-01T16:59:00.000Z');
  const dueMs = dueDate.getTime();
  const DAY_MS = 24 * 60 * 60 * 1000;

  let zipAssignmentId = '';

  beforeAll(async () => {
    tmpWorkspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'taghs-late-test-'));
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

  it('rounds 25% and 50% deductions to 2 decimal places', () => {
    expect(applyLatePenalty(10, 'WEEK_1')).toBe(7.5);
    expect(applyLatePenalty(10, 'OVER_WEEK_1')).toBe(5);
    expect(applyLatePenalty(5, 'WEEK_1')).toBe(3.75);
    expect(applyLatePenalty(7, 'WEEK_1')).toBe(5.25);
    expect(applyLatePenalty(8, 'NONE')).toBe(8);
  });

  it('auto-deducts -25% (<=1 week), -50% (>1 week), and defaults fallback _LATE_ to -25% on ZIP upload', async () => {
    const zip = new AdmZip();

    const addTimedEntry = (entryPath: string, content: string, timestampMs: number) => {
      zip.addFile(entryPath, Buffer.from(content, 'utf-8'));
      const entry = zip.getEntry(entryPath);
      if (entry) {
        entry.header.time = new Date(timestampMs);
      }
    };

    // 001: On-time CORRECT
    addTimedEntry(
      'submissions/692115001Alice_101_201_Main.java',
      makeJava('OK'),
      dueMs - DAY_MS
    );

    // 002: _LATE_ by 3 days (<= 1 week) CORRECT -> -25% (7.5/10)
    addTimedEntry(
      'submissions/692115002Bob_LATE_102_202_Main.java',
      makeJava('OK'),
      dueMs + 3 * DAY_MS
    );

    // 003: _LATE_ by 10 days (> 1 week) CORRECT -> -50% (5/10)
    addTimedEntry(
      'submissions/692115003Carol_LATE_103_203_Main.java',
      makeJava('OK'),
      dueMs + 10 * DAY_MS
    );

    // 004: _LATE_ with timestamp <= dueDate (fallback) CORRECT -> -25% (7.5/10)
    addTimedEntry(
      'submissions/692115004Dave_LATE_104_204_Main.java',
      makeJava('OK'),
      dueMs - 60_000
    );

    // 005: _LATE_ by 2 days with wrong output -> PENDING, score null, tier WEEK_1
    addTimedEntry(
      'submissions/692115005Eve_LATE_105_205_Main.java',
      makeJava('WRONG'),
      dueMs + 2 * DAY_MS
    );

    const form = new FormData();
    form.append('name', 'Late Penalty ZIP Lab');
    form.append('dueDate', dueDate.toISOString());
    form.append('maxScore', '10');
    form.append('expectedOutput', 'OK');
    form.append('cliArgs', '');
    form.append('stdinInput', '');
    form.append('timeoutMs', '5000');
    form.append('normalizeWhitespace', 'true');
    form.append('submissionZip', new Blob([zip.toBuffer()]), 'submissions.zip');

    const res = await fetch(`${baseUrl}/api/setup`, { method: 'POST', body: form });
    expect(res.status).toBe(200);
    const state = (await res.json()) as AppStatePayload;
    zipAssignmentId = state.assignment!.id;

    const byId = Object.fromEntries(state.students.map((s) => [s.studentId, s]));

    expect(byId['692115001'].status).toBe('CORRECT');
    expect(byId['692115001'].latePenaltyTier).toBe('NONE');
    expect(byId['692115001'].score).toBe(10);
    expect(byId['692115001'].comment).toBe('');

    expect(byId['692115002'].status).toBe('CORRECT');
    expect(byId['692115002'].isCanvasLate).toBe(true);
    expect(byId['692115002'].latePenaltyTier).toBe('WEEK_1');
    expect(byId['692115002'].score).toBe(7.5);
    expect(byId['692115002'].comment).toBe('[Late submission: -25% (≤ 1 week)]');

    expect(byId['692115003'].status).toBe('CORRECT');
    expect(byId['692115003'].isCanvasLate).toBe(true);
    expect(byId['692115003'].latePenaltyTier).toBe('OVER_WEEK_1');
    expect(byId['692115003'].score).toBe(5);
    expect(byId['692115003'].comment).toBe('[Late submission: -50% (> 1 week)]');

    expect(byId['692115004'].status).toBe('CORRECT');
    expect(byId['692115004'].latePenaltyTier).toBe('WEEK_1');
    expect(byId['692115004'].score).toBe(7.5);
    expect(byId['692115004'].comment).toBe('[Late submission: -25% (≤ 1 week)]');

    expect(byId['692115005'].status).toBe('PENDING');
    expect(byId['692115005'].latePenaltyTier).toBe('WEEK_1');
    expect(byId['692115005'].score).toBeNull();
  }, 30_000);

  it('uses submissionLastModified on unzipped folder uploads to pick -25% vs -50%', async () => {
    const form = new FormData();
    form.append('name', 'Late Penalty Folder Lab');
    form.append('dueDate', dueDate.toISOString());
    form.append('maxScore', '10');
    form.append('expectedOutput', 'OK');
    form.append('cliArgs', '');
    form.append('stdinInput', '');
    form.append('timeoutMs', '5000');

    form.append(
      'submissionPaths',
      JSON.stringify([
        'root/692115011_LATE_201_301_Main.java',
        'root/692115012_LATE_202_302_Main.java',
      ])
    );
    form.append(
      'submissionLastModified',
      JSON.stringify([dueMs + 9 * DAY_MS, dueMs + 1 * DAY_MS])
    );
    form.append('submissionFiles', new Blob([Buffer.from(makeJava('OK'), 'utf-8')]), 'Main.java');
    form.append('submissionFiles', new Blob([Buffer.from(makeJava('OK'), 'utf-8')]), 'Main.java');

    const res = await fetch(`${baseUrl}/api/setup`, { method: 'POST', body: form });
    expect(res.status).toBe(200);
    const state = (await res.json()) as AppStatePayload;
    const byId = Object.fromEntries(state.students.map((s) => [s.studentId, s]));

    expect(byId['692115011'].latePenaltyTier).toBe('OVER_WEEK_1');
    expect(byId['692115011'].score).toBe(5);
    expect(byId['692115012'].latePenaltyTier).toBe('WEEK_1');
    expect(byId['692115012'].score).toBe(7.5);
  }, 30_000);

  it('recalculates score & replaces late note cleanly on manual tier change and preserves manual tier across reruns', async () => {
    // Switch 692115002 from WEEK_1 (-25%) -> OVER_WEEK_1 (-50%)
    const toOverWeek = (await (
      await fetch(`${baseUrl}/api/students/692115002/grade`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          assignmentId: zipAssignmentId,
          latePenaltyTier: 'OVER_WEEK_1',
        }),
      })
    ).json()) as { student: StudentSubmission };

    expect(toOverWeek.student.latePenaltyTier).toBe('OVER_WEEK_1');
    expect(toOverWeek.student.latePenaltyManual).toBe(true);
    expect(toOverWeek.student.score).toBe(5);
    expect(toOverWeek.student.comment).toBe('[Late submission: -50% (> 1 week)]');

    // Rerun must respect manual override rather than reverting to WEEK_1
    const rerunRes = (await (
      await fetch(`${baseUrl}/api/students/692115002/rerun`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assignmentId: zipAssignmentId }),
      })
    ).json()) as { student: StudentSubmission };

    expect(rerunRes.student.latePenaltyTier).toBe('OVER_WEEK_1');
    expect(rerunRes.student.score).toBe(5);
    expect(rerunRes.student.comment).toBe('[Late submission: -50% (> 1 week)]');

    // Waive penalty -> restores full mark and removes late note
    const waived = (await (
      await fetch(`${baseUrl}/api/students/692115002/grade`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          assignmentId: zipAssignmentId,
          latePenaltyTier: 'NONE',
        }),
      })
    ).json()) as { student: StudentSubmission };

    expect(waived.student.latePenaltyTier).toBe('NONE');
    expect(waived.student.score).toBe(10);
    expect(waived.student.comment).toBe('');

    // PENDING late student manual grading does not double-deduct
    const manualPending = (await (
      await fetch(`${baseUrl}/api/students/692115005/grade`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          assignmentId: zipAssignmentId,
          score: 6,
          status: 'PENDING',
          comment: 'Minor bug\n[Late submission: -25% (≤ 1 week)]',
          latePenaltyTier: 'WEEK_1',
        }),
      })
    ).json()) as { student: StudentSubmission };

    expect(manualPending.student.status).toBe('REVIEWED');
    expect(manualPending.student.score).toBe(6);
    expect(manualPending.student.latePenaltyTier).toBe('WEEK_1');
  }, 30_000);
});
