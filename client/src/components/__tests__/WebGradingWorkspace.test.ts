import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssignmentConfig, StudentSubmission } from '../../types';
import WebGradingWorkspace from '../WebGradingWorkspace.vue';

const mockApi = vi.hoisted(() => ({
  fetchPreviewStatus: vi.fn().mockResolvedValue({ preview: null }),
  fetchStudentCanvasSubmission: vi.fn(),
  fetchStorageUsage: vi.fn().mockResolvedValue({
    totalBytes: 2048,
    reposSourceBytes: 1024,
    nodeModulesBytes: 512,
    otherWorkspaceBytes: 512,
  }),
  fetchWebReadme: vi.fn(),
  fetchWebFiles: vi.fn(),
  fetchWebFileContent: vi.fn(),
  getWebRepoAssetUrl: vi.fn(
    (courseId: string, studentId: string, relPath: string) =>
      `/files/web-repos/${courseId}/${studentId}/${relPath}`
  ),
  getWebStudentLogStreamUrl: vi.fn(() => '/api/logs/stream'),
  updateWebStudentSubfolder: vi.fn(),
  runWebStudentScripts: vi.fn(),
  runAllWebScripts: vi.fn(),
  pullWebAssignmentRepos: vi.fn(),
  purgeAssignmentNodeModules: vi.fn(),
  startWebPreview: vi.fn(),
  stopWebPreview: vi.fn(),
  updateStudentGrade: vi.fn(),
}));

vi.mock('../../api/client', () => mockApi);

const WEB_ASSIGNMENT: AssignmentConfig = {
  id: 'web-lab-3',
  name: 'Web Lab 03',
  runnerType: 'web-repo',
  assignmentType: 'coding',
  dueDate: '2026-12-15T16:59:00.000Z',
  maxScore: 10,
  expectedOutput: '',
  authoritativeCsvName: '',
  hasReferenceCsv: false,
  cliArgs: [],
  stdinInput: '',
  timeoutMs: 30000,
  normalizeWhitespace: true,
  webConfig: {
    runnerType: 'web-repo',
    courseId: '953214',
    labKeyword: 'lab03',
    labStartDate: '2026-12-08T16:59:00.000Z',
    dueDate: '2026-12-15T16:59:00.000Z',
    lateDeadline: '2026-12-22T16:59:00.000Z',
    minCommits: 3,
    pipelineCommands: [
      { id: 'test', label: 'Test', command: 'npm test', timeoutMs: 30000, required: true },
    ],
    previewCommand: 'npm start',
    autoCleanupNodeModules: true,
    rubric: [
      { id: 'lab', label: 'Lab Achievement', maxScore: 8 },
      { id: 'git', label: 'GitHub Usage', maxScore: 1 },
      { id: 'exp', label: 'In-Class Explanation', maxScore: 1 },
    ],
  },
  createdAt: '2026-12-08T00:00:00.000Z',
  updatedAt: '2026-12-08T00:00:00.000Z',
};

const STUDENT: StudentSubmission = {
  studentId: '692115201',
  studentName: 'Alice Web',
  isCanvasLate: false,
  status: 'PENDING',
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
  updatedAt: '2026-12-12T00:00:00.000Z',
  webEval: {
    repoUrl: 'https://github.com/alice/web-labs',
    selectedSubfolder: 'lab03',
    candidateSubfolders: ['.', 'lab03', 'my-homework-3'],
    nodeModulesInstalled: false,
    scriptResults: [
      {
        stepId: 'test',
        label: 'Test',
        command: 'npm test',
        exitCode: 0,
        timedOut: false,
        durationMs: 120,
        stdout: 'All tests passed',
        stderr: '',
      },
    ],
    gitMetrics: {
      commitCountOnTime: 2,
      commitCountLate: 1,
      meetsMinCommits: true,
      commitsInWindow: [
        {
          hash: 'abc1234',
          date: '2026-12-10T10:00:00.000Z',
          author: 'Alice',
          message: 'feat: layout',
          isLate: false,
          touchesSelectedFolder: true,
        },
        {
          hash: 'def5678',
          date: '2026-12-17T10:00:00.000Z',
          author: 'Alice',
          message: 'docs: screenshot',
          isLate: true,
          touchesSelectedFolder: true,
        },
      ],
    },
    readmePath: 'lab03/README.md',
    readmeHasImages: true,
    rubricScores: { lab: null, git: null, exp: null },
    explanationStatus: 'PENDING',
    excelChecked: false,
    canvasSubmitted: false,
  },
};

describe('WebGradingWorkspace', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.fetchPreviewStatus.mockResolvedValue({ preview: null });
    mockApi.fetchStorageUsage.mockResolvedValue({
      totalBytes: 2048,
      reposSourceBytes: 1024,
      nodeModulesBytes: 512,
      otherWorkspaceBytes: 512,
    });
    mockApi.fetchWebReadme.mockResolvedValue({
      readmePath: 'lab03/README.md',
      content: '# Lab 3\nUsed ChatGPT to debug CSS.\n![shot](./images/demo.png)',
      hasImages: true,
    });
    mockApi.fetchWebFiles.mockResolvedValue({ files: ['index.html'] });
    mockApi.fetchWebFileContent.mockResolvedValue({ file: 'index.html', content: '<h1>Hi</h1>' });
  });

  it('renders commits, README with rewritten images & AI badge, rubric auto-sum, explanation status, and subfolder switching', async () => {
    mockApi.updateWebStudentSubfolder.mockResolvedValue({
      student: {
        ...STUDENT,
        webEval: { ...STUDENT.webEval!, selectedSubfolder: 'my-homework-3' },
      },
    });
    mockApi.updateStudentGrade.mockResolvedValue({
      student: {
        ...STUDENT,
        score: 10,
        webEval: {
          ...STUDENT.webEval!,
          rubricScores: { lab: 8, git: 1, exp: 1 },
          explanationStatus: 'EXPLAINED',
          excelChecked: true,
          canvasSubmitted: true,
        },
      },
    });

    const wrapper = mount(WebGradingWorkspace, {
      props: {
        assignment: WEB_ASSIGNMENT,
        students: [STUDENT],
        selectedStudentId: '692115201',
      },
    });
    await flushPromises();

    // Commit table & AI badge & rewritten README image
    expect(wrapper.findAll('[data-testid="commit-row"]')).toHaveLength(2);
    expect(wrapper.get('[data-testid="commit-summary-badge"]').text()).toContain('2 on-time');
    expect(wrapper.get('[data-testid="ai-usage-badge"]').text()).toContain('ChatGPT');
    expect(wrapper.get('[data-testid="rendered-readme"]').html()).toContain(
      '/files/web-repos/953214/692115201/lab03/images/demo.png'
    );

    // Subfolder selector triggers API call
    await wrapper.get('[data-testid="web-subfolder-select"]').setValue('my-homework-3');
    await flushPromises();
    expect(mockApi.updateWebStudentSubfolder).toHaveBeenCalledWith(
      'web-lab-3',
      '692115201',
      'my-homework-3'
    );

    // Rubric auto-summing + Explanation quick button + Auto-fill summary
    await wrapper.get('[data-testid="rubric-input-lab"]').setValue('8');
    await wrapper.get('[data-testid="rubric-input-git"]').setValue('1');
    await wrapper.get('[data-testid="explain-btn-EXPLAINED"]').trigger('click');
    expect(wrapper.get('[data-testid="rubric-total-display"]').text()).toContain('10 / 10');

    await wrapper.get('[data-testid="autofill-rubric-btn"]').trigger('click');
    await wrapper.get('[data-testid="save-web-grade-btn"]').trigger('click');
    await flushPromises();
    expect(mockApi.updateStudentGrade).toHaveBeenCalledWith(
      'web-lab-3',
      '692115201',
      expect.objectContaining({
        score: 10,
        explanationStatus: 'EXPLAINED',
        rubricScores: { lab: 8, git: 1, exp: 1 },
      })
    );

    // Script tab renders card
    await wrapper.get('[data-testid="web-tab-scripts"]').trigger('click');
    expect(wrapper.findAll('[data-testid="script-result-card"]')).toHaveLength(1);
    expect(wrapper.get('[data-testid="script-result-card"]').text()).toContain('PASS');
  });

  it('renders repository source files as a collapsible folder tree with dirs before files', async () => {
    mockApi.fetchWebFiles.mockResolvedValue({
      files: [
        '.gitignore',
        'lab01/app.js',
        'lab01/package.json',
        'lab02/app.js',
        'lab02/src/cafe.js',
        'lab03/public/index.html',
      ],
    });
    mockApi.fetchWebFileContent.mockImplementation(async (_a, _s, file: string) => ({
      file,
      content: `// ${file}`,
    }));

    const wrapper = mount(WebGradingWorkspace, {
      props: {
        assignment: WEB_ASSIGNMENT,
        students: [STUDENT],
        selectedStudentId: '692115201',
      },
    });
    await flushPromises();
    await wrapper.get('[data-testid="web-tab-source"]').trigger('click');

    // More than 2 top-level dirs -> start collapsed, showing 3 dirs + 1 root file
    const initialDirs = wrapper.findAll('[data-testid="repo-tree-dir"]');
    expect(initialDirs.map((d) => d.attributes('title'))).toEqual(['lab01', 'lab02', 'lab03']);
    const initialFiles = wrapper.findAll('[data-testid="repo-tree-file"]');
    expect(initialFiles.map((f) => f.attributes('title'))).toEqual(['.gitignore']);

    // Directories are rendered before root files
    const buttons = wrapper.findAll('[data-testid="repo-tree-dir"], [data-testid="repo-tree-file"]');
    expect(buttons[0].attributes('data-testid')).toBe('repo-tree-dir');
    expect(buttons[buttons.length - 1].attributes('title')).toBe('.gitignore');

    // Expand lab02 -> src folder appears; expand src -> cafe.js appears and loads on click
    await initialDirs[1].trigger('click');
    const lab02Src = wrapper
      .findAll('[data-testid="repo-tree-dir"]')
      .find((d) => d.attributes('title') === 'lab02/src');
    expect(lab02Src).toBeDefined();
    await lab02Src!.trigger('click');

    const cafeFile = wrapper
      .findAll('[data-testid="repo-tree-file"]')
      .find((f) => f.attributes('title') === 'lab02/src/cafe.js');
    expect(cafeFile).toBeDefined();
    await cafeFile!.trigger('click');
    await flushPromises();

    expect(mockApi.fetchWebFileContent).toHaveBeenCalledWith(
      'web-lab-3',
      '692115201',
      'lab03/lab02/src/cafe.js'
    );

    // Collapse all collapses back to top-level dirs + root file
    await wrapper.get('[data-testid="repo-tree-collapse-all"]').trigger('click');
    expect(wrapper.findAll('[data-testid="repo-tree-dir"]')).toHaveLength(3);
    expect(wrapper.findAll('[data-testid="repo-tree-file"]')).toHaveLength(1);
  });

  it('shows full commit history grouped by week and highlights the assignment week', async () => {
    const studentWithFullHistory: StudentSubmission = {
      ...STUDENT,
      webEval: {
        ...STUDENT.webEval!,
        gitMetrics: {
          ...STUDENT.webEval!.gitMetrics!,
          allCommits: [
            {
              hash: 'old0001',
              date: '2026-11-30T10:00:00.000Z',
              author: 'Alice',
              message: 'Earlier lab work',
              isLate: false,
              touchesSelectedFolder: false,
            },
            {
              hash: 'abc1234',
              date: '2026-12-10T10:00:00.000Z',
              author: 'Alice',
              message: 'feat: layout',
              isLate: false,
              touchesSelectedFolder: true,
            },
            {
              hash: 'def5678',
              date: '2026-12-17T10:00:00.000Z',
              author: 'Alice',
              message: 'docs: screenshot',
              isLate: true,
              touchesSelectedFolder: true,
            },
          ],
        },
      },
    };

    const wrapper = mount(WebGradingWorkspace, {
      props: {
        assignment: WEB_ASSIGNMENT,
        students: [studentWithFullHistory],
        selectedStudentId: '692115201',
      },
    });
    await flushPromises();

    // 3 week groups: Late Window, Assignment Week, Earlier Week
    const headers = wrapper.findAll('[data-testid="commit-week-header"]');
    expect(headers).toHaveLength(3);
    expect(wrapper.findAll('[data-testid="commit-row"]')).toHaveLength(3);

    // Exactly one Assignment Week badge on the active week
    expect(wrapper.findAll('[data-testid="assignment-week-badge"]')).toHaveLength(1);
    expect(headers[0].text()).toContain('Late Window');
    expect(headers[1].text()).toContain('Assignment Week');
    expect(headers[2].text()).not.toContain('Assignment Week');
    expect(headers[2].text()).not.toContain('Late Window');
  });

  it('orders subfolder dropdown options as an indented directory tree', async () => {
    const studentWithNestedSubfolders: StudentSubmission = {
      ...STUDENT,
      webEval: {
        ...STUDENT.webEval!,
        candidateSubfolders: [
          '.',
          'lab02',
          'lab02 692115002',
          'lab02 692115002/data',
          'lab02/data',
          'lab02/src',
        ],
      },
    };

    const wrapper = mount(WebGradingWorkspace, {
      props: {
        assignment: WEB_ASSIGNMENT,
        students: [studentWithNestedSubfolders],
        selectedStudentId: '692115201',
      },
    });
    await flushPromises();

    const opts = wrapper.findAll('[data-testid="web-subfolder-select"] option');
    expect(opts.map((o) => o.attributes('value'))).toEqual([
      '.',
      'lab02',
      'lab02/data',
      'lab02/src',
      'lab02 692115002',
      'lab02 692115002/data',
    ]);
    expect(opts[0].text()).toBe('/ (repo root)');
    expect(opts[1].text()).toContain('├─');
    expect(opts[1].text()).toContain('lab02');
    expect(opts[2].text()).toContain('│');
    expect(opts[2].text()).toContain('data');
    expect(opts[4].text()).toContain('└─');
    expect(opts[5].text()).toContain('data');
  });
});
