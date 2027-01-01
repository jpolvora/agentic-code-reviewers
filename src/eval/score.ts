import { parseCodeReviewResponse } from '../ado/post-comments.js';
import {
  buildDefaultProtectedPatterns,
  buildSafeOutputOptions,
  DEFAULT_MAX_COMMENT_CHARS,
} from '../ado/safe-outputs.js';
import { normalizeFilePath } from '../ado/utils.js';
import { resolveScoreMinForReviewLevel, type ReviewerConfig } from '../config.js';
import { parseAgentReviewOutput } from '../parser/review-response.js';
import type { CodeReviewItem } from '../ado/types.js';

export interface EvalExpectation {
  file: string;
  line?: number;
  lineNumber?: number;
  lineTolerance?: number;
  mustPost?: boolean;
  mustNotPost?: boolean;
}

export interface EvalScenario {
  id: string;
  class: string;
  stack?: string;
  baseFiles?: unknown;
  headFiles?: unknown;
  lineTolerance?: number;
  expectations: EvalExpectation[];
  [key: string]: unknown;
}

export interface EvalManifest {
  version?: number;
  scenarios: EvalScenario[];
  [key: string]: unknown;
}

export interface ScoreOptions {
  output?: string;
  text?: string;
  content?: string;
  diffText?: string;
  diff?: string;
  scoreMin?: number;
  reviewLevel?: string;
  safeOutputs?: boolean;
  requireDiffLine?: boolean;
  maxCommentChars?: number;
  protectedPatterns?: string[];
}

export interface EvalTokenMetrics {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
}

export interface ScenarioScore {
  scenarioId: string;
  class: string;
  posted: number;
  missed: number;
  falsePositives: number;
  tokens?: EvalTokenMetrics;
  wallTimeMs?: number;
}

export interface ClassScore {
  posted: number;
  missed: number;
  falsePositives: number;
  precision: number;
  recall: number;
}

export interface CorpusScore {
  byClass: Record<string, ClassScore>;
  results: ScenarioScore[];
  totals: ClassScore;
}

export type EvalCapture =
  | string
  | {
      output?: string;
      text?: string;
      content?: string;
      fullText?: string;
      diffText?: string;
      diff?: string;
      scoreMin?: number;
      reviewLevel?: string;
      safeOutputs?: boolean;
      requireDiffLine?: boolean;
      maxCommentChars?: number;
      protectedPatterns?: string[];
      metrics?: Record<string, number>;
      tokens?: Partial<EvalTokenMetrics> | number;
      [key: string]: unknown;
    }
  | undefined;

type Capture = EvalCapture;

function resolveScoreInputs(
  capture: Capture,
  options?: ScoreOptions,
): Required<Pick<ScoreOptions, 'output' | 'scoreMin'>> & ScoreOptions {
  const fromCapture: ScoreOptions =
    typeof capture === 'string' ? { output: capture } : { ...(capture ?? {}) };
  const merged: ScoreOptions = { ...fromCapture, ...(options ?? {}) };
  return {
    ...merged,
    output: merged.output ?? merged.text ?? merged.content ?? (merged as { fullText?: string }).fullText ?? '',
    scoreMin: resolveScoreMinForReviewLevel(merged.reviewLevel, merged.scoreMin),
  };
}

function fileMatches(reviewFile: string, expectedFile: string): boolean {
  const review = normalizeFilePath(reviewFile);
  const expected = normalizeFilePath(expectedFile);
  return review === expected || review.endsWith(expected) || expected.endsWith(review);
}

function expectationMatchesReview(
  expectation: EvalExpectation,
  review: CodeReviewItem,
  scenarioTolerance?: number,
): boolean {
  if (!fileMatches(review.fileName, expectation.file)) return false;
  const expectedLine = expectation.line ?? expectation.lineNumber;
  if (expectedLine === undefined) return true;
  if (!Number.isInteger(expectedLine) || expectedLine < 1) return false;
  const tolerance = expectation.lineTolerance ?? scenarioTolerance ?? 0;
  return Math.abs(review.lineNumber - expectedLine) <= tolerance;
}

function gatedPostedReviews(output: string, options: ScoreOptions & { scoreMin: number }): CodeReviewItem[] {
  let raw;
  try {
    raw = parseAgentReviewOutput(output);
  } catch {
    return [];
  }
  const diffText = options.diffText ?? options.diff ?? '';
  const useSafeOutputs = options.safeOutputs === true || (options.safeOutputs !== false && Boolean(diffText));
  const safeOptions = useSafeOutputs
    ? buildSafeOutputOptions(
        {
          safeOutputs: true,
          requireDiffLine: options.requireDiffLine ?? true,
          maxCommentChars: options.maxCommentChars ?? DEFAULT_MAX_COMMENT_CHARS,
          protectedPatterns: options.protectedPatterns ?? buildDefaultProtectedPatterns(),
          scoreMin: options.scoreMin,
        } as ReviewerConfig,
        diffText,
      )
    : undefined;
  return parseCodeReviewResponse(raw, options.scoreMin, safeOptions).reviews;
}

export function scoreScenario(
  scenario: EvalScenario,
  capture?: Capture,
  options?: ScoreOptions,
): ScenarioScore {
  const resolved = resolveScoreInputs(capture, options);
  const postedReviews = gatedPostedReviews(resolved.output, resolved);
  const expectations = Array.isArray(scenario.expectations) ? scenario.expectations : [];
  const mustPost = expectations.filter((e) => e.mustPost === true);
  const matchedIndexes = new Set<number>();

  for (const expectation of mustPost) {
    const index = postedReviews.findIndex(
      (review, i) =>
        !matchedIndexes.has(i) &&
        expectationMatchesReview(expectation, review, scenario.lineTolerance),
    );
    if (index >= 0) matchedIndexes.add(index);
  }

  return {
    scenarioId: String(scenario.id ?? ''),
    class: String(scenario.class ?? 'unknown'),
    posted: matchedIndexes.size,
    missed: mustPost.length - matchedIndexes.size,
    falsePositives: postedReviews.length - matchedIndexes.size,
  };
}

function captureForScenario(
  captures: Record<string, Capture> | Map<string, Capture> | Array<Record<string, unknown>>,
  scenarioId: string,
): Capture {
  if (captures instanceof Map) return captures.get(scenarioId);
  if (Array.isArray(captures)) {
    const entry = captures.find(
      (item) => String(item.scenarioId ?? item.id ?? '') === scenarioId,
    ) as Capture | undefined;
    return entry;
  }
  return captures[scenarioId];
}

export function scoreCorpus(
  manifest: EvalManifest,
  captures: Record<string, Capture> | Map<string, Capture> | Array<Record<string, unknown>> = {},
  options: ScoreOptions = {},
): CorpusScore {
  const scenarios = [...(manifest.scenarios ?? [])].sort((a, b) =>
    String(a.id).localeCompare(String(b.id)),
  );
  const byClass: Record<string, ClassScore> = {};
  const totals: ClassScore = { posted: 0, missed: 0, falsePositives: 0, precision: 1, recall: 1 };
  const results: ScenarioScore[] = [];

  for (const scenario of scenarios) {
    const score = scoreScenario(scenario, captureForScenario(captures, String(scenario.id)), options);
    results.push(score);
    const bucket = (byClass[score.class] ??= {
      posted: 0,
      missed: 0,
      falsePositives: 0,
      precision: 1,
      recall: 1,
    });
    bucket.posted += score.posted;
    bucket.missed += score.missed;
    bucket.falsePositives += score.falsePositives;
    totals.posted += score.posted;
    totals.missed += score.missed;
    totals.falsePositives += score.falsePositives;
  }

  for (const bucket of [...Object.values(byClass), totals]) {
    bucket.precision =
      bucket.posted + bucket.falsePositives > 0
        ? bucket.posted / (bucket.posted + bucket.falsePositives)
        : 1;
    bucket.recall =
      bucket.posted + bucket.missed > 0 ? bucket.posted / (bucket.posted + bucket.missed) : 1;
  }

  return { byClass, results, totals };
}
