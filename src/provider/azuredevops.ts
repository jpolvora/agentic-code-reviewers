import type { ReviewerConfig } from '../config.js';
import type { Logger } from '../logger.js';
import { AdoClient } from '../ado/client.js';
import { getPullRequestContext } from '../ado/pull-request.js';
import { getPullRequestReviewContext } from '../ado/review-context.js';
import { getPullRequestWorkItemContext } from '../ado/work-items.js';
import {
  resolvePullRequestReviewThreads,
  setPullRequestComments,
  setPullRequestReviewSummary,
} from '../ado/post-comments.js';
import { parseRoundStateFromThreads, persistRoundState } from '../ado/round-state.js';
import { emitPipelineReviewOutput } from '../ado/pipeline-logging.js';
import { AUTO_FIX_REPLY_ONLY_MARKER } from '../git/markers.js';
import type { SafeOutputOptions } from '../ado/safe-outputs.js';
import type { RunSummaryContext } from '../ado/gate.js';
import type { PlatformProvider } from './types.js';
import type {
  ActiveThreadInfo,
  CodeReviewItem,
  GateEvaluation,
  PostedReviewThread,
  ReviewContextResult,
  ReviewFunnel,
} from '../ado/types.js';
import type { RoundStateCommentInput, RoundStateLocation } from '../ado/round-state.js';

export class AdoProvider implements PlatformProvider {
  readonly name = 'azuredevops';
  private config!: ReviewerConfig;
  private ado!: AdoClient;

  async initialize(config: ReviewerConfig, _logger: Logger): Promise<void> {
    this.config = config;
    this.ado = new AdoClient(
      config.organization,
      config.project,
      config.repositoryName,
      config.adoAccessToken,
    );
  }

  async getPullRequestContext(log?: (msg: string) => void) {
    return getPullRequestContext(this.ado, this.config.pullRequestId, log);
  }

  async getPullRequestReviewContext(botTag: string, log: (msg: string) => void): Promise<ReviewContextResult> {
    return getPullRequestReviewContext(this.ado, this.config.pullRequestId, botTag, log);
  }

  async getPullRequestWorkItemContext(maxWorkItems?: number, log?: (msg: string) => void) {
    return getPullRequestWorkItemContext(this.ado, this.config.pullRequestId, maxWorkItems, log);
  }

  async resolvePullRequestReviewThreads(
    botTag: string,
    activeThreads: ActiveThreadInfo[],
    resolvedItems: any[],
    log: (msg: string) => void,
  ): Promise<number> {
    return resolvePullRequestReviewThreads(
      this.ado,
      this.config.pullRequestId,
      botTag,
      activeThreads,
      resolvedItems,
      log,
    );
  }

  async replyToThread(
    botTag: string,
    thread: ActiveThreadInfo,
    replyBody: string,
    log: (msg: string) => void,
  ): Promise<boolean> {
    const markedBody = replyBody.includes(AUTO_FIX_REPLY_ONLY_MARKER)
      ? replyBody
      : `${AUTO_FIX_REPLY_ONLY_MARKER}\n\n${replyBody}`;
    const content = [botTag, '', markedBody].join('\n');
    try {
      await this.ado.post(
        `/pullRequests/${this.config.pullRequestId}/threads/${thread.threadId}/comments?api-version=7.1`,
        {
          content,
          parentCommentId: thread.botCommentId,
          commentType: 1,
        },
      );
      log(`Posted reply-only comment on thread ${thread.threadId} (thread left unresolved).`);
      return true;
    } catch (error) {
      log(`Error: failed to post reply-only comment on thread ${thread.threadId}: ${String(error)}`);
      return false;
    }
  }

  async setPullRequestComments(
    botTag: string,
    reviewsJson: string,
    existingKeys: Map<string, boolean>,
    log: (msg: string) => void,
  ): Promise<PostedReviewThread[]> {
    return setPullRequestComments(
      this.ado,
      this.config.pullRequestId,
      botTag,
      reviewsJson,
      existingKeys,
      log,
      this.config.scoreMin,
    );
  }

  async postPrComment(
    botTag: string,
    commentBody: string,
    log: (msg: string) => void,
  ): Promise<boolean> {
    const commentContent = [botTag, '', commentBody].join('\n');
    try {
      await this.ado.post(`/pullRequests/${this.config.pullRequestId}/threads?api-version=7.1`, {
        comments: [{ parentCommentId: 0, content: commentContent, commentType: 1 }],
        status: 'closed',
      });
      log('Comment posted to PR.');
      return true;
    } catch (error) {
      log(`Error: failed to post PR comment: ${String(error)}`);
      return false;
    }
  }

  async setPullRequestReviewSummary(
    botTag: string,
    summaryText: string,
    allThreads: any,
    log: (msg: string) => void,
  ): Promise<boolean> {
    return setPullRequestReviewSummary(
      this.ado,
      this.config.pullRequestId,
      botTag,
      summaryText,
      allThreads,
      log,
    );
  }

  parseRoundStateFromThreads(allThreads: any, botTag: string): RoundStateLocation {
    return parseRoundStateFromThreads(allThreads, botTag);
  }

  async persistRoundState(
    botTag: string,
    input: RoundStateCommentInput,
    existing: RoundStateLocation,
    log: (msg: string) => void,
  ): Promise<void> {
    return persistRoundState(
      this.ado,
      this.config.pullRequestId,
      botTag,
      input,
      existing,
      log,
    );
  }

  emitPipelineReviewOutput(
    gate: GateEvaluation,
    reviews: CodeReviewItem[],
    dryRun: boolean,
    metrics?: Record<string, number>,
    log?: (msg: string) => void,
    context?: RunSummaryContext,
    funnel?: ReviewFunnel,
  ): void {
    emitPipelineReviewOutput(gate, reviews, dryRun, metrics, log, context, funnel);
  }
}
