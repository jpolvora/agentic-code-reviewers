import { isAgenticReviewerComment } from '../bot-tag.js';
import { ROUND_STATE_MARKER } from '../git/markers.js';
import { AdoClient } from './client.js';
import type { AdoThreadsResponse, CodeReviewItem, PendingPrThread } from './types.js';

export { ROUND_STATE_MARKER };

export interface RoundStateLocation {
  /** Número de rodadas já registradas (0 se ainda não houver estado). */
  round: number;
  /** Thread geral que carrega o marcador (null se inexistente). */
  threadId: string | number | null;
  /** Comentário do bot dentro da thread (null se inexistente). */
  commentId: string | number | null;
}

export interface RoundDecisionInput {
  /** Rodada atual (rodadas anteriores + 1). */
  currentRound: number;
  /** Orçamento de rodadas; 0 desabilita o escalonamento. */
  maxRounds: number;
  /** Há reviews novos a publicar ou threads pendentes do bot? */
  hasOpenIssues: boolean;
}

/**
 * Lê o estado de rodada persistido numa thread geral (sem `filePath`) do bot.
 *
 * O estado é append-free: uma única thread cujo comentário do bot contém
 * `Rodada: N`. Retorna `round = 0` quando ainda não existe.
 */
export function parseRoundStateFromThreads(
  threads: AdoThreadsResponse | null,
  botTag: string,
): RoundStateLocation {
  const empty: RoundStateLocation = { round: 0, threadId: null, commentId: null };
  if (!threads) {
    return empty;
  }

  for (const thread of threads.value) {
    if (thread.isDeleted || thread.threadContext?.filePath) {
      continue;
    }

    const botComment = thread.comments.find(
      (comment) =>
        !comment.isDeleted &&
        isAgenticReviewerComment(comment.content) &&
        comment.content.includes(ROUND_STATE_MARKER),
    );
    if (!botComment) {
      continue;
    }

    const match = botComment.content.match(/(?:Round|Rodada):\s*(\d+)/i);
    const round = match ? Number.parseInt(match[1], 10) : 0;
    return {
      round: Number.isFinite(round) && round > 0 ? round : 0,
      threadId: thread.id,
      commentId: botComment.id,
    };
  }

  return empty;
}

/**
 * True when any net-new finding or open pending bot thread counts toward the
 * round budget. Only `pre-existing` findings/threads are excluded (AC4);
 * an omitted origin defaults to `introduced` (AC3), so legacy markerless
 * threads (`origin === undefined`) still count.
 */
export function hasIntroducedOpenIssues(
  netNewReviews: readonly Pick<CodeReviewItem, 'origin'>[],
  pendingBotThreads: readonly Pick<PendingPrThread, 'origin'>[],
): boolean {
  return (
    netNewReviews.some((review) => review.origin !== 'pre-existing') ||
    pendingBotThreads.some((thread) => thread.origin !== 'pre-existing')
  );
}

/**
 * Decide o escalonamento para revisão humana: quando a rodada atual excede o
 * orçamento configurado E ainda há issues abertas (novas ou pendentes).
 */
export function decideRoundEscalation(input: RoundDecisionInput): boolean {
  if (input.maxRounds <= 0) {
    return false;
  }
  return input.currentRound > input.maxRounds && input.hasOpenIssues;
}

/**
 * Em escalonamento, mantém apenas achados `critical` (segurança/dados/regra
 * invariante não podem ser suprimidos) e separa os demais para o aviso de
 * handoff humano.
 */
export function splitReviewsForEscalation(reviews: CodeReviewItem[]): {
  kept: CodeReviewItem[];
  suppressed: CodeReviewItem[];
} {
  const kept: CodeReviewItem[] = [];
  const suppressed: CodeReviewItem[] = [];
  for (const review of reviews) {
    if (review.severity === 'critical') {
      kept.push(review);
    } else {
      suppressed.push(review);
    }
  }
  return { kept, suppressed };
}

export interface RoundStateCommentInput {
  currentRound: number;
  maxRounds: number;
  escalate: boolean;
  suppressedCount: number;
}

/** Corpo do comentário de estado de rodada (e aviso de escalonamento). */
export function buildRoundStateComment(botTag: string, input: RoundStateCommentInput): string {
  const lines = [
    botTag,
    ROUND_STATE_MARKER,
    '',
    `**Automatic review state** — Round: ${input.currentRound}${input.maxRounds > 0 ? ` / ${input.maxRounds}` : ''}`,
  ];

  if (input.escalate) {
    lines.push(
      '',
      '🚦 **Review round budget reached — automatic reviews paused.**',
      '',
      `The automatic fix cycle reached ${input.currentRound} rounds (limit ${input.maxRounds}). ` +
        'To prevent an infinite loop of fix→review, new non-critical findings will no longer be posted automatically.',
      '',
    );
    if (input.suppressedCount > 0) {
      lines.push(
        `In this round, **${input.suppressedCount} non-critical finding(s)** (warning/suggestion) were suppressed. ` +
          'Only critical findings will continue to be posted.',
        '',
      );
    }
    lines.push(
      '👤 **Recommended Action:** perform a human review of the remaining open threads; decide manually what to fix and complete the PR.',
    );
  }

  return lines.join('\n');
}

/**
 * Persiste/atualiza a thread de estado de rodada. PATCH no comentário quando já
 * existe (mantém uma única thread, sem spam); POST de nova thread caso contrário.
 */
export async function persistRoundState(
  client: AdoClient,
  pullRequestId: number,
  botTag: string,
  input: RoundStateCommentInput,
  existing: RoundStateLocation,
  log: (msg: string) => void,
): Promise<void> {
  const content = buildRoundStateComment(botTag, input);

  if (existing.threadId != null && existing.commentId != null) {
    await client.patch(
      `/pullRequests/${pullRequestId}/threads/${existing.threadId}/comments/${existing.commentId}?api-version=7.1`,
      { content },
    );
    if (input.escalate) {
      await client.patch(`/pullRequests/${pullRequestId}/threads/${existing.threadId}?api-version=7.1`, {
        status: 'active',
      });
    }
    log(`Round-state atualizado (thread ${existing.threadId}, rodada ${input.currentRound}).`);
    return;
  }

  const response = await client.post<{ id: number }>(`/pullRequests/${pullRequestId}/threads?api-version=7.1`, {
    comments: [{ parentCommentId: 0, content, commentType: 1 }],
    status: input.escalate ? 'active' : 'closed',
  });
  log(`Round-state criado (thread ${response.id}, rodada ${input.currentRound}).`);
}
