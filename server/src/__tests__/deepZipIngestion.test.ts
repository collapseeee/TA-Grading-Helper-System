import AdmZip from 'adm-zip';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { crc32 } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { app } from '../index.js';
import type { AppStatePayload } from '../types.js';

const execFileAsync = promisify(execFile);

let tmpWorkspaceDir = '';
let server: Server;
let baseUrl = '';

function buildRar4StoredArchive(relFilePath: string, content: string): Buffer {
  const marker = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]);

  const arcHdr = Buffer.alloc(13);
  arcHdr[2] = 0x73;
  arcHdr.writeUInt16LE(13, 5);
  arcHdr.writeUInt16LE(crc32(arcHdr.subarray(2)) & 0xffff, 0);

  const nameBytes = Buffer.from(relFilePath, 'utf-8');
  const dataBytes = Buffer.from(content, 'utf-8');
  const fileHdr = Buffer.alloc(32 + nameBytes.length);
  fileHdr[2] = 0x74;
  fileHdr.writeUInt16LE(0x8000, 3); // ADD_SIZE present
  fileHdr.writeUInt16LE(fileHdr.length, 5);
  fileHdr.writeUInt32LE(dataBytes.length, 7);
  fileHdr.writeUInt32LE(dataBytes.length, 11);
  fileHdr[15] = 0x02;
  fileHdr.writeUInt32LE(crc32(dataBytes) >>> 0, 16);
  fileHdr.writeUInt32LE(0x5a000000, 20);
  fileHdr[24] = 29;
  fileHdr[25] = 0x30; // Store method
  fileHdr.writeUInt16LE(nameBytes.length, 26);
  fileHdr.writeUInt32LE(0x20, 28);
  nameBytes.copy(fileHdr, 32);
  fileHdr.writeUInt16LE(crc32(fileHdr.subarray(2)) & 0xffff, 0);

  const endHdr = Buffer.from([0x00, 0x00, 0x7b, 0x00, 0x40, 0x07, 0x00]);
  endHdr.writeUInt16LE(crc32(endHdr.subarray(2)) & 0xffff, 0);

  return Buffer.concat([marker, arcHdr, fileHdr, dataBytes, endHdr]);
}

describe('Deep directory levels inside student .zip submissions', () => {
  beforeAll(async () => {
    tmpWorkspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'taghs-deepzip-test-'));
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

  it('extracts, compiles, and grades .java inside deeply nested folders, nested zips, VS Code boilerplate + src/T1, build/, and duplicate basenames', async () => {
    const outer = new AdmZip();

    // 1. Deeply nested directory (11+ levels) with sibling README, screenshot, trailing space dir, and macOS ._ junk
    const zip1 = new AdmZip();
    zip1.addFile('Lab/README.md', Buffer.from('# Lab', 'utf-8'));
    zip1.addFile('Lab/screenshot.png', Buffer.from('89504e470d0a1a0a', 'hex'));
    zip1.addFile('Lab/._Main.java', Buffer.from([0x00, 0x05, 0x16, 0x07]));
    zip1.addFile(
      'Lab/a/b/c/d/e/f/g/h/i /src/com/deep/Main.java',
      Buffer.from(
        `package com.deep;
import java.nio.file.*;
public class Main {
  public static void main(String[] args) throws Exception {
    System.out.println(Files.readString(Path.of("t1.csv")).trim());
  }
}
`,
        'utf-8'
      )
    );
    outer.addFile('submissions/692115001DeepUser_101_201_Deep.zip', zip1.toBuffer());

    // 2. Double-nested .zip inside a deep directory
    const innerZip2 = new AdmZip();
    innerZip2.addFile(
      'project/src/Main.java',
      Buffer.from(
        `public class Main {
  public static void main(String[] args) {
    System.out.println("CSV_DATA_OK");
  }
}
`,
        'utf-8'
      )
    );
    const zip2 = new AdmZip();
    zip2.addFile('outer/sub/nested/inner.zip', innerZip2.toBuffer());
    outer.addFile('submissions/692115002NestedZip_102_202_Archive.zip', zip2.toBuffer());

    // 3. VS Code template boilerplate src/App.java + real code in deeper src/T1/Main.java with escaped backslash CSV path
    const zip3 = new AdmZip();
    zip3.addFile('ADTTutorial01/README.md', Buffer.from('readme', 'utf-8'));
    zip3.addFile(
      'ADTTutorial01/src/App.java',
      Buffer.from(
        `public class App {
  public static void main(String[] args) throws Exception {
    System.out.println("Hello, World!");
  }
}
`,
        'utf-8'
      )
    );
    zip3.addFile(
      'ADTTutorial01/src/T1/Main.java',
      Buffer.from(
        `package T1;
import java.nio.file.*;
public class Main {
  public static void main(String[] args) throws Exception {
    System.out.println(Files.readString(Path.of("src\\\\T1\\\\t1.csv")).trim());
  }
}
`,
        'utf-8'
      )
    );
    zip3.addFile('ADTTutorial01/src/T1/t1.csv', Buffer.from('TAMPERED', 'utf-8'));
    outer.addFile('submissions/692115003VsCode_103_203_ADTTutorial01.zip', zip3.toBuffer());

    // 4. Student .java inside a folder named build/ + duplicate Main.java (backup vs src)
    const zip4 = new AdmZip();
    zip4.addFile('build/ignored.class', Buffer.from('classbytes', 'utf-8'));
    zip4.addFile(
      'backup/Main.java',
      Buffer.from(
        `public class Main {
  public static void main(String[] args) {
    System.out.println("OLD_BACKUP");
  }
}
`,
        'utf-8'
      )
    );
    zip4.addFile(
      'build/src/Main.java',
      Buffer.from(
        `public class Main {
  public static void main(String[] args) {
    System.out.println("CSV_DATA_OK");
  }
}
`,
        'utf-8'
      )
    );
    outer.addFile('submissions/692115004BuildDup_104_204_Work.zip', zip4.toBuffer());

    const form = new FormData();
    form.append('name', 'Deep Zip Lab');
    form.append('dueDate', new Date().toISOString());
    form.append('maxScore', '10');
    form.append('expectedOutput', 'CSV_DATA_OK');
    form.append('authoritativeCsvName', 't1.csv');
    form.append('cliArgs', '');
    form.append('stdinInput', '');
    form.append('timeoutMs', '5000');
    form.append('normalizeWhitespace', 'true');
    form.append('submissionZip', new Blob([outer.toBuffer()]), 'submissions.zip');
    form.append('referenceCsv', new Blob([Buffer.from('CSV_DATA_OK\n', 'utf-8')]), 't1.csv');

    const res = await fetch(`${baseUrl}/api/setup`, { method: 'POST', body: form });
    expect(res.status).toBe(200);
    const state = (await res.json()) as AppStatePayload;
    const byId = Object.fromEntries(state.students.map((s) => [s.studentId, s]));

    // 1. Deep multi-level folder + macOS ._ ignored
    expect(byId['692115001'].javaFiles.some((f) => f.includes('._Main.java'))).toBe(false);
    expect(byId['692115001'].selectedMainClass).toBe('com.deep.Main');
    expect(byId['692115001'].status).toBe('CORRECT');
    expect(byId['692115001'].score).toBe(10);

    // 2. Double-nested .zip inside deep directory
    expect(byId['692115002'].selectedMainClass).toBe('Main');
    expect(byId['692115002'].status).toBe('CORRECT');
    expect(byId['692115002'].score).toBe(10);

    // 3. VS Code boilerplate App.java deprioritized in favor of T1.Main + escaped backslash CSV injected
    expect(byId['692115003'].detectedMainClasses).toEqual(['T1.Main', 'App']);
    expect(byId['692115003'].selectedMainClass).toBe('T1.Main');
    expect(byId['692115003'].status).toBe('CORRECT');
    expect(byId['692115003'].score).toBe(10);

    // 4. .java inside build/ preserved, .class ignored, duplicate Main.java prefers src/Main.java without javac error
    expect(byId['692115004'].status).toBe('CORRECT');
    expect(byId['692115004'].score).toBe(10);
  }, 30_000);

  it('handles .zip -> folder -> .java, .tar.gz archives, misnamed archives via bsdtar fallback, and flags corrupt archives', async () => {
    const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'taghs-tgz-build-'));
    try {
      const folderDir = path.join(scratch, 'folder', 'sub');
      await fs.mkdir(folderDir, { recursive: true });
      await fs.writeFile(
        path.join(folderDir, 'Main.java'),
        `public class Main {
  public static void main(String[] args) {
    System.out.println("TAR_OK");
  }
}
`,
        'utf-8'
      );

      const tgzPath = path.join(scratch, 'student.tar.gz');
      await execFileAsync('tar', ['-czf', tgzPath, '-C', scratch, 'folder']);
      const tgzBuf = await fs.readFile(tgzPath);

      const outer = new AdmZip();

      // A. Direct .zip -> folder -> .java (no package, no sibling files)
      const simpleZip = new AdmZip();
      simpleZip.addFile(
        'LabFolder/Main.java',
        Buffer.from(
          `public class Main {
  public static void main(String[] args) {
    System.out.println("TAR_OK");
  }
}
`,
          'utf-8'
        )
      );
      outer.addFile('submissions/692115009_109_209_Lab.zip', simpleZip.toBuffer());

      // B. Student submitted .tar.gz archive
      outer.addFile('submissions/692115010TarUser_110_210_Work.tar.gz', tgzBuf);

      // C. Student submitted a .tar.gz buffer renamed as .zip (AdmZip fails -> bsdtar fallback)
      outer.addFile('submissions/692115011Misnamed_111_211_Misnamed.zip', tgzBuf);

      // D. Corrupt archive -> explicit extraction warning in comment
      outer.addFile(
        'submissions/692115012Corrupt_112_212_Broken.zip',
        Buffer.from('NOT_A_REAL_ARCHIVE_PAYLOAD', 'utf-8')
      );

      const form = new FormData();
      form.append('name', 'Archive Fallback Lab');
      form.append('dueDate', new Date().toISOString());
      form.append('maxScore', '10');
      form.append('expectedOutput', 'TAR_OK');
      form.append('cliArgs', '');
      form.append('stdinInput', '');
      form.append('timeoutMs', '5000');
      form.append('normalizeWhitespace', 'true');
      form.append('submissionZip', new Blob([outer.toBuffer()]), 'submissions.zip');

      const res = await fetch(`${baseUrl}/api/setup`, { method: 'POST', body: form });
      expect(res.status).toBe(200);
      const state = (await res.json()) as AppStatePayload;
      const byId = Object.fromEntries(state.students.map((s) => [s.studentId, s]));

      expect(byId['692115009'].javaFiles).toEqual(['Main.java']);
      expect(byId['692115009'].status).toBe('CORRECT');

      expect(byId['692115010'].javaFiles).toEqual(['Main.java']);
      expect(byId['692115010'].status).toBe('CORRECT');

      expect(byId['692115011'].javaFiles).toEqual(['Main.java']);
      expect(byId['692115011'].status).toBe('CORRECT');

      expect(byId['692115012'].status).toBe('COMPILE_ERROR');
      expect(byId['692115012'].comment).toContain('Failed to extract archive');
    } finally {
      await fs.rm(scratch, { recursive: true, force: true });
    }
  }, 30_000);

  it('extracts .rar submissions (including nested folders and .rar misnamed as .zip) via node-unrar-js', async () => {
    const rarBuf = buildRar4StoredArchive(
      'TestFolder/sub/Main.java',
      `public class Main {
  public static void main(String[] args) {
    System.out.println("RAR_OK");
  }
}
`
    );

    const outer = new AdmZip();
    outer.addFile('submissions/692115039Test_113_213_Test.rar', rarBuf);
    outer.addFile('submissions/692115014MisnamedRar_114_214_RarAsZip.zip', rarBuf);

    const form = new FormData();
    form.append('name', 'RAR Extraction Lab');
    form.append('dueDate', new Date().toISOString());
    form.append('maxScore', '10');
    form.append('expectedOutput', 'RAR_OK');
    form.append('cliArgs', '');
    form.append('stdinInput', '');
    form.append('timeoutMs', '5000');
    form.append('normalizeWhitespace', 'true');
    form.append('submissionZip', new Blob([outer.toBuffer()]), 'submissions.zip');

    const res = await fetch(`${baseUrl}/api/setup`, { method: 'POST', body: form });
    expect(res.status).toBe(200);
    const state = (await res.json()) as AppStatePayload;
    const byId = Object.fromEntries(state.students.map((s) => [s.studentId, s]));

    expect(byId['692115039'].javaFiles).toEqual(['Main.java']);
    expect(byId['692115039'].status).toBe('CORRECT');
    expect(byId['692115039'].score).toBe(10);

    expect(byId['692115014'].javaFiles).toEqual(['Main.java']);
    expect(byId['692115014'].status).toBe('CORRECT');
    expect(byId['692115014'].score).toBe(10);
  }, 30_000);
});
