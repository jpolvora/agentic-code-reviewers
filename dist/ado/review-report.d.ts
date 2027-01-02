import type { CodeReviewItem, DeveloperAction, GateEvaluation, PendingPrThread, ReviewFunnel, ReviewSeverity } from './types.js';
export type ReportFindingOrigin = 'introduced' | 'pre-existing';
export type ReportFindingKind = 'important' | 'minor';
/** Optional spec 00006-style metadata carried on reviews/threads when present. */
export type ReviewWithMeta = CodeReviewItem & {
    origin?: ReportFindingOrigin;
    kind?: ReportFindingKind;
};
export type ThreadWithMeta = PendingPrThread & {
    origin?: ReportFindingOrigin;
    kind?: ReportFindingKind;
    severity?: ReviewSeverity;
};
export interface ReviewReportFinding {
    file: string;
    line: number;
    severity: ReviewSeverity;
    score: number;
    origin: ReportFindingOrigin;
    kind: ReportFindingKind;
    action: DeveloperAction;
}
export interface ReviewReportThread {
    threadId: string;
    file: string;
    line: number;
    severity: ReviewSeverity;
    origin: ReportFindingOrigin;
    kind: ReportFindingKind;
    status: string;
}
export interface BuildReviewReportParams {
    generatedAt: string;
    dryRun: boolean;
    provider: string;
    engine: string;
    model: string;
    variant?: string | null;
    botTag: string;
    pullRequestId: number;
    reviewLevel?: string;
    policyHash?: string | null;
    policyRef?: string;
    gate: GateEvaluation;
    funnel?: ReviewFunnel | null;
    round: {
        current: number;
        max: number;
        escalated: boolean;
        suppressedCount: number;
    };
    suppressedMinorCount: number;
    metrics: Record<string, number>;
    elapsedMs: number;
    newReviews?: ReviewWithMeta[];
    pendingThreads?: ThreadWithMeta[];
    resolvedCount?: number;
}
export interface ReviewReportCounts {
    newTotal: number;
    newByOrigin: Record<ReportFindingOrigin, number>;
    newByKind: Record<ReportFindingKind, number>;
    newBySeverity: Record<ReviewSeverity, number>;
    openBotTotal: number;
    openByOrigin: Record<ReportFindingOrigin, number>;
    openByKind: Record<ReportFindingKind, number>;
    openIntroducedImportant: number;
    resolvedCount: number;
    suppressedMinorCount: number;
}
export interface ReviewReport {
    schemaVersion: 1;
    generatedAt: string;
    dryRun: boolean;
    provider: string;
    engine: string;
    model: string;
    variant: string | null;
    botTag: string;
    pullRequestId: number;
    reviewLevel: string | null;
    policyHash: string | null;
    policyRef: string | null;
    funnel: ReviewFunnel | null;
    newFindings: ReviewReportFinding[];
    openBotThreads: ReviewReportThread[];
    counts: ReviewReportCounts;
    round: {
        current: number;
        max: number;
        escalated: boolean;
        suppressedCount: number;
    };
    metrics: Record<string, number>;
    verdict: 'clean' | 'issues';
}
/** The single shared `<!-- acr-meta: ... -->` codec lives in `src/git/markers.ts`; re-exported here for existing report-module consumers. */
export { formatFindingMetaMarker, parseFindingMetaMarker, type FindingMetaMarker } from '../git/markers.js';
/**
 * Pure schema-v1 builder: metadata only. Never copies comment, analysis,
 * suggestedFix, thread summary/description, or gate reason text into the
 * report, so the artifact stays safe for CI retention.
 */
export declare function buildReviewReport(params: BuildReviewReportParams): ReviewReport;
/** Creates parent directories and writes atomically (temp file + rename). */
export declare function writeReviewReport(filePath: string, report: ReviewReport): void;
//# sourceMappingURL=review-report.d.ts.map