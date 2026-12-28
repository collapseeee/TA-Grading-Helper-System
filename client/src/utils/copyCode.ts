export interface JavaFileContent {
  path: string;
  content: string;
}

export interface AssembledJavaCode {
  text: string;
  lineCount: number;
  fileCount: number;
}

function countLines(content: string): number {
  if (content === '') return 0;
  return content.replace(/\r\n/g, '\n').split('\n').length;
}

export function assembleStudentJavaCode(entries: JavaFileContent[]): AssembledJavaCode {
  if (entries.length === 0) {
    return { text: '', lineCount: 0, fileCount: 0 };
  }

  if (entries.length === 1) {
    return {
      text: entries[0].content,
      lineCount: countLines(entries[0].content),
      fileCount: 1,
    };
  }

  let totalLines = 0;
  const sections = entries.map((entry) => {
    totalLines += countLines(entry.content);
    return `// ==================== ${entry.path} ====================\n${entry.content}`;
  });

  return {
    text: sections.join('\n\n'),
    lineCount: totalLines,
    fileCount: entries.length,
  };
}

export async function copyTextToClipboard(text: string): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }

  if (typeof document === 'undefined' || typeof document.execCommand !== 'function') {
    throw new Error('Clipboard API is unavailable.');
  }

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.top = '-9999px';
  textarea.style.left = '-9999px';
  textarea.style.opacity = '0';

  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();

  let ok = false;
  try {
    ok = document.execCommand('copy');
  } finally {
    document.body.removeChild(textarea);
  }

  if (!ok) {
    throw new Error('Failed to copy text to clipboard.');
  }
}
