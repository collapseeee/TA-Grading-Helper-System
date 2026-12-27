import type {
  AppStatePayload,
  AssignmentConfig,
  AssignmentSummary,
  AssignmentType,
  CanvasAssignmentSummary,
  CanvasCourseSummary,
  CanvasSyncSummary,
  CanvasTokenStatus,
  LatePenaltyTier,
  StudentSubmission,
  SubmissionStatus,
} from '../types';

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const message =
      (data && typeof data.error === 'string' && data.error) ||
      `Request failed (${res.status})`;
    throw new Error(message);
  }
  return data as T;
}

export function fetchState(assignmentId?: string | null): Promise<AppStatePayload> {
  const query = assignmentId
    ? `?assignmentId=${encodeURIComponent(assignmentId)}`
    : '';
  return requestJson<AppStatePayload>(`/api/state${query}`);
}

export function selectAssignment(assignmentId: string): Promise<AppStatePayload> {
  return requestJson<AppStatePayload>(
    `/api/assignments/${encodeURIComponent(assignmentId)}/select`,
    { method: 'POST' }
  );
}

export function deleteAssignment(assignmentId: string): Promise<AppStatePayload> {
  return requestJson<AppStatePayload>(
    `/api/assignments/${encodeURIComponent(assignmentId)}`,
    { method: 'DELETE' }
  );
}

export interface SetupPayload {
  name: string;
  courseName?: string;
  assignmentType?: AssignmentType;
  dueDate: string;
  maxScore: number;
  expectedOutput: string;
  authoritativeCsvName: string;
  cliArgs: string;
  stdinInput: string;
  timeoutMs: number;
  normalizeWhitespace: boolean;
  stripInteractivePrompts?: boolean;
  canvasAssignmentUrl?: string;
  answerKeyText?: string;
  answerKeyFiles?: File[];
  submissionZip?: File | null;
  submissionFolderFiles?: File[];
  referenceCsv?: File | null;
}

export interface SetupCanvasPayload {
  name: string;
  courseName?: string;
  assignmentType: AssignmentType;
  dueDate: string;
  maxScore: number;
  expectedOutput: string;
  authoritativeCsvName: string;
  cliArgs: string;
  stdinInput: string;
  timeoutMs: number;
  normalizeWhitespace: boolean;
  stripInteractivePrompts?: boolean;
  answerKeyText?: string;
  answerKeyFiles?: File[];
  canvasAssignmentUrl: string;
  apiToken?: string;
  saveToken?: boolean;
  referenceCsv?: File | null;
}

export function setupAssignment(payload: SetupPayload): Promise<AppStatePayload> {
  const form = new FormData();
  form.append('name', payload.name);
  if (payload.courseName && payload.courseName.trim()) {
    form.append('courseName', payload.courseName.trim());
  }
  if (payload.assignmentType) {
    form.append('assignmentType', payload.assignmentType);
  }
  form.append('dueDate', payload.dueDate);
  form.append('maxScore', String(payload.maxScore));
  form.append('expectedOutput', payload.expectedOutput);
  form.append('authoritativeCsvName', payload.authoritativeCsvName);
  form.append('cliArgs', payload.cliArgs);
  form.append('stdinInput', payload.stdinInput);
  form.append('timeoutMs', String(payload.timeoutMs));
  form.append('normalizeWhitespace', String(payload.normalizeWhitespace));
  if (typeof payload.stripInteractivePrompts === 'boolean') {
    form.append('stripInteractivePrompts', String(payload.stripInteractivePrompts));
  }
  if (payload.canvasAssignmentUrl && payload.canvasAssignmentUrl.trim()) {
    form.append('canvasAssignmentUrl', payload.canvasAssignmentUrl.trim());
  }
  if (payload.submissionZip) {
    form.append('submissionZip', payload.submissionZip);
  } else if (payload.submissionFolderFiles && payload.submissionFolderFiles.length > 0) {
    const paths = payload.submissionFolderFiles.map(
      (f) => f.webkitRelativePath || f.name
    );
    const lastModified = payload.submissionFolderFiles.map((f) => f.lastModified);
    form.append('submissionPaths', JSON.stringify(paths));
    form.append('submissionLastModified', JSON.stringify(lastModified));
    for (const file of payload.submissionFolderFiles) {
      form.append('submissionFiles', file);
    }
  }
  if (payload.referenceCsv) {
    form.append('referenceCsv', payload.referenceCsv);
  }
  if (typeof payload.answerKeyText === 'string' && payload.answerKeyText.trim()) {
    form.append('answerKeyText', payload.answerKeyText);
  }
  for (const file of payload.answerKeyFiles ?? []) {
    form.append('answerKeyFiles', file);
  }

  return requestJson<AppStatePayload>('/api/setup', {
    method: 'POST',
    body: form,
  });
}

export interface UpdateAssignmentPayload {
  name: string;
  courseName?: string;
  dueDate: string;
  maxScore: number;
  expectedOutput: string;
  authoritativeCsvName: string;
  cliArgs: string;
  stdinInput: string;
  timeoutMs: number;
  normalizeWhitespace: boolean;
  stripInteractivePrompts?: boolean;
  answerKeyText?: string;
  rerunAll?: boolean;
}

export function updateAssignment(
  assignmentId: string,
  payload: UpdateAssignmentPayload
): Promise<AppStatePayload> {
  return requestJson<AppStatePayload>(
    `/api/assignments/${encodeURIComponent(assignmentId)}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }
  );
}

export function updateAssignmentNote(
  assignmentId: string,
  note: string
): Promise<{ assignment: AssignmentConfig; summary: AssignmentSummary }> {
  return requestJson<{ assignment: AssignmentConfig; summary: AssignmentSummary }>(
    `/api/assignments/${encodeURIComponent(assignmentId)}/note`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note }),
    }
  );
}

export function rerunAllStudents(assignmentId: string): Promise<AppStatePayload> {
  return requestJson<AppStatePayload>(
    `/api/assignments/${encodeURIComponent(assignmentId)}/rerun-all`,
    { method: 'POST' }
  );
}

export function fetchCanvasTokenStatus(): Promise<CanvasTokenStatus> {
  return requestJson<CanvasTokenStatus>('/api/canvas/credentials');
}

export function saveCanvasToken(
  apiToken?: string,
  canvasBaseUrl?: string
): Promise<CanvasTokenStatus> {
  const body: { apiToken?: string; canvasBaseUrl?: string } = {};
  if (apiToken && apiToken.trim()) {
    body.apiToken = apiToken.trim();
  }
  if (canvasBaseUrl && canvasBaseUrl.trim()) {
    body.canvasBaseUrl = canvasBaseUrl.trim();
  }
  return requestJson<CanvasTokenStatus>('/api/canvas/credentials', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function deleteCanvasToken(): Promise<CanvasTokenStatus> {
  return requestJson<CanvasTokenStatus>('/api/canvas/credentials', {
    method: 'DELETE',
  });
}

export function fetchCanvasCourses(
  baseUrl?: string
): Promise<{ courses: CanvasCourseSummary[]; baseUrl: string }> {
  const qs = baseUrl && baseUrl.trim() ? `?baseUrl=${encodeURIComponent(baseUrl.trim())}` : '';
  return requestJson<{ courses: CanvasCourseSummary[]; baseUrl: string }>(
    `/api/canvas/courses${qs}`
  );
}

export function fetchCanvasAssignments(
  courseId: string,
  baseUrl?: string
): Promise<{ assignments: CanvasAssignmentSummary[] }> {
  const qs = baseUrl && baseUrl.trim() ? `?baseUrl=${encodeURIComponent(baseUrl.trim())}` : '';
  return requestJson<{ assignments: CanvasAssignmentSummary[] }>(
    `/api/canvas/courses/${encodeURIComponent(courseId)}/assignments${qs}`
  );
}

export function fetchCanvasAssignmentMeta(
  url: string
): Promise<CanvasAssignmentSummary & { normalizedUrl: string; courseName?: string }> {
  return requestJson<CanvasAssignmentSummary & { normalizedUrl: string; courseName?: string }>(
    `/api/canvas/assignment-meta?url=${encodeURIComponent(url.trim())}`
  );
}

export function setupCanvasAssignment(payload: SetupCanvasPayload): Promise<AppStatePayload> {
  const form = new FormData();
  form.append('name', payload.name);
  if (payload.courseName && payload.courseName.trim()) {
    form.append('courseName', payload.courseName.trim());
  }
  form.append('assignmentType', payload.assignmentType);
  form.append('dueDate', payload.dueDate);
  form.append('maxScore', String(payload.maxScore));
  form.append('expectedOutput', payload.expectedOutput);
  form.append('authoritativeCsvName', payload.authoritativeCsvName);
  form.append('cliArgs', payload.cliArgs);
  form.append('stdinInput', payload.stdinInput);
  form.append('timeoutMs', String(payload.timeoutMs));
  form.append('normalizeWhitespace', String(payload.normalizeWhitespace));
  if (typeof payload.stripInteractivePrompts === 'boolean') {
    form.append('stripInteractivePrompts', String(payload.stripInteractivePrompts));
  }
  form.append('canvasAssignmentUrl', payload.canvasAssignmentUrl);
  if (payload.apiToken && payload.apiToken.trim()) {
    form.append('apiToken', payload.apiToken.trim());
    form.append('saveToken', String(payload.saveToken !== false));
  }
  if (payload.referenceCsv) {
    form.append('referenceCsv', payload.referenceCsv);
  }
  if (typeof payload.answerKeyText === 'string' && payload.answerKeyText.trim()) {
    form.append('answerKeyText', payload.answerKeyText);
  }
  for (const file of payload.answerKeyFiles ?? []) {
    form.append('answerKeyFiles', file);
  }
  return requestJson<AppStatePayload>('/api/setup/canvas', {
    method: 'POST',
    body: form,
  });
}

export function updateAssignmentAnswerKey(
  assignmentId: string,
  payload: {
    answerKeyText?: string;
    addFiles?: File[];
    removeFiles?: string[];
  }
): Promise<AppStatePayload> {
  const form = new FormData();
  if (typeof payload.answerKeyText === 'string') {
    form.append('answerKeyText', payload.answerKeyText);
  }
  if (payload.removeFiles && payload.removeFiles.length > 0) {
    form.append('removeFiles', JSON.stringify(payload.removeFiles));
  }
  for (const file of payload.addFiles ?? []) {
    form.append('answerKeyFiles', file);
  }
  return requestJson<AppStatePayload>(
    `/api/assignments/${encodeURIComponent(assignmentId)}/answer-key`,
    {
      method: 'POST',
      body: form,
    }
  );
}

export function syncCanvasSubmissions(
  assignmentId: string,
  canvasAssignmentUrl: string,
  apiToken?: string,
  saveToken = true
): Promise<{ state: AppStatePayload; sync: CanvasSyncSummary }> {
  const payload: {
    canvasAssignmentUrl: string;
    apiToken?: string;
    saveToken?: boolean;
  } = { canvasAssignmentUrl };
  if (apiToken && apiToken.trim()) {
    payload.apiToken = apiToken.trim();
    payload.saveToken = saveToken;
  }
  return requestJson<{ state: AppStatePayload; sync: CanvasSyncSummary }>(
    `/api/assignments/${encodeURIComponent(assignmentId)}/sync-canvas`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }
  );
}

export function fetchStudentSource(
  assignmentId: string,
  studentId: string,
  file: string
): Promise<{ file: string; content: string }> {
  return requestJson<{ file: string; content: string }>(
    `/api/students/${encodeURIComponent(studentId)}/source?assignmentId=${encodeURIComponent(
      assignmentId
    )}&file=${encodeURIComponent(file)}`
  );
}

export function saveStudentSource(
  assignmentId: string,
  studentId: string,
  file: string,
  content: string
): Promise<{ student: StudentSubmission }> {
  return requestJson<{ student: StudentSubmission }>(
    `/api/students/${encodeURIComponent(studentId)}/source`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assignmentId, file, content }),
    }
  );
}

export function renameStudentFile(
  assignmentId: string,
  studentId: string,
  oldFile: string,
  newName: string
): Promise<{ student: StudentSubmission; oldFile: string; newFile: string }> {
  return requestJson<{ student: StudentSubmission; oldFile: string; newFile: string }>(
    `/api/students/${encodeURIComponent(studentId)}/files/rename`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assignmentId, oldFile, newName }),
    }
  );
}

export function rerunStudent(
  assignmentId: string,
  studentId: string,
  options: {
    selectedMainClass?: string;
    customStdin?: string | null;
    customCliArgs?: string[] | string | null;
  }
): Promise<{ student: StudentSubmission }> {
  return requestJson<{ student: StudentSubmission }>(
    `/api/students/${encodeURIComponent(studentId)}/rerun`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assignmentId, ...options }),
    }
  );
}

export function markStudentFixing(
  assignmentId: string,
  studentId: string,
  deadline: string,
  comment?: string
): Promise<{ student: StudentSubmission }> {
  return requestJson<{ student: StudentSubmission }>(
    `/api/students/${encodeURIComponent(studentId)}/mark-fixing`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assignmentId, deadline, comment }),
    }
  );
}

export function resubmitStudent(
  assignmentId: string,
  studentId: string,
  files: File[],
  forceOverride = false
): Promise<{ student: StudentSubmission; rejectedLate: boolean }> {
  const form = new FormData();
  form.append('assignmentId', assignmentId);
  form.append('forceOverride', String(forceOverride));
  for (const file of files) {
    form.append('files', file);
  }
  return requestJson<{ student: StudentSubmission; rejectedLate: boolean }>(
    `/api/students/${encodeURIComponent(studentId)}/resubmit`,
    {
      method: 'POST',
      body: form,
    }
  );
}

export function updateStudentGrade(
  assignmentId: string,
  studentId: string,
  payload: {
    score?: number | null;
    status?: SubmissionStatus;
    comment?: string;
    canvasSubmitted?: boolean;
    latePenaltyTier?: LatePenaltyTier;
  }
): Promise<{ student: StudentSubmission }> {
  return requestJson<{ student: StudentSubmission }>(
    `/api/students/${encodeURIComponent(studentId)}/grade`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assignmentId, ...payload }),
    }
  );
}

export function getStudentFileUrl(
  assignmentId: string,
  studentId: string,
  relPath: string
): string {
  const encodedParts = relPath
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
  return `/files/${encodeURIComponent(assignmentId)}/students/${encodeURIComponent(
    studentId
  )}/${encodedParts}`;
}

export function getAnswerKeyFileUrl(assignmentId: string, fileName: string): string {
  return `/files/${encodeURIComponent(assignmentId)}/answer-key/${encodeURIComponent(fileName)}`;
}
