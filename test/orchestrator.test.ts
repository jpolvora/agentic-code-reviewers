import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { chunkFilesByCount } from '../src/orchestrator/chunk-diff.js';
import { mergeReviews, mergeCodeReviewResponses } from '../src/orchestrator/merge-reviews.js';
import type { CodeReviewItem } from '../src/ado/types.js';
import { runCodeReviewAgent } from '../src/agent/runner.js';
import type { PromptContext } from '../src/agent/prompt.js';
import { loadConfig } from '../src/config.js';
import { Logger } from '../src/logger.js';
import type { ExecutionEngine, ReviewerEngineName } from '../src/engine/types.js';

describe('chunkFilesByCount', () => {
  it('returns single chunk when count is 1', () => {
    const chunks = chunkFilesByCount(['a.ts', 'b.ts'], 1);
    assert.equal(chunks.length, 1);
    assert.deepEqual(chunks[0], ['a.ts', 'b.ts']);
  });

  it('distributes files across chunks', () => {
    const chunks = chunkFilesByCount(['a', 'b', 'c', 'd'], 2);
    assert.equal(chunks.length, 2);
    assert.equal(chunks[0]!.length, 2);
    assert.equal(chunks[1]!.length, 2);
  });
});

describe('mergeReviews', () => {
  it('deduplicates by file and line keeping higher score', () => {
    const a: CodeReviewItem = {
      fileName: '/src/A.cs',
      lineNumber: 10,
      severity: 'warning',
      comment: 'issue A',
      score: 7,
      developerAction: 'fix-code',
      analysis: '1. Evidence: x. 2. Scenario: y. 3. Protection: z. 4. Discards: w.',
      impactPaths: ['/src/A.cs'],
    };
    const b = { ...a, score: 8, comment: 'issue A duplicate' };
    const merged = mergeReviews([[a], [b]]);
    assert.equal(merged.length, 1);
    assert.equal(merged[0]!.score, 8);
  });

  it('mergeCodeReviewResponses preserva reviewSummary quando múltiplos chunks retornam sem reviews', () => {
    const result = mergeCodeReviewResponses([
      { reviews: [], reviewSummary: 'Chunk 1: nenhum problema.' },
      { reviews: [], reviewSummary: 'Chunk 2: código limpo.' },
    ]);
    assert.equal(result.reviews.length, 0);
    assert.ok(result.reviewSummary.includes('Chunk 1'));
    assert.ok(result.reviewSummary.includes('Chunk 2'));
  });

  it('mergeCodeReviewResponses usa summary único quando há apenas um chunk sem reviews', () => {
    const result = mergeCodeReviewResponses([
      { reviews: [], reviewSummary: 'Tudo certo.' },
    ]);
    assert.equal(result.reviewSummary, 'Tudo certo.');
  });

  it('mergeCodeReviewResponses limpa o summary quando há reviews', () => {
    const result = mergeCodeReviewResponses([
      { reviews: [{ fileName: 'a.ts', lineNumber: 1, severity: 'warning', comment: 'msg', score: 7, developerAction: 'fix-code', analysis: '...', impactPaths: [] }], reviewSummary: 'Tudo certo.' },
    ]);
    assert.equal(result.reviewSummary, '');
  });

  it('preserves non-critical reviews when merging with filtered critical subset', () => {
    const critical: CodeReviewItem = {
      fileName: '/src/A.cs',
      lineNumber: 10,
      severity: 'critical',
      comment: 'critical issue',
      score: 9,
      developerAction: 'fix-code',
      analysis: '1. Evidence: x. 2. Scenario: y. 3. Protection: z. 4. Discards: w.',
      impactPaths: ['/src/A.cs'],
    };
    const warning: CodeReviewItem = {
      fileName: '/src/B.cs',
      lineNumber: 20,
      severity: 'warning',
      comment: 'warning issue',
      score: 7,
      developerAction: 'fix-code',
      analysis: '1. Evidence: x. 2. Scenario: y. 3. Protection: z. 4. Discards: w.',
      impactPaths: ['/src/B.cs'],
    };
    const filtered = [critical];
    const nonCritical = [warning];
    const merged = mergeReviews([nonCritical, filtered]);
    assert.equal(merged.length, 2);
    assert.deepEqual(
      merged.map((r) => r.fileName).sort(),
      ['/src/A.cs', '/src/B.cs'],
    );
  });

  it('preserves original critical findings when meta-reviewer returns empty', () => {
    const critical: CodeReviewItem = {
      fileName: '/src/A.cs',
      lineNumber: 10,
      severity: 'critical',
      comment: 'critical issue',
      score: 9,
      developerAction: 'fix-code',
      analysis: '1. Evidence: x. 2. Scenario: y. 3. Protection: z. 4. Discards: w.',
      impactPaths: ['/src/A.cs'],
    };
    // Simulates the new parallel-runner logic: originalCritical + metaCritical + metaNonCritical
    const originalCritical = [critical];
    const metaCritical: CodeReviewItem[] = [];
    const metaNonCritical: CodeReviewItem[] = [];
    const merged = mergeReviews([originalCritical, metaCritical, metaNonCritical]);
    assert.equal(merged.length, 1);
    assert.equal(merged[0]!.severity, 'critical');
    assert.equal(merged[0]!.fileName, '/src/A.cs');
  });

  it('filters out non-critical FPs when meta-reviewer excludes them', () => {
    const warning1: CodeReviewItem = {
      fileName: '/src/B.cs',
      lineNumber: 20,
      severity: 'warning',
      comment: 'legit warning',
      score: 7,
      developerAction: 'fix-code',
      analysis: '1. Evidence: x. 2. Scenario: y. 3. Protection: z. 4. Discards: w.',
      impactPaths: ['/src/B.cs'],
    };
    const warning2: CodeReviewItem = {
      fileName: '/src/C.cs',
      lineNumber: 30,
      severity: 'warning',
      comment: 'false positive',
      score: 6,
      developerAction: 'fix-code',
      analysis: '1. Evidence: x. 2. Scenario: y. 3. Protection: z. 4. Discards: w.',
      impactPaths: ['/src/C.cs'],
    };
    // Meta-reviewer only keeps warning1 and drops warning2 (FP)
    const originalCritical: CodeReviewItem[] = [];
    const metaCritical: CodeReviewItem[] = [];
    const metaNonCritical = [warning1];
    const merged = mergeReviews([originalCritical, metaCritical, metaNonCritical]);
    assert.equal(merged.length, 1);
    assert.equal(merged[0]!.fileName, '/src/B.cs');
  });
});

describe('resolved config.timeoutMs reaches every execution engine', () => {
  const ENGINE_NAMES: ReviewerEngineName[] = ['cursor-sdk', 'opencode', 'opencode-v2'];
  const BASE_ARGS = ['--dry-run', '--source-branch', 'refs/heads/feature'];
  const ISOLATED_ENV_KEYS = [
    'GITHUB_ACTIONS', 'GITHUB_REPOSITORY', 'GITHUB_REF', 'GITHUB_TOKEN', 'GH_TOKEN',
    'TF_BUILD', 'SYSTEM_COLLECTIONURI', 'SYSTEM_PULLREQUEST_PULLREQUESTID',
    'SYSTEM_ACCESSTOKEN', 'AZURE_DEVOPS_EXT_PAT',
    'AGENTIC_CODE_REVIEWERS_STACK', 'AGENTIC_CODE_REVIEWERS_SCORE_MIN',
    'AGENTIC_CODE_REVIEWERS_MODEL', 'AGENTIC_CODE_REVIEWERS_VARIANT',
    'AGENTIC_CODE_REVIEWERS_DIFF_MAX_BYTES', 'AGENTIC_CODE_REVIEWERS_REVIEW_LEVEL',
    'AGENTIC_CODE_REVIEWERS_TIMEOUT_MS', 'AGENTIC_CODE_REVIEWERS_MAX_ROUNDS',
    'AGENTIC_CODE_REVIEWERS_MAX_TOKENS_PER_RUN',
  ];

  const promptContext: PromptContext = {
    workItemContext: '',
    prDescriptionContext: '',
    existingReviewContext: '',
    rulesContext: '',
    diffSection: { mode: 'empty' as const, content: '', totalBytes: 0, includedFiles: 0, omittedFiles: 0 },
    diffStats: { fileCount: 1, files: ['src/Foo.cs'] },
    gitContext: {
      sourceBranch: 'refs/heads/feature',
      targetBranch: 'refs/heads/master',
      diffRange: 'origin/master...origin/feature',
      includeUncommitted: false,
    },
  };

  async function withReviewEnvAsync(
    env: Record<string, string | undefined>,
    action: () => Promise<void>,
  ): Promise<void> {
    const merged: Record<string, string | undefined> = {};
    for (const key of ISOLATED_ENV_KEYS) merged[key] = undefined;
    Object.assign(merged, env);
    const previous = new Map<string, string | undefined>();
    for (const [key, value] of Object.entries(merged)) {
      previous.set(key, process.env[key]);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    try {
      await action();
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }

  function capturingEngine(
    engineName: ReviewerEngineName,
    seen: Array<number | undefined>,
  ): ExecutionEngine {
    return {
      engineName,
      validateModel: async (model) => model,
      run: async (config) => {
        seen.push((config as unknown as { timeoutMs?: number }).timeoutMs);
        return {
          sessionId: 'ses_1',
          runId: 'run_1',
          status: 'stop',
          fullText: '{"reviews":[]}',
          metrics: {},
        };
      },
    };
  }

  function silentLogger(): Logger {
    const logger = new Logger(false);
    logger.info = () => {};
    return logger;
  }

  it('passes the preset-resolved timeoutMs to cursor-sdk, opencode and opencode-v2', async () => {
    await withReviewEnvAsync({ CURSOR_API_KEY: 'cursor_test' }, async () => {
      for (const [level, expectedTimeoutMs] of [
        ['quick', 300_000],
        ['standard', 600_000],
        ['deep', 1_200_000],
      ] as const) {
        const config = loadConfig([...BASE_ARGS, '--review-level', level]);
        for (const name of ENGINE_NAMES) {
          const seen: Array<number | undefined> = [];
          await runCodeReviewAgent(config, promptContext, capturingEngine(name, seen), silentLogger());
          assert.deepEqual(seen, [expectedTimeoutMs], `${name} with ${level}`);
        }
      }
    });
  });

  it('passes an explicit timeout override over the preset to all engines', async () => {
    await withReviewEnvAsync(
      { CURSOR_API_KEY: 'cursor_test', AGENTIC_CODE_REVIEWERS_TIMEOUT_MS: '450000' },
      async () => {
        const config = loadConfig([...BASE_ARGS, '--review-level', 'quick']);
        for (const name of ENGINE_NAMES) {
          const seen: Array<number | undefined> = [];
          await runCodeReviewAgent(config, promptContext, capturingEngine(name, seen), silentLogger());
          assert.deepEqual(seen, [450_000], `${name} with explicit timeout`);
        }
      },
    );
  });
});
