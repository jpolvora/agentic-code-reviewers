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
import { loadConfig } from '../src/config.js';
import { formatFindingMetaMarker, parseFindingMetaMarker } from '../src/git/markers.js';
import * as roundStateModule from '../src/ado/round-state.js';
import * as postCommentsModule from '../src/ado/post-comments.js';
import { reviewDedupKey } from '../src/ado/utils.js';
import { filterGatePendingThreads, getPullRequestReviewContext } from '../src/ado/review-context.js';
import { GithubProvider } from '../src/provider/github.js';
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

  it('carries exact marker-derived origin and kind from both readers across repeated attempts (AC7)', async () => {
    const markedBody = `${BOT}\n⚠️ **WARNING:** pre-existing minor\n\n${formatFindingMetaMarker({ origin: 'pre-existing', kind: 'minor', severity: 'suggestion' })}`;
    const legacyBody = `${BOT}\n⚠️ **WARNING:** legacy markerless thread`;

    async function readBoth(bodies: string[]) {
      const threads: AdoThreadsResponse = {
        value: bodies.map((content, index) => ({
          id: index + 1,
          status: 'active',
          threadContext: { filePath: '/src/Foo.cs', rightFileStart: { line: index + 1 } },
          comments: [{ id: (index + 1) * 100, parentCommentId: 0, content, commentType: 1 }],
        })),
      };
      const ado = await getPullRequestReviewContext(
        { get: async () => threads } as never,
        7,
        BOT,
        () => {},
      );

      const github = new GithubProvider();
      await github.initialize(
        { organization: 'org', repositoryName: 'repo', pullRequestId: 7, adoAccessToken: 'fake' } as never,
        { info: () => {}, error: () => {}, warn: () => {}, section: () => {} } as never,
      );
      (github as any).client.fetchPullRequestContextData = async () => ({
        headRefOid: 'abc123',
        reviewThreads: bodies.map((body, index) => ({
          id: `T${index}`,
          isResolved: false,
          path: 'src/Foo.cs',
          line: index + 1,
          comments: [{ databaseId: 100 + index, body, author: { login: 'bot' } }],
        })),
        prComments: [],
      });
      const gh = await github.getPullRequestReviewContext(BOT, () => {});
      return { ado, gh };
    }

    const legacy = await readBoth([legacyBody]);
    for (const pending of [...legacy.ado.pendingThreads, ...legacy.gh.pendingThreads]) {
      assert.equal(pending.origin, 'introduced');
      assert.equal(pending.kind, 'important');
    }
    assert.equal(hasIntroducedOpenIssues([], legacy.ado.pendingThreads), true);
    assert.equal(hasIntroducedOpenIssues([], legacy.gh.pendingThreads), true);

    for (const currentRound of [2, 3, 4]) {
      const round = await readBoth([markedBody]);
      for (const context of [round.ado, round.gh]) {
        assert.equal(context.fileReviewThreads[0]!.origin, 'pre-existing');
        assert.equal(context.fileReviewThreads[0]!.kind, 'minor');
        assert.equal(context.pendingThreads[0]!.origin, 'pre-existing');
        assert.equal(context.pendingThreads[0]!.kind, 'minor');
        assert.equal(hasIntroducedOpenIssues([], context.pendingThreads), false);
        assert.equal(decideRoundEscalation({ currentRound, maxRounds: 3, hasOpenIssues: false }), false);
      }
    }

    // Failure-after-completion: a later legacy thread defaults to introduced and reopens budget.
    const reopened = await readBoth([markedBody, legacyBody]);
    assert.equal(reopened.ado.pendingThreads[1]!.origin, 'introduced');
    assert.equal(reopened.ado.pendingThreads[1]!.kind, 'important');
    assert.equal(hasIntroducedOpenIssues([], reopened.gh.pendingThreads), true);
  });

  it('excludes the active round-state control thread from pending findings (CR-003)', async () => {
    const roundStateBody = buildRoundStateComment(BOT, {
      currentRound: 4,
      maxRounds: 3,
      escalate: true,
      suppressedCount: 0,
    });
    const preExistingBody = `${BOT}\n⚠️ **WARNING:** pre-existing important\n\n${formatFindingMetaMarker({ origin: 'pre-existing', kind: 'important', severity: 'warning' })}`;
    const adoThread = (id: number, content: string, filePath?: string) => ({
      id,
      status: 'active',
      ...(filePath ? { threadContext: { filePath, rightFileStart: { line: 3 } } } : {}),
      comments: [{ id: id * 100, parentCommentId: 0, content, commentType: 1 }],
    });

    // Probe shape: active round-state control thread + one pre-existing marked finding.
    const context = await getPullRequestReviewContext(
      {
        get: async () => ({
          value: [adoThread(10, preExistingBody, '/src/A.cs'), adoThread(11, roundStateBody)],
        }),
      } as never,
      7,
      BOT,
      () => {},
    );
    assert.equal(context.pendingThreads.length, 1);
    assert.equal(context.pendingThreads[0].threadId, '10');
    assert.equal(context.pendingThreads[0].origin, 'pre-existing');
    assert.equal(hasIntroducedOpenIssues([], context.pendingThreads), false);

    // Round-state thread alone must not keep the round open either.
    const controlOnly = await getPullRequestReviewContext(
      { get: async () => ({ value: [adoThread(11, roundStateBody)] }) } as never,
      7,
      BOT,
      () => {},
    );
    assert.equal(controlOnly.pendingThreads.length, 0);
    assert.equal(hasIntroducedOpenIssues([], controlOnly.pendingThreads), false);
  });

  it('keeps a file finding that quotes the round-state marker in pending threads (CR-001)', async () => {
    const quotedBody = `${BOT}\n⚠️ **WARNING:** this finding quotes ${ROUND_STATE_MARKER} in its prose\n\n${formatFindingMetaMarker({ origin: 'introduced', kind: 'important', severity: 'warning' })}`;
    const context = await getPullRequestReviewContext(
      {
        get: async () => ({
          value: [
            {
              id: 12,
              status: 'active',
              threadContext: { filePath: '/src/Quoted.cs', rightFileStart: { line: 7 } },
              comments: [{ id: 1200, parentCommentId: 0, content: quotedBody, commentType: 1 }],
            },
          ],
        }),
      } as never,
      7,
      BOT,
      () => {},
    );
    assert.equal(context.pendingThreads.length, 1);
    assert.equal(context.pendingThreads[0].filePath, '/src/Quoted.cs');
    assert.equal(context.pendingThreads[0].origin, 'introduced');
    assert.equal(context.pendingThreads[0].kind, 'important');
    assert.equal(filterGatePendingThreads(context.pendingThreads).length, 1);
    assert.equal(context.fileReviewThreads.length, 1);
    assert.equal(hasIntroducedOpenIssues([], context.pendingThreads), true);
  });

  it('documents introduced-only round counting and logs the pre-existing skip (CR-002)', () => {
    const indexSource = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
    assert.ok(
      /Round \$\{currentRound\} not incremented: only pre-existing findings\/threads are open\./.test(indexSource),
      'src/index.ts must log when round persistence is skipped because only pre-existing findings/threads are open',
    );
    assert.ok(
      /wouldPostReviewsPre\.length > 0 \|\| gatePendingBeforePost\.length > 0/.test(indexSource),
      'the skip log must fire only when pre-existing candidates exist',
    );

    const flowAnalysis = readFileSync(new URL('../docs/flow-analysis.md', import.meta.url), 'utf8');
    assert.ok(
      flowAnalysis.includes('introduced net-new findings or introduced open pending bot threads'),
      'docs/flow-analysis.md must describe introduced-only escalation/persistence counting',
    );
    assert.ok(
      flowAnalysis.includes('legacy markerless thread or an omitted `origin` counts as introduced'),
      'docs/flow-analysis.md must state legacy markerless/omitted origin counts as introduced',
    );
    assert.ok(
      !flowAnalysis.includes('there are new reviews or pending bot threads'),
      'docs/flow-analysis.md must not describe escalation on generic new reviews/pending threads',
    );

    const scoreCalc = readFileSync(new URL('../docs/score_calc.md', import.meta.url), 'utf8');
    assert.ok(
      scoreCalc.includes('introduced net-new findings or introduced open pending bot threads'),
      'docs/score_calc.md must describe introduced-only escalation counting',
    );
    assert.ok(
      scoreCalc.includes('legacy markerless/omitted `origin` counts as introduced'),
      'docs/score_calc.md must state legacy markerless/omitted origin counts as introduced',
    );
    assert.ok(
      /not `nit`/.test(scoreCalc) && scoreCalc.includes('discards true nits'),
      'docs/score_calc.md must document the important/minor vocabulary rationale vs the discarded nit tier',
    );
  });
});

interface MinorCapResult {
  reviews: CodeReviewItem[];
  suppressedMinorCount: number;
}

function applyMinorCap(
  reviews: readonly CodeReviewItem[],
  maxMinor: number,
): MinorCapResult {
  const fn = (postCommentsModule as Record<string, unknown>).applyMinorCap;
  assert.equal(typeof fn, 'function', 'src/ado/post-comments.ts must export applyMinorCap (AC5)');
  return (fn as (r: readonly CodeReviewItem[], cap: number) => MinorCapResult)(reviews, maxMinor);
}

function minorFinding(
  score: number,
  fileName: string,
  lineNumber: number,
  overrides: Partial<CodeReviewItem> = {},
): CodeReviewItem {
  return review({
    severity: 'suggestion',
    comment: 'minor finding',
    score,
    fileName,
    lineNumber,
    impactPaths: [fileName],
    origin: 'introduced',
    kind: 'minor',
    ...overrides,
  });
}

function withEnv(env: Record<string, string | undefined>, action: () => void): void {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(env)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    action();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe('minor cap counting rules (AC5)', () => {
  it('keeps highest-score net-new minors by (score desc, fileName asc, lineNumber asc) and records suppressed count (AC5)', () => {
    const importantCritical = review({
      severity: 'critical',
      fileName: '/src/Z.cs',
      lineNumber: 1,
      score: 6,
      origin: 'introduced',
    });
    const importantWarning = review({
      severity: 'warning',
      fileName: '/src/Y.cs',
      lineNumber: 1,
      score: 6,
      origin: 'pre-existing',
      kind: 'important',
    });
    const netNew = [
      minorFinding(8, '/src/B.cs', 5),
      minorFinding(8, '/src/A.cs', 30),
      minorFinding(8, '/src/A.cs', 20, { origin: 'pre-existing' }),
      minorFinding(9, '/src/A.cs', 10),
      minorFinding(7, '/src/C.cs', 1, { kind: undefined }),
      importantCritical,
      importantWarning,
    ];

    const result = applyMinorCap(netNew, 2);

    assert.deepEqual(
      result.reviews.map((r) => `${r.fileName}:${r.lineNumber}`).sort(),
      ['/src/A.cs:10', '/src/A.cs:20', '/src/Y.cs:1', '/src/Z.cs:1'],
    );
    assert.equal(result.suppressedMinorCount, 3);
  });

  it('keeps all findings when cap is 0 (unlimited) or larger than the minor count (AC5)', () => {
    const netNew = [
      minorFinding(7, '/src/A.cs', 1),
      minorFinding(9, '/src/B.cs', 2),
      review({ severity: 'critical', fileName: '/src/C.cs', lineNumber: 3, score: 10 }),
    ];

    assert.deepEqual(applyMinorCap(netNew, 0), { reviews: netNew, suppressedMinorCount: 0 });
    assert.deepEqual(applyMinorCap(netNew, 5), { reviews: netNew, suppressedMinorCount: 0 });
  });

  it('caps only net-new minors after deduplication against existingKeys (AC5)', () => {
    const duplicate = minorFinding(10, '/src/Dup.cs', 1);
    const existingKeys = new Map<string, boolean>([
      [reviewDedupKey(duplicate.fileName, duplicate.lineNumber), true],
    ]);
    const plan = postCommentsModule.getCodeReviewPostingPlan(
      postCommentsModule.parseCodeReviewResponse({
        reviews: [duplicate, minorFinding(8, '/src/Keep.cs', 2), minorFinding(6, '/src/Drop.cs', 3)],
        resolvedThreads: [],
        reviewSummary: '',
      }),
    );
    const netNew = postCommentsModule.getNewReviewsFromPlan(plan.reviewsJson, existingKeys);

    assert.equal(netNew.length, 2);
    const result = applyMinorCap(netNew, 1);
    assert.deepEqual(result.reviews.map((r) => r.fileName), ['/src/Keep.cs']);
    assert.equal(result.suppressedMinorCount, 1);
  });

  it('resolves --max-minor and AGENTIC_CODE_REVIEWERS_MAX_MINOR with CLI precedence and unlimited default (AC5)', () => {
    const isolated = {
      CURSOR_API_KEY: 'cursor_test',
      GITHUB_ACTIONS: undefined,
      GITHUB_REPOSITORY: undefined,
      GITHUB_REF: undefined,
      GITHUB_TOKEN: undefined,
      GH_TOKEN: undefined,
      TF_BUILD: undefined,
      SYSTEM_COLLECTIONURI: undefined,
      AGENTIC_CODE_REVIEWERS_MAX_MINOR: undefined,
    };
    const args = ['--dry-run', '--source-branch', 'refs/heads/feature'];

    withEnv(isolated, () => {
      assert.equal((loadConfig(args) as Record<string, unknown>).maxMinor, 0);
      assert.equal((loadConfig([...args, '--max-minor', '-1']) as Record<string, unknown>).maxMinor, 0);
    });
    withEnv({ ...isolated, AGENTIC_CODE_REVIEWERS_MAX_MINOR: '2' }, () => {
      assert.equal((loadConfig(args) as Record<string, unknown>).maxMinor, 2);
      assert.equal((loadConfig([...args, '--max-minor', '3']) as Record<string, unknown>).maxMinor, 3);
    });
  });
});
