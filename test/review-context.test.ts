import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { getCodeReviewPostingPlan, getNewReviewsFromPlan, parseCodeReviewResponse, shouldPostReviewSummary } from '../src/ado/post-comments.js';
import { getFollowUpComments, getPullRequestReviewContext, getThreadDescriptionWithFollowUps, hasAutoFixReplyOnlyComment } from '../src/ado/review-context.js';
import type { CodeReviewItem } from '../src/ado/types.js';
import { buildBotTag } from '../src/bot-tag.js';
import { AUTO_FIX_REPLY_ONLY_MARKER, CLEAN_PR_SUMMARY_MESSAGE } from '../src/git/markers.js';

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

describe('getPullRequestReviewContext', () => {
  it('não deduplica novas reviews contra threads já resolvidas', async () => {
    const fakeClient = {
      get: async () => ({
        value: [
          {
            id: 10,
            status: 'fixed',
            threadContext: {
              filePath: '/src/Foo.cs',
              rightFileStart: { line: 42 },
            },
            comments: [
              {
                id: 1,
                parentCommentId: 0,
                content: `${BOT}\nold issue`,
                commentType: 1,
              },
            ],
          },
        ],
      }),
    };

    const context = await getPullRequestReviewContext(
      fakeClient as never,
      123,
      BOT,
      () => {},
    );

    const reviewsJson = JSON.stringify({
      reviews: [validReview({ comment: 'bug reintroduced' })],
    });

    assert.equal(context.existingKeys.size, 0);
    assert.equal(getNewReviewsFromPlan(reviewsJson, context.existingKeys).length, 1);
  });

  it('deduplica reviews com barras invertidas contra paths normalizados do ADO', async () => {
    const fakeClient = {
      get: async () => ({
        value: [
          {
            id: 11,
            status: 'active',
            threadContext: {
              filePath: '/src/Foo/AppService.cs',
              rightFileStart: { line: 42 },
            },
            comments: [
              {
                id: 1,
                parentCommentId: 0,
                content: `${BOT}\nactive issue`,
                commentType: 1,
              },
            ],
          },
        ],
      }),
    };

    const context = await getPullRequestReviewContext(
      fakeClient as never,
      123,
      BOT,
      () => {},
    );

    const reviewsJson = JSON.stringify({
      reviews: [
        validReview({
          fileName: 'src\\Foo\\AppService.cs',
          comment: 'duplicate issue',
        }),
      ],
    });

    assert.equal(getNewReviewsFromPlan(reviewsJson, context.existingKeys).length, 0);
  });

  it('remove reviews com score baixo antes da publicação e do gate', () => {
    const parsed = parseCodeReviewResponse({
      reviews: [
        validReview({
          fileName: '/src/Low.cs',
          lineNumber: 10,
          severity: 'warning',
          comment: 'low score',
          score: 5,
        }),
        validReview({
          fileName: '/src/High.cs',
          lineNumber: 20,
          severity: 'critical',
          comment: 'high score',
          score: 8,
        }),
      ],
      resolvedThreads: [],
      reviewSummary: '',
    });

    const plan = getCodeReviewPostingPlan(parsed);
    const reviews = getNewReviewsFromPlan(plan.reviewsJson, new Map());

    assert.equal(reviews.length, 1);
    assert.equal(reviews[0].fileName, '/src/High.cs');
  });

  it('deduplica ocorrências similares intra-lote em parseCodeReviewResponse', () => {
    const parsed = parseCodeReviewResponse({
      reviews: [
        validReview({
          fileName: '/src/Main.cs',
          lineNumber: 10,
          comment: 'Main problem',
          relatedOccurrences: [
            { fileName: '/src/Main.cs', lineNumber: 10 },
            { fileName: '/src/Other.cs', lineNumber: 20 },
            { fileName: '/src/Other.cs', lineNumber: 20 },
          ],
        }),
      ],
      resolvedThreads: [],
      reviewSummary: '',
    });

    assert.equal(parsed.reviews.length, 2);
    assert.equal(parsed.reviews[0].fileName, '/src/Main.cs');
    assert.equal(parsed.reviews[0].lineNumber, 10);
    assert.equal(parsed.reviews[1].fileName, '/src/Other.cs');
    assert.equal(parsed.reviews[1].lineNumber, 20);
  });

  it('não marca hasResolutionReply quando comentário raiz (parentCommentId=0) contém o marcador', async () => {
    const fakeClient = {
      get: async () => ({
        value: [
          {
            id: 20,
            status: 'active',
            threadContext: {
              filePath: '/src/Auth.cs',
              rightFileStart: { line: 15 },
            },
            comments: [
              {
                id: 1,
                parentCommentId: 0,
                content:
                  `${BOT}\n⚠️ **WARNING:** análise menciona <!-- resolution-reply --> como exemplo.`,
                commentType: 1,
              },
            ],
          },
        ],
      }),
    };

    const context = await getPullRequestReviewContext(
      fakeClient as never,
      123,
      BOT,
      () => {},
    );

    assert.equal(context.fileReviewThreads.length, 1);
    assert.equal(context.fileReviewThreads[0].hasResolutionReply, false);
  });

  it('inclui thread humana em fileReviewThreads', async () => {
    const fakeClient = {
      get: async () => ({
        value: [
          {
            id: 22,
            status: 'active',
            threadContext: {
              filePath: '/src/Human.cs',
              rightFileStart: { line: 8 },
            },
            comments: [
              {
                id: 1,
                parentCommentId: 0,
                content: 'Por favor adicione validação neste endpoint.',
                commentType: 1,
              },
            ],
          },
        ],
      }),
    };

    const context = await getPullRequestReviewContext(
      fakeClient as never,
      123,
      BOT,
      () => {},
    );

    assert.equal(context.fileReviewThreads.length, 1);
    assert.equal(context.fileReviewThreads[0].filePath, '/src/Human.cs');
  });

  it('marca hasResolutionReply quando reply real (parentCommentId!=0) contém o marcador', async () => {
    const fakeClient = {
      get: async () => ({
        value: [
          {
            id: 21,
            status: 'active',
            threadContext: {
              filePath: '/src/Auth.cs',
              rightFileStart: { line: 15 },
            },
            comments: [
              {
                id: 1,
                parentCommentId: 0,
                content: `${BOT}\n⚠️ **WARNING:** bug real aqui.`,
                commentType: 1,
              },
              {
                id: 2,
                parentCommentId: 1,
                content: `${BOT}\n<!-- resolution-reply -->\ncorrigido`,
                commentType: 1,
              },
            ],
          },
        ],
      }),
    };

    const context = await getPullRequestReviewContext(
      fakeClient as never,
      123,
      BOT,
      () => {},
    );

    assert.equal(context.fileReviewThreads.length, 1);
    assert.equal(context.fileReviewThreads[0].hasResolutionReply, true);
  });

  it('preserva sumários completos com pontos no padrão de risco', async () => {
    const fakeClient = {
      get: async () => ({
        value: [
          {
            id: 12,
            status: 'active',
            threadContext: {
              filePath: '/src/Main.cs',
              rightFileStart: { line: 10 },
            },
            comments: [
              {
                id: 1,
                parentCommentId: 0,
                content: `${BOT}\nErro com abreviação ex.: HTTP/REST e arquivo config.json.`,
                commentType: 1,
              },
            ],
          },
        ],
      }),
    };

    const context = await getPullRequestReviewContext(
      fakeClient as never,
      123,
      BOT,
      () => {},
    );

    assert.ok(context.contextForLlm.includes('- Erro com abreviação ex.: HTTP/REST e arquivo config.json.'));
  });
});

describe('hasAutoFixReplyOnlyComment', () => {
  const root = { content: `${BOT}\n⚠️ **WARNING:** objective problem.` };
  const botReply = { content: `${BOT}\n\n${AUTO_FIX_REPLY_ONLY_MARKER}\n\nDesign-level request.` };

  it('is false when only the root comment quotes the reply-only marker', () => {
    const comments = [
      { content: `${BOT}\n⚠️ **WARNING:** analysis mentions ${AUTO_FIX_REPLY_ONLY_MARKER} as an example.` },
    ];
    assert.equal(hasAutoFixReplyOnlyComment(comments, BOT), false);
  });

  it('is true for a genuine bot reply-only reply with no newer human comment', () => {
    assert.equal(hasAutoFixReplyOnlyComment([root, botReply], BOT), true);
  });

  it('is false when a newer human comment quotes the bot tag in its text', () => {
    const comments = [root, botReply, { content: `Regarding ${BOT}, please apply the fix now.` }];
    assert.equal(hasAutoFixReplyOnlyComment(comments, BOT), false);
  });

  it('is false when a newer plain human comment follows the bot reply', () => {
    const comments = [root, botReply, { content: 'Please apply the guard now.' }];
    assert.equal(hasAutoFixReplyOnlyComment(comments, BOT), false);
  });

  it('ignores a deleted bot reply-only reply', () => {
    const comments = [root, { ...botReply, isDeleted: true }];
    assert.equal(hasAutoFixReplyOnlyComment(comments, BOT), false);
  });

  it('stays true when the only newer human comment is deleted', () => {
    const comments = [root, botReply, { content: 'Please apply the guard now.', isDeleted: true }];
    assert.equal(hasAutoFixReplyOnlyComment(comments, BOT), true);
  });

  it('ignores a root that quotes the marker when a leading system comment precedes it (CR-004)', () => {
    const comments = [
      { content: '', commentType: 2 },
      { content: `${BOT}\nfinding mentions ${AUTO_FIX_REPLY_ONLY_MARKER} in prose` },
    ];
    assert.equal(hasAutoFixReplyOnlyComment(comments, BOT), false);
  });

  it('ignores a root that quotes the marker when a leading deleted comment precedes it (CR-004)', () => {
    const comments = [
      { content: 'deleted draft', isDeleted: true },
      { content: `${BOT}\nfinding mentions ${AUTO_FIX_REPLY_ONLY_MARKER} in prose` },
    ];
    assert.equal(hasAutoFixReplyOnlyComment(comments, BOT), false);
  });

  it('still detects a genuine bot reply after a leading system comment (CR-004)', () => {
    const comments = [{ content: '', commentType: 2 }, root, botReply];
    assert.equal(hasAutoFixReplyOnlyComment(comments, BOT), true);
  });

  it('ignores a marker carried by a non-text comment after the root (CR-004)', () => {
    const comments = [
      root,
      { content: `${BOT}\n\n${AUTO_FIX_REPLY_ONLY_MARKER}`, commentType: 2 },
    ];
    assert.equal(hasAutoFixReplyOnlyComment(comments, BOT), false);
  });

  it('stays true when only a trailing system or whitespace comment follows the bot reply (CR-004)', () => {
    assert.equal(
      hasAutoFixReplyOnlyComment([root, botReply, { content: '', commentType: 2 }], BOT),
      true,
    );
    assert.equal(hasAutoFixReplyOnlyComment([root, botReply, { content: '   ' }], BOT), true);
  });
});

describe('thread follow-up comments (spec 00008 CR-001)', () => {
  const rootWithMarker = { content: `${BOT}\nPlease redesign the public API.`, commentType: 1 };
  const botReply = {
    content: `${BOT}\n\n${AUTO_FIX_REPLY_ONLY_MARKER}\n\nDesign-level request.`,
    commentType: 1,
  };
  const humanAnswer = { content: 'HUMAN_ANSWER_TOKEN: use approach A.', commentType: 1 };

  it('collects visible text follow-ups after the root, skipping system/deleted/empty comments', () => {
    const comments = [
      { content: '', commentType: 2 },
      rootWithMarker,
      botReply,
      { content: 'deleted note', commentType: 1, isDeleted: true },
      humanAnswer,
      { content: '  ', commentType: 1 },
    ];
    const followUps = getFollowUpComments(comments);
    assert.ok(followUps.includes('HUMAN_ANSWER_TOKEN: use approach A.'));
    assert.ok(!followUps.some((text) => text.includes('deleted note')));
  });

  it('embeds the human follow-up in the thread description used by the auto-fix prompt', () => {
    const description = getThreadDescriptionWithFollowUps([rootWithMarker, botReply, humanAnswer], BOT);
    assert.ok(description.includes('Please redesign the public API.'));
    assert.ok(description.includes('HUMAN_ANSWER_TOKEN: use approach A.'));
  });

  it('ADO context carries the human follow-up in description and re-enables evaluation', async () => {
    const fakeClient = {
      get: async () => ({
        value: [
          {
            id: 10,
            status: 'active',
            threadContext: { filePath: '/src/Foo.cs', rightFileStart: { line: 42 } },
            comments: [
              { content: '', commentType: 2 },
              { id: 1, parentCommentId: 0, content: rootWithMarker.content, commentType: 1 },
              { id: 2, parentCommentId: 1, content: botReply.content, commentType: 1 },
              { id: 3, parentCommentId: 1, content: humanAnswer.content, commentType: 1 },
            ],
          },
        ],
      }),
    };

    const context = await getPullRequestReviewContext(fakeClient as never, 123, BOT, () => {});
    assert.equal(context.fileReviewThreads.length, 1);
    assert.ok(context.fileReviewThreads[0].description.includes('HUMAN_ANSWER_TOKEN: use approach A.'));
    assert.equal(context.fileReviewThreads[0].hasAutoFixReplyOnly, false);
  });
});

describe('shouldPostReviewSummary', () => {
  it('retorna postSummary=true e mensagem padrão quando não há threads pendentes do bot', () => {
    const plan = shouldPostReviewSummary(false);
    assert.equal(plan.postSummary, true);
    assert.equal(plan.reviewSummary, CLEAN_PR_SUMMARY_MESSAGE);
  });

  it('retorna postSummary=false e reviewSummary vazio quando há threads ativas/pendentes do bot', () => {
    const plan = shouldPostReviewSummary(true);
    assert.equal(plan.postSummary, false);
    assert.equal(plan.reviewSummary, '');
  });
});

