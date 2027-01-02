import type { ReviewerConfig } from '../config.js';
import type { CodeReviewItem } from '../ado/types.js';
import type { PromptContext } from '../agent/prompt.js';
import { type ExecutionEngine } from '../engine/types.js';
import type { Logger } from '../logger.js';
/** Closed v1 drop taxonomy (spec 00004): a drop without one of these codes never drops. */
export declare const VERIFICATION_DROP_REASON_CODES: readonly ["unreachable", "wrong-line", "already-handled", "insufficient-evidence"];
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
/**
 * Separate read-only verification session over net-new candidates (AC1).
 * Zero candidates short-circuit with zero engine calls (AC2). Any engine
 * error or malformed/incomplete verdict batch fails open: every candidate
 * is returned `unverified` so publishing carries on with the full set.
 * A drop is only ever recorded with an explicit reasonCode (AC3/INV1).
 */
export declare function verifyReviews(config: ReviewerConfig, engine: ExecutionEngine, logger: Logger, candidates: CodeReviewItem[], diffContext: PromptContext): Promise<VerificationResult>;
//# sourceMappingURL=verification.d.ts.map