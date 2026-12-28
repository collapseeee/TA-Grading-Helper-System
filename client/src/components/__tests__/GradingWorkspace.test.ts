import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssignmentConfig, StudentSubmission } from '../../types';
import { formatDateTime24 } from '../../utils/deadline';
import GradingWorkspace from '../GradingWorkspace.vue';

const mockApi = vi.hoisted(() => ({
  fetchStudentCanvasSubmission: vi.fn(),
  fetchStudentSource: vi.fn(),
  saveStudentSource: vi.fn(),
  renameStudentFile: vi.fn(),
  updateStudentGrade: vi.fn(),
  rerunStudent: vi.fn(),
  markStudentFixing: vi.fn(),
  getStudentFileUrl: vi.fn(
    (assignmentId: string, studentId: string, relPath: string) =>
      `/files/${assignmentId}/students/${studentId}/${relPath}`
  ),
  getAnswerKeyFileUrl: vi.fn(
    (assignmentId: string, fileName: string) =>
      `/files/${assignmentId}/answer-key/${encodeURIComponent(fileName)}`
  ),
}));

vi.mock('../../api/client', () => mockApi);

const ASSIGNMENT: AssignmentConfig = {
  id: 'asg-1',
  name: 'Lab 1',
  dueDate: '2026-12-10T16:59:00.000Z',
  maxScore: 10,
  expectedOutput: 'EXPECTED',
  authoritativeCsvName: '',
  hasReferenceCsv: false,
  cliArgs: [],
  stdinInput: '',
  timeoutMs: 5000,
  normalizeWhitespace: true,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

function makeStudent(overrides: Partial<StudentSubmission>): StudentSubmission {
  return {
    studentId: '692115001',
    studentName: 'Student',
    isCanvasLate: false,
    status: 'PENDING',
    javaFiles: ['Main.java', 'Helper.java'],
    csvFiles: [],
    imageFiles: ['output.png'],
    detectedMainClasses: ['Main'],
    selectedMainClass: 'Main',
    execution: {
      compileSuccess: true,
      compileStderr: '',
      stdout: 'ACTUAL',
      stderr: '',
      exitCode: 0,
      timedOut: false,
      durationMs: 25,
      executedAt: '2026-12-01T00:00:00.000Z',
    },
    resubmissionDeadline: null,
    score: null,
    comment: '',
    canvasSubmitted: false,
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

function createDeferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('GradingWorkspace per-student display and save isolation', () => {
  const studentA = makeStudent({
    studentId: '692115001',
    studentName: 'Alice',
    status: 'REVIEWED',
    score: 8,
    comment: 'Good work Alice',
  });

  const studentB = makeStudent({
    studentId: '692115002',
    studentName: 'Bob',
    status: 'PENDING',
    score: 5,
    comment: 'Needs fix Bob',
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.fetchStudentSource.mockImplementation(
      async (_asgId: string, studentId: string, file: string) => {
        if (studentId === '692115001') {
          return {
            file,
            content:
              file === 'Main.java'
                ? 'public class Main { /* STUDENT_A_CODE */ }'
                : 'public class Helper { /* STUDENT_A_HELPER */ }',
          };
        }
        return {
          file,
          content:
            file === 'Main.java'
              ? 'public class Main { /* STUDENT_B_CODE */ }'
              : 'public class Helper { /* STUDENT_B_HELPER */ }',
        };
      }
    );
  });

  it('displays each student’s own Java files, score, comment, and screenshot URL when switching', async () => {
    const wrapper = mount(GradingWorkspace, {
      props: {
        assignment: ASSIGNMENT,
        students: [studentA, studentB],
        selectedStudentId: '692115001',
      },
    });
    await flushPromises();

    // Student A rendered accurately
    expect(wrapper.text()).toContain('STUDENT_A_CODE');
    expect(wrapper.text()).not.toContain('STUDENT_B_CODE');
    const scoreInputA = wrapper.find('input[type="number"]').element as HTMLInputElement;
    const commentBoxA = wrapper.find('textarea[placeholder*="Feedback"]').element as HTMLTextAreaElement;
    expect(scoreInputA.value).toBe('8');
    expect(commentBoxA.value).toBe('Good work Alice');

    // Check Student A screenshot URL
    const screenshotsBtnA = wrapper
      .findAll('button')
      .find((b) => b.text().includes('Screenshots (1)'));
    await screenshotsBtnA!.trigger('click');
    const imgA = wrapper.find('img');
    expect(imgA.attributes('src')).toBe('/files/asg-1/students/692115001/output.png');

    // Switch to Student B
    await wrapper.setProps({ selectedStudentId: '692115002' });
    await flushPromises();

    expect(wrapper.text()).toContain('STUDENT_B_CODE');
    expect(wrapper.text()).not.toContain('STUDENT_A_CODE');
    const scoreInputB = wrapper.find('input[type="number"]').element as HTMLInputElement;
    const commentBoxB = wrapper.find('textarea[placeholder*="Feedback"]').element as HTMLTextAreaElement;
    expect(scoreInputB.value).toBe('5');
    expect(commentBoxB.value).toBe('Needs fix Bob');

    // Check Student B Helper.java tab & screenshot URL
    const helperBtnB = wrapper.findAll('button').find((b) => b.text().trim() === 'Helper.java');
    await helperBtnB!.trigger('click');
    await flushPromises();
    expect(wrapper.text()).toContain('STUDENT_B_HELPER');
    expect(wrapper.text()).not.toContain('STUDENT_A_HELPER');

    const screenshotsBtnB = wrapper
      .findAll('button')
      .find((b) => b.text().includes('Screenshots (1)'));
    await screenshotsBtnB!.trigger('click');
    const imgB = wrapper.find('img');
    expect(imgB.attributes('src')).toBe('/files/asg-1/students/692115002/output.png');
  });

  it('ignores stale fetchStudentSource response when switching students rapidly', async () => {
    const deferredA = createDeferred<{ file: string; content: string }>();
    const deferredB = createDeferred<{ file: string; content: string }>();

    mockApi.fetchStudentSource.mockImplementation((_asgId: string, studentId: string) => {
      return studentId === '692115001' ? deferredA.promise : deferredB.promise;
    });

    const wrapper = mount(GradingWorkspace, {
      props: {
        assignment: ASSIGNMENT,
        students: [studentA, studentB],
        selectedStudentId: '692115001',
      },
    });

    // Switch immediately to Student B before Student A's fetch finishes
    await wrapper.setProps({ selectedStudentId: '692115002' });

    // Student B finishes first
    deferredB.resolve({ file: 'Main.java', content: 'public class Main { /* STUDENT_B_CODE */ }' });
    await flushPromises();
    expect(wrapper.text()).toContain('STUDENT_B_CODE');

    // Now Student A's delayed response arrives — must NOT overwrite Student B's display
    deferredA.resolve({ file: 'Main.java', content: 'public class Main { /* STUDENT_A_CODE */ }' });
    await flushPromises();

    expect(wrapper.text()).toContain('STUDENT_B_CODE');
    expect(wrapper.text()).not.toContain('STUDENT_A_CODE');
  });

  it('saves score and comment to the exact currently selected student', async () => {
    const updatedB: StudentSubmission = {
      ...studentB,
      score: 7,
      status: 'REVIEWED',
      comment: 'Updated comment for Bob',
    };
    mockApi.updateStudentGrade.mockResolvedValueOnce({ student: updatedB });

    const wrapper = mount(GradingWorkspace, {
      props: {
        assignment: ASSIGNMENT,
        students: [studentA, studentB],
        selectedStudentId: '692115002',
      },
    });
    await flushPromises();

    await wrapper.find('input[type="number"]').setValue('7');
    await wrapper
      .find('textarea[placeholder*="Feedback"]')
      .setValue('Updated comment for Bob');

    const saveBtn = wrapper
      .findAll('button')
      .find((b) => b.text().includes('Save Grade & Comment'));
    await saveBtn!.trigger('click');
    await flushPromises();

    expect(mockApi.updateStudentGrade).toHaveBeenCalledTimes(1);
    expect(mockApi.updateStudentGrade).toHaveBeenCalledWith('asg-1', '692115002', {
      score: 7,
      status: 'PENDING',
      comment: 'Updated comment for Bob',
      canvasSubmitted: false,
    });

    const emitted = wrapper.emitted('student-updated');
    expect(emitted).toBeTruthy();
    expect((emitted![0][0] as StudentSubmission).studentId).toBe('692115002');
    expect((emitted![0][0] as StudentSubmission).comment).toBe('Updated comment for Bob');
  });

  it('displays the newly saved Java file content after editing and saving', async () => {
    const newCode = 'public class Main { /* SAVED_NEW_CODE */ }';
    const updatedA: StudentSubmission = {
      ...studentA,
      status: 'CORRECT',
      score: 10,
    };
    mockApi.saveStudentSource.mockResolvedValueOnce({ student: updatedA });

    const wrapper = mount(GradingWorkspace, {
      props: {
        assignment: ASSIGNMENT,
        students: [studentA, studentB],
        selectedStudentId: '692115001',
      },
    });
    await flushPromises();
    expect(wrapper.text()).toContain('STUDENT_A_CODE');

    // Toggle edit mode, modify code, and save
    const editBtn = wrapper
      .findAll('button')
      .find((b) => b.text().includes('Edit & Re-run'));
    await editBtn!.trigger('click');

    const codeEditor = wrapper.find('textarea[spellcheck="false"]');
    await codeEditor.setValue(newCode);

    const saveCodeBtn = wrapper
      .findAll('button')
      .find((b) => b.text().includes('Save & Re-run'));
    await saveCodeBtn!.trigger('click');
    await flushPromises();

    expect(mockApi.saveStudentSource).toHaveBeenCalledWith(
      'asg-1',
      '692115001',
      'Main.java',
      newCode
    );

    // Simulate parent updating the students prop with the returned student object
    await wrapper.setProps({ students: [updatedA, studentB] });
    await flushPromises();

    expect(wrapper.text()).toContain('SAVED_NEW_CODE');
    expect(wrapper.text()).not.toContain('STUDENT_A_CODE');
  });

  it('displays late badges and updates score + late note when changing late tier on a CORRECT student', async () => {
    const lateCorrect = makeStudent({
      studentId: '692115003',
      studentName: 'Carol',
      isCanvasLate: true,
      latePenaltyTier: 'WEEK_1',
      status: 'CORRECT',
      score: 7.5,
      comment: '[Late submission: -25% (≤ 1 week)]',
    });
    const updatedCarol: StudentSubmission = {
      ...lateCorrect,
      latePenaltyTier: 'OVER_WEEK_1',
      latePenaltyManual: true,
      score: 5,
      comment: '[Late submission: -50% (> 1 week)]',
    };
    mockApi.updateStudentGrade.mockResolvedValueOnce({ student: updatedCarol });

    const wrapper = mount(GradingWorkspace, {
      props: {
        assignment: ASSIGNMENT,
        students: [lateCorrect],
        selectedStudentId: '692115003',
      },
    });
    await flushPromises();

    expect(wrapper.text()).toContain('LATE -25%');
    expect(wrapper.text()).toContain('Late Judgement');

    const overWeekBtn = wrapper
      .findAll('button')
      .find((b) => b.text().includes('>1 wk (-50%)'));
    await overWeekBtn!.trigger('click');
    await flushPromises();

    expect(mockApi.updateStudentGrade).toHaveBeenCalledWith('asg-1', '692115003', {
      score: 5,
      status: 'CORRECT',
      comment: '[Late submission: -50% (> 1 week)]',
      canvasSubmitted: false,
      latePenaltyTier: 'OVER_WEEK_1',
    });
  });

  it('applies -25% quick-deduct button on a PENDING student without double-deducting on save', async () => {
    const latePending = makeStudent({
      studentId: '692115004',
      studentName: 'Dave',
      isCanvasLate: true,
      latePenaltyTier: 'WEEK_1',
      status: 'PENDING',
      score: null,
      comment: '',
    });
    mockApi.updateStudentGrade.mockResolvedValueOnce({
      student: {
        ...latePending,
        status: 'REVIEWED',
        score: 6,
        comment: '[Late submission: -25% (≤ 1 week)]',
      },
    });

    const wrapper = mount(GradingWorkspace, {
      props: {
        assignment: ASSIGNMENT,
        students: [latePending],
        selectedStudentId: '692115004',
      },
    });
    await flushPromises();

    await wrapper.find('input[type="number"]').setValue('8');
    const deduct25Btn = wrapper
      .findAll('button')
      .find((b) => b.text().trim() === '-25%');
    await deduct25Btn!.trigger('click');

    const scoreEl = wrapper.find('input[type="number"]').element as HTMLInputElement;
    const commentEl = wrapper.find('textarea[placeholder*="Feedback"]')
      .element as HTMLTextAreaElement;
    expect(scoreEl.value).toBe('6');
    expect(commentEl.value).toBe('[Late submission: -25% (≤ 1 week)]');

    const saveBtn = wrapper
      .findAll('button')
      .find((b) => b.text().includes('Save Grade & Comment'));
    await saveBtn!.trigger('click');
    await flushPromises();

    expect(mockApi.updateStudentGrade).toHaveBeenCalledWith('asg-1', '692115004', {
      score: 6,
      status: 'PENDING',
      comment: '[Late submission: -25% (≤ 1 week)]',
      canvasSubmitted: false,
      latePenaltyTier: 'WEEK_1',
    });
  });

  it('displays verified Canvas/resubmit 24h date-time and hides unverified file_mtime timestamps behind Sync Canvas CTA', async () => {
    const onTimeIso = '2026-12-08T14:05:00.000Z';
    const lateIso = '2026-12-11T16:45:00.000Z';
    const fileMtimeIso = '2026-12-16T09:20:52.000Z';
    const expectedOnTime = formatDateTime24(onTimeIso);
    const expectedLate = formatDateTime24(lateIso);

    expect(expectedOnTime).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(expectedLate).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);

    const onTimeStudent = makeStudent({
      studentId: '692115010',
      studentName: 'OnTime',
      submittedAt: onTimeIso,
      submittedAtSource: 'canvas_api',
    });
    const lateStudent = makeStudent({
      studentId: '692115011',
      studentName: 'LateOne',
      isCanvasLate: true,
      latePenaltyTier: 'WEEK_1',
      submittedAt: lateIso,
      submittedAtSource: 'canvas_api',
    });
    const unverifiedFileTimeStudent = makeStudent({
      studentId: '692115012',
      studentName: 'ArchiveOnlyTime',
      submittedAt: fileMtimeIso,
      submittedAtSource: 'file_mtime',
    });
    const missingTimeStudent = makeStudent({
      studentId: '692115013',
      studentName: 'NoTime',
      submittedAt: null,
    });

    const wrapper = mount(GradingWorkspace, {
      props: {
        assignment: ASSIGNMENT,
        students: [onTimeStudent, lateStudent, unverifiedFileTimeStudent, missingTimeStudent],
        selectedStudentId: '692115010',
      },
    });
    await flushPromises();

    // Sidebar only renders verified canvas_api / resubmit timestamps (never misleading file_mtime)
    const sidebarTimestamps = wrapper.findAll('[data-testid="sidebar-submitted-at"]').map((n) => n.text().trim());
    expect(sidebarTimestamps).toEqual([expectedOnTime, expectedLate]);

    // Toolbar displays verified submitted date and time for on-time student
    expect(wrapper.get('[data-testid="student-submitted-at"]').text()).toContain(`Submitted ${expectedOnTime}`);
    expect(wrapper.find('[data-testid="sync-canvas-time-btn"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="late-submitted-at"]').exists()).toBe(false);

    // Switch to late student -> toolbar + Late Judgement both display 24h date and time
    await wrapper.setProps({ selectedStudentId: '692115011' });
    await flushPromises();

    expect(wrapper.get('[data-testid="student-submitted-at"]').text()).toContain(`Submitted ${expectedLate}`);
    expect(wrapper.get('[data-testid="late-submitted-at"]').text().trim()).toBe(expectedLate);

    // Switch to student with only archive file_mtime -> hides unverified timestamp & shows Sync Canvas CTA
    await wrapper.setProps({ selectedStudentId: '692115012' });
    await flushPromises();

    expect(wrapper.find('[data-testid="student-submitted-at"]').exists()).toBe(false);
    const syncBtn = wrapper.get('[data-testid="sync-canvas-time-btn"]');
    await syncBtn.trigger('click');
    expect(wrapper.emitted('open-canvas-sync')).toBeTruthy();

    // Switch to student without submittedAt -> badge omitted cleanly, Sync Canvas CTA shown
    await wrapper.setProps({ selectedStudentId: '692115013' });
    await flushPromises();

    expect(wrapper.find('[data-testid="student-submitted-at"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="sync-canvas-time-btn"]').exists()).toBe(true);
  });

  it('renders WrittenViewer with PDF, rotatable handwriting images, Canvas text entry, and MISSING state for written assignments', async () => {
    const writtenAssignment: AssignmentConfig = {
      ...ASSIGNMENT,
      id: 'written-1',
      name: 'Handwriting Exercise 1',
      assignmentType: 'written',
      expectedOutput: '',
      answerKeyText: 'Step 1: Apply Bayes theorem\nStep 2: P(A|B) = 0.75',
      answerKeyFiles: ['key-solution.pdf', 'key-diagram.png'],
    };

    const studentFiles = makeStudent({
      studentId: '692115020',
      studentName: 'Handwriter',
      status: 'PENDING',
      javaFiles: [],
      imageFiles: ['page1.jpg'],
      pdfFiles: ['solutions.pdf'],
      submittedAt: '2026-12-09T10:00:00.000Z',
      submittedAtSource: 'canvas_api',
      execution: null,
    });

    const studentText = makeStudent({
      studentId: '692115021',
      studentName: 'TextSubmitter',
      status: 'PENDING',
      javaFiles: [],
      imageFiles: [],
      pdfFiles: [],
      submittedText: 'Written explanation line 1',
      execution: null,
    });

    const studentMissing = makeStudent({
      studentId: '692115022',
      studentName: 'NoSubmit',
      status: 'MISSING',
      javaFiles: [],
      imageFiles: [],
      pdfFiles: [],
      execution: null,
    });

    const wrapper = mount(GradingWorkspace, {
      props: {
        assignment: writtenAssignment,
        students: [studentFiles, studentText, studentMissing],
        selectedStudentId: '692115020',
      },
    });
    await flushPromises();

    // WrittenViewer renders with side-by-side Answer Key pane and Java Re-run / Expected Outcome diff are hidden
    expect(wrapper.find('[data-testid="written-viewer"]').exists()).toBe(true);
    expect(wrapper.text()).not.toContain('Expected Outcome');
    expect(wrapper.text()).not.toContain('Re-run');

    expect(wrapper.find('[data-testid="student-answer-pane"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="answer-key-pane"]').exists()).toBe(true);
    // Student Answer must appear on the left/first, Answer Key on the right/second
    const sectionTestIds = wrapper
      .findAll('[data-testid="written-viewer"] section')
      .map((s) => s.attributes('data-testid'));
    expect(sectionTestIds).toEqual(['student-answer-pane', 'answer-key-pane']);
    // Key Text AND first uploaded key file render simultaneously on initial mount alongside Student Answer
    expect(wrapper.get('[data-testid="answer-key-text"]').text()).toContain(
      'Step 1: Apply Bayes theorem'
    );
    expect(wrapper.get('[data-testid="answer-key-pdf-frame"]').attributes('src')).toBe(
      '/files/written-1/answer-key/key-solution.pdf'
    );
    expect(wrapper.get('[data-testid="written-pdf-frame"]').attributes('src')).toBe(
      '/files/written-1/students/692115020/solutions.pdf'
    );

    // Switching key file tab renders image while keeping Key Text visible
    const keyImgTab = wrapper
      .findAll('[data-testid="answer-key-pane"] button')
      .find((b) => b.text().includes('key-diagram.png'));
    await keyImgTab!.trigger('click');
    expect(wrapper.get('[data-testid="answer-key-image"]').attributes('src')).toBe(
      '/files/written-1/answer-key/key-diagram.png'
    );
    expect(wrapper.get('[data-testid="answer-key-text"]').text()).toContain(
      'Step 1: Apply Bayes theorem'
    );

    // Toggle split layout mode (Side-by-Side <-> Top / Bottom)
    const layoutBtn = wrapper.get('[data-testid="toggle-key-layout-btn"]');
    expect(layoutBtn.text()).toContain('Side-by-Side');
    await layoutBtn.trigger('click');
    expect(layoutBtn.text()).toContain('Top / Bottom');
    await layoutBtn.trigger('click');
    expect(layoutBtn.text()).toContain('Side-by-Side');

    // Toggle Answer Key visibility
    await wrapper.get('[data-testid="toggle-answer-key-btn"]').trigger('click');
    expect(wrapper.find('[data-testid="answer-key-pane"]').exists()).toBe(false);
    await wrapper.get('[data-testid="toggle-answer-key-btn"]').trigger('click');
    expect(wrapper.find('[data-testid="answer-key-pane"]').exists()).toBe(true);

    // Edit Key emits open-settings
    await wrapper.get('[data-testid="edit-answer-key-btn"]').trigger('click');
    expect(wrapper.emitted('open-settings')).toBeTruthy();

    // Switch to handwriting image tab & test rotation button
    const imgTab = wrapper.findAll('button').find((b) => b.text().includes('page1.jpg'));
    await imgTab!.trigger('click');
    await flushPromises();

    await wrapper.get('[data-testid="rotate-right-btn"]').trigger('click');
    expect(wrapper.get('[data-testid="written-image"]').attributes('style')).toContain(
      'rotate(90deg)'
    );

    // Text submission renders safely
    await wrapper.setProps({ selectedStudentId: '692115021' });
    await flushPromises();
    expect(wrapper.get('[data-testid="written-canvas-text"]').text()).toContain(
      'Written explanation line 1'
    );

    // MISSING submission shows empty/missing notice
    await wrapper.setProps({ selectedStudentId: '692115022' });
    await flushPromises();
    expect(wrapper.find('[data-testid="written-missing-state"]').exists()).toBe(true);
  });

  it('defaults to Clean Output diff, toggles to Raw Stdout, and shows Interactive Input / Terminal Transcript tab', async () => {
    const prompt = '$> Enter the numbers: ';
    const finalLine = '$> Sorted array is: [25, 12, 4, 4, 2, 0, -3, -7, -10]';
    const rawStdout = `${prompt.repeat(3)}${finalLine}`;
    const transcript = [
      '$> Enter the numbers: 4',
      '$> Enter the numbers: -3',
      '$> Enter the numbers: <Enter>',
      finalLine,
    ].join('\n');

    const interactiveAssignment: AssignmentConfig = {
      ...ASSIGNMENT,
      stdinInput: '4\n-3\n\n',
      expectedOutput: finalLine,
      stripInteractivePrompts: true,
    };

    const student = makeStudent({
      studentId: '692115099',
      studentName: 'Interactive Student',
      status: 'CORRECT',
      score: 10,
      javaFiles: ['Main.java'],
      imageFiles: [],
      execution: {
        compileSuccess: true,
        compileStderr: '',
        stdout: rawStdout,
        rawStdout,
        cleanStdout: finalLine,
        interactiveTranscript: transcript,
        stderr: '',
        exitCode: 0,
        timedOut: false,
        durationMs: 42,
        executedAt: '2026-12-27T00:00:00.000Z',
      },
    });

    const wrapper = mount(GradingWorkspace, {
      props: {
        assignment: interactiveAssignment,
        students: [student],
        selectedStudentId: '692115099',
      },
    });
    await flushPromises();

    // Default Clean Output mode hides repeated prompt prefix from diff
    expect(wrapper.find('[data-testid="stdout-mode-clean"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="stdout-mode-raw"]').exists()).toBe(true);
    expect(wrapper.text()).not.toContain('$> Enter the numbers: $> Enter the numbers: ');
    expect(wrapper.text()).toContain(finalLine);

    // Toggle to Raw Stdout shows mashed prompt text
    await wrapper.get('[data-testid="stdout-mode-raw"]').trigger('click');
    expect(wrapper.text()).toContain('$> Enter the numbers: $> Enter the numbers: ');

    // Open Interactive Input / Terminal Transcript tab
    await wrapper.get('[data-testid="tab-transcript"]').trigger('click');
    const panel = wrapper.get('[data-testid="transcript-panel"]');
    expect(panel.text()).toContain('Fed stdin Input (3 lines)');
    expect(panel.text()).toContain('<Enter>');
    expect(wrapper.get('[data-testid="transcript-output"]').text()).toBe(transcript);
  });

  it('separates legacy execution records lacking cleanStdout immediately via client fallback', async () => {
    const prompt = '$> Enter the numbers: ';
    const finalLine = '$> Sorted array is: [25, 12, 4, 4, 2, 0, -3, -7, -10]';
    const rawStdout = `${prompt.repeat(4)}${finalLine}\r\n`;

    const legacyAssignment: AssignmentConfig = {
      ...ASSIGNMENT,
      stdinInput: '4\n-3\n25\n ',
      expectedOutput: finalLine,
      stripInteractivePrompts: undefined,
    };

    const legacyStudent = makeStudent({
      studentId: '692115031',
      studentName: 'Legacy Student',
      status: 'PENDING',
      score: null,
      javaFiles: ['Tutorial3.java'],
      imageFiles: [],
      execution: {
        compileSuccess: true,
        compileStderr: '',
        stdout: rawStdout,
        stderr: '',
        exitCode: 0,
        timedOut: false,
        durationMs: 173,
        executedAt: '2026-12-27T12:21:10.700Z',
      },
    });

    const wrapper = mount(GradingWorkspace, {
      props: {
        assignment: legacyAssignment,
        students: [legacyStudent],
        selectedStudentId: '692115031',
      },
    });
    await flushPromises();

    // Default Clean Output strips repeated prompts even on legacy execution objects
    expect(wrapper.text()).not.toContain('$> Enter the numbers: $> Enter the numbers: ');
    expect(wrapper.text()).toContain(finalLine);

    // Switching to Raw Stdout shows the original mashed output
    await wrapper.get('[data-testid="stdout-mode-raw"]').trigger('click');
    expect(wrapper.text()).toContain('$> Enter the numbers: $> Enter the numbers: ');

    // Transcript tab displays <Enter> for whitespace-only trailing stdin line and reconstructed transcript
    await wrapper.get('[data-testid="tab-transcript"]').trigger('click');
    expect(wrapper.get('[data-testid="transcript-panel"]').text()).toContain('<Enter>');
    expect(wrapper.get('[data-testid="transcript-output"]').text()).toBe(
      [
        '$> Enter the numbers: 4',
        '$> Enter the numbers: -3',
        '$> Enter the numbers: 25',
        '$> Enter the numbers: <Enter>',
        finalLine,
      ].join('\n')
    );
  });

  it('supports inline .java file rename with Escape cancel, error display, and success refresh', async () => {
    const initialStudent = makeStudent({
      studentId: '692115055',
      studentName: 'Rename Student',
      status: 'COMPILE_ERROR',
      score: null,
      javaFiles: ['Tutorial3(1).java'],
      imageFiles: [],
    });
    const renamedStudent = makeStudent({
      ...initialStudent,
      status: 'CORRECT',
      score: 10,
      javaFiles: ['Tutorial3.java'],
      selectedMainClass: 'Tutorial3',
      detectedMainClasses: ['Tutorial3'],
    });

    mockApi.fetchStudentSource.mockResolvedValue({
      file: 'Tutorial3(1).java',
      content: 'public class Tutorial3 {}',
    });
    mockApi.renameStudentFile
      .mockRejectedValueOnce(new Error('Invalid filename: path separators and ".." are not allowed.'))
      .mockResolvedValueOnce({
        student: renamedStudent,
        oldFile: 'Tutorial3(1).java',
        newFile: 'Tutorial3.java',
      });

    const wrapper = mount(GradingWorkspace, {
      props: {
        assignment: ASSIGNMENT,
        students: [initialStudent],
        selectedStudentId: '692115055',
      },
    });
    await flushPromises();

    // Open inline rename and cancel with Escape
    await wrapper.get('[data-testid="rename-file-btn"]').trigger('click');
    const cancelInput = wrapper.get('[data-testid="rename-file-input"]');
    expect((cancelInput.element as HTMLInputElement).value).toBe('Tutorial3(1).java');
    await cancelInput.trigger('keydown', { key: 'Escape' });
    expect(wrapper.find('[data-testid="rename-file-input"]').exists()).toBe(false);

    // Invalid rename shows inline error banner
    await wrapper.get('[data-testid="rename-file-btn"]').trigger('click');
    await wrapper.get('[data-testid="rename-file-input"]').setValue('../hack.java');
    await wrapper.get('[data-testid="rename-file-confirm"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid="rename-error"]').text()).toContain('Invalid filename');

    // Valid rename calls API, emits updated student, and updates tab label
    await wrapper.get('[data-testid="rename-file-input"]').setValue('Tutorial3');
    await wrapper.get('[data-testid="rename-file-confirm"]').trigger('click');
    await flushPromises();

    expect(mockApi.renameStudentFile).toHaveBeenLastCalledWith(
      ASSIGNMENT.id,
      '692115055',
      'Tutorial3(1).java',
      'Tutorial3'
    );
    const emitted = wrapper.emitted('student-updated');
    expect(emitted).toBeTruthy();
    expect((emitted![0][0] as StudentSubmission).javaFiles).toEqual(['Tutorial3.java']);
    expect(wrapper.find('[data-testid="rename-file-input"]').exists()).toBe(false);
  });

  it('copies single-file Java code directly, shows Copied! status, and resets after 2s', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const singleCode = 'public class Main {\n  public static void main(String[] a) {}\n}';
    mockApi.fetchStudentSource.mockResolvedValue({ file: 'Main.java', content: singleCode });

    const student = makeStudent({
      studentId: '692115070',
      studentName: 'Single File Student',
      javaFiles: ['Main.java'],
      imageFiles: [],
    });

    const wrapper = mount(GradingWorkspace, {
      props: {
        assignment: ASSIGNMENT,
        students: [student],
        selectedStudentId: '692115070',
      },
    });
    await flushPromises();

    const btn = wrapper.get('[data-testid="copy-all-code-btn"]');
    expect(btn.text()).toBe('Copy All Code');
    expect((btn.element as HTMLButtonElement).disabled).toBe(false);

    await btn.trigger('click');
    await flushPromises();

    expect(writeText).toHaveBeenCalledWith(singleCode);
    expect(btn.text()).toContain('Copied! (3 lines)');

    vi.advanceTimersByTime(2000);
    await flushPromises();
    expect(btn.text()).toBe('Copy All Code');

    vi.useRealTimers();
  });

  it('fetches unopened files in parallel for multi-file Copy All Code and reuses cache', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const mainCode = 'public class Main {\n  Helper h = new Helper();\n}';
    const helperCode = 'class Helper {\n  int x = 1;\n}';
    mockApi.fetchStudentSource.mockImplementation((_asg, _sid, file: string) => {
      if (file === 'Main.java') return Promise.resolve({ file, content: mainCode });
      return Promise.resolve({ file, content: helperCode });
    });

    const student = makeStudent({
      studentId: '692115071',
      studentName: 'Multi File Student',
      javaFiles: ['Main.java', 'Helper.java'],
      imageFiles: [],
    });

    const wrapper = mount(GradingWorkspace, {
      props: {
        assignment: ASSIGNMENT,
        students: [student],
        selectedStudentId: '692115071',
      },
    });
    await flushPromises();

    // Only Main.java was fetched when opening the student
    expect(mockApi.fetchStudentSource).toHaveBeenCalledTimes(1);
    const btn = wrapper.get('[data-testid="copy-all-code-btn"]');
    expect(btn.text()).toBe('Copy All Code (2)');

    await btn.trigger('click');
    await flushPromises();

    // Only Helper.java should be fetched on copy (Main.java reused from cache)
    expect(mockApi.fetchStudentSource).toHaveBeenCalledTimes(2);
    expect(mockApi.fetchStudentSource).toHaveBeenLastCalledWith(
      ASSIGNMENT.id,
      '692115071',
      'Helper.java'
    );
    expect(writeText).toHaveBeenCalledWith(
      `// ==================== Main.java ====================\n${mainCode}\n\n` +
        `// ==================== Helper.java ====================\n${helperCode}`
    );
    expect(btn.text()).toContain('Copied! (2 files, 6 lines)');

    vi.useRealTimers();
  });

  it('disables Copy All Code with 0 .java files, shows Copy Failed on error, and resets on student switch', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockRejectedValue(new Error('denied'));
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    mockApi.fetchStudentSource.mockResolvedValue({ file: 'Main.java', content: 'class Main {}' });

    const withJava = makeStudent({
      studentId: '692115072',
      studentName: 'Has Java',
      javaFiles: ['Main.java'],
      imageFiles: [],
    });
    const noJava = makeStudent({
      studentId: '692115073',
      studentName: 'No Java',
      javaFiles: [],
      imageFiles: ['shot.png'],
    });

    const wrapper = mount(GradingWorkspace, {
      props: {
        assignment: ASSIGNMENT,
        students: [withJava, noJava],
        selectedStudentId: '692115073',
      },
    });
    await flushPromises();

    // Disabled when student has 0 .java files
    const btn = wrapper.get('[data-testid="copy-all-code-btn"]');
    expect((btn.element as HTMLButtonElement).disabled).toBe(true);

    // Switch to student with Java and trigger clipboard failure
    await wrapper.setProps({ selectedStudentId: '692115072' });
    await flushPromises();
    expect((btn.element as HTMLButtonElement).disabled).toBe(false);

    await btn.trigger('click');
    await flushPromises();
    expect(btn.text()).toContain('Copy Failed');

    // Switching back clears error status immediately
    await wrapper.setProps({ selectedStudentId: '692115073' });
    await flushPromises();
    expect(btn.text()).toBe('Copy All Code');

    // Re-trigger error and confirm auto-reset after 2.5s
    await wrapper.setProps({ selectedStudentId: '692115072' });
    await flushPromises();
    await btn.trigger('click');
    await flushPromises();
    expect(btn.text()).toContain('Copy Failed');

    vi.advanceTimersByTime(2500);
    await flushPromises();
    expect(btn.text()).toBe('Copy All Code');

    vi.useRealTimers();
  });

  it('renders Fetch Student Submission on MISSING students, handles NOT_FOUND & found, and disables when not Canvas-linked', async () => {
    const missingStudent = makeStudent({
      studentId: '692115099',
      studentName: 'Missing Learner',
      status: 'MISSING',
      javaFiles: [],
      imageFiles: [],
      execution: null,
      submittedAt: null,
    });

    // 1) Non-Canvas assignment -> button disabled with tooltip
    const nonCanvasWrapper = mount(GradingWorkspace, {
      props: {
        assignment: ASSIGNMENT,
        students: [missingStudent],
        selectedStudentId: '692115099',
      },
    });
    await flushPromises();
    const disabledBtn = nonCanvasWrapper.get('[data-testid="fetch-student-submission-btn"]');
    expect(disabledBtn.attributes('disabled')).toBeDefined();
    expect(disabledBtn.attributes('title')).toBe(
      'Available only for assignments pulled from Mango Canvas.'
    );

    // 2) Canvas-linked assignment -> click -> NOT_FOUND -> click again -> found & emits student-updated
    const canvasAssignment: AssignmentConfig = {
      ...ASSIGNMENT,
      canvasCourseId: '321',
      canvasAssignmentId: '654',
      canvasAssignmentUrl: 'https://mango-cmu.instructure.com/courses/321/assignments/654',
    };
    const fetchedLateStudent = makeStudent({
      studentId: '692115099',
      studentName: 'Missing Learner',
      status: 'CORRECT',
      isCanvasLate: true,
      latePenaltyTier: 'WEEK_1',
      score: 7.5,
      javaFiles: ['Main.java'],
      submittedAt: '2026-12-12T10:00:00.000Z',
      submittedAtSource: 'canvas_api',
    });

    mockApi.fetchStudentCanvasSubmission
      .mockResolvedValueOnce({
        found: false,
        status: 'NOT_FOUND',
        message: 'Submission not found on Mango Canvas.',
      })
      .mockResolvedValueOnce({
        found: true,
        student: fetchedLateStudent,
      });
    mockApi.fetchStudentSource.mockResolvedValue({ file: 'Main.java', content: 'class Main {}' });

    const wrapper = mount(GradingWorkspace, {
      props: {
        assignment: canvasAssignment,
        students: [missingStudent],
        selectedStudentId: '692115099',
      },
    });
    await flushPromises();

    const btn = wrapper.get('[data-testid="fetch-student-submission-btn"]');
    expect(btn.attributes('disabled')).toBeUndefined();

    // First click -> Not found
    await btn.trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid="fetch-canvas-notice"]').text()).toContain(
      'Not found — student has not submitted on Mango Canvas yet.'
    );

    // Second click -> Found late submission
    await btn.trigger('click');
    await flushPromises();
    expect(wrapper.emitted('student-updated')?.[0]?.[0]).toEqual(fetchedLateStudent);
    expect(wrapper.get('[data-testid="fetch-canvas-notice"]').text()).toContain(
      'Late submission fetched from Mango Canvas.'
    );
  });
});
