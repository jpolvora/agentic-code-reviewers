export type ReviewSeverity = 'critical' | 'warning' | 'suggestion';
export type DeveloperAction = 'fix-code' | 'resolve-comment' | 'escalate';
/** Finding origin (spec 00006/00009): introduced by this PR vs pre-existing. */
export type FindingOrigin = 'introduced' | 'pre-existing';
/** Finding kind (spec 00006/00009): important vs minor (suggestion defaults to minor). */
export type FindingKind = 'important' | 'minor';
export interface CodeReviewItem {
    fileName: string;
    lineNumber: number;
    severity: ReviewSeverity;
    comment: string;
    /** Score 0–10: orientação de severidade para o desenvolvedor */
    score?: number;
    developerAction?: DeveloperAction;
    /** Análise profunda: caminho de execução, invariants, coerência com WI */
    analysis?: string;
    /** Arquivos/caminhos adjacentes analisados */
    impactPaths?: string[];
    /** Estratégia de correção sugerida para o desenvolvedor */
    suggestedFix?: string;
    /** Agrupamento de ocorrências irmãs do mesmo defeito em outros arquivos */
    relatedOccurrences?: {
        fileName: string;
        lineNumber: number;
    }[];
    origin?: FindingOrigin;
    kind?: FindingKind;
}
export interface ResolvedThreadItem {
    threadId?: string | number;
    fileName?: string;
    lineNumber?: number;
    note?: string;
}
export interface CodeReviewResponse {
    reviews: CodeReviewItem[];
    resolvedThreads: ResolvedThreadItem[];
    reviewSummary: string;
}
/**
 * Publication funnel (spec 00004): deterministic-gate counts are populated by
 * `parseCodeReviewResponse`; dedup/escalation/verification/posted counts are
 * filled in by `src/index.ts` as the run advances. In-memory only — never
 * persisted, so there is no legacy format to migrate.
 */
export interface ReviewFunnel {
    found: number;
    policyRejected: number;
    safeOutputsRejected: number;
    publishable: number;
    deduped: number;
    escalationSuppressed: number;
    netNew: number;
    verified: number;
    unverified: number;
    dropped: number;
    dropReasons: Record<string, number>;
    posted: number;
}
export interface ParsedCodeReviewResponse extends CodeReviewResponse {
    hasCriticalReviews: boolean;
    reviewsJson: string;
    funnel: ReviewFunnel;
}
export interface ActiveThreadInfo {
    threadId: string;
    filePath: string;
    lineNumber: number;
    status: string;
    summary: string;
    /** Texto completo do comentário raiz da thread (para auto-fix). */
    description: string;
    botCommentId: string | number;
    hasResolutionReply: boolean;
    /** True when an unanswered reply-only bot reply exists (spec 00008); false when a newer non-bot comment follows it. */
    hasAutoFixReplyOnly?: boolean;
    origin?: FindingOrigin;
    kind?: FindingKind;
    severity?: ReviewSeverity;
}
export interface PendingPrThread {
    threadId: string;
    status: string;
    filePath: string | null;
    lineNumber: number | null;
    author: string;
    isBot: boolean;
    botTag: string | null;
    summary: string;
    origin?: FindingOrigin;
    kind?: FindingKind;
    severity?: ReviewSeverity;
}
export interface ReviewContextResult {
    existingKeys: Map<string, boolean>;
    contextForLlm: string;
    /** Review threads abertas com arquivo+linha (auto-fix, resolução, gate). */
    fileReviewThreads: ActiveThreadInfo[];
    allThreads: AdoThreadsResponse | null;
    pendingThreads: PendingPrThread[];
}
export interface AdoThreadComment {
    id: number;
    parentCommentId: number;
    content: string;
    commentType: number;
    isDeleted?: boolean;
    author?: {
        displayName?: string;
    };
}
export interface AdoThread {
    id: number;
    status: string;
    isDeleted?: boolean;
    threadContext?: {
        filePath: string;
        rightFileStart?: {
            line: number;
            offset?: number;
        };
    };
    comments: AdoThreadComment[];
}
export interface AdoThreadsResponse {
    value: AdoThread[];
}
export interface AdoWorkItem {
    id: number;
    fields: Record<string, unknown>;
}
export interface AdoWorkItemsResponse {
    value: AdoWorkItem[];
}
export interface PostingPlan {
    reviewsJson: string;
    reviewSummary: string;
    postSummary: boolean;
}
export interface PostedReviewThread {
    threadId: string;
    botCommentId: string | number;
    review: CodeReviewItem;
}
export interface GateEvaluation {
    /** Indica issues de review abertas (threads novas ou pendentes). Não altera o exit code da pipeline. */
    shouldFail: boolean;
    reason: string;
    newReviewsCount: number;
    resolvedCount: number;
    pendingThreadCount: number;
    pendingThreads: PendingPrThread[];
    severities: Record<ReviewSeverity, number>;
}
//# sourceMappingURL=types.d.ts.map