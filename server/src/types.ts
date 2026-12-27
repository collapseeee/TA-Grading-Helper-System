export type AssignmentType = 'coding' | 'written';

export type LatePenaltyTier = 'NONE' | 'WEEK_1' | 'OVER_WEEK_1';

export type SubmittedAtSource = 'canvas_api' | 'file_mtime' | 'resubmit';

export type SubmissionStatus =
  | 'UNCOMPILED'
  | 'COMPILE_ERROR'
  | 'NO_MAIN'
  | 'FIXING'        // Rejected by TA; awaiting student resubmission before deadline
  | 'ZERO_LATE'     // Missed resubmission deadline -> score locked to 0
  | 'COMPILED'      // Compiled cleanly; ready for execution
  | 'CORRECT'       // Executed and stdout matched expectedOutput -> full mark
  | 'PENDING'       // Executed with output mismatch, runtime error, or timeout -> TA review
  | 'REVIEWED'      // TA manually graded a PENDING submission
  | 'MISSING';      // No submission on Mango Canvas (direct API pull)

export interface AssignmentConfig {
  id: string;
  name: string;
  courseName?: string;
  note?: string;
  assignmentType?: AssignmentType; // Default: 'coding'
  dueDate: string;                  // ISO date string
  maxScore: number;                 // e.g., 10
  expectedOutput: string;           // Single static expected stdout
  authoritativeCsvName: string;     // e.g., "data.csv" (empty string if no CSV)
  hasReferenceCsv: boolean;
  cliArgs: string[];                // e.g., ["data.csv"]
  stdinInput: string;               // Simulated Scanner(System.in) input, e.g., "1\n2\nexit\n"
  timeoutMs: number;                // Default: 5000
  normalizeWhitespace: boolean;     // Default: true (trim trailing line spaces & trailing blank lines)
  stripInteractivePrompts?: boolean; // Default: true whenever stdinInput.trim().length > 0
  answerKeyText?: string;           // Optional TA solution / rubric text for written mode
  answerKeyFiles?: string[];        // Uploaded solution PDFs / images inside answer-key/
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

export interface StudentSubmission {
  studentId: string;
  studentName: string;
  canvasUserId?: string;
  isCanvasLate: boolean;            // True if Canvas filename contained _LATE_
  latePenaltyTier: LatePenaltyTier; // 'NONE' (0%), 'WEEK_1' (-25%), 'OVER_WEEK_1' (-50%)
  latePenaltyManual?: boolean;      // True if TA manually overrode latePenaltyTier
  submittedAt?: string | null;      // Latest archive/file timestamp or verified Canvas API ISO timestamp
  submittedAtSource?: SubmittedAtSource;
  secondsLate?: number | null;
  status: SubmissionStatus;
  javaFiles: string[];              // Relative paths inside students/<id>/raw/
  csvFiles: string[];               // Original CSV filenames submitted by student
  imageFiles: string[];             // Relative paths to .png/.jpg/.jpeg/.webp screenshots
  pdfFiles?: string[];              // Relative paths to .pdf submissions
  documentFiles?: string[];         // Relative paths to .txt/.md/.docx/etc.
  submissionType?: string | null;   // Canvas submission_type (online_upload, online_text_entry, etc.)
  submittedText?: string | null;    // Plain-text body for Canvas online_text_entry
  submittedUrl?: string | null;     // Validated http(s) URL for Canvas online_url
  attempt?: number | null;
  canvasGroupName?: string | null;
  provenanceAvailable?: boolean;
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
  courseName?: string;
  note?: string;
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

export interface ProvenanceAttachmentRecord {
  attachmentId: string;
  originalDisplayName: string;
  savedRelPath: string;
  sizeBytes: number;
  contentType: string;
  sha256: string;
}

export interface StudentProvenanceManifest {
  studentId: string;
  canvasUserId: string;
  sisUserId: string | null;
  canvasCourseId: string;
  canvasAssignmentId: string;
  attempt: number | null;
  submissionType: string | null;
  submittedAt: string | null;
  late: boolean;
  secondsLate: number | null;
  groupId: string | null;
  groupName: string | null;
  pulledAt: string;
  attachments: ProvenanceAttachmentRecord[];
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
