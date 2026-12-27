export interface SeparatedClientStdout {
  rawStdout: string;
  cleanStdout: string;
  interactiveTranscript: string;
}

export function sanitizeStdinInput(raw: string): string {
  if (!raw) return '';
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const hadTrailingNewline = normalized.endsWith('\n');
  const sanitized = normalized
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n');
  return hadTrailingNewline ? sanitized : `${sanitized}\n`;
}

export function splitStdinLines(stdinInput: string): string[] {
  if (!stdinInput) return [];
  const normalized = stdinInput.replace(/\r\n/g, '\n');
  const trimmedOneTrailing = normalized.endsWith('\n')
    ? normalized.slice(0, -1)
    : normalized;
  return trimmedOneTrailing.split('\n');
}

function formatInputDisplay(line: string): string {
  return line.trim() === '' ? '<Enter>' : line;
}

/**
 * Client-side fallback mirroring the backend Strategy 1 detector so legacy
 * `ExecutionResult` records saved before `cleanStdout` existed still display
 * Clean Output vs Raw Stdout and the terminal transcript immediately.
 */
export function separatePromptsFromOutputClient(
  rawStdout: string,
  stdinInput: string
): SeparatedClientStdout {
  if (!stdinInput || stdinInput.length === 0) {
    return {
      rawStdout,
      cleanStdout: rawStdout,
      interactiveTranscript: '',
    };
  }

  const normalizedRaw = rawStdout.replace(/\r\n/g, '\n');
  const stdinLines = splitStdinLines(stdinInput);

  const maxPrefixLen = Math.min(80, Math.floor(normalizedRaw.length / 2));
  for (let len = 3; len <= maxPrefixLen; len++) {
    const unit = normalizedRaw.slice(0, len);
    if (!/\p{L}/u.test(unit)) {
      continue;
    }
    if (unit.endsWith('\n') && !/[:?>=\])]$/.test(unit.trimEnd())) {
      continue;
    }

    let count = 1;
    while (normalizedRaw.startsWith(unit, count * len)) {
      count++;
    }
    if (count < 2) {
      continue;
    }

    const remainder = normalizedRaw.slice(count * len);
    const cleanStdout = remainder.trim();
    const promptDisplay = unit.replace(/\n+$/, '');
    const transcriptLines: string[] = [];

    for (let i = 0; i < count; i++) {
      if (i < stdinLines.length) {
        const sep = promptDisplay.endsWith(' ') ? '' : ' ';
        transcriptLines.push(`${promptDisplay}${sep}${formatInputDisplay(stdinLines[i])}`);
      } else {
        transcriptLines.push(promptDisplay);
      }
    }

    if (cleanStdout) {
      transcriptLines.push(cleanStdout);
    }

    return {
      rawStdout,
      cleanStdout,
      interactiveTranscript: transcriptLines.join('\n'),
    };
  }

  const fallbackParts: string[] = [];
  if (stdinLines.length > 0) {
    fallbackParts.push(`[stdin] ${stdinLines.map(formatInputDisplay).join(' | ')}`);
  }
  const normalizedTrimmed = normalizedRaw.trim();
  if (normalizedTrimmed) {
    fallbackParts.push(normalizedTrimmed);
  }
  return {
    rawStdout,
    cleanStdout: rawStdout,
    interactiveTranscript: fallbackParts.join('\n'),
  };
}
