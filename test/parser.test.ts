import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { extractJsonFromAgentOutput, parseAgentReviewOutput } from '../src/parser/review-response.js';
import { filterPublishableReviews } from '../src/ado/review-validation.js';
import { getPullRequestReviewContext } from '../src/ado/review-context.js';
import { GithubProvider } from '../src/provider/github.js';
import { buildBotTag } from '../src/bot-tag.js';
import { formatFindingMetaMarker, OUT_OF_DIFF_FALLBACK_MARKER } from '../src/git/markers.js';

describe('parseAgentReviewOutput', () => {
  it('fecha o bloco json no primeiro fence após o conteúdo', () => {
    const output = [
      'texto antes',
      '```json',
      '{"reviews":[],"resolvedThreads":[],"reviewSummary":"ok"}',
      '```',
      'texto indevido depois',
      '```ts',
      'const ignored = true;',
      '```',
    ].join('\n');

    assert.equal(
      extractJsonFromAgentOutput(output),
      '{"reviews":[],"resolvedThreads":[],"reviewSummary":"ok"}',
    );
  });

  it('parseia JSON com suggestedFix contendo fences aninhados', () => {
    const output = [
      '```json',
      '{',
      '  "reviews": [{',
      '    "fileName": "src/a.ts",',
      '    "lineNumber": 10,',
      '    "severity": "warning",',
      '    "comment": "bug",',
      '    "score": 7,',
      '    "developerAction": "fix-code",',
      '    "analysis": "1. Evidence: a 2. Scenario: b 3. Protection: c 4. Discards: d",',
      '    "impactPaths": ["src/a.ts"],',
      '    "suggestedFix": "```javascript\\nfunction fix() { return 1; }\\n```"',
      '  }],',
      '  "resolvedThreads": [],',
      '  "reviewSummary": ""',
      '}',
      '```',
    ].join('\n');

    const parsed = parseAgentReviewOutput(output);
    assert.equal(parsed.reviews.length, 1);
    assert.equal(parsed.reviews[0]!.fileName, 'src/a.ts');
    assert.match(parsed.reviews[0]!.suggestedFix ?? '', /function fix/);
  });

  it('sanitiza escapes JSON inválidos (backtick, dot, colon) em suggestedFix', () => {
    // LLM wrote \` \. \: \' inside a JSON string — invalid JSON escapes.
    const bs = '\\';
    const fix =
      '```js\\nnew RegExp(' +
      bs +
      '`' +
      'x' +
      bs +
      '`' +
      ', ' +
      bs +
      "'" +
      'i' +
      bs +
      "'" +
      ');\\nconst r = /a' +
      bs +
      '.' +
      'b' +
      bs +
      ':' +
      'c/;\\n```';
    const envelope = {
      reviews: [
        {
          fileName: 'track.cjs',
          lineNumber: 34,
          severity: 'warning',
          comment: 'slug',
          score: 8,
          developerAction: 'fix-code',
          analysis: '1. Evidence: x 2. Scenario: y 3. Protection: z 4. Discards: w',
          impactPaths: ['track.cjs'],
          suggestedFix: '__FIX__',
        },
      ],
      resolvedThreads: [],
      reviewSummary: '',
    };
    const raw = '```json\n' + JSON.stringify(envelope, null, 2).replace('"__FIX__"', '"' + fix + '"') + '\n```';

    const parsed = parseAgentReviewOutput(raw);
    assert.equal(parsed.reviews.length, 1);
    assert.match(parsed.reviews[0]!.suggestedFix ?? '', /new RegExp/);
    assert.match(parsed.reviews[0]!.suggestedFix ?? '', /a\.b:c/);
  });

  it('parseia o último objeto JSON válido quando o stdout contém logs e JSON duplicado', () => {
    const first = '{"reviews":[{"fileName":"/src/A.cs","lineNumber":1,"severity":"critical","comment":"first"}],"resolvedThreads":[],"reviewSummary":""}';
    const second = '{"reviews":[{"fileName":"/src/B.cs","lineNumber":2,"severity":"critical","comment":"second"}],"resolvedThreads":[],"reviewSummary":""}';
    const parsed = parseAgentReviewOutput(`[assistant] ${first}\n[DRY-RUN]\n${second}`);

    assert.equal(parsed.reviews.length, 1);
    assert.equal(parsed.reviews[0].fileName, '/src/B.cs');
    assert.equal(parsed.reviews[0].comment, 'second');
  });

  it('lança erro quando "reviews" não é um array', () => {
    assert.throws(
      () => parseAgentReviewOutput('```json\n{"reviews":"oops","resolvedThreads":[],"reviewSummary":""}\n```'),
      /reviews.*deve ser um array/i,
    );
  });

  it('normaliza fileName e impactPaths com trim', () => {
    const parsed = parseAgentReviewOutput(
      '```json\n{"reviews":[{"fileName":" src/Foo.cs ","lineNumber":42,"severity":"critical","comment":"x","score":8,"urgency":"high","developerAction":"fix-code","analysis":"a","impactPaths":[" /src/Foo.cs "],"suggestedFix":"fix"}],"resolvedThreads":[],"reviewSummary":""}\n```',
    );
    assert.equal(parsed.reviews[0].fileName, 'src/Foo.cs');
    assert.deepEqual(parsed.reviews[0].impactPaths, ['/src/Foo.cs']);
  });

  it('carries explicit origin and kind values on parsed findings', () => {
    const parsed = parseAgentReviewOutput(
      '```json\n{"reviews":[' +
        '{"fileName":"/src/A.cs","lineNumber":10,"severity":"warning","comment":"a","origin":"pre-existing","kind":"minor"},' +
        '{"fileName":"/src/B.cs","lineNumber":20,"severity":"warning","comment":"b","origin":"introduced","kind":"important"}' +
        '],"resolvedThreads":[],"reviewSummary":""}\n```',
    );

    assert.equal(parsed.reviews.length, 2);
    assert.equal(parsed.reviews[0]!.origin, 'pre-existing');
    assert.equal(parsed.reviews[0]!.kind, 'minor');
    assert.equal(parsed.reviews[1]!.origin, 'introduced');
    assert.equal(parsed.reviews[1]!.kind, 'important');
  });

  it('passes unknown origin and kind values through instead of coercing them to defaults', () => {
    const parsed = parseAgentReviewOutput(
      '```json\n{"reviews":[' +
        '{"fileName":"/src/A.cs","lineNumber":10,"severity":"warning","comment":"a","origin":"regression","kind":"nit"}' +
        '],"resolvedThreads":[],"reviewSummary":""}\n```',
    );

    assert.equal(parsed.reviews[0]!.origin, 'regression');
    assert.equal(parsed.reviews[0]!.kind, 'nit');
  });

  it('derives documented defaults when origin or kind is omitted (AC3)', () => {
    const parsed = parseAgentReviewOutput(
      '```json\n{"reviews":[' +
        '{"fileName":"/src/A.cs","lineNumber":10,"severity":"critical","comment":"a","score":9,"developerAction":"fix-code","analysis":"a","impactPaths":["/src/A.cs"]},' +
        '{"fileName":"/src/B.cs","lineNumber":20,"severity":"warning","comment":"b","score":7,"origin":"  ","developerAction":"fix-code","analysis":"b","impactPaths":["/src/B.cs"]},' +
        '{"fileName":"/src/C.cs","lineNumber":30,"severity":"suggestion","comment":"c","score":6,"kind":null,"developerAction":"fix-code","analysis":"c","impactPaths":["/src/C.cs"]}' +
        '],"resolvedThreads":[],"reviewSummary":""}\n```',
    );

    assert.deepEqual(
      parsed.reviews.map((r) => [r.origin, r.kind]),
      [
        ['introduced', 'important'],
        ['introduced', 'important'],
        ['introduced', 'minor'],
      ],
    );
    assert.equal(filterPublishableReviews(parsed.reviews).length, 3);
  });

  it('derives important kind for critical findings and rejects explicit critical+minor through the publishable gate (AC6)', () => {
    const parsed = parseAgentReviewOutput(
      '```json\n{"reviews":[' +
        '{"fileName":"/src/A.cs","lineNumber":10,"severity":"critical","comment":"a","score":9,"developerAction":"fix-code","analysis":"a","impactPaths":["/src/A.cs"]},' +
        '{"fileName":"/src/B.cs","lineNumber":20,"severity":"critical","comment":"b","score":9,"kind":"minor","developerAction":"fix-code","analysis":"b","impactPaths":["/src/B.cs"]},' +
        '{"fileName":"/src/C.cs","lineNumber":30,"severity":"warning","comment":"c","score":7,"kind":"minor","developerAction":"fix-code","analysis":"c","impactPaths":["/src/C.cs"]}' +
        '],"resolvedThreads":[],"reviewSummary":""}\n```',
    );

    assert.equal(parsed.reviews[0]!.kind, 'important');
    assert.equal(parsed.reviews[1]!.kind, 'minor');
    assert.equal(parsed.reviews[2]!.kind, 'minor');
    assert.deepEqual(
      filterPublishableReviews(parsed.reviews).map((r) => [r.severity, r.kind]),
      [
        ['critical', 'important'],
        ['warning', 'minor'],
      ],
    );
  });
});

describe('thread metadata marker readers (AC7)', () => {
  const botTag = buildBotTag('cursor-sdk');

  function adoThreads(contents: Array<{ id: number; content: string; withFile?: boolean }>) {
    return {
      value: contents.map(({ id, content, withFile = true }) => ({
        id,
        status: 'active',
        ...(withFile ? { threadContext: { filePath: '/src/A.cs', rightFileStart: { line: id } } } : {}),
        comments: [{ id: id * 100, parentCommentId: 0, content, commentType: 1 }],
      })),
    };
  }

  async function readAdo(contents: Array<{ id: number; content: string; withFile?: boolean }>) {
    const threads = adoThreads(contents);
    return getPullRequestReviewContext(
      { get: async () => threads } as never,
      7,
      botTag,
      () => {},
    );
  }

  async function readGithub(
    reviewBodies: string[],
    fallbackBodies: string[] = [],
  ) {
    const provider = new GithubProvider();
    await provider.initialize(
      { organization: 'org', repositoryName: 'repo', pullRequestId: 7, adoAccessToken: 'fake' } as never,
      { info: () => {}, error: () => {}, warn: () => {}, section: () => {} } as never,
    );
    (provider as any).client.fetchPullRequestContextData = async () => ({
      headRefOid: 'abc123',
      reviewThreads: reviewBodies.map((body, index) => ({
        id: `T${index}`,
        isResolved: false,
        path: 'src/A.cs',
        line: index + 1,
        comments: [{ databaseId: 100 + index, body, author: { login: 'bot' } }],
      })),
      prComments: fallbackBodies.map((body, index) => ({
        databaseId: 500 + index,
        body: `${botTag}\n\n${OUT_OF_DIFF_FALLBACK_MARKER}\n\n> **Out-of-diff finding:** \`src/old.cs:${index + 1}\`\n\n${body}`,
        author: { login: 'bot' },
      })),
    });
    return provider.getPullRequestReviewContext(botTag, () => {});
  }

  it('parses the hidden marker into ActiveThreadInfo and PendingPrThread on Azure DevOps', async () => {
    const marked = `${botTag}\n⚠️ **WARNING:** pre-existing minor\n\n${formatFindingMetaMarker({ origin: 'pre-existing', kind: 'minor', severity: 'suggestion' })}`;
    const prLevel = `${botTag}\n🛑 **CRITICAL:** pre-existing important\n\n${formatFindingMetaMarker({ origin: 'pre-existing', kind: 'important', severity: 'critical' })}`;
    const context = await readAdo([
      { id: 10, content: marked },
      { id: 11, content: prLevel, withFile: false },
    ]);

    assert.equal(context.fileReviewThreads.length, 1);
    assert.deepEqual(
      [context.fileReviewThreads[0]!.origin, context.fileReviewThreads[0]!.kind, context.fileReviewThreads[0]!.severity],
      ['pre-existing', 'minor', 'suggestion'],
    );
    assert.equal(context.pendingThreads.length, 2);
    assert.deepEqual(
      [context.pendingThreads[0]!.origin, context.pendingThreads[0]!.kind, context.pendingThreads[0]!.severity],
      ['pre-existing', 'minor', 'suggestion'],
    );
    assert.deepEqual(
      [context.pendingThreads[1]!.origin, context.pendingThreads[1]!.kind, context.pendingThreads[1]!.severity],
      ['pre-existing', 'important', 'critical'],
    );
  });

  it('defaults legacy markerless Azure DevOps threads to introduced and important', async () => {
    const context = await readAdo([
      { id: 20, content: `${botTag}\n⚠️ **WARNING:** legacy thread without marker` },
      { id: 21, content: `${botTag}\n⚠️ **WARNING:** unknown values\n\n<!-- acr-meta: origin=regression kind=nit -->` },
    ]);

    assert.equal(context.fileReviewThreads.length, 2);
    assert.equal(context.pendingThreads.length, 2);
    for (let i = 0; i < 2; i++) {
      assert.equal(context.fileReviewThreads[i]!.origin, 'introduced');
      assert.equal(context.fileReviewThreads[i]!.kind, 'important');
      assert.equal(context.pendingThreads[i]!.origin, 'introduced');
      assert.equal(context.pendingThreads[i]!.kind, 'important');
    }
  });

  it('parses the hidden marker into ActiveThreadInfo and PendingPrThread on GitHub, including out-of-diff fallbacks', async () => {
    const inline = `${botTag}\n⚠️ **WARNING:** pre-existing minor\n\n${formatFindingMetaMarker({ origin: 'pre-existing', kind: 'minor', severity: 'suggestion' })}`;
    const fallback = `${botTag}\n🛑 **CRITICAL:** pre-existing important\n\n${formatFindingMetaMarker({ origin: 'pre-existing', kind: 'important', severity: 'critical' })}`;
    const context = await readGithub([inline], [fallback]);

    assert.equal(context.fileReviewThreads.length, 1);
    assert.deepEqual(
      [context.fileReviewThreads[0]!.origin, context.fileReviewThreads[0]!.kind, context.fileReviewThreads[0]!.severity],
      ['pre-existing', 'minor', 'suggestion'],
    );
    assert.equal(context.pendingThreads.length, 2);
    assert.deepEqual(
      [context.pendingThreads[0]!.origin, context.pendingThreads[0]!.kind, context.pendingThreads[0]!.severity],
      ['pre-existing', 'minor', 'suggestion'],
    );
    assert.deepEqual(
      [context.pendingThreads[1]!.origin, context.pendingThreads[1]!.kind, context.pendingThreads[1]!.severity],
      ['pre-existing', 'important', 'critical'],
    );
  });

  it('defaults legacy markerless GitHub threads and fallbacks to introduced and important', async () => {
    const context = await readGithub(
      [`${botTag}\n⚠️ **WARNING:** legacy inline thread`],
      [`${botTag}\n⚠️ **WARNING:** legacy fallback`],
    );

    assert.equal(context.fileReviewThreads.length, 1);
    assert.equal(context.fileReviewThreads[0]!.origin, 'introduced');
    assert.equal(context.fileReviewThreads[0]!.kind, 'important');
    assert.equal(context.pendingThreads.length, 2);
    for (const pending of context.pendingThreads) {
      assert.equal(pending.origin, 'introduced');
      assert.equal(pending.kind, 'important');
    }
  });
});
