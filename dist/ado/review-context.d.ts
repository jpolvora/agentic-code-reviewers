import { AdoClient } from './client.js';
import type { AdoThreadsResponse, PendingPrThread, ReviewContextResult } from './types.js';
export declare function getReviewSummaryFromComment(content: string, botTag: string): string;
/** Texto integral do comentário da thread (sem truncar) para análise do auto-fix. */
export declare function getThreadDescription(content: string, botTag: string): string;
type ThreadCommentLike = {
    content: string;
    isDeleted?: boolean;
    commentType?: number;
};
/**
 * True when the thread carries a bot reply-only reply (spec 00008) with no
 * newer non-bot comment after it; a newer human comment re-enables evaluation.
 * The root is the first visible text comment (same predicate as
 * `getFirstVisibleComment`), so leading system/deleted comments cannot make a
 * root that merely quotes the marker count as a reply-only reply, and trailing
 * non-text comments cannot reset the already-replied state.
 */
export declare function hasAutoFixReplyOnlyComment(comments: ReadonlyArray<ThreadCommentLike>, _botTag: string): boolean;
/**
 * Visible text comments after the root (first visible text comment), trimmed
 * and non-empty — e.g. a human follow-up that re-enables evaluation of a
 * reply-only thread and must reach the auto-fix prompt.
 */
export declare function getFollowUpComments(comments: ReadonlyArray<ThreadCommentLike>): string[];
/** Root description plus follow-up comments, so re-evaluation sees the whole conversation. */
export declare function getThreadDescriptionWithFollowUps(comments: ReadonlyArray<ThreadCommentLike>, botTag: string): string;
/** Threads pendentes do runner para gate e resumo final (exclui revisores humanos). */
export declare function filterGatePendingThreads(threads: PendingPrThread[]): PendingPrThread[];
export declare function getPullRequestReviewContext(client: AdoClient, pullRequestId: number, botTag: string, log: (msg: string) => void): Promise<ReviewContextResult>;
export declare function testReviewSummaryAlreadyPosted(threads: AdoThreadsResponse | null, botTag: string, summaryText: string): boolean;
export {};
//# sourceMappingURL=review-context.d.ts.map