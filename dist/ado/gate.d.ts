import type { CodeReviewItem, GateEvaluation, PendingPrThread, ReviewFunnel, ReviewSeverity } from './types.js';
export declare function countSeverities(reviews: CodeReviewItem[]): Record<ReviewSeverity, number>;
/** pendingThreads: threads do runner (`agentic-code-reviewers`) active/pending (filtradas upstream). */
export declare function evaluateGate(params: {
    newReviews: CodeReviewItem[];
    resolvedCount: number;
    pendingThreads: PendingPrThread[];
}): GateEvaluation;
/** Optional per-run cost context reported by the console and provider CI summaries (AC6). */
export interface RunSummaryContext {
    reviewLevel?: string;
    wallTimeMs?: number;
    maxTokensPerRun?: number;
    funnel?: ReviewFunnel;
}
/**
 * Funnel entries rendered identically by the console and provider CI
 * summaries (AC5): found → publishable → net-new → verified/unverified/
 * dropped (with per-reason-code totals) → posted.
 */
export declare function formatReviewFunnelEntries(funnel: ReviewFunnel): Array<{
    label: string;
    count: number;
}>;
export declare function formatWallTimeMs(wallTimeMs: number): string;
export declare function formatGateSummary(gate: GateEvaluation, agentId: string, runId: string, dryRun: boolean, metrics?: Record<string, number>, context?: RunSummaryContext, funnel?: ReviewFunnel): string;
//# sourceMappingURL=gate.d.ts.map