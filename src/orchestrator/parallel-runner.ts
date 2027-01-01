import type { ReviewerConfig } from '../config.js';
import type { DiffOptions } from '../git/diff.js';
import { buildDiffPromptSection } from '../git/diff-prompt.js';
import { ENGINE_METRIC_KEYS, type ExecutionEngine, type EngineRunResult } from '../engine/types.js';
import type { Logger } from '../logger.js';
import { runCodeReviewAgent } from '../agent/runner.js';
import type { PromptContext } from '../agent/prompt.js';
import { parseAgentReviewOutput } from '../parser/review-response.js';
import { chunkFilesByCount } from './chunk-diff.js';
import { mergeCodeReviewResponses, mergeReviews } from './merge-reviews.js';
import { runMetaReviewer } from './meta-reviewer.js';
import { getDiffPatch } from '../git/diff.js';
import { prefetchMcpObservations } from '../mcp/mcp-prompt.js';

export interface ParallelReviewOptions {
  parallelChunks: number;
  metaReviewer: boolean;
  filteredFiles: string[];
  diffRange: string;
  diffOptions: DiffOptions;
}

/**
 * Single-session preflight guardrail: adapters expose no mid-turn token
 * cancellation, so an oversized prompt only warns (AC5/AC6, INV1). Shared by
 * the parallel runner (single-chunk case) and the index.ts single-session
 * branch (`parallelChunks <= 1`), which never reaches `runParallelReview`.
 * Returns true when a warning was emitted.
 */
export function warnIfSingleSessionPromptExceedsTokenBudget(
  maxTokensPerRun: number,
  context: PromptContext,
  logger: Logger,
): boolean {
  if (maxTokensPerRun <= 0) return false;
  const promptChars =
    context.workItemContext.length +
    context.prDescriptionContext.length +
    context.existingReviewContext.length +
    context.rulesContext.length +
    context.diffSection.content.length;
  const estimatedTokens = Math.ceil(promptChars / 4);
  if (estimatedTokens <= maxTokensPerRun) return false;
  logger.warn(
    `Token budget warning: estimated prompt size (~${estimatedTokens} tokens) may exceed ` +
      `maxTokensPerRun (${maxTokensPerRun} tokens); single-session runs cannot abort mid-engine ` +
      `on tokens, so the run completes and reports actual usage.`,
  );
  return true;
}

export async function runParallelReview(
  config: ReviewerConfig,
  baseContext: PromptContext,
  engine: ExecutionEngine,
  logger: Logger,
  options: ParallelReviewOptions,
): Promise<EngineRunResult> {
  const fileChunks = chunkFilesByCount(options.filteredFiles, options.parallelChunks);
  logger.info(`Parallel review: ${fileChunks.length} chunk(s), ${options.filteredFiles.length} file(s)`);

  const mcpObservations = config.mcpEnabled ? prefetchMcpObservations(config, baseContext) : undefined;

  const maxTokensPerRun = config.maxTokensPerRun ?? 0;

  if (fileChunks.length === 1) {
    warnIfSingleSessionPromptExceedsTokenBudget(maxTokensPerRun, baseContext, logger);
  }

  const runChunk = async (files: string[], index: number): Promise<EngineRunResult> => {
    const diffSection = buildDiffPromptSection(
      config.repoRoot,
      options.diffRange,
      files,
      options.diffOptions,
      config.diffMaxBytes,
    );
    const chunkContext: PromptContext = {
      ...baseContext,
      diffSection,
      diffStats: {
        fileCount: files.length,
        files,
      },
      ...(mcpObservations !== undefined ? { mcpObservations } : {}),
    };

    logger.info(`Chunk ${index + 1}/${fileChunks.length}: ${files.length} file(s)`);
    return runCodeReviewAgent(config, chunkContext, engine, logger);
  };

  const chunkTokens = (metrics: Record<string, number>): number => {
    const total = metrics[ENGINE_METRIC_KEYS.totalTokens] ?? 0;
    if (total > 0) return total;
    return (
      (metrics[ENGINE_METRIC_KEYS.inputTokens] ?? 0) +
      (metrics[ENGINE_METRIC_KEYS.outputTokens] ?? 0)
    );
  };

  let chunkResults: EngineRunResult[];
  let stoppedEarly = false;
  if (maxTokensPerRun > 0) {
    // A positive budget serializes launches so cumulative tokens can stop
    // further chunks between launches (AC5); budget 0 keeps Promise.all (INV2).
    chunkResults = [];
    let cumulativeTokens = 0;
    for (let index = 0; index < fileChunks.length; index++) {
      if (cumulativeTokens > maxTokensPerRun) {
        stoppedEarly = true;
        logger.warn(
          `Token budget exceeded: cumulative tokens (${cumulativeTokens}) exceed ` +
            `maxTokensPerRun (${maxTokensPerRun}); stopping before chunk ${index + 1}/${fileChunks.length}.`,
        );
        break;
      }
      const result = await runChunk(fileChunks[index]!, index);
      chunkResults.push(result);
      cumulativeTokens += chunkTokens(result.metrics);
    }
  } else {
    chunkResults = await Promise.all(fileChunks.map((files, index) => runChunk(files, index)));
  }

  const parsedChunks = chunkResults.map((r) => parseAgentReviewOutput(r.fullText));
  let merged = mergeCodeReviewResponses(parsedChunks);

  if (options.metaReviewer && merged.reviews.length > 0) {
    const diffExcerpt = getDiffPatch(config.repoRoot, options.diffRange, {
      ...options.diffOptions,
      files: options.filteredFiles,
    });
    const filtered = await runMetaReviewer(config, engine, logger, merged.reviews, diffExcerpt);
    const originalCritical = merged.reviews.filter((r) => r.severity === 'critical');
    const metaCritical = filtered.filter((r) => r.severity === 'critical');
    const metaNonCritical = filtered.filter((r) => r.severity !== 'critical');
    merged = { ...merged, reviews: mergeReviews([originalCritical, metaCritical, metaNonCritical]) };
  }

  const fullText = JSON.stringify({
    reviews: merged.reviews,
    resolvedThreads: merged.resolvedThreads,
    reviewSummary: merged.reviewSummary,
  });

  const summedMetrics: Record<string, number> = {};
  for (const key of Object.values(ENGINE_METRIC_KEYS)) {
    summedMetrics[key] = chunkResults.reduce((sum, r) => sum + (r.metrics[key] ?? 0), 0);
  }
  // Chunks may report only input/output tokens (no total, or an explicit 0);
  // summing the raw total key would persist 0 and defeat the
  // `total ?? input + output` fallbacks in the summary consumers. Recompute
  // the total per chunk via chunkTokens (authoritative total when > 0,
  // otherwise input + output), covering all-missing and mixed shapes alike.
  summedMetrics[ENGINE_METRIC_KEYS.totalTokens] = chunkResults.reduce(
    (sum, r) => sum + chunkTokens(r.metrics),
    0,
  );

  const last = chunkResults[chunkResults.length - 1];
  return {
    sessionId: chunkResults.map((r) => r.sessionId).join('+'),
    runId: last?.runId ?? '',
    status:
      !stoppedEarly && chunkResults.every((r) => r.status !== 'failed')
        ? 'completed'
        : 'partial',
    fullText,
    metrics: summedMetrics,
  };
}
