import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { chunkFilesByCount } from '../src/orchestrator/chunk-diff.js';
import { mergeReviews, mergeCodeReviewResponses } from '../src/orchestrator/merge-reviews.js';
import type { CodeReviewItem } from '../src/ado/types.js';
import { runCodeReviewAgent } from '../src/agent/runner.js';
import type { PromptContext } from '../src/agent/prompt.js';
import { loadConfig } from '../src/config.js';
import { Logger } from '../src/logger.js';
import { ENGINE_METRIC_KEYS, type ExecutionEngine, type ReviewerEngineName } from '../src/engine/types.js';
import {
  runParallelReview,
  warnIfSingleSessionPromptExceedsTokenBudget,
} from '../src/orchestrator/parallel-runner.js';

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

describe('parallel chunk metrics and token budget guardrail', () => {
  const BASE_ARGS = ['--dry-run', '--source-branch', 'refs/heads/feature'];
  const ISOLATED_ENV_KEYS = [
    'GITHUB_ACTIONS', 'GITHUB_REPOSITORY', 'GITHUB_REF', 'GITHUB_TOKEN', 'GH_TOKEN',
    'TF_BUILD', 'SYSTEM_COLLECTIONURI', 'SYSTEM_PULLREQUEST_PULLREQUESTID',
    'SYSTEM_ACCESSTOKEN', 'AZURE_DEVOPS_EXT_PAT',
    'AGENTIC_CODE_REVIEWERS_STACK', 'AGENTIC_CODE_REVIEWERS_SCORE_MIN',
    'AGENTIC_CODE_REVIEWERS_MODEL', 'AGENTIC_CODE_REVIEWERS_VARIANT',
    'AGENTIC_CODE_REVIEWERS_DIFF_MAX_BYTES', 'AGENTIC_CODE_REVIEWERS_REVIEW_LEVEL',
    'AGENTIC_CODE_REVIEWERS_TIMEOUT_MS', 'AGENTIC_CODE_REVIEWERS_MAX_ROUNDS',
    'AGENTIC_CODE_REVIEWERS_MAX_TOKENS_PER_RUN', 'AGENTIC_CODE_REVIEWERS_PARALLEL_CHUNKS',
  ];
  const FILENAMES = ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts', 'f.ts'];
  const PROMPT_CONTEXT: PromptContext = {
    workItemContext: '',
    prDescriptionContext: '',
    existingReviewContext: '',
    rulesContext: '',
    diffSection: { mode: 'empty' as const, content: '', totalBytes: 0, includedFiles: 0, omittedFiles: 0 },
    diffStats: { fileCount: FILENAMES.length, files: FILENAMES },
    gitContext: {
      sourceBranch: 'refs/heads/feature',
      targetBranch: 'refs/heads/master',
      diffRange: 'origin/master...origin/feature',
      includeUncommitted: false,
    },
  };
  const OPTIONS = {
    parallelChunks: 3,
    metaReviewer: false,
    filteredFiles: FILENAMES,
    diffRange: 'origin/master...origin/feature',
    diffOptions: { includeUncommitted: false },
  };

  interface CallTrace {
    calls: number;
    active: number;
    maxActive: number;
  }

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

  function silentLogger(warnings?: string[]): Logger {
    const logger = new Logger(false);
    logger.info = () => {};
    logger.warn = (message: string) => { warnings?.push(message); };
    return logger;
  }

  function chunkEngine(
    metricsByCall: Array<Record<string, number>>,
    trace: CallTrace,
  ): ExecutionEngine {
    return {
      engineName: 'cursor-sdk',
      validateModel: async (model) => model,
      run: async () => {
        const index = trace.calls++;
        trace.active++;
        trace.maxActive = Math.max(trace.maxActive, trace.active);
        try {
          await new Promise((resolve) => setTimeout(resolve, 20));
          const file = `/src/Chunk${index + 1}.ts`;
          return {
            sessionId: `ses_${index + 1}`,
            runId: `run_${index + 1}`,
            status: 'stop',
            fullText: JSON.stringify({
              reviews: [{
                fileName: file,
                lineNumber: 1,
                severity: 'warning',
                comment: `issue from chunk ${index + 1}`,
                score: 7,
                developerAction: 'fix-code',
                analysis: '1. Evidence: x. 2. Scenario: y. 3. Protection: z. 4. Discards: w.',
                impactPaths: [file],
              }],
            }),
            metrics: metricsByCall[Math.min(index, metricsByCall.length - 1)] ?? {},
          };
        } finally {
          trace.active--;
        }
      },
    };
  }

  function metrics(
    input: number,
    output: number,
    cacheRead: number,
    cacheWrite: number,
    turnCount: number,
  ): Record<string, number> {
    return {
      [ENGINE_METRIC_KEYS.inputTokens]: input,
      [ENGINE_METRIC_KEYS.outputTokens]: output,
      [ENGINE_METRIC_KEYS.cacheReadTokens]: cacheRead,
      [ENGINE_METRIC_KEYS.cacheWriteTokens]: cacheWrite,
      [ENGINE_METRIC_KEYS.totalTokens]: input + output,
      [ENGINE_METRIC_KEYS.turnCount]: turnCount,
    };
  }

  function assertMetricsSubset(actual: Record<string, number>, expected: Record<string, number>): void {
    for (const [key, value] of Object.entries(expected)) {
      assert.equal(actual[key], value, `normalised metric ${key}`);
    }
  }

  function newTrace(): CallTrace {
    return { calls: 0, active: 0, maxActive: 0 };
  }

  it('sums every normalised metric across all chunks and stays concurrent when budget is 0', async () => {
    const perChunk = [
      metrics(100, 20, 5, 3, 2),
      metrics(200, 40, 10, 6, 3),
      metrics(300, 60, 15, 9, 4),
    ];
    await withReviewEnvAsync({ CURSOR_API_KEY: 'cursor_test' }, async () => {
      const config = loadConfig(BASE_ARGS);
      assert.equal(config.maxTokensPerRun, 0);
      const trace = newTrace();
      const result = await runParallelReview(
        config,
        PROMPT_CONTEXT,
        chunkEngine(perChunk, trace),
        silentLogger(),
        OPTIONS,
      );

      assert.equal(trace.calls, 3);
      assert.equal(trace.maxActive, 3, 'budget 0 must keep concurrent Promise.all execution');
      assert.equal(result.status, 'completed');
      assertMetricsSubset(result.metrics, {
        [ENGINE_METRIC_KEYS.inputTokens]: 600,
        [ENGINE_METRIC_KEYS.outputTokens]: 120,
        [ENGINE_METRIC_KEYS.cacheReadTokens]: 30,
        [ENGINE_METRIC_KEYS.cacheWriteTokens]: 18,
        [ENGINE_METRIC_KEYS.totalTokens]: 720,
        [ENGINE_METRIC_KEYS.turnCount]: 9,
      });
      for (let i = 1; i <= 3; i++) {
        assert.match(result.fullText, new RegExp(`issue from chunk ${i}`));
      }
    });
  });

  it('executes chunks sequentially and stops when the first chunk exceeds the token budget', async () => {
    const perChunk = [metrics(150, 100, 5, 2, 2), metrics(900, 900, 0, 0, 1)];
    await withReviewEnvAsync(
      { CURSOR_API_KEY: 'cursor_test', AGENTIC_CODE_REVIEWERS_MAX_TOKENS_PER_RUN: '200' },
      async () => {
        const config = loadConfig(BASE_ARGS);
        assert.equal(config.maxTokensPerRun, 200);
        const trace = newTrace();
        const result = await runParallelReview(
          config,
          PROMPT_CONTEXT,
          chunkEngine(perChunk, trace),
          silentLogger(),
          OPTIONS,
        );

        assert.equal(trace.calls, 1);
        assert.equal(trace.maxActive, 1);
        assert.equal(result.status, 'partial');
        assertMetricsSubset(result.metrics, perChunk[0]!);
        assert.match(result.fullText, /issue from chunk 1/);
        assert.doesNotMatch(result.fullText, /issue from chunk 2/);
      },
    );
  });

  it('stops between chunks using cumulative tokens and preserves completed chunk findings', async () => {
    const perChunk = [
      metrics(70, 30, 1, 1, 1),
      metrics(120, 80, 2, 2, 2),
      metrics(900, 900, 0, 0, 1),
    ];
    await withReviewEnvAsync(
      { CURSOR_API_KEY: 'cursor_test', AGENTIC_CODE_REVIEWERS_MAX_TOKENS_PER_RUN: '250' },
      async () => {
        const config = loadConfig(BASE_ARGS);
        const trace = newTrace();
        const result = await runParallelReview(
          config,
          PROMPT_CONTEXT,
          chunkEngine(perChunk, trace),
          silentLogger(),
          OPTIONS,
        );

        assert.equal(trace.calls, 2);
        assert.equal(trace.maxActive, 1);
        assert.equal(result.status, 'partial');
        assertMetricsSubset(result.metrics, {
          [ENGINE_METRIC_KEYS.inputTokens]: 190,
          [ENGINE_METRIC_KEYS.outputTokens]: 110,
          [ENGINE_METRIC_KEYS.cacheReadTokens]: 3,
          [ENGINE_METRIC_KEYS.cacheWriteTokens]: 3,
          [ENGINE_METRIC_KEYS.totalTokens]: 300,
          [ENGINE_METRIC_KEYS.turnCount]: 3,
        });
        assert.match(result.fullText, /issue from chunk 1/);
        assert.match(result.fullText, /issue from chunk 2/);
        assert.doesNotMatch(result.fullText, /issue from chunk 3/);
      },
    );
  });

  it('runs all chunks sequentially when a positive budget is never exceeded', async () => {
    const perChunk = [metrics(60, 40, 0, 0, 1), metrics(60, 40, 0, 0, 1), metrics(60, 40, 0, 0, 1)];
    await withReviewEnvAsync(
      { CURSOR_API_KEY: 'cursor_test', AGENTIC_CODE_REVIEWERS_MAX_TOKENS_PER_RUN: '10000' },
      async () => {
        const config = loadConfig(BASE_ARGS);
        const trace = newTrace();
        const result = await runParallelReview(
          config,
          PROMPT_CONTEXT,
          chunkEngine(perChunk, trace),
          silentLogger(),
          OPTIONS,
        );

        assert.equal(trace.calls, 3);
        assert.equal(trace.maxActive, 1, 'positive budget must serialize chunk launches');
        assert.equal(result.status, 'completed');
        assertMetricsSubset(result.metrics, {
          [ENGINE_METRIC_KEYS.inputTokens]: 180,
          [ENGINE_METRIC_KEYS.outputTokens]: 120,
          [ENGINE_METRIC_KEYS.totalTokens]: 300,
          [ENGINE_METRIC_KEYS.turnCount]: 3,
        });
      },
    );
  });

  it('warns preflight and completes a single session without mid-engine token abort', async () => {
    const sessionMetrics = metrics(500_000, 10_000, 0, 0, 8);
    await withReviewEnvAsync(
      { CURSOR_API_KEY: 'cursor_test', AGENTIC_CODE_REVIEWERS_MAX_TOKENS_PER_RUN: '100' },
      async () => {
        const config = loadConfig(BASE_ARGS);
        const warnings: string[] = [];
        const trace = newTrace();
        const largeContext: PromptContext = {
          ...PROMPT_CONTEXT,
          rulesContext: 'x'.repeat(120_000),
        };
        const result = await runParallelReview(
          config,
          largeContext,
          chunkEngine([sessionMetrics], trace),
          silentLogger(warnings),
          { ...OPTIONS, parallelChunks: 1 },
        );

        assert.equal(trace.calls, 1, 'single-session runs cannot abort mid-engine on tokens');
        assertMetricsSubset(result.metrics, sessionMetrics);
        assert.equal(
          warnings.some((warning) => /token|budget|orçamento/i.test(warning)),
          true,
          'single-session runs must emit a preflight token-budget warning',
        );
      },
    );
  });

  it('shared preflight helper warns for the default single-session branch and respects budget 0 / undersized prompts', () => {
    const largeContext: PromptContext = { ...PROMPT_CONTEXT, rulesContext: 'x'.repeat(120_000) };
    const warnings: string[] = [];

    assert.equal(warnIfSingleSessionPromptExceedsTokenBudget(100, largeContext, silentLogger(warnings)), true);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /token budget/i);

    assert.equal(warnIfSingleSessionPromptExceedsTokenBudget(0, largeContext, silentLogger(warnings)), false);
    assert.equal(warnIfSingleSessionPromptExceedsTokenBudget(100, PROMPT_CONTEXT, silentLogger(warnings)), false);
    assert.equal(warnings.length, 1, 'disabled budget and undersized prompts must not warn');

    // Wiring guard (CR-001): src/index.ts must invoke the helper on the
    // parallelChunks <= 1 branch before the single-session agent call, which
    // is the default path that never reaches runParallelReview.
    const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
    const indexSource = fs.readFileSync(path.join(repoRoot, 'src/index.ts'), 'utf8');
    const helperCall = indexSource.indexOf('warnIfSingleSessionPromptExceedsTokenBudget(');
    const singleSessionCall = indexSource.indexOf('await runCodeReviewAgent(config, promptContext');
    assert.ok(helperCall > 0, 'index.ts must call the shared preflight helper');
    assert.ok(singleSessionCall > helperCall, 'index.ts must warn before the single-session agent call');
    assert.match(indexSource, /config\.parallelChunks <= 1/);
  });

  it('sums total tokens from input+output when chunks omit total_tokens, and handles mixed shapes', async () => {
    const omitTotal = (input: number, output: number): Record<string, number> => ({
      [ENGINE_METRIC_KEYS.inputTokens]: input,
      [ENGINE_METRIC_KEYS.outputTokens]: output,
      [ENGINE_METRIC_KEYS.turnCount]: 1,
    });
    await withReviewEnvAsync({ CURSOR_API_KEY: 'cursor_test' }, async () => {
      const config = loadConfig(BASE_ARGS);
      const trace = newTrace();
      const result = await runParallelReview(
        config,
        PROMPT_CONTEXT,
        chunkEngine([omitTotal(100, 20), omitTotal(200, 40), omitTotal(300, 60)], trace),
        silentLogger(),
        OPTIONS,
      );
      assertMetricsSubset(result.metrics, {
        [ENGINE_METRIC_KEYS.inputTokens]: 600,
        [ENGINE_METRIC_KEYS.outputTokens]: 120,
        [ENGINE_METRIC_KEYS.totalTokens]: 720,
      });
    });

    // Mixed shapes: authoritative total on chunk 1, omitted on chunk 2, explicit 0 on chunk 3.
    await withReviewEnvAsync({ CURSOR_API_KEY: 'cursor_test' }, async () => {
      const config = loadConfig(BASE_ARGS);
      const trace = newTrace();
      const mixed = [
        metrics(100, 20, 0, 0, 1),
        omitTotal(50, 10),
        { ...omitTotal(30, 10), [ENGINE_METRIC_KEYS.totalTokens]: 0 },
      ];
      const result = await runParallelReview(
        config,
        PROMPT_CONTEXT,
        chunkEngine(mixed, trace),
        silentLogger(),
        OPTIONS,
      );
      assertMetricsSubset(result.metrics, {
        [ENGINE_METRIC_KEYS.inputTokens]: 180,
        [ENGINE_METRIC_KEYS.outputTokens]: 40,
        [ENGINE_METRIC_KEYS.totalTokens]: 220,
      });
    });
  });
});
