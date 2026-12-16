import type {
  AppStatePayload,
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
  dueDate: string;
  maxScore: number;
  expectedOutput: string;
  authoritativeCsvName: string;
  cliArgs: string;
  stdinInput: string;
  timeoutMs: number;
  normalizeWhitespace: boolean;
  canvasAssignmentUrl?: string;
  submissionZip?: File | null;
  submissionFolderFiles?: File[];
  referenceCsv?: File | null;
}

export function setupAssignment(payload: SetupPayload): Promise<AppStatePayload> {
  const form = new FormData();
  form.append('name', payload.name);
  form.append('dueDate', payload.dueDate);
  form.append('maxScore', String(payload.maxScore));
  form.append('expectedOutput', payload.expectedOutput);
  form.append('authoritativeCsvName', payload.authoritativeCsvName);
  form.append('cliArgs', payload.cliArgs);
  form.append('stdinInput', payload.stdinInput);
  form.append('timeoutMs', String(payload.timeoutMs));
  form.append('normalizeWhitespace', String(payload.normalizeWhitespace));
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

  return requestJson<AppStatePayload>('/api/setup', {
    method: 'POST',
    body: form,
  });
}

export interface UpdateAssignmentPayload {
  name: string;
  dueDate: string;
  maxScore: number;
  expectedOutput: string;
  authoritativeCsvName: string;
  cliArgs: string;
  stdinInput: string;
  timeoutMs: number;
  normalizeWhitespace: boolean;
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

export function rerunAllStudents(assignmentId: string): Promise<AppStatePayload> {
  return requestJson<AppStatePayload>(
    `/api/assignments/${encodeURIComponent(assignmentId)}/rerun-all`,
    { method: 'POST' }
  );
}

export function fetchCanvasTokenStatus(): Promise<CanvasTokenStatus> {
  return requestJson<CanvasTokenStatus>('/api/canvas/credentials');
}

export function saveCanvasToken(apiToken: string): Promise<CanvasTokenStatus> {
  return requestJson<CanvasTokenStatus>('/api/canvas/credentials', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ apiToken }),
  });
}

export function deleteCanvasToken(): Promise<CanvasTokenStatus> {
  return requestJson<CanvasTokenStatus>('/api/canvas/credentials', {
    method: 'DELETE',
  });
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
