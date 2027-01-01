import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, mock } from 'node:test';
import {
  filterValidResolvedItems,
  getNewReviewsFromPlan,
  isDuplicateReview,
  isActiveOrPendingStatus,
  matchesResolvedItem,
} from '../src/ado/post-comments.js';
import { reviewDedupKey } from '../src/ado/utils.js';
import {
  AUTO_FIX_REPLY_ONLY_MARKER,
  commentBodyHasResolutionReply,
  LEGACY_RESOLUTION_MARKER,
  OUT_OF_DIFF_FALLBACK_MARKER,
  parseOutOfDiffFallbackLocation,
  RESOLUTION_MARKER,
} from '../src/git/markers.js';
import type { ActiveThreadInfo, CodeReviewItem, GateEvaluation, ResolvedThreadItem } from '../src/ado/types.js';
import { ROUND_STATE_MARKER } from '../src/ado/round-state.js';
import { ENGINE_METRIC_KEYS } from '../src/engine/types.js';
import { GithubProvider } from '../src/provider/github.js';
import { buildBotTag } from '../src/bot-tag.js';
import { assertRunSummaryReports, type RunSummaryContext } from './run-summary-contract.js';

const BOT = buildBotTag('cursor-sdk');

function validReview(overrides: Partial<CodeReviewItem> = {}): CodeReviewItem {
  return {
    fileName: '/src/Foo.cs',
    lineNumber: 42,
    severity: 'critical',
    comment: 'Objective problem',
    score: 10,
    developerAction: 'fix-code',
    analysis: 'Evidence verified in the code.',
    impactPaths: ['/src/Foo.cs'],
    suggestedFix: '```csharp\n// fix\n```',
    ...overrides,
  };
}

function activeThread(overrides: Partial<ActiveThreadInfo> = {}): ActiveThreadInfo {
  return {
    threadId: 'thread-1',
    filePath: '/src/auth/service.ts',
    lineNumber: 42,
    status: 'active',
    summary: 'issue',
    description: 'issue description',
    botCommentId: 100,
    hasResolutionReply: false,
    ...overrides,
  };
}

describe('GitHub parity — dedup de paths', () => {
  it('existingKeys normalizadas deduplicam review com barra inicial e case diferente', () => {
    const existingKeys = new Map<string, boolean>();
    existingKeys.set(reviewDedupKey('src/auth/service.ts', 42), true);

    const review = validReview({
      fileName: '/src/Auth/Service.ts',
      lineNumber: 42,
    });

    assert.equal(isDuplicateReview(review, existingKeys), true);
    assert.equal(getNewReviewsFromPlan(JSON.stringify({ reviews: [review] }), existingKeys).length, 0);
  });

  it('paths com barras invertidas casam com chaves normalizadas', () => {
    const existingKeys = new Map<string, boolean>();
    existingKeys.set(reviewDedupKey('/src/Foo/AppService.cs', 42), true);

    const review = validReview({
      fileName: 'src\\Foo\\AppService.cs',
      lineNumber: 42,
    });

    assert.equal(isDuplicateReview(review, existingKeys), true);
  });
});

describe('GitHub parity — resolução de threads', () => {
  it('matchesResolvedItem normaliza fileName do agente contra thread GitHub', () => {
    const thread = activeThread({ filePath: '/src/auth/service.ts', lineNumber: 42 });
    const item: ResolvedThreadItem = {
      fileName: 'src/auth/service.ts',
      lineNumber: 42,
      note: 'corrigido',
    };

    assert.equal(matchesResolvedItem(thread, item), true);
  });

  it('filterValidResolvedItems descarta entradas sem threadId ou file+line', () => {
    const filtered = filterValidResolvedItems([
      { note: 'invalid' },
      { fileName: '/src/a.ts', lineNumber: 1, note: 'ok' },
      { threadId: 99, note: 'ok' },
    ]);

    assert.equal(filtered.length, 2);
  });

  it('isActiveOrPendingStatus reconhece active e pending', () => {
    assert.equal(isActiveOrPendingStatus('active'), true);
    assert.equal(isActiveOrPendingStatus('pending'), true);
    assert.equal(isActiveOrPendingStatus('fixed'), false);
  });
});

describe('GitHub parity — hasResolutionReply não ativado pelo comentário raiz', () => {
  it('não marca hasResolutionReply quando só o comentário raiz contém o marcador', () => {
    // O primeiro comentário (databaseId === 100) é o review do bot.
    // Se analysis/suggestedFix menciona o marcador, NÃO deve ser tratado como reply.
    const firstDbId = 100;
    const reviewBody = [
      BOT,
      '⚠️ **WARNING:** threadHasResolutionReply pode auto-resolver.',
      `Veja ${RESOLUTION_MARKER} no código`,
    ].join('\n');

    // Simula o trecho de github.ts: comments.some(c => c.databaseId !== firstComment.databaseId && ...)
    const comments = [{ databaseId: firstDbId, body: reviewBody }];
    const firstComment = comments[0];
    const hasReply = comments.some(
      (c) =>
        c.databaseId !== firstComment.databaseId &&
        c.body.includes(BOT) &&
        commentBodyHasResolutionReply(c.body, BOT),
    );
    assert.equal(hasReply, false);
  });

  it('marca hasResolutionReply quando reply (id diferente) contém o marcador', () => {
    const firstDbId = 100;
    const reviewBody = `${BOT}\n⚠️ **WARNING:** issue real`;
    const replyBody = `${BOT}\n${RESOLUTION_MARKER}\ncorrigido`;

    const comments = [
      { databaseId: firstDbId, body: reviewBody },
      { databaseId: 101, body: replyBody },
    ];
    const firstComment = comments[0];
    const hasReply = comments.some(
      (c) =>
        c.databaseId !== firstComment.databaseId &&
        c.body.includes(BOT) &&
        commentBodyHasResolutionReply(c.body, BOT),
    );
    assert.equal(hasReply, true);
  });
});

describe('GitHub parity — marcadores de resolução', () => {
  it('detecta marcador canônico ADO', () => {
    assert.equal(
      commentBodyHasResolutionReply(`${BOT}\n${RESOLUTION_MARKER}\nfixed`, BOT),
      true,
    );
  });

  it('detecta marcador legado GitHub', () => {
    assert.equal(
      commentBodyHasResolutionReply(`${BOT}\n${LEGACY_RESOLUTION_MARKER}\nfixed`, BOT),
      true,
    );
  });

  it('detecta reply histórico com Addressing issue', () => {
    assert.equal(
      commentBodyHasResolutionReply(`${BOT}\nAddressing issue in this PR`, BOT),
      true,
    );
  });

  it('ignora comentário sem marcador de resolução', () => {
    assert.equal(commentBodyHasResolutionReply(`${BOT}\n⚠️ **WARNING:** bug`, BOT), false);
  });
});

describe('GithubProvider — parseRoundStateFromThreads', () => {
  it('retorna round 0 quando não há thread de estado', () => {
    const provider = new GithubProvider();
    assert.deepEqual(provider.parseRoundStateFromThreads(null, BOT), {
      round: 0,
      threadId: null,
      commentId: null,
    });

    const threads = {
      value: [
        {
          id: '1',
          comments: [{ id: 9, content: `${BOT}\nissue`, isDeleted: false }],
        },
      ],
    };
    assert.equal(provider.parseRoundStateFromThreads(threads, BOT).round, 0);
  });

  it('extrai round, threadId e commentId do marcador na thread geral do bot', () => {
    const provider = new GithubProvider();
    const threads = {
      value: [
        {
          id: '42',
          comments: [
            {
              id: 7,
              content: `${BOT}\n${ROUND_STATE_MARKER}\n\n**Automatic review state** — Round: 2 / 3`,
              isDeleted: false,
            },
          ],
        },
      ],
    };

    assert.deepEqual(provider.parseRoundStateFromThreads(threads, BOT), {
      round: 2,
      threadId: '42',
      commentId: 7,
    });
  });

  it('parses legacy Rodada-format round-state threads', () => {
    const provider = new GithubProvider();
    const threads = {
      value: [
        {
          id: '99',
          comments: [
            {
              id: 1,
              content: `${BOT}\n${ROUND_STATE_MARKER}\n\n**Estado da revisão automática** — Rodada: 5 / 10`,
              isDeleted: false,
            },
          ],
        },
      ],
    };
    assert.equal(provider.parseRoundStateFromThreads(threads, BOT).round, 5);
  });
});

describe('GithubProvider — postPrComment', () => {
  it('posts an issue comment with bot tag and summary body', async () => {
    const posts: { path: string; body: unknown }[] = [];
    const log = mock.fn();
    const provider = new GithubProvider();
    await provider.initialize(
      { organization: 'test-org', repositoryName: 'test-repo', pullRequestId: 18, githubToken: 'fake-token' } as any,
      { info: mock.fn(), error: mock.fn(), warn: mock.fn(), section: mock.fn() } as any,
    );
    (provider as any).client.restPost = async (path: string, body: unknown) => {
      posts.push({ path, body });
      return { id: 456 };
    };

    const ok = await provider.postPrComment('Agentic Code Reviewer test', '<!-- auto-fix-summary -->\nsummary body', log);

    assert.equal(ok, true);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].path, '/repos/test-org/test-repo/issues/18/comments');
    assert.match((posts[0].body as any).body, /Agentic Code Reviewer test/);
    assert.match((posts[0].body as any).body, /auto-fix-summary/);
    assert.equal(log.mock.callCount(), 1);
    assert.match(log.mock.calls[0].arguments[0], /posted/i);
  });

  it('returns false when restPost throws', async () => {
    const logCalls: string[] = [];
    const log = (msg: string) => { logCalls.push(msg); };
    const provider = new GithubProvider();
    await provider.initialize(
      { organization: 'test-org', repositoryName: 'test-repo', pullRequestId: 18, adoAccessToken: 'fake-token' } as any,
      { info: mock.fn(), error: mock.fn(), warn: mock.fn(), section: mock.fn() } as any,
    );
    (provider as any).client.restPost = async () => {
      throw new Error('API error');
    };

    const ok = await provider.postPrComment('BotTag', 'body', log);

    assert.equal(ok, false);
    assert.equal(logCalls.length, 1);
    assert.match(logCalls[0], /failed/);
  });
});

describe('GithubProvider — setPullRequestComments out-of-diff fallback', () => {
  const outOfDiffReview = validReview({
    fileName: 'src/foo.ts',
    lineNumber: 207,
    severity: 'warning',
    score: 8,
    comment: 'Neighboring unchanged line carries the bug.',
  });
  const outOfDiffError = () =>
    new Error(
      'GitHub REST POST https://api.github.com/repos/test-org/test-repo/pulls/18/comments failed: 422 ' +
        '{"message":"Validation Failed","errors":[{"resource":"PullRequestReviewComment","code":"custom","field":"pull_request_review_thread.line","message":"could not be resolved"}],"status":"422"}',
    );

  async function makeProvider(restPost: (path: string, body: unknown) => Promise<unknown>) {
    const provider = new GithubProvider();
    await provider.initialize(
      {
        organization: 'test-org',
        repositoryName: 'test-repo',
        pullRequestId: 18,
        scoreMin: 6,
        adoAccessToken: 'fake-token',
      } as any,
      { info: mock.fn(), error: mock.fn(), warn: mock.fn(), section: mock.fn() } as any,
    );
    (provider as any).headRefOid = 'abc123';
    (provider as any).client.restPost = restPost;
    return provider;
  }

  it('falls back to a PR comment when GitHub rejects the line as outside the diff (422)', async () => {
    const posts: { path: string; body: any }[] = [];
    const logs: string[] = [];
    const provider = await makeProvider(async (path: string, body: unknown) => {
      posts.push({ path, body });
      if (path.includes('/pulls/')) throw outOfDiffError();
      return { id: 999 };
    });

    const posted = await provider.setPullRequestComments(
      BOT,
      JSON.stringify({ reviews: [outOfDiffReview] }),
      new Map(),
      (msg) => logs.push(msg),
    );

    assert.equal(posted.length, 1);
    assert.equal(posted[0].botCommentId, 999);
    assert.equal(posted[0].review.fileName, 'src/foo.ts');
    assert.deepEqual(
      posts.map((p) => p.path),
      [
        '/repos/test-org/test-repo/pulls/18/comments',
        '/repos/test-org/test-repo/issues/18/comments',
      ],
    );
    assert.match(posts[1].body.body, new RegExp(OUT_OF_DIFF_FALLBACK_MARKER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(posts[1].body.body, /`src\/foo\.ts:207`/);
    assert.match(posts[1].body.body, /Neighboring unchanged line carries the bug\./);
    assert.match(posts[1].body.body, /WARNING/);
    // CR-001: the fallback wraps the inline body — exactly one acr-meta marker total.
    assert.equal((posts[1].body.body.match(/<!--\s*acr-meta:/g) ?? []).length, 1);
    assert.match(logs.join('\n'), /outside PR diff/);
    assert.match(logs.join('\n'), /PR comment instead/);
  });

  it('still fails the run for non-422 posting errors without attempting the fallback', async () => {
    const posts: string[] = [];
    const provider = await makeProvider(async (path: string) => {
      posts.push(path);
      throw new Error('GitHub REST POST https://api.github.com/repos/test-org/test-repo/pulls/18/comments failed: 500 {"message":"Internal Server Error"}');
    });

    await assert.rejects(
      provider.setPullRequestComments(
        BOT,
        JSON.stringify({ reviews: [outOfDiffReview] }),
        new Map(),
        () => {},
      ),
      /Falha ao publicar 1 review\(s\):\nsrc\/foo\.ts:207 — .*500/,
    );
    assert.equal(posts.length, 1);
    assert.match(posts[0], /\/pulls\/18\/comments/);
  });

  it('fails with both errors when the PR-comment fallback also fails', async () => {
    const provider = await makeProvider(async (path: string) => {
      if (path.includes('/pulls/')) throw outOfDiffError();
      throw new Error('GitHub REST POST https://api.github.com/repos/test-org/test-repo/issues/18/comments failed: 403 {"message":"Forbidden"}');
    });

    await assert.rejects(
      provider.setPullRequestComments(
        BOT,
        JSON.stringify({ reviews: [outOfDiffReview] }),
        new Map(),
        () => {},
      ),
      (error: Error) => {
        assert.match(error.message, /Falha ao publicar 1 review\(s\)/);
        assert.match(error.message, /could not be resolved/);
        assert.match(error.message, /PR-comment fallback: .*403/);
        return true;
      },
    );
  });

  it('posts inline normally when the line is inside the diff', async () => {
    const posts: { path: string; body: any }[] = [];
    const provider = await makeProvider(async (path: string, body: unknown) => {
      posts.push({ path, body });
      return { id: 123 };
    });

    const posted = await provider.setPullRequestComments(
      BOT,
      JSON.stringify({ reviews: [outOfDiffReview] }),
      new Map(),
      () => {},
    );

    assert.equal(posted.length, 1);
    assert.equal(posted[0].botCommentId, 123);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].body.line, 207);
    assert.equal(posts[0].body.path, 'src/foo.ts');
    // CR-001: exactly one acr-meta marker on the inline POST body.
    assert.equal((posts[0].body.body.match(/<!--\s*acr-meta:/g) ?? []).length, 1);
  });
});

describe('Out-of-diff fallback marker — parsing and dedup seeding', () => {
  it('parses file and line from a fallback comment body', () => {
    const body = [
      BOT,
      '',
      OUT_OF_DIFF_FALLBACK_MARKER,
      '',
      '> **Out-of-diff finding:** `src/foo.ts:207` — outside the PR diff.',
    ].join('\n');
    assert.deepEqual(parseOutOfDiffFallbackLocation(body), {
      filePath: 'src/foo.ts',
      lineNumber: 207,
    });
    assert.equal(parseOutOfDiffFallbackLocation(`${BOT}\nplain comment`), null);
    assert.equal(parseOutOfDiffFallbackLocation(`${OUT_OF_DIFF_FALLBACK_MARKER}\nno location here`), null);
  });

  it('seeds existingKeys from fallback PR comments so the finding is not re-posted', async () => {
    const provider = new GithubProvider();
    await provider.initialize(
      { organization: 'test-org', repositoryName: 'test-repo', pullRequestId: 18, adoAccessToken: 'fake-token' } as any,
      { info: mock.fn(), error: mock.fn(), warn: mock.fn(), section: mock.fn() } as any,
    );
    const fallbackBody = [
      BOT,
      '',
      OUT_OF_DIFF_FALLBACK_MARKER,
      '',
      '> **Out-of-diff finding:** `src/foo.ts:207` — posted as PR comment.',
    ].join('\n');
    (provider as any).client.fetchPullRequestContextData = async () => ({
      headRefOid: 'abc123',
      reviewThreads: [],
      prComments: [{ databaseId: 999, body: fallbackBody, author: { login: 'bot' } }],
    });

    const context = await provider.getPullRequestReviewContext(BOT, () => {});
    assert.equal(context.existingKeys.get(reviewDedupKey('src/foo.ts', 207)), true);
  });

  it('surfaces fallback PR comments as pending threads with acr-meta metadata, deduped by location (CR-001 round 3)', async () => {
    const provider = new GithubProvider();
    await provider.initialize(
      { organization: 'test-org', repositoryName: 'test-repo', pullRequestId: 19, adoAccessToken: 'fake-token' } as any,
      { info: mock.fn(), error: mock.fn(), warn: mock.fn(), section: mock.fn() } as any,
    );
    const fallbackBody = [
      BOT,
      '',
      OUT_OF_DIFF_FALLBACK_MARKER,
      '',
      '> **Out-of-diff finding:** `src/old.cs:4` — posted as PR comment.',
      '',
      'finding text',
      '<!-- acr-meta: origin=introduced kind=important severity=critical -->',
    ].join('\n');
    (provider as any).client.fetchPullRequestContextData = async () => ({
      headRefOid: 'abc123',
      reviewThreads: [],
      prComments: [
        { databaseId: 999, body: fallbackBody, author: { login: 'bot' } },
        // Same location posted twice must not double-count the open finding.
        { databaseId: 1000, body: fallbackBody, author: { login: 'bot' } },
        { databaseId: 1001, body: `${BOT}\nplain PR comment`, author: { login: 'bot' } },
      ],
    });

    const context = await provider.getPullRequestReviewContext(BOT, () => {});
    assert.equal(context.existingKeys.get(reviewDedupKey('src/old.cs', 4)), true);
    assert.equal(context.pendingThreads.length, 1);
    const [pending] = context.pendingThreads;
    assert.equal(pending.threadId, 'comment-999');
    assert.equal(pending.status, 'active');
    assert.equal(pending.filePath, '/src/old.cs');
    assert.equal(pending.lineNumber, 4);
    assert.equal(pending.isBot, true);
    assert.equal(pending.botTag, BOT);
    assert.equal(pending.origin, 'introduced');
    assert.equal(pending.kind, 'important');
    assert.equal(pending.severity, 'critical');
    // Fallback comments are PR comments, not GraphQL review threads: they
    // must not enter fileReviewThreads (auto-fix/resolution would fail).
    assert.deepEqual(context.fileReviewThreads, []);
  });

  it('does not let a human inline thread at the same location suppress the bot fallback (CR-001 round 4)', async () => {
    const provider = new GithubProvider();
    await provider.initialize(
      { organization: 'test-org', repositoryName: 'test-repo', pullRequestId: 21, adoAccessToken: 'fake-token' } as any,
      { info: mock.fn(), error: mock.fn(), warn: mock.fn(), section: mock.fn() } as any,
    );
    const fallbackBody = [
      BOT,
      '',
      OUT_OF_DIFF_FALLBACK_MARKER,
      '',
      '> **Out-of-diff finding:** `src/old.cs:4` — posted as PR comment.',
      '',
      'finding text',
      '<!-- acr-meta: origin=introduced kind=important severity=critical -->',
    ].join('\n');
    (provider as any).client.fetchPullRequestContextData = async () => ({
      headRefOid: 'abc123',
      reviewThreads: [
        {
          id: 'H1',
          isResolved: false,
          path: 'src/old.cs',
          line: 4,
          comments: [
            { databaseId: 501, body: 'Human inline note at the same line.', author: { login: 'human' } },
          ],
        },
      ],
      prComments: [{ databaseId: 999, body: fallbackBody, author: { login: 'bot' } }],
    });

    const context = await provider.getPullRequestReviewContext(BOT, () => {});
    assert.equal(context.existingKeys.get(reviewDedupKey('src/old.cs', 4)), true);
    assert.equal(context.pendingThreads.length, 2);
    const [human, fallback] = context.pendingThreads;
    assert.equal(human.threadId, 'H1');
    assert.equal(human.isBot, false);
    assert.equal(human.botTag, null);
    assert.equal(fallback.threadId, 'comment-999');
    assert.equal(fallback.isBot, true);
    assert.equal(fallback.botTag, BOT);
    assert.equal(fallback.origin, 'introduced');
    assert.equal(fallback.kind, 'important');
    assert.equal(fallback.severity, 'critical');
    // Only the human thread is a GraphQL review thread; the fallback stays out.
    assert.deepEqual(context.fileReviewThreads.map((t) => t.threadId), ['H1']);
  });

  it('does not double-count when a bot inline thread already covers the fallback location (CR-001 round 4)', async () => {
    const provider = new GithubProvider();
    await provider.initialize(
      { organization: 'test-org', repositoryName: 'test-repo', pullRequestId: 22, adoAccessToken: 'fake-token' } as any,
      { info: mock.fn(), error: mock.fn(), warn: mock.fn(), section: mock.fn() } as any,
    );
    const fallbackBody = [
      BOT,
      '',
      OUT_OF_DIFF_FALLBACK_MARKER,
      '',
      '> **Out-of-diff finding:** `src/old.cs:4` — posted as PR comment.',
      '',
      'finding text',
      '<!-- acr-meta: origin=introduced kind=important severity=critical -->',
    ].join('\n');
    const botInlineBody = [
      BOT,
      '',
      'Bot inline finding at the same line.',
      '<!-- acr-meta: origin=introduced kind=important severity=critical -->',
    ].join('\n');
    (provider as any).client.fetchPullRequestContextData = async () => ({
      headRefOid: 'abc123',
      reviewThreads: [
        {
          id: 'T1',
          isResolved: false,
          path: 'src/old.cs',
          line: 4,
          comments: [{ databaseId: 502, body: botInlineBody, author: { login: 'bot' } }],
        },
      ],
      prComments: [{ databaseId: 999, body: fallbackBody, author: { login: 'bot' } }],
    });

    const context = await provider.getPullRequestReviewContext(BOT, () => {});
    assert.equal(context.pendingThreads.length, 1);
    assert.equal(context.pendingThreads[0].threadId, 'T1');
    assert.equal(context.pendingThreads[0].isBot, true);
    assert.equal(context.existingKeys.get(reviewDedupKey('src/old.cs', 4)), true);
  });

  it('carries human follow-up comments in the thread description for auto-fix re-evaluation (spec 00008 CR-001)', async () => {
    const provider = new GithubProvider();
    await provider.initialize(
      { organization: 'test-org', repositoryName: 'test-repo', pullRequestId: 23, adoAccessToken: 'fake-token' } as any,
      { info: mock.fn(), error: mock.fn(), warn: mock.fn(), section: mock.fn() } as any,
    );
    (provider as any).client.fetchPullRequestContextData = async () => ({
      headRefOid: 'abc123',
      reviewThreads: [
        {
          id: 'PRRT_1',
          isResolved: false,
          path: 'src/foo.ts',
          line: 7,
          comments: [
            { databaseId: 601, body: `${BOT}\nPlease redesign the public API.`, author: { login: 'bot' } },
            {
              databaseId: 602,
              body: `${BOT}\n\n${AUTO_FIX_REPLY_ONLY_MARKER}\n\nDesign-level request.`,
              author: { login: 'bot' },
            },
            { databaseId: 603, body: 'HUMAN_ANSWER_TOKEN: use approach A.', author: { login: 'human' } },
          ],
        },
      ],
      prComments: [],
    });

    const context = await provider.getPullRequestReviewContext(BOT, () => {});
    assert.equal(context.fileReviewThreads.length, 1);
    assert.ok(context.fileReviewThreads[0].description.includes('HUMAN_ANSWER_TOKEN: use approach A.'));
    assert.equal(context.fileReviewThreads[0].hasAutoFixReplyOnly, false);
  });
});

describe('GithubProvider — CI step summary cost context', () => {
  it('reports resolved review level, total tokens and wall time in GITHUB_STEP_SUMMARY', () => {
    const summaryPath = join(mkdtempSync(join(tmpdir(), 'acr-gh-summary-')), 'summary.md');
    writeFileSync(summaryPath, '', 'utf8');
    const previous = process.env.GITHUB_STEP_SUMMARY;
    process.env.GITHUB_STEP_SUMMARY = summaryPath;
    try {
      const gate: GateEvaluation = {
        shouldFail: false,
        reason: 'ok',
        newReviewsCount: 0,
        resolvedCount: 0,
        pendingThreadCount: 0,
        pendingThreads: [],
        severities: { critical: 0, warning: 0, suggestion: 0 },
      };
      const metrics = {
        [ENGINE_METRIC_KEYS.inputTokens]: 1500,
        [ENGINE_METRIC_KEYS.outputTokens]: 1000,
        [ENGINE_METRIC_KEYS.totalTokens]: 2500,
      };
      const provider = new GithubProvider();
      const emit = provider.emitPipelineReviewOutput as (
        g: GateEvaluation,
        reviews: CodeReviewItem[],
        dryRun: boolean,
        m?: Record<string, number>,
        log?: (msg: string) => void,
        context?: RunSummaryContext,
      ) => void;
      emit(gate, [], false, metrics, () => {}, {
        reviewLevel: 'deep',
        wallTimeMs: 65_400,
      });

      assertRunSummaryReports(
        readFileSync(summaryPath, 'utf8'),
        { reviewLevel: 'deep', wallTimeMs: 65_400 },
        2500,
      );
    } finally {
      if (previous === undefined) delete process.env.GITHUB_STEP_SUMMARY;
      else process.env.GITHUB_STEP_SUMMARY = previous;
    }
  });
});
