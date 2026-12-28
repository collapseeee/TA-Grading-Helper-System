export type AssignmentType = 'coding' | 'written';

export type RunnerType = 'java-cli' | 'web-repo';

export type ExplanationStatus = 'PENDING' | 'EXPLAINED' | 'ABSENT_GRACE' | 'MISSED_ZERO';

export interface CourseStudentRepo {
  studentId: string;
  studentName: string;
  repoUrl: string;
  defaultBranch?: string;
  localRepoPath: string;
  lastPulledAt: string | null;
}

export interface CourseRosterSummary {
  courseId: string;
  repoCount: number;
  updatedAt: string | null;
}

export interface NpmScriptStep {
  id: string;
  label: string;
  command: string;
  timeoutMs: number;
  required: boolean;
}

export interface RubricCriterion {
  id: string;
  label: string;
  maxScore: number;
  description?: string;
}

export interface WebAssignmentConfig {
  runnerType: 'web-repo';
  courseId: string;
  labKeyword: string;
  labStartDate: string;
  dueDate: string;
  lateDeadline: string;
  minCommits: number;
  pipelineCommands: NpmScriptStep[];
  previewCommand: string;
  autoCleanupNodeModules: boolean;
  rubric: RubricCriterion[];
}

export interface WebScriptResult {
  stepId: string;
  label: string;
  command: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
}

export interface WebGitCommit {
  hash: string;
  date: string;
  author: string;
  message: string;
  isLate: boolean;
  touchesSelectedFolder: boolean;
}

export interface WebGitMetrics {
  commitCountOnTime: number;
  commitCountLate: number;
  commitsInWindow: WebGitCommit[];
  allCommits?: WebGitCommit[];
  meetsMinCommits: boolean;
}

export interface WebStudentEvaluation {
  repoUrl: string;
  canvasSubmittedAt?: string;
  selectedSubfolder: string | null;
  candidateSubfolders: string[];
  nodeModulesInstalled: boolean;
  scriptResults: WebScriptResult[];
  gitMetrics: WebGitMetrics | null;
  readmePath: string | null;
  readmeHasImages: boolean;
  rubricScores: Record<string, number | null>;
  explanationStatus: ExplanationStatus;
  excelChecked: boolean;
  canvasSubmitted: boolean;
  cloneError?: string | null;
  urlSubfolderHint?: string | null;
}

export interface StorageUsageStats {
  totalBytes: number;
  reposSourceBytes: number;
  nodeModulesBytes: number;
  otherWorkspaceBytes: number;
}

export interface ActivePreviewInfo {
  assignmentId: string;
  studentId: string;
  port: number;
  pid: number | null;
  url: string;
  startedAt: string;
  mode: 'process' | 'static';
}

export type LatePenaltyTier = 'NONE' | 'WEEK_1' | 'OVER_WEEK_1';

export type SubmittedAtSource = 'canvas_api' | 'file_mtime' | 'resubmit';

export type SubmissionStatus =
  | 'UNCOMPILED'
  | 'COMPILE_ERROR'
  | 'NO_MAIN'
  | 'FIXING'
  | 'ZERO_LATE'
  | 'COMPILED'
  | 'CORRECT'
  | 'PENDING'
  | 'REVIEWED'
  | 'MISSING';

export interface AssignmentConfig {
  id: string;
  name: string;
  courseName?: string;
  note?: string;
  assignmentType?: AssignmentType;
  runnerType?: RunnerType;
  webConfig?: WebAssignmentConfig;
  dueDate: string;
  maxScore: number;
  expectedOutput: string;
  authoritativeCsvName: string;
  hasReferenceCsv: boolean;
  cliArgs: string[];
  stdinInput: string;
  timeoutMs: number;
  normalizeWhitespace: boolean;
  stripInteractivePrompts?: boolean;
  answerKeyText?: string;
  answerKeyFiles?: string[];
  canvasAssignmentUrl?: string;
  canvasCourseId?: string;
  canvasAssignmentId?: string;
  canvasSyncedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ExecutionResult {
  compileSuccess: boolean;
  compileStderr: string;
  stdout: string;
  rawStdout?: string;
  cleanStdout?: string;
  interactiveTranscript?: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  executedAt: string;
}

export interface CanvasGradeSnapshot {
  score: number | null;
  grade: string | null;
  gradeMatchesCurrentSubmission: boolean;
  comments: string[];
  syncedAt: string;
}

export interface FetchStudentCanvasSubmissionResponse {
  found: boolean;
  status?: 'NOT_FOUND';
  message?: string;
  missingRepoUrl?: boolean;
  student?: StudentSubmission;
}

export interface StudentSubmission {
  studentId: string;
  studentName: string;
  canvasUserId?: string;
  isCanvasLate: boolean;
  latePenaltyTier?: LatePenaltyTier;
  latePenaltyManual?: boolean;
  submittedAt?: string | null;
  submittedAtSource?: SubmittedAtSource;
  secondsLate?: number | null;
  status: SubmissionStatus;
  javaFiles: string[];
  csvFiles: string[];
  imageFiles: string[];
  pdfFiles?: string[];
  documentFiles?: string[];
  submissionType?: string | null;
  submittedText?: string | null;
  submittedUrl?: string | null;
  attempt?: number | null;
  canvasGroupName?: string | null;
  provenanceAvailable?: boolean;
  detectedMainClasses: string[];
  selectedMainClass: string | null;
  customStdin?: string | null;
  customCliArgs?: string[] | null;
  execution: ExecutionResult | null;
  resubmissionDeadline: string | null;
  webEval?: WebStudentEvaluation;
  canvasGrade?: CanvasGradeSnapshot | null;
  score: number | null;
  comment: string;
  canvasSubmitted: boolean;
  updatedAt: string;
}

export interface AssignmentSummary {
  id: string;
  name: string;
  courseName?: string;
  note?: string;
  runnerType?: RunnerType;
  dueDate: string;
  maxScore: number;
  createdAt: string;
  updatedAt: string;
  studentCount: number;
  checkedCount: number;
}

export interface CanvasTokenStatus {
  hasSavedToken: boolean;
  tokenHint: string | null;
  canvasBaseUrl?: string | null;
  updatedAt: string | null;
}

export interface CanvasCourseSummary {
  id: string;
  name: string;
  courseCode: string;
  termName?: string | null;
  roles: string[];
}

export interface CanvasAssignmentSummary {
  id: string;
  courseId: string;
  name: string;
  dueAt: string | null;
  pointsPossible: number | null;
  submissionTypes: string[];
  htmlUrl: string;
}

export interface CanvasSyncSummary {
  totalRemoteSubmissions: number;
  matchedCount: number;
  updatedCount: number;
  unmatchedStudentIds: string[];
  syncedAt: string;
}

export interface CanvasWebRepoCandidate {
  repoUrl: string;
  cloneUrl: string;
  branchHint: string | null;
  subfolderHint: string | null;
  source: 'submission_url' | 'body' | 'comment' | 'attachment';
}

export type CanvasWebSubmissionPreviewStatus =
  | 'SINGLE_REPO'
  | 'MULTIPLE_LINKS'
  | 'MISSING_URL'
  | 'UNSUBMITTED';

export interface CanvasWebSubmissionPreviewItem {
  studentId: string;
  studentName: string;
  canvasUserId: string;
  submittedAt: string | null;
  isCanvasLate: boolean;
  status: CanvasWebSubmissionPreviewStatus;
  candidateRepoUrls: CanvasWebRepoCandidate[];
  otherLinks: string[];
  selectedRepoUrl: string | null;
  hasMultipleRepoLinks: boolean;
}

export interface CanvasWebSubmissionsPreviewResponse {
  students: CanvasWebSubmissionPreviewItem[];
  summary: {
    total: number;
    singleRepo: number;
    multipleLinks: number;
    missingUrl: number;
    unsubmitted: number;
  };
}

export interface AppStatePayload {
  assignments: AssignmentSummary[];
  activeAssignmentId: string | null;
  assignment: AssignmentConfig | null;
  students: StudentSubmission[];
  unparsedFiles?: string[];
  canvasTokenStatus?: CanvasTokenStatus;
  canvasSyncWarning?: string;
}

export type SidebarFilter =
  | 'all'
  | 'pending'
  | 'reviewed'
  | 'correct'
  | 'triage'
  | 'missing'
  | 'unchecked';
