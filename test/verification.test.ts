import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { Logger } from '../src/logger.js';
import { ENGINE_METRIC_KEYS } from '../src/engine/types.js';
import { getNewReviewsFromPlan } from '../src/ado/post-comments.js';
import { GithubProvider } from '../src/provider/github.js';
import type { CodeReviewItem } from '../src/ado/types.js';
import type { PromptContext } from '../src/agent/prompt.js';
import { assertRunSummaryReports } from './run-summary-contract.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

async function loadVerifyReviews(): Promise<any> {
  const mod = (await import('../src/orchestrator/verification.js')) as any;
  assert.equal(
    typeof mod.verifyReviews,
    'function',
    'src/orchestrator/verification.ts must export verifyReviews',
  );
  return mod.verifyReviews;
}

function config(): any {
  return {
    repoRoot: REPO_ROOT,
    runnerRoot: REPO_ROOT,
    engine: 'opencode',
    model: 'opencode-go/hy4-flash',
    verbose: false,
    dryRun: true,
    scoreMin: 6,
    verifyFindings: true,
    maxTokensPerRun: 0,
    parallelChunks: 1,
    projectName: 'agentic-code-reviewers',
    version: '0.0.0-test',
    safeOutputs: true,
    requireDiffLine: true,
    maxCommentChars: 8000,
    protectedPatterns: [],
  };
}

function logger(): Logger {
  const log = new Logger(false);
  log.info = () => {};
  log.warn = () => {};
  log.error = () => {};
  log.debug = () => {};
  log.section = () => {};
  return log;
}

function diffContext(files: string[]): PromptContext {
  return {
    workItemContext: '',
    prDescriptionContext: '',
    existingReviewContext: '',
    rulesContext: '',
    diffSection: {
      mode: 'full',
      content: files.map((f) => `--- a/${f}\n+++ b/${f}\n@@ -1,1 +1,1 @@\n-old\n+new`).join('\n'),
      totalBytes: 100,
      includedFiles: files.length,
      omittedFiles: 0,
    },
    diffStats: { fileCount: files.length, files },
    gitContext: {
      sourceBranch: 'refs/heads/feature',
      targetBranch: 'refs/heads/master',
      diffRange: 'origin/master...origin/feature',
      includeUncommitted: false,
    },
  };
}

function candidate(overrides: Partial<CodeReviewItem> = {}): CodeReviewItem {
  return {
    fileName: 'src/index.ts',
    lineNumber: 10,
    severity: 'critical',
    comment: 'planted false-positive critical',
    score: 9,
    developerAction: 'fix-code',
    analysis: '1. Evidence: src/index.ts. 2. Scenario: unreachable branch. 3. Protection: none. 4. Discards: none.',
    impactPaths: ['src/index.ts'],
    ...overrides,
  };
}

function fakeEngine(
  respond: (options: any) => string | Promise<string>,
  metrics: Record<string, number> = {
    [ENGINE_METRIC_KEYS.inputTokens]: 120,
    [ENGINE_METRIC_KEYS.outputTokens]: 30,
    [ENGINE_METRIC_KEYS.totalTokens]: 150,
  },
): { engine: any; calls: any[] } {
  const calls: any[] = [];
  const engine = {
    engineName: 'opencode' as const,
    validateModel: async (model: string) => model,
    run: async (_config: any, options: any) => {
      calls.push(options);
      return {
        sessionId: 'ses_verifier',
        runId: 'run_verifier',
        status: 'completed',
        fullText: await respond(options),
        metrics,
      };
    },
  };
  return { engine, calls };
}

function confirmedItems(result: any): CodeReviewItem[] {
  return (result.confirmed ?? []).map((entry: any) => entry.review ?? entry.candidate ?? entry);
}

describe('verification pass before publishing (AC1, AC2, AC3, INV1, INV2)', () => {
  it('AC2 + INV2: zero net-new publishable findings skip verification with zero engine calls', async () => {
    const verifyReviews = await loadVerifyReviews();
    const { engine, calls } = fakeEngine(() => {
      throw new Error('verifier must not be invoked for zero candidates');
    });

    const result = await verifyReviews(config(), engine, logger(), [], diffContext([]));

    assert.equal(calls.length, 0, 'no verification engine session may be started');
    assert.equal((result.confirmed ?? []).length, 0);
    assert.equal((result.dropped ?? []).length, 0);
    assert.equal((result.unverified ?? []).length, 0);
    assert.ok(result.metrics == null || Object.values(result.metrics).every((v) => v === 0));
  });

  it('AC1: net-new findings invoke one separate read-only English session indexing every candidate', async () => {
    const verifyReviews = await loadVerifyReviews();
    const candidates = [
      candidate({ fileName: 'src/index.ts', lineNumber: 10 }),
      candidate({ fileName: 'src/config.ts', lineNumber: 20, severity: 'warning', score: 7, comment: 'real warning' }),
    ];
    const { engine, calls } = fakeEngine(() =>
      '```json\n{"verdicts":[{"index":0,"verdict":"confirm"},{"index":1,"verdict":"confirm"}]}\n```',
    );

    const result = await verifyReviews(config(), engine, logger(), candidates, diffContext(['src/index.ts', 'src/config.ts']));

    assert.equal(calls.length, 1, 'verification must be a single separate engine session');
    assert.equal(calls[0]?.resumeSessionId, undefined, 'verification must start a fresh session');
    const prompt = String(calls[0]?.prompt ?? '');
    assert.match(prompt, /confirm/i);
    assert.match(prompt, /drop/i);
    assert.match(prompt, /reasonCode/);
    for (const item of candidates) {
      assert.ok(prompt.includes(item.fileName), `prompt must include ${item.fileName}`);
      assert.ok(prompt.includes(String(item.lineNumber)), `prompt must include line ${item.lineNumber}`);
    }
    assert.equal(confirmedItems(result).length, 2);
    assert.equal((result.dropped ?? []).length, 0);
    assert.equal((result.unverified ?? []).length, 0);
    const verifierTokens =
      result.metrics?.[ENGINE_METRIC_KEYS.totalTokens] ||
      (result.metrics?.[ENGINE_METRIC_KEYS.inputTokens] ?? 0) +
        (result.metrics?.[ENGINE_METRIC_KEYS.outputTokens] ?? 0);
    assert.equal(verifierTokens, 150, 'verifier token metrics must be returned for run totals');
    assert.equal(typeof result.elapsedMs, 'number');
    assert.ok(result.elapsedMs >= 0);
  });

  it('AC1 + INV2: verdicts bind by 0-based array index even when candidates share file:line', async () => {
    const verifyReviews = await loadVerifyReviews();
    const candidates = [
      candidate({ fileName: 'src/index.ts', lineNumber: 10, comment: 'first on same line' }),
      candidate({ fileName: 'src/index.ts', lineNumber: 10, comment: 'second on same line' }),
      candidate({ fileName: 'src/ado/gate.ts', lineNumber: 30, comment: 'third distinct' }),
    ];
    const { engine } = fakeEngine(() =>
      JSON.stringify({
        verdicts: [
          { index: 0, verdict: 'confirm' },
          { index: 1, verdict: 'drop', reasonCode: 'wrong-line' },
          { index: 2, verdict: 'confirm' },
        ],
      }),
    );

    const result = await verifyReviews(config(), engine, logger(), candidates, diffContext(['src/index.ts', 'src/ado/gate.ts']));

    assert.deepEqual(
      confirmedItems(result).map((r) => r.comment),
      ['first on same line', 'third distinct'],
      'verdicts must bind by index, never by file:line text',
    );
    assert.equal((result.dropped ?? []).length, 1);
    assert.equal((result.dropped ?? [])[0]?.reasonCode, 'wrong-line');
  });

  it('AC1 + AC3: unknown candidate index cannot drop a real finding', async () => {
    const verifyReviews = await loadVerifyReviews();
    const candidates = [candidate({ fileName: 'src/index.ts', lineNumber: 10, comment: 'real candidate' })];
    const { engine } = fakeEngine(() =>
      JSON.stringify({
        verdicts: [
          { index: 99, verdict: 'drop', reasonCode: 'unreachable' },
          { index: 0, verdict: 'confirm' },
        ],
      }),
    );

    const result = await verifyReviews(config(), engine, logger(), candidates, diffContext(['src/index.ts']));

    assert.equal((result.dropped ?? []).length, 0, 'unknown index must never drop a real candidate');
    assert.ok(!confirmedItems(result).some((r) => r.comment === 'unknown'), 'no phantom candidate is confirmed');
    assert.equal((result.unverified ?? []).length + confirmedItems(result).length, 1);
  });

  it('AC3 + INV1: false-positive critical dropped with explicit reason code is excluded from the posting set', async () => {
    const verifyReviews = await loadVerifyReviews();
    const falsePositiveCritical = candidate({
      fileName: 'src/index.ts',
      lineNumber: 10,
      severity: 'critical',
      score: 10,
      comment: 'planted false-positive critical',
    });
    const realWarning = candidate({
      fileName: 'src/config.ts',
      lineNumber: 20,
      severity: 'warning',
      score: 7,
      comment: 'confirmed warning',
    });
    const { engine } = fakeEngine(() =>
      JSON.stringify({
        verdicts: [
          { index: 0, verdict: 'drop', reasonCode: 'unreachable' },
          { index: 1, verdict: 'confirm' },
        ],
      }),
    );

    const result = await verifyReviews(
      config(),
      engine,
      logger(),
      [falsePositiveCritical, realWarning],
      diffContext(['src/index.ts', 'src/config.ts']),
    );

    assert.equal((result.dropped ?? []).length, 1, 'critical findings receive no silent bypass');
    assert.equal((result.dropped ?? [])[0]?.reasonCode, 'unreachable', 'drop reason code must be recorded for the funnel');
    assert.deepEqual(confirmedItems(result).map((r) => r.comment), ['confirmed warning']);
    assert.equal((result.unverified ?? []).length, 0);

    // Named consumer (src/ado/post-comments.ts): posting plan uses confirmed findings only.
    const postingSet = getNewReviewsFromPlan(
      JSON.stringify({ reviews: confirmedItems(result) }),
      new Map<string, boolean>(),
      6,
    );
    assert.deepEqual(postingSet.map((r) => r.comment), ['confirmed warning']);
    assert.ok(!postingSet.some((r) => r.severity === 'critical'));
  });

  it('AC1: src/index.ts runs verification after dedup/escalation and before posting threads', () => {
    const indexSource = readFileSync(join(REPO_ROOT, 'src/index.ts'), 'utf8');
    const verifyCall = indexSource.indexOf('verifyReviews(');
    assert.ok(verifyCall > 0, 'src/index.ts must invoke verifyReviews');
    assert.match(indexSource, /config\.verifyFindings|config\.verify\b/, 'verification must be opt-in via config');
    assert.ok(indexSource.indexOf('getNewReviewsFromPlan(') < verifyCall, 'dedup must precede verification');
    assert.ok(indexSource.indexOf('splitReviewsForEscalation(') < verifyCall, 'escalation must precede verification');
    assert.ok(indexSource.indexOf('setPullRequestComments(') > verifyCall, 'verification must precede thread posting');
  });
});

const TMP_ROOT = tmpdir();

/** Funnel shapes for mixed confirm/drop, fail-open and verification-disabled runs. */
function funnelScenario(mode: 'mixed' | 'failOpen' | 'disabled'): Record<string, any> {
  if (mode === 'mixed') {
    return {
      found: 7,
      policyRejected: 1,
      safeOutputsRejected: 1,
      publishable: 5,
      deduped: 1,
      escalationSuppressed: 0,
      netNew: 4,
      verified: 1,
      unverified: 0,
      dropped: 3,
      dropReasons: { unreachable: 1, 'wrong-line': 2 },
      posted: 1,
    };
  }
  if (mode === 'failOpen') {
    return {
      found: 4,
      policyRejected: 0,
      safeOutputsRejected: 0,
      publishable: 4,
      deduped: 1,
      escalationSuppressed: 0,
      netNew: 3,
      verified: 0,
      unverified: 3,
      dropped: 0,
      dropReasons: {},
      posted: 3,
    };
  }
  return {
    found: 2,
    policyRejected: 0,
    safeOutputsRejected: 0,
    publishable: 2,
    deduped: 0,
    escalationSuppressed: 0,
    netNew: 2,
    verified: 0,
    unverified: 0,
    dropped: 0,
    dropReasons: {},
    posted: 2,
  };
}

const FUNNEL_LABELS: Record<string, RegExp> = {
  found: /\b(found|encontrad[oa]s?|recebid[oa]s?|raw)\b/i,
  publishable: /\b(publishable|publicáveis?|publicável|publicaveis?|elegíveis?|elegível|elegiveis?)\b/i,
  netNew: /\b(net-new|net\s+new|netNew|novos?\s+líquidos?|líquidos?)\b/i,
  verified: /\b(verified|verificad[oa]s?|confirmad[oa]s?)\b/i,
  unverified: /\b(unverified|não-verificad[oa]s?|nao-verificad[oa]s?)\b/i,
  dropped: /\b(dropped|descartad[oa]s?)\b/i,
  posted: /\b(posted|publicad[oa]s?)\b/i,
};

function matchesCount(text: string, count: number): boolean {
  return new RegExp(`\\b${count}\\b`).test(text);
}

/** Accepts label:value lines as well as a markdown funnel table (header row + data row). */
function assertFunnelReports(text: string, funnel: Record<string, any>): void {
  const lines = text.split('\n');
  for (const [key, label] of Object.entries(FUNNEL_LABELS)) {
    const expected = funnel[key];
    let found = false;
    for (let i = 0; i < lines.length && !found; i++) {
      const line = lines[i]!;
      if (label.test(line) && matchesCount(line, expected)) {
        found = true;
        break;
      }
      if (line.trim().startsWith('|') && label.test(line)) {
        const col = line.split('|').slice(1, -1).findIndex((cell) => label.test(cell));
        for (let j = i + 1; j <= i + 2 && j < lines.length; j++) {
          const row = lines[j]!;
          if (!row.trim().startsWith('|') || /^[\s|:-]+$/.test(row)) continue;
          if (matchesCount(row.split('|').slice(1, -1)[col] ?? '', expected)) {
            found = true;
            break;
          }
        }
      }
    }
    assert.ok(found, `summary must report funnel ${key}=${expected}; got:\n${text}`);
  }
  for (const [reason, count] of Object.entries(funnel.dropReasons ?? {})) {
    if (count === 0) continue;
    assert.ok(
      lines.some(
        (line) => line.toLowerCase().includes(reason.toLowerCase()) && matchesCount(line, count),
      ),
      `summary must report drop reason ${reason}=${count}; got:\n${text}`,
    );
  }
}

function summaryMetrics(): Record<string, number> {
  // Investigating session (1200) + verification session (350), including verifier tokens.
  return {
    [ENGINE_METRIC_KEYS.inputTokens]: 1400,
    [ENGINE_METRIC_KEYS.outputTokens]: 150,
    [ENGINE_METRIC_KEYS.totalTokens]: 1550,
  };
}

function gateForTests(): any {
  return {
    shouldFail: true,
    reason: '1 nova(s) thread(s) de review seriam publicadas',
    newReviewsCount: 1,
    resolvedCount: 0,
    pendingThreadCount: 0,
    pendingThreads: [],
    severities: { critical: 1, warning: 0, suggestion: 0 },
  };
}

describe('verification fail-open and funnel accounting (AC4, AC5, AC6, INV2)', () => {
  it('AC4: verifier engine error fails open with every candidate unverified and metrics preserved', async () => {
    const verifyReviews = await loadVerifyReviews();
    const candidates = [
      candidate({ fileName: 'src/index.ts', lineNumber: 10, comment: 'real critical' }),
      candidate({ fileName: 'src/config.ts', lineNumber: 20, severity: 'warning', score: 7, comment: 'real warning' }),
    ];
    const { engine, calls } = fakeEngine(() => {
      throw new Error('verifier transport failure');
    });

    const result = await verifyReviews(config(), engine, logger(), candidates, diffContext(['src/index.ts', 'src/config.ts']));

    assert.equal(calls.length, 1);
    assert.deepEqual(result.confirmed ?? [], []);
    assert.deepEqual(result.dropped ?? [], []);
    assert.deepEqual(result.unverified ?? [], candidates, 'exact fallback: all candidates stay unverified');
    const tokens =
      result.metrics?.[ENGINE_METRIC_KEYS.totalTokens] ||
      (result.metrics?.[ENGINE_METRIC_KEYS.inputTokens] ?? 0) +
        (result.metrics?.[ENGINE_METRIC_KEYS.outputTokens] ?? 0);
    assert.equal(tokens, 0, 'engine error yields exact zero-metric fallback');
    assert.equal(typeof result.elapsedMs, 'number');
    assert.ok(result.elapsedMs >= 0);
  });

  it('AC4: distinct malformed verdict sequences fail open as a whole batch and keep publishing all candidates', async () => {
    const verifyReviews = await loadVerifyReviews();
    const candidates = [
      candidate({ fileName: 'src/index.ts', lineNumber: 10, comment: 'first candidate' }),
      candidate({ fileName: 'src/config.ts', lineNumber: 20, severity: 'warning', score: 7, comment: 'second candidate' }),
    ];
    const malformedOutputs = [
      'verifier crashed: no JSON at all',
      JSON.stringify({ verdicts: [{ index: 0, verdict: 'confirm' }] }), // incomplete coverage
      JSON.stringify({ verdicts: [{ index: 0, verdict: 'confirm' }, { index: 0, verdict: 'confirm' }] }), // duplicate index
      JSON.stringify({ verdicts: [{ index: 0, verdict: 'drop' }, { index: 1, verdict: 'confirm' }] }), // missing reasonCode
      JSON.stringify({ verdicts: [{ index: 0, verdict: 'drop', reasonCode: 'not-in-taxonomy' }, { index: 1, verdict: 'confirm' }] }),
    ];

    for (const output of malformedOutputs) {
      const { engine } = fakeEngine(() => output);
      const result = await verifyReviews(
        config(),
        engine,
        logger(),
        candidates,
        diffContext(['src/index.ts', 'src/config.ts']),
      );

      assert.deepEqual(result.confirmed ?? [], [], `malformed batch must not partially confirm: ${output}`);
      assert.deepEqual(result.dropped ?? [], [], `malformed batch must not drop anything: ${output}`);
      assert.deepEqual(result.unverified ?? [], candidates, 'exact fallback: whole batch unverified');
      const tokens =
        result.metrics?.[ENGINE_METRIC_KEYS.totalTokens] ||
        (result.metrics?.[ENGINE_METRIC_KEYS.inputTokens] ?? 0) +
          (result.metrics?.[ENGINE_METRIC_KEYS.outputTokens] ?? 0);
      assert.equal(tokens, 150, 'malformed verifier output still reports its token usage for run totals');
      // Named consumer (src/ado/post-comments.ts): publishing continues with the full candidate set.
      const postingSet = getNewReviewsFromPlan(
        JSON.stringify({ reviews: result.unverified ?? [] }),
        new Map<string, boolean>(),
        6,
      );
      assert.deepEqual(
        postingSet.map((r) => r.comment),
        ['first candidate', 'second candidate'],
        'all candidates must remain publishable after failure',
      );
    }
  });

  it('AC5: console formatGateSummary reports funnel counts, drop reasons and verifier-inclusive totals', async () => {
    const { formatGateSummary } = await import('../src/ado/gate.js');
    const format = formatGateSummary as (...args: any[]) => string;
    const metrics = summaryMetrics();
    const gate = gateForTests();
    const context = { reviewLevel: 'standard', wallTimeMs: 12_000 };

    for (const mode of ['mixed', 'failOpen', 'disabled'] as const) {
      const funnel = funnelScenario(mode);
      const summaryContext = { ...context, funnel };
      const summary = format(gate, 'ses_1', 'run_1', false, metrics, summaryContext, funnel);
      assertRunSummaryReports(summary, context, 1550);
      assertFunnelReports(summary, funnel);
    }
  });

  it('AC5: GitHub CI step summary reports funnel counts, drop reasons and verifier-inclusive totals', () => {
    const previous = process.env.GITHUB_STEP_SUMMARY;
    const dir = mkdtempSync(join(TMP_ROOT, 'acr-gh-funnel-'));
    try {
      const metrics = summaryMetrics();
      const gate = gateForTests();
      const provider = new GithubProvider();
      const emit = provider.emitPipelineReviewOutput as (...args: any[]) => void;
      const context = { reviewLevel: 'standard', wallTimeMs: 12_000 };

      for (const mode of ['mixed', 'failOpen', 'disabled'] as const) {
        const funnel = funnelScenario(mode);
        const summaryPath = join(dir, `summary-${mode}.md`);
        writeFileSync(summaryPath, '', 'utf8');
        process.env.GITHUB_STEP_SUMMARY = summaryPath;
        emit(gate, [candidate()], false, metrics, () => {}, { ...context, funnel }, funnel);
        const markdown = readFileSync(summaryPath, 'utf8');
        assertRunSummaryReports(markdown, context, 1550);
        assertFunnelReports(markdown, funnel);
      }
    } finally {
      if (previous === undefined) delete process.env.GITHUB_STEP_SUMMARY;
      else process.env.GITHUB_STEP_SUMMARY = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('AC5: ADO build summary reports funnel counts, drop reasons and verifier-inclusive totals', async () => {
    const { emitPipelineReviewOutput } = await import('../src/ado/pipeline-logging.js');
    const emit = emitPipelineReviewOutput as (...args: any[]) => void;
    const previous = process.env.TF_BUILD;
    process.env.TF_BUILD = 'True';
    try {
      const metrics = summaryMetrics();
      const gate = gateForTests();
      const context = { reviewLevel: 'standard', wallTimeMs: 12_000 };

      for (const mode of ['mixed', 'failOpen', 'disabled'] as const) {
        const funnel = funnelScenario(mode);
        const logs: string[] = [];
        emit(gate, [candidate()], false, metrics, (msg: string) => logs.push(msg), { ...context, funnel }, funnel);
        const uploadLine = logs.find((line) => line.startsWith('##vso[task.uploadsummary]'));
        assert.ok(uploadLine, 'ADO pipeline must emit an uploadsummary command');
        const markdown = readFileSync(uploadLine.slice('##vso[task.uploadsummary]'.length), 'utf8');
        assertRunSummaryReports(markdown, context, 1550);
        assertFunnelReports(markdown, funnel);
      }
    } finally {
      if (previous === undefined) delete process.env.TF_BUILD;
      else process.env.TF_BUILD = previous;
    }
  });

  it('AC5: parseCodeReviewResponse populates deterministic funnel counts and src/index.ts threads funnel + verifier tokens into summaries', async () => {
    const { parseCodeReviewResponse } = await import('../src/ado/post-comments.js');
    const analysis = '1. Evidence: read. 2. Scenario: fails. 3. Protection: none. 4. Discards: none.';
    const raw = {
      reviews: [
        candidate({ fileName: 'src/a.ts', lineNumber: 1, severity: 'warning', score: 5, analysis }),
        candidate({ fileName: 'src/b.ts', lineNumber: 2, severity: 'critical', score: 9, analysis, impactPaths: ['package.json'] }),
        candidate({ fileName: 'src/c.ts', lineNumber: 3, severity: 'critical', score: 9, analysis }),
        candidate({ fileName: 'src/d.ts', lineNumber: 4, severity: 'warning', score: 7, analysis }),
      ],
      resolvedThreads: [],
      reviewSummary: '',
    };
    const parsed: any = parseCodeReviewResponse(raw, 6, {
      enabled: true,
      requireDiffLine: false,
      maxCommentChars: 8000,
      protectedPatterns: ['package.json'],
      changedLines: new Map(),
      scoreMin: 6,
    });
    assert.equal(parsed.reviews.length, 2, 'deterministic gates keep only the two valid findings');
    const funnel = parsed.funnel;
    assert.ok(funnel, 'parseCodeReviewResponse must return a ReviewFunnel');
    assert.equal(funnel.found, 4);
    assert.equal(funnel.publishable, 2);
    assert.equal(funnel.policyRejected, 1);
    assert.equal(funnel.safeOutputsRejected, 1);

    const indexSource = readFileSync(join(REPO_ROOT, 'src/index.ts'), 'utf8');
    assert.match(indexSource, /sumRunMetrics\(runMetrics, verification\.metrics\)/, 'verifier tokens must be summed into run totals');
    const summaryTail = indexSource.slice(
      Math.max(0, indexSource.indexOf('const summaryContext'), indexSource.indexOf('formatGateSummary(')),
    );
    assert.match(summaryTail, /\bfunnel\b/i, 'src/index.ts must carry the funnel through to summaries');
    assert.match(summaryTail, /formatGateSummary\([^;]*(summaryContext|funnel)/i, 'console summary must receive the funnel');
    assert.match(summaryTail, /provider\.emitPipelineReviewOutput\([^;]*(summaryContext|funnel)/i, 'provider CI summaries must receive the funnel');
  });

  it('AC6 + INV2: disabled verification leaves verifier uninvoked and funnels zero verified/unverified/dropped counts', async () => {
    const indexSource = readFileSync(join(REPO_ROOT, 'src/index.ts'), 'utf8');
    const callSites = indexSource.match(/verifyReviews\s*\(/g) ?? [];
    assert.equal(callSites.length, 1, 'verification must have a single guarded call site');
    assert.match(
      indexSource,
      /if\s*\(\s*config\.verifyFindings\s*&&\s*wouldPostReviews\.length\s*>\s*0\s*\)/,
      'verification must be opt-in and cost-guarded by net-new candidates',
    );

    const { formatGateSummary } = await import('../src/ado/gate.js');
    const funnel = funnelScenario('disabled');
    const summary = (formatGateSummary as (...args: any[]) => string)(
      gateForTests(),
      'ses_1',
      'run_1',
      false,
      summaryMetrics(),
      { reviewLevel: 'standard', wallTimeMs: 12_000, funnel },
      funnel,
    );
    assertFunnelReports(summary, funnel);
  });
});
