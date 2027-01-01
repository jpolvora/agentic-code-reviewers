import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { Logger } from '../src/logger.js';
import { ENGINE_METRIC_KEYS } from '../src/engine/types.js';
import { getNewReviewsFromPlan } from '../src/ado/post-comments.js';
import type { CodeReviewItem } from '../src/ado/types.js';
import type { PromptContext } from '../src/agent/prompt.js';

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
