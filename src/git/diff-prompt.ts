import { formatDiffSizeKb, getDiffPatch, getFileDiffPatch, type DiffOptions } from './diff.js';

export type DiffPromptMode = 'full' | 'per-file' | 'empty';

export interface DiffPromptSection {
  mode: DiffPromptMode;
  content: string;
  totalBytes: number;
  includedFiles: number;
  omittedFiles: number;
}

/** Teto de bytes do diff embutido no prompt (~100 KB). */
export const MAX_DIFF_PROMPT_BYTES = 100_000;

function formatFileSection(file: string, patch: string): string {
  return `### ${file}\n\n\`\`\`diff\n${patch.trimEnd()}\n\`\`\``;
}

function diffPriorityTier(file: string): number {
  const lower = file.replace(/\\/g, '/').toLowerCase();
  const base = lower.slice(lower.lastIndexOf('/') + 1);
  if (lower.endsWith('.md') || lower.startsWith('docs/') || lower.startsWith('.sdw/specs/')) {
    return 3;
  }
  const directories = lower.split('/').slice(0, -1);
  if (
    directories.some((part) => part === 'test' || part === 'tests' || part === '__tests__') ||
    base.includes('.test.') ||
    base.includes('.spec.')
  ) {
    return 2;
  }
  return 1;
}

function orderFilesByPriority(files: string[]): string[] {
  return [...files].sort((a, b) => {
    const tierDiff = diffPriorityTier(a) - diffPriorityTier(b);
    if (tierDiff !== 0) {
      return tierDiff;
    }
    const normalizedA = a.replace(/\\/g, '/');
    const normalizedB = b.replace(/\\/g, '/');
    return normalizedA < normalizedB ? -1 : normalizedA > normalizedB ? 1 : 0;
  });
}

/**
 * Builds the diff section for the agent prompt.
 * Small PR: full unified diff. Large PR: per file by priority tier up to the byte cap.
 */
export function buildDiffPromptSection(
  cwd: string,
  diffRange: string,
  files: string[],
  options: DiffOptions = {},
  maxBytes: number = MAX_DIFF_PROMPT_BYTES,
): DiffPromptSection {
  if (files.length === 0 || maxBytes <= 0) {
    return {
      mode: 'empty',
      content:
        files.length === 0
          ? ''
          : '> Diff elegível omitido devido ao teto de bytes (0). Use `git diff` via tools nos paths listados acima.',
      totalBytes: 0,
      includedFiles: 0,
      omittedFiles: files.length,
    };
  }

  const scoped: DiffOptions = { ...options, files };
  const fullPatch = getDiffPatch(cwd, diffRange, scoped);
  const fullBytes = Buffer.byteLength(fullPatch, 'utf8');

  if (fullBytes > 0 && fullBytes <= maxBytes) {
    return {
      mode: 'full',
      content: `\`\`\`diff\n${fullPatch.trimEnd()}\n\`\`\``,
      totalBytes: fullBytes,
      includedFiles: files.length,
      omittedFiles: 0,
    };
  }

  const sections: string[] = [];
  const omittedEntries: { file: string; patchBytes: number }[] = [];
  let usedBytes = 0;
  let included = 0;
  let firstOversized:
    | { section: string; sectionBytes: number; omittedEntry: { file: string; patchBytes: number } }
    | undefined;

  for (const file of orderFilesByPriority(files)) {
    const patch = getFileDiffPatch(cwd, diffRange, file, options);
    const patchBytes = Buffer.byteLength(patch, 'utf8');
    if (!patch.trim()) {
      omittedEntries.push({ file, patchBytes });
      continue;
    }

    const section = formatFileSection(file, patch);
    const sectionBytes = Buffer.byteLength(section, 'utf8');

    if (usedBytes + sectionBytes > maxBytes) {
      const omittedEntry = { file, patchBytes };
      omittedEntries.push(omittedEntry);
      firstOversized ??= { section, sectionBytes, omittedEntry };
      continue;
    }

    sections.push(section);
    usedBytes += sectionBytes;
    included += 1;
  }

  if (included === 0) {
    if (!firstOversized) {
      return {
        mode: 'empty',
        content:
          '> Diff elegível vazio ou acima do teto de bytes. Use `git diff` via tools nos paths listados acima.',
        totalBytes: 0,
        includedFiles: 0,
        omittedFiles: files.length,
      };
    }
    // No file fits the cap: still include the highest-priority patch.
    sections.push(firstOversized.section);
    usedBytes += firstOversized.sectionBytes;
    included += 1;
    const omittedIndex = omittedEntries.indexOf(firstOversized.omittedEntry);
    if (omittedIndex !== -1) {
      omittedEntries.splice(omittedIndex, 1);
    }
  }

  const omitted = omittedEntries.length;
  let header = `> Diff per file (${included}/${files.length} included, ${formatDiffSizeKb(usedBytes)}).`;
  if (omitted > 0) {
    header += ` ${omitted} omitted file(s) — use tools to read omitted files:\n`;
    header += omittedEntries
      .map((entry) => `> - ${entry.file} (${formatDiffSizeKb(entry.patchBytes)})`)
      .join('\n');
    header += '\n\n';
  } else {
    header += '\n\n';
  }

  return {
    mode: 'per-file',
    content: header + sections.join('\n\n'),
    totalBytes: usedBytes,
    includedFiles: included,
    omittedFiles: omitted,
  };
}
