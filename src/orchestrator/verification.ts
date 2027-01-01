import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import type { ReviewerConfig } from '../config.js';
import type { CodeReviewItem } from '../ado/types.js';
import type { PromptContext } from '../agent/prompt.js';
import { ENGINE_METRIC_KEYS, EMPTY_METRICS, type ExecutionEngine } from '../engine/types.js';
import type { Logger } from '../logger.js';
import { cleanJsonString, extractJsonFromAgentOutput } from '../parser/review-response.js';

/** Closed v1 drop taxonomy (spec 00004): a drop without one of these codes never drops. */
export const VERIFICATION_DROP_REASON_CODES = [
  'unreachable',
  'wrong-line',
  'already-handled',
  'insufficient-evidence',
] as const;
export type VerificationDropReasonCode = (typeof VERIFICATION_DROP_REASON_CODES)[number];

export interface DroppedReview {
  review: CodeReviewItem;
  /** 0-based candidate index the verdict binds to. */
  index: number;
  reasonCode: VerificationDropReasonCode;
}

export interface VerificationResult {
  confirmed: CodeReviewItem[];
  dropped: DroppedReview[];
  unverified: CodeReviewItem[];
  metrics: Record<string, number>;
  elapsedMs: number;
}

const MAX_DIFF_CHARS_PER_FILE = 6_000;
const MAX_IMPACT_FILE_CHARS = 3_000;

function zeroMetrics(): Record<string, number> {
  const metrics: Record<string, number> = {};
  for (const key of Object.values(ENGINE_METRIC_KEYS)) metrics[key] = 0;
  return metrics;
}

/** Changed hunks for one cited file from the packed diff text, bounded. */
function hunksForFile(diffContent: string, fileName: string): string {
  if (!diffContent) return '';
  const normalized = fileName.replace(/^\//, '');
  const blocks = diffContent.split(/(?=^--- a\/)/m);
  const matching = blocks.filter(
    (block) => block.startsWith(`--- a/${normalized}`) || block.includes(`\n+++ b/${normalized}`),
  );
  const source = matching.length > 0 ? matching.join('\n') : diffContent;
  return source.slice(0, MAX_DIFF_CHARS_PER_FILE);
}

/** Bounded contents of `impactPaths` contained inside `repoRoot` (never outside it). */
function impactPathContents(config: ReviewerConfig, candidates: CodeReviewItem[]): string {
  const sections: string[] = [];
  const seen = new Set<string>();
  let realRoot: string;
  try {
    realRoot = realpathSync(config.repoRoot);
  } catch {
    return '';
  }
  for (const candidate of candidates) {
    for (const impactPath of candidate.impactPaths ?? []) {
      if (seen.has(impactPath)) continue;
      seen.add(impactPath);
      const absolute = isAbsolute(impactPath) ? resolve(impactPath) : resolve(config.repoRoot, impactPath);
      if (!existsSync(absolute)) continue;
      try {
        const realAbsolute = realpathSync(absolute);
        const rel = relative(realRoot, realAbsolute);
        if (rel.startsWith('..') || isAbsolute(rel)) continue;
        sections.push(`### ${impactPath}\n${readFileSync(realAbsolute, 'utf8').slice(0, MAX_IMPACT_FILE_CHARS)}`);
      } catch {
        // Unreadable or escaping impact path: the verifier still has the diff hunks.
      }
    }
  }
  return sections.join('\n\n');
}

function buildVerificationPrompt(
  candidates: CodeReviewItem[],
  diffContext: PromptContext,
  impactContents: string,
): string {
  const lines: string[] = [
    '# Verification pass — re-check each candidate against the code',
    '',
    'You are an independent verifier. For every candidate index below, re-read the cited',
    'file and line (and its impacted files) and decide whether the finding is real.',
    'Reply with `confirm` when the finding holds, or `drop` when it is a false positive.',
    'A `drop` verdict MUST carry an explicit `reasonCode` from this closed set:',
    VERIFICATION_DROP_REASON_CODES.map((code) => `- ${code}`).join('\n'),
    '',
    'Respond with **only** JSON:',
    '',
    '```json',
    '{ "verdicts": [{ "index": 0, "verdict": "confirm" } | { "index": 0, "verdict": "drop", "reasonCode": "unreachable" }] }',
    '```',
    '',
    'Verdicts bind strictly by the 0-based candidate `index` below.',
    '',
  ];
  candidates.forEach((candidate, index) => {
    lines.push(`## Candidate ${index}: ${candidate.fileName}:${candidate.lineNumber}`);
    lines.push(`- severity: ${candidate.severity} (score ${candidate.score ?? '?'})`);
    lines.push(`- comment: ${candidate.comment}`);
    if (candidate.analysis) lines.push(`- analysis: ${candidate.analysis}`);
    if (candidate.impactPaths?.length) lines.push(`- impactPaths: ${candidate.impactPaths.join(', ')}`);
    lines.push('');
  });
  for (const fileName of [...new Set(candidates.map((c) => c.fileName))]) {
    const hunks = hunksForFile(diffContext.diffSection.content, fileName);
    if (hunks) {
      lines.push(`## Changed hunks: ${fileName}`, '', hunks, '');
    }
  }
  if (impactContents) {
    lines.push('## Impacted files (bounded excerpts)', '', impactContents, '');
  }
  return lines.join('\n');
}

interface ParsedVerdict {
  index: number;
  verdict: 'confirm' | 'drop';
  reasonCode?: VerificationDropReasonCode;
}

/**
 * Parses index-keyed verdicts. Returns null on any malformed batch: no JSON,
 * non-array verdicts, duplicate/invalid verdicts, a drop without a valid
 * reasonCode, or incomplete candidate coverage. Unknown indices are rejected
 * (ignored) so they can never drop a real candidate; if ignoring them leaves
 * coverage incomplete the batch still fails open.
 */
function parseVerdicts(fullText: string, candidateCount: number): ParsedVerdict[] | null {
  const jsonText = extractJsonFromAgentOutput(fullText);
  if (!jsonText) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    try {
      parsed = JSON.parse(cleanJsonString(jsonText));
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const verdicts = (parsed as Record<string, unknown>).verdicts;
  if (!Array.isArray(verdicts)) return null;

  const byIndex = new Map<number, ParsedVerdict>();
  for (const entry of verdicts) {
    if (!entry || typeof entry !== 'object') return null;
    const record = entry as Record<string, unknown>;
    if (typeof record.index !== 'number' || !Number.isInteger(record.index)) continue;
    const index = record.index;
    if (index < 0 || index >= candidateCount) continue; // unknown index: reject
    if (byIndex.has(index)) return null;
    const verdict = String(record.verdict ?? '').toLowerCase();
    if (verdict === 'confirm') {
      byIndex.set(index, { index, verdict: 'confirm' });
    } else if (verdict === 'drop') {
      const reasonCode = String(record.reasonCode ?? '').trim().toLowerCase();
      if (!(VERIFICATION_DROP_REASON_CODES as readonly string[]).includes(reasonCode)) return null;
      byIndex.set(index, { index, verdict: 'drop', reasonCode: reasonCode as VerificationDropReasonCode });
    } else {
      return null;
    }
  }
  if (byIndex.size !== candidateCount) return null;
  return [...byIndex.values()].sort((a, b) => a.index - b.index);
}

/**
 * Separate read-only verification session over net-new candidates (AC1).
 * Zero candidates short-circuit with zero engine calls (AC2). Any engine
 * error or malformed/incomplete verdict batch fails open: every candidate
 * is returned `unverified` so publishing carries on with the full set.
 * A drop is only ever recorded with an explicit reasonCode (AC3/INV1).
 */
export async function verifyReviews(
  config: ReviewerConfig,
  engine: ExecutionEngine,
  logger: Logger,
  candidates: CodeReviewItem[],
  diffContext: PromptContext,
): Promise<VerificationResult> {
  if (candidates.length === 0) {
    return { confirmed: [], dropped: [], unverified: [], metrics: zeroMetrics(), elapsedMs: 0 };
  }

  const failOpen = (metrics: Record<string, number>, elapsedMs: number): VerificationResult => ({
    confirmed: [],
    dropped: [],
    unverified: [...candidates],
    metrics,
    elapsedMs,
  });

  const prompt = buildVerificationPrompt(
    candidates,
    diffContext,
    impactPathContents(config, candidates),
  );
  logger.info(`Verification: re-checking ${candidates.length} net-new candidate(s)...`);

  const startedAt = performance.now();
  let metrics: Record<string, number> = { ...EMPTY_METRICS };
  let fullText: string;
  try {
    const result = await engine.run(
      config,
      { name: `${config.projectName} Verification`, prompt },
      logger,
    );
    metrics = { ...result.metrics };
    fullText = result.fullText;
  } catch (error) {
    logger.warn(
      `Verification failed (${String(error)}); keeping all ${candidates.length} candidate(s) as unverified.`,
    );
    return failOpen(metrics, performance.now() - startedAt);
  }
  const elapsedMs = performance.now() - startedAt;

  const verdicts = parseVerdicts(fullText, candidates.length);
  if (!verdicts) {
    logger.warn(
      `Verification returned malformed/incomplete verdicts; keeping all ${candidates.length} candidate(s) as unverified.`,
    );
    return failOpen(metrics, elapsedMs);
  }

  const confirmed: CodeReviewItem[] = [];
  const dropped: DroppedReview[] = [];
  for (const verdict of verdicts) {
    const candidate = candidates[verdict.index]!;
    if (verdict.verdict === 'drop') {
      dropped.push({ review: candidate, index: verdict.index, reasonCode: verdict.reasonCode! });
    } else {
      confirmed.push(candidate);
    }
  }
  logger.info(
    `Verification: ${confirmed.length} confirmed, ${dropped.length} dropped, 0 unverified.`,
  );
  return { confirmed, dropped, unverified: [], metrics, elapsedMs };
}
