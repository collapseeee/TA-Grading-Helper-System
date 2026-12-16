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
  | 'REVIEWED';

export interface AssignmentConfig {
  id: string;
  name: string;
  dueDate: string;
  maxScore: number;
  expectedOutput: string;
  authoritativeCsvName: string;
  hasReferenceCsv: boolean;
  cliArgs: string[];
  stdinInput: string;
  timeoutMs: number;
  normalizeWhitespace: boolean;
  canvasAssignmentUrl?: string;
  canvasSyncedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ExecutionResult {
  compileSuccess: boolean;
  compileStderr: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  executedAt: string;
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
  detectedMainClasses: string[];
  selectedMainClass: string | null;
  customStdin?: string | null;
  customCliArgs?: string[] | null;
  execution: ExecutionResult | null;
  resubmissionDeadline: string | null;
  score: number | null;
  comment: string;
  canvasSubmitted: boolean;
  updatedAt: string;
}

export interface AssignmentSummary {
  id: string;
  name: string;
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
  updatedAt: string | null;
}

export interface CanvasSyncSummary {
  totalRemoteSubmissions: number;
  matchedCount: number;
  updatedCount: number;
  unmatchedStudentIds: string[];
  syncedAt: string;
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
  | 'unchecked';
