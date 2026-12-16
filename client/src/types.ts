export type LatePenaltyTier = 'NONE' | 'WEEK_1' | 'OVER_WEEK_1';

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
  isCanvasLate: boolean;
  latePenaltyTier?: LatePenaltyTier;
  latePenaltyManual?: boolean;
  submittedAt?: string | null;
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

export interface AppStatePayload {
  assignments: AssignmentSummary[];
  activeAssignmentId: string | null;
  assignment: AssignmentConfig | null;
  students: StudentSubmission[];
  unparsedFiles?: string[];
}

export type SidebarFilter =
  | 'all'
  | 'pending'
  | 'reviewed'
  | 'correct'
  | 'triage'
  | 'unchecked';
