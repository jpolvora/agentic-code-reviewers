import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import {
  ROUND_STATE_MARKER,
  buildRoundStateComment,
  decideRoundEscalation,
  parseRoundStateFromThreads,
  splitReviewsForEscalation,
} from '../src/ado/round-state.js';
import { buildBotTag } from '../src/bot-tag.js';
import { formatFindingMetaMarker, parseFindingMetaMarker } from '../src/git/markers.js';
import * as roundStateModule from '../src/ado/round-state.js';
import type {
  AdoThreadsResponse,
  CodeReviewItem,
  FindingKind,
  FindingOrigin,
  PendingPrThread,
} from '../src/ado/types.js';

const BOT = buildBotTag('cursor-sdk');

function review(overrides: Partial<CodeReviewItem> = {}): CodeReviewItem {
  return {
    fileName: '/src/Foo.cs',
    lineNumber: 10,
    severity: 'warning',
    comment: 'x',
    score: 7,
    developerAction: 'fix-code',
    analysis: 'a',
    impactPaths: ['/src/Foo.cs'],
    ...overrides,
  };
}

describe('parseRoundStateFromThreads', () => {
  it('retorna round 0 quando não há thread de estado', () => {
    assert.deepEqual(parseRoundStateFromThreads(null, BOT), {
      round: 0,
      threadId: null,
      commentId: null,
    });

    const threads: AdoThreadsResponse = {
      value: [
        {
          id: 1,
          status: 'active',
          threadContext: { filePath: '/src/Foo.cs', rightFileStart: { line: 1 } },
          comments: [{ id: 9, parentCommentId: 0, content: `${BOT}\nissue`, commentType: 1 }],
        },
      ],
    };
    assert.equal(parseRoundStateFromThreads(threads, BOT).round, 0);
  });

  it('extrai round, threadId e commentId do marcador na thread geral do bot', () => {
    const threads: AdoThreadsResponse = {
      value: [
        {
          id: 42,
          status: 'closed',
          comments: [
            {
              id: 7,
              parentCommentId: 0,
              content: `${BOT}\n${ROUND_STATE_MARKER}\n\n**Automatic review state** — Round: 2 / 3`,
              commentType: 1,
            },
          ],
        },
      ],
    };

    assert.deepEqual(parseRoundStateFromThreads(threads, BOT), {
      round: 2,
      threadId: 42,
      commentId: 7,
    });
  });

  it('parses legacy Rodada-format round-state threads', () => {
    const threads: AdoThreadsResponse = {
      value: [
        {
          id: 99,
          status: 'closed',
          comments: [
            {
              id: 1,
              parentCommentId: 0,
              content: `${BOT}\n${ROUND_STATE_MARKER}\n\n**Estado da revisão automática** — Rodada: 5 / 10`,
              commentType: 1,
            },
          ],
        },
      ],
    };
    assert.equal(parseRoundStateFromThreads(threads, BOT).round, 5);
  });

  it('lê round-state publicado com a tag legada mesmo quando botTag é a atual', () => {
    const threads: AdoThreadsResponse = {
      value: [
        {
          id: 3,
          status: 'closed',
          comments: [
            {
              id: 8,
              parentCommentId: 0,
              content: `Agentic Code Reviewer cursor-sdk\n${ROUND_STATE_MARKER}\n\n**Automatic review state** — Round: 4 / 10`,
              commentType: 1,
            },
          ],
        },
      ],
    };
    assert.deepEqual(parseRoundStateFromThreads(threads, buildBotTag('cursor-sdk', '0.4.0')), {
      round: 4,
      threadId: 3,
      commentId: 8,
    });
  });
});

describe('decideRoundEscalation', () => {
  it('não escala quando maxRounds = 0 (desabilitado)', () => {
    assert.equal(
      decideRoundEscalation({ currentRound: 99, maxRounds: 0, hasOpenIssues: true }),
      false,
    );
  });

  it('não escala dentro do orçamento', () => {
    assert.equal(decideRoundEscalation({ currentRound: 3, maxRounds: 3, hasOpenIssues: true }), false);
  });

  it('escala quando excede o orçamento e há issues abertas', () => {
    assert.equal(decideRoundEscalation({ currentRound: 4, maxRounds: 3, hasOpenIssues: true }), true);
  });

  it('não escala quando excede o orçamento mas não há issues', () => {
    assert.equal(decideRoundEscalation({ currentRound: 4, maxRounds: 3, hasOpenIssues: false }), false);
  });
});

describe('splitReviewsForEscalation', () => {
  it('mantém apenas critical e separa os não-críticos', () => {
    const reviews = [
      review({ severity: 'critical' }),
      review({ severity: 'warning' }),
      review({ severity: 'suggestion' }),
    ];
    const { kept, suppressed } = splitReviewsForEscalation(reviews);
    assert.equal(kept.length, 1);
    assert.equal(kept[0].severity, 'critical');
    assert.equal(suppressed.length, 2);
  });
});

describe('buildRoundStateComment', () => {
  it('inclui marcador e número da rodada sem escalonamento', () => {
    const content = buildRoundStateComment(BOT, {
      currentRound: 2,
      maxRounds: 3,
      escalate: false,
      suppressedCount: 0,
    });
    assert.ok(content.includes(ROUND_STATE_MARKER));
    assert.ok(content.includes('Round: 2 / 3'));
    assert.ok(!content.includes('human review'));
  });

  it('inclui aviso de escalonamento e contagem suprimida', () => {
    const content = buildRoundStateComment(BOT, {
      currentRound: 4,
      maxRounds: 3,
      escalate: true,
      suppressedCount: 2,
    });
    assert.ok(content.includes('automatic reviews paused'));
    assert.ok(content.includes('2 non-critical finding(s)'));
    assert.ok(content.includes('human review'));
  });
});

function hasIntroducedOpenIssues(
  netNewReviews: readonly Pick<CodeReviewItem, 'origin'>[],
  pendingBotThreads: readonly Pick<PendingPrThread, 'origin'>[],
): boolean {
  const fn = (roundStateModule as Record<string, unknown>).hasIntroducedOpenIssues;
  assert.equal(typeof fn, 'function', 'src/ado/round-state.ts must export hasIntroducedOpenIssues (AC3/AC4)');
  return (fn as (r: typeof netNewReviews, t: typeof pendingBotThreads) => boolean)(
    netNewReviews,
    pendingBotThreads,
  );
}

function pendingBotThread(origin?: FindingOrigin, id = '1'): PendingPrThread {
  return {
    threadId: id,
    status: 'active',
    filePath: '/src/Foo.cs',
    lineNumber: 10,
    author: 'bot',
    isBot: true,
    botTag: BOT,
    summary: 'finding',
    origin,
  };
}

/** Builds a pending thread from the shared acr-meta marker produced on a prior round. */
function markedPendingThread(origin: FindingOrigin, kind: FindingKind, id = '1'): PendingPrThread {
  const marker = formatFindingMetaMarker({ origin, kind, severity: 'warning' });
  const parsed = parseFindingMetaMarker(`${BOT}\n⚠️ **WARNING:** issue\n\n${marker}`);
  return pendingBotThread(parsed?.origin, id);
}

describe('round counting rules (AC3, AC4)', () => {
  it('defaults omitted origin to introduced for net-new findings and pending bot threads (AC3)', () => {
    assert.equal(hasIntroducedOpenIssues([review({ origin: undefined })], []), true);
    assert.equal(hasIntroducedOpenIssues([], [pendingBotThread(undefined)]), true);
    assert.equal(
      hasIntroducedOpenIssues([review({ origin: 'pre-existing' })], [pendingBotThread(undefined)]),
      true,
    );
  });

  it('does not keep the round open when all new findings and open bot threads are pre-existing (AC4)', () => {
    const netNew = [review({ origin: 'pre-existing', kind: 'minor' })];
    const pending = [markedPendingThread('pre-existing', 'minor', '1')];
    const hasOpenIssues = hasIntroducedOpenIssues(netNew, pending);

    assert.equal(hasOpenIssues, false);
    assert.equal(decideRoundEscalation({ currentRound: 4, maxRounds: 3, hasOpenIssues }), false);
  });

  it('keeps the round open when an introduced finding or thread accompanies pre-existing ones', () => {
    assert.equal(
      hasIntroducedOpenIssues(
        [review({ origin: 'introduced' })],
        [markedPendingThread('pre-existing', 'important', '1')],
      ),
      true,
    );
    assert.equal(
      hasIntroducedOpenIssues(
        [review({ origin: 'pre-existing' })],
        [markedPendingThread('introduced', 'important', '1')],
      ),
      true,
    );
  });

  it('never burns round budget across repeated pre-existing-only attempts carrying marked threads (AC4)', () => {
    let pending = [markedPendingThread('pre-existing', 'important', '10')];
    for (const currentRound of [2, 3, 4]) {
      const netNew = [review({ origin: 'pre-existing', kind: 'important' })];
      const hasOpenIssues = hasIntroducedOpenIssues(netNew, pending);
      assert.equal(hasOpenIssues, false, `round ${currentRound} must not increment`);
      assert.equal(decideRoundEscalation({ currentRound, maxRounds: 3, hasOpenIssues }), false);
      pending = [...pending, markedPendingThread('pre-existing', 'important', String(10 + currentRound))];
    }

    // Failure-after-completion: a later introduced finding reopens round budget.
    assert.equal(hasIntroducedOpenIssues([review({ origin: 'introduced' })], pending), true);
    // Once resolved, only pre-existing threads remain and budget stops incrementing again.
    assert.equal(
      hasIntroducedOpenIssues([], [markedPendingThread('pre-existing', 'important', '10')]),
      false,
    );
  });

  it('wires introduced-only open issues into round persistence and escalation (AC4)', () => {
    const indexSource = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
    assert.ok(
      /const hasOpenIssues\s*=\s*hasIntroducedOpenIssues\(/.test(indexSource),
      'src/index.ts must derive hasOpenIssues from introduced net-new findings and pending bot threads',
    );
    assert.ok(
      /if\s*\(\s*currentRound > 0 && \(hasOpenIssues \|\| escalate\)\s*\)/.test(indexSource),
      'persisted round state must remain gated on hasOpenIssues',
    );
  });
});
