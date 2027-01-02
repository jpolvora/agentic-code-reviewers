import type { ReviewerConfig } from '../config.js';
import type { DiffOptions } from '../git/diff.js';
import { type ExecutionEngine, type EngineRunResult } from '../engine/types.js';
import type { Logger } from '../logger.js';
import type { PromptContext } from '../agent/prompt.js';
export interface ParallelReviewOptions {
    parallelChunks: number;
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
export declare function warnIfSingleSessionPromptExceedsTokenBudget(maxTokensPerRun: number, context: PromptContext, logger: Logger): boolean;
export declare function runParallelReview(config: ReviewerConfig, baseContext: PromptContext, engine: ExecutionEngine, logger: Logger, options: ParallelReviewOptions): Promise<EngineRunResult>;
//# sourceMappingURL=parallel-runner.d.ts.map