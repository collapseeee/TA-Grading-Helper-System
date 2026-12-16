export type LatePenaltyTier = 'NONE' | 'WEEK_1' | 'OVER_WEEK_1';

export type SubmissionStatus =
  | 'UNCOMPILED'
  | 'COMPILE_ERROR'
  | 'NO_MAIN'
  | 'FIXING'        // Rejected by TA; awaiting student resubmission before deadline
  | 'ZERO_LATE'     // Missed resubmission deadline -> score locked to 0
  | 'COMPILED'      // Compiled cleanly; ready for execution
  | 'CORRECT'       // Executed and stdout matched expectedOutput -> full mark
  | 'PENDING'       // Executed with output mismatch, runtime error, or timeout -> TA review
  | 'REVIEWED';     // TA manually graded a PENDING submission

export interface AssignmentConfig {
  id: string;
  name: string;
  dueDate: string;                  // ISO date string
  maxScore: number;                 // e.g., 10
  expectedOutput: string;           // Single static expected stdout
  authoritativeCsvName: string;     // e.g., "data.csv" (empty string if no CSV)
  hasReferenceCsv: boolean;
  cliArgs: string[];                // e.g., ["data.csv"]
  stdinInput: string;               // Simulated Scanner(System.in) input, e.g., "1\n2\nexit\n"
  timeoutMs: number;                // Default: 5000
  normalizeWhitespace: boolean;     // Default: true (trim trailing line spaces & trailing blank lines)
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
  isCanvasLate: boolean;            // True if Canvas filename contained _LATE_
  latePenaltyTier: LatePenaltyTier; // 'NONE' (0%), 'WEEK_1' (-25%), 'OVER_WEEK_1' (-50%)
  latePenaltyManual?: boolean;      // True if TA manually overrode latePenaltyTier
  submittedAt?: string | null;      // Latest archive/file timestamp (ISO) when available
  status: SubmissionStatus;
  javaFiles: string[];              // Relative paths inside students/<id>/raw/
  csvFiles: string[];               // Original CSV filenames submitted by student
  imageFiles: string[];             // Relative paths to .png/.jpg/.jpeg/.webp screenshots
  detectedMainClasses: string[];    // Fully qualified class names containing main(String[])
  selectedMainClass: string | null;
  customStdin?: string | null;
  customCliArgs?: string[] | null;
  execution: ExecutionResult | null;
  resubmissionDeadline: string | null; // ISO timestamp set when status === 'FIXING'
  score: number | null;
  comment: string;
  canvasSubmitted: boolean;         // True once TA manually enters score/comment in Mango Canvas
  updatedAt: string;
}

export type GradesDatabase = Record<string, StudentSubmission>;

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

export interface WorkspaceIndex {
  activeAssignmentId: string | null;
  assignmentIds: string[];
}

export interface AppStatePayload {
  assignments: AssignmentSummary[];
  activeAssignmentId: string | null;
  assignment: AssignmentConfig | null;
  students: StudentSubmission[];
  unparsedFiles?: string[];
}
