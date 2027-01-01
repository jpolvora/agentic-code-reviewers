import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  filterPublishableReviews,
  isPublishableReview,
  MIN_PUBLISHABLE_SCORE,
} from '../src/ado/review-validation.js';
import { formatCommentForPosting } from '../src/ado/format-thread.js';
import { parseAgentReviewOutput } from '../src/parser/review-response.js';
import { getPullRequestReviewContext } from '../src/ado/review-context.js';
import { GithubProvider } from '../src/provider/github.js';
import { buildBotTag } from '../src/bot-tag.js';
import type { CodeReviewItem } from '../src/ado/types.js';

function validReview(overrides: Partial<CodeReviewItem> = {}): CodeReviewItem {
  return {
    fileName: '/src/Foo.cs',
    lineNumber: 42,
    severity: 'critical',
    comment: 'Objective problem',
    score: 8,
    developerAction: 'fix-code',
    analysis: 'Evidence: read Foo.cs. Reproducible scenario.',
    impactPaths: ['/src/Foo.cs'],
    suggestedFix: 'Sugestão:\n\n```suggestion\n// fix\n```',
    ...overrides,
  };
}

describe('isPublishableReview', () => {
  it('aceita review completo com score mínimo publicável', () => {
    assert.equal(isPublishableReview(validReview({ score: MIN_PUBLISHABLE_SCORE })), true);
  });

  it('rejeita score ausente, abaixo do mínimo ou fora do intervalo', () => {
    assert.equal(isPublishableReview(validReview({ score: undefined })), false);
    assert.equal(isPublishableReview(validReview({ score: 5 })), false);
    assert.equal(isPublishableReview(validReview({ score: 11 })), false);
  });

  it('aceita score >= scoreMin customizado', () => {
    assert.equal(isPublishableReview(validReview({ score: 4 }), 4), true);
    assert.equal(isPublishableReview(validReview({ score: 3 }), 4), false);
  });

  it('rejeita campos obrigatórios ausentes', () => {
    assert.equal(isPublishableReview(validReview({ fileName: '' })), false);
    assert.equal(isPublishableReview(validReview({ lineNumber: 0 })), false);
    assert.equal(isPublishableReview(validReview({ comment: '' })), false);
    assert.equal(isPublishableReview(validReview({ analysis: '' })), false);
    assert.equal(isPublishableReview(validReview({ impactPaths: [] })), false);
    assert.equal(isPublishableReview(validReview({ developerAction: undefined })), false);
  });

  it('aceita suggestedFix vazio ou ausente', () => {
    assert.equal(isPublishableReview(validReview({ suggestedFix: '' })), true);
    assert.equal(isPublishableReview(validReview({ suggestedFix: undefined })), true);
  });

  it('rejeita developerAction resolve-comment mesmo com score alto', () => {
    assert.equal(isPublishableReview(validReview({ developerAction: 'resolve-comment' })), false);
  });

  it('accepts only the documented origin and kind vocabularies', () => {
    for (const origin of ['introduced', 'pre-existing'] as const) {
      for (const kind of ['important', 'minor'] as const) {
        assert.equal(
          isPublishableReview(validReview({ origin, kind, severity: kind === 'minor' ? 'warning' : 'critical' })),
          true,
        );
      }
    }

    const badOrigin = validReview({ origin: 'regression' as unknown as CodeReviewItem['origin'] });
    const badKind = validReview({ kind: 'nit' as unknown as CodeReviewItem['kind'] });
    assert.equal(isPublishableReview(badOrigin), false);
    assert.equal(isPublishableReview(badKind), false);
    assert.deepEqual(filterPublishableReviews([badOrigin, badKind]), []);
  });

  it('rejects minor findings paired with critical severity (AC6)', () => {
    const minorCritical = validReview({ severity: 'critical', kind: 'minor' });
    const preExistingMinorCritical = validReview({
      severity: 'critical',
      kind: 'minor',
      origin: 'pre-existing',
    });

    assert.equal(isPublishableReview(minorCritical), false);
    assert.equal(isPublishableReview(preExistingMinorCritical), false);
    assert.equal(isPublishableReview(validReview({ severity: 'critical', kind: 'important' })), true);
    assert.equal(isPublishableReview(validReview({ severity: 'warning', kind: 'minor' })), true);
    assert.equal(isPublishableReview(validReview({ severity: 'suggestion', kind: 'minor' })), true);

    const accepted = validReview({ severity: 'warning', kind: 'minor' });
    assert.deepEqual(filterPublishableReviews([minorCritical, accepted]), [accepted]);
  });

  it('accepts omitted origin/kind and pins derived defaults in the posted marker (AC3)', () => {
    assert.equal(isPublishableReview(validReview({ origin: undefined, kind: undefined })), true);

    const normalized = parseAgentReviewOutput(
      '```json\n{"reviews":[' +
        '{"fileName":"/src/Foo.cs","lineNumber":42,"severity":"warning","comment":"Objective problem","score":7,"developerAction":"fix-code","analysis":"1. Evidence: read Foo.cs. 2. Scenario: x. 3. Protection: none. 4. Discards: n/a","impactPaths":["/src/Foo.cs"]},' +
        '{"fileName":"/src/Bar.cs","lineNumber":10,"severity":"suggestion","comment":"Objective problem","score":6,"origin":"pre-existing","developerAction":"fix-code","analysis":"1. Evidence: read Bar.cs. 2. Scenario: x. 3. Protection: none. 4. Discards: n/a","impactPaths":["/src/Bar.cs"]}' +
        '],"resolvedThreads":[],"reviewSummary":""}\n```',
    );

    assert.equal(filterPublishableReviews(normalized.reviews).length, 2);
    const botTag = 'agentic-code-reviewers v0.8.1 (cursor-sdk)';
    assert.ok(
      formatCommentForPosting(normalized.reviews[0]!, botTag).includes(
        '<!-- acr-meta: origin=introduced kind=important severity=warning -->',
      ),
    );
    assert.ok(
      formatCommentForPosting(normalized.reviews[1]!, botTag).includes(
        '<!-- acr-meta: origin=pre-existing kind=minor severity=suggestion -->',
      ),
    );
  });
});

describe('formatCommentForPosting finding origin/kind tags', () => {
  const botTag = 'agentic-code-reviewers v0.8.1 (cursor-sdk)';

  it('emits visible English badges and a hidden metadata marker for pre-existing minor findings', () => {
    const body = formatCommentForPosting(
      validReview({ severity: 'warning', origin: 'pre-existing', kind: 'minor' }),
      botTag,
    );

    assert.ok(body.includes('[Pre-existing]'));
    assert.ok(body.includes('[Minor]'));
    assert.match(body, /<!--\s*acr-meta:[^>]*origin=pre-existing[^>]*-->/);
    assert.match(body, /<!--\s*acr-meta:[^>]*kind=minor[^>]*-->/);
  });

  it('omits non-default badges and marks introduced important findings in the metadata marker', () => {
    const body = formatCommentForPosting(
      validReview({ severity: 'warning', origin: 'introduced', kind: 'important' }),
      botTag,
      true,
    );

    assert.ok(!body.includes('[Pre-existing]'));
    assert.ok(!body.includes('[Minor]'));
    assert.match(body, /<!--\s*acr-meta:[^>]*origin=introduced[^>]*-->/);
    assert.match(body, /<!--\s*acr-meta:[^>]*kind=important[^>]*-->/);
  });
});

describe('posted finding metadata round-trip (AC7)', () => {
  const botTag = buildBotTag('cursor-sdk');

  it('recovers origin and kind from the posted body on both providers and defaults legacy bodies to introduced/important', async () => {
    const review = validReview({
      severity: 'suggestion',
      origin: 'pre-existing',
      kind: 'minor',
    });
    const postedBody = formatCommentForPosting(review, botTag);
    const legacyBody = postedBody.replace(/<!--\s*acr-meta:[^>]*-->/g, '').trim();

    const adoContext = await getPullRequestReviewContext(
      {
        get: async () => ({
          value: [10, 11].map((id) => ({
            id,
            status: 'active',
            threadContext: { filePath: '/src/Foo.cs', rightFileStart: { line: 42 } },
            comments: [{ id: id * 100, parentCommentId: 0, content: id === 10 ? postedBody : legacyBody, commentType: 1 }],
          })),
        }),
      } as never,
      7,
      botTag,
      () => {},
    );

    const github = new GithubProvider();
    await github.initialize(
      { organization: 'org', repositoryName: 'repo', pullRequestId: 7, adoAccessToken: 'fake' } as never,
      { info: () => {}, error: () => {}, warn: () => {}, section: () => {} } as never,
    );
    (github as any).client.fetchPullRequestContextData = async () => ({
      headRefOid: 'abc123',
      reviewThreads: [postedBody, legacyBody].map((body, index) => ({
        id: `T${index}`,
        isResolved: false,
        path: 'src/Foo.cs',
        line: 42,
        comments: [{ databaseId: 100 + index, body, author: { login: 'bot' } }],
      })),
      prComments: [],
    });
    const githubContext = await github.getPullRequestReviewContext(botTag, () => {});

    for (const [active, pending] of [
      [adoContext.fileReviewThreads[0]!, adoContext.pendingThreads[0]!],
      [githubContext.fileReviewThreads[0]!, githubContext.pendingThreads[0]!],
    ]) {
      assert.equal(active.origin, 'pre-existing');
      assert.equal(active.kind, 'minor');
      assert.equal(pending.origin, 'pre-existing');
      assert.equal(pending.kind, 'minor');
    }
    for (const [active, pending] of [
      [adoContext.fileReviewThreads[1]!, adoContext.pendingThreads[1]!],
      [githubContext.fileReviewThreads[1]!, githubContext.pendingThreads[1]!],
    ]) {
      assert.equal(active.origin, 'introduced');
      assert.equal(active.kind, 'important');
      assert.equal(pending.origin, 'introduced');
      assert.equal(pending.kind, 'important');
    }
  });
});

describe('filterPublishableReviews', () => {
  it('mantém apenas reviews válidos', () => {
    const filtered = filterPublishableReviews([
      validReview(),
      validReview({ score: 3, fileName: '/src/Low.cs' }),
      validReview({ fileName: '/src/Other.cs', lineNumber: 10 }),
    ]);

    assert.equal(filtered.length, 2);
    assert.equal(filtered[0].fileName, '/src/Foo.cs');
    assert.equal(filtered[1].fileName, '/src/Other.cs');
  });

  it('respeita scoreMin customizado', () => {
    const filtered = filterPublishableReviews(
      [validReview({ score: 4 }), validReview({ score: 3, fileName: '/src/Low.cs' })],
      4,
    );
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].score, 4);
  });
});
