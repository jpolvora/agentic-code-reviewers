import assert from 'node:assert/strict';

/** Optional per-run context appended to console and provider CI summary emitters (AC6). */
export interface RunSummaryContext {
  reviewLevel?: string;
  wallTimeMs?: number;
  maxTokensPerRun?: number;
}

function matchesTokenNumber(line: string, value: number): boolean {
  return (
    line.includes(String(value)) ||
    line.includes(value.toLocaleString('pt-BR')) ||
    line.includes(value.toLocaleString('en-US'))
  );
}

export function assertRunSummaryReports(
  text: string,
  context: Required<Pick<RunSummaryContext, 'reviewLevel' | 'wallTimeMs'>>,
  totalTokens: number,
): void {
  const lines = text.split('\n');

  assert.ok(
    lines.some(
      (line) =>
        /(level|nível|preset)/i.test(line) &&
        new RegExp(`\\b${context.reviewLevel}\\b`, 'i').test(line),
    ),
    `summary must report review level "${context.reviewLevel}"; got:\n${text}`,
  );

  assert.ok(
    lines.some((line) => /token/i.test(line) && matchesTokenNumber(line, totalTokens)),
    `summary must report total tokens ${totalTokens}; got:\n${text}`,
  );

  const ms = context.wallTimeMs;
  const wallCandidates = [
    String(ms),
    (ms / 1000).toFixed(1),
    (ms / 1000).toFixed(1).replace('.', ','),
    `${Math.floor(ms / 60_000)}m${((ms % 60_000) / 1000).toFixed(0)}s`,
  ];
  assert.ok(
    lines.some(
      (line) =>
        /(tempo|time|wall|elapsed|duração|duration)/i.test(line) &&
        wallCandidates.some((candidate) => line.includes(candidate)),
    ),
    `summary must report wall time ${ms}ms; got:\n${text}`,
  );
}
