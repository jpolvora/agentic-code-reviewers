import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { evaluateGate } from '../src/ado/gate.js';
import type {
  CodeReviewItem,
  GateEvaluation,
  PendingPrThread,
  ReviewFunnel,
  ReviewSeverity,
} from '../src/ado/types.js';
import { loadConfig } from '../src/config.js';
import { ENGINE_METRIC_KEYS } from '../src/engine/types.js';

// Contract exercised here (spec 00009 Step 1):
//   buildReviewReport(params): pure schema-v1 builder.
//     params: generatedAt, dryRun, provider, engine, model, variant, botTag,
//       pullRequestId, reviewLevel, policyHash, policyRef, gate (GateEvaluation),
//       funnel?, round { current, max, escalated, suppressedCount },
//       suppressedMinorCount, metrics, elapsedMs.
//   writeReviewReport(filePath, report): creates parent dirs and writes atomically.

type FindingMeta = {
  origin?: 'introduced' | 'pre-existing';
  kind?: 'important' | 'minor';
};
type MetaReview = CodeReviewItem & FindingMeta;
type MetaThread = PendingPrThread & FindingMeta & { severity?: ReviewSeverity };

type ReportParams = {
  generatedAt: string;
  dryRun: boolean;
  provider: string;
  engine: string;
  model: string;
  variant?: string | null;
  botTag: string;
  pullRequestId: number;
  reviewLevel?: string;
  policyHash?: string | null;
  policyRef?: string;
  gate: GateEvaluation;
  funnel?: ReviewFunnel | null;
  round: { current: number; max: number; escalated: boolean; suppressedCount: number };
  suppressedMinorCount: number;
  metrics: Record<string, number>;
  elapsedMs: number;
  newReviews?: MetaReview[];
  pendingThreads?: MetaThread[];
  resolvedCount?: number;
};

const TOP_LEVEL_KEYS = [
  'schemaVersion',
  'generatedAt',
  'dryRun',
  'provider',
  'engine',
  'model',
  'variant',
  'botTag',
  'pullRequestId',
  'reviewLevel',
  'policyHash',
  'policyRef',
  'funnel',
  'newFindings',
  'openBotThreads',
  'counts',
  'round',
  'metrics',
  'verdict',
];
const FINDING_KEYS = ['file', 'line', 'severity', 'score', 'origin', 'kind', 'action'];
const THREAD_KEYS = ['threadId', 'file', 'line', 'severity', 'origin', 'kind', 'status'];
const COUNT_KEYS = [
  'newTotal',
  'newByOrigin',
  'newByKind',
  'newBySeverity',
  'openBotTotal',
  'openByOrigin',
  'openByKind',
  'openIntroducedImportant',
  'resolvedCount',
  'suppressedMinorCount',
];
const ROUND_KEYS = ['current', 'max', 'escalated', 'suppressedCount'];

const CANARIES = [
  'SECRET_COMMENT_CANARY_ghp_1234567890abcdef',
  'SECRET_ANALYSIS_CANARY_AKIAEXAMPLEKEY',
  'SECRET_FIX_CANARY_snippet',
  'SECRET_IMPACT_PATH_CANARY',
  'SECRET_THREAD_SUMMARY_CANARY',
  'SECRET_THREAD_DESCRIPTION_CANARY',
];
const FORBIDDEN_KEYS = new Set([
  'comment',
  'analysis',
  'suggestedFix',
  'summary',
  'description',
  'impactPaths',
  'note',
  'reason',
  'relatedOccurrences',
]);

function review(overrides: Partial<MetaReview> = {}): MetaReview {
  return {
    fileName: '/src/Api.cs',
    lineNumber: 20,
    severity: 'critical',
    comment: CANARIES[0],
    score: 9,
    developerAction: 'fix-code',
    analysis: CANARIES[1],
    impactPaths: [CANARIES[3]],
    suggestedFix: CANARIES[2],
    ...overrides,
  };
}

function thread(overrides: Partial<MetaThread> = {}): MetaThread {
  return {
    threadId: '100',
    status: 'active',
    filePath: '/src/Old.cs',
    lineNumber: 12,
    author: 'bot',
    isBot: true,
    botTag: 'agentic-code-reviewers v0.8.1 (opencode-v2)',
    summary: CANARIES[4],
    description: CANARIES[5],
    severity: 'warning',
    origin: 'introduced',
    kind: 'important',
    ...overrides,
  };
}

function makeFunnel(overrides: Partial<ReviewFunnel> = {}): ReviewFunnel {
  return {
    found: 8,
    policyRejected: 2,
    safeOutputsRejected: 1,
    publishable: 5,
    deduped: 1,
    escalationSuppressed: 0,
    netNew: 4,
    verified: 3,
    unverified: 1,
    dropped: 1,
    dropReasons: { E_DIFF_LINE: 1 },
    posted: 3,
    ...overrides,
  };
}

function makeParams(overrides: Partial<ReportParams> = {}): ReportParams {
  const newReviews = overrides.newReviews ?? [];
  const pendingThreads = overrides.pendingThreads ?? [];
  const resolvedCount = overrides.resolvedCount ?? 0;
  return {
    generatedAt: '2027-01-01T10:40:00.000Z',
    dryRun: false,
    provider: 'github',
    engine: 'opencode-v2',
    model: 'opencode-go/subq-savant-1.5',
    variant: 'max',
    botTag: 'agentic-code-reviewers v0.8.1 (opencode-v2)',
    pullRequestId: 46,
    reviewLevel: 'standard',
    policyHash: 'abcdef0123456789',
    policyRef: 'base',
    gate: evaluateGate({ newReviews, resolvedCount, pendingThreads }),
    funnel: makeFunnel(),
    round: { current: 1, max: 10, escalated: false, suppressedCount: 0 },
    suppressedMinorCount: 0,
    metrics: {
      [ENGINE_METRIC_KEYS.inputTokens]: 1200,
      [ENGINE_METRIC_KEYS.outputTokens]: 300,
      [ENGINE_METRIC_KEYS.totalTokens]: 1500,
      [ENGINE_METRIC_KEYS.cacheReadTokens]: 100,
      [ENGINE_METRIC_KEYS.cacheWriteTokens]: 50,
      [ENGINE_METRIC_KEYS.turnCount]: 2,
    },
    elapsedMs: 9876,
    ...overrides,
  };
}

function mixedInputs(): {
  newReviews: MetaReview[];
  pendingThreads: MetaThread[];
} {
  // Scrambled order to pin deterministic sorting.
  return {
    newReviews: [
      review({ fileName: '/src/Legacy.cs', lineNumber: 5, severity: 'warning', score: 7, origin: 'pre-existing', kind: 'important' }),
      review({ fileName: '/src/Api.cs', lineNumber: 20, severity: 'critical', score: 9, origin: 'introduced', kind: 'important' }),
      review({ fileName: '/src/Format.cs', lineNumber: 3, severity: 'suggestion', score: 6, origin: 'introduced', kind: 'minor' }),
    ],
    pendingThreads: [
      thread({ threadId: '300', filePath: '/src/Old.cs', lineNumber: 4, status: 'pending', origin: 'pre-existing', kind: 'minor', severity: 'suggestion' }),
      thread({ threadId: '400', filePath: '/src/Api.cs', lineNumber: 7, status: 'active', origin: undefined, kind: undefined, severity: undefined }),
      thread({ threadId: '200', filePath: '/src/Old.cs', lineNumber: 12, status: 'active', origin: 'introduced', kind: 'important', severity: 'critical' }),
      thread({ threadId: '100', filePath: '/src/Old.cs', lineNumber: 12, status: 'active', origin: 'introduced', kind: 'important', severity: 'warning' }),
    ],
  };
}

async function loadReportModule() {
  return await import('../src/ado/review-report.js');
}

async function build(overrides: Partial<ReportParams> = {}) {
  const mod = await loadReportModule();
  return mod.buildReviewReport(makeParams(overrides));
}

async function writeReport(filePath: string, report: unknown) {
  const mod = await loadReportModule();
  await mod.writeReviewReport(filePath, report);
}

function collectKeys(value: unknown, found: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, found);
  } else if (value && typeof value === 'object') {
    for (const [key, nested] of Object.entries(value)) {
      found.push(key);
      collectKeys(nested, found);
    }
  }
  return found;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acr-review-report-'));
  tempDirs.push(dir);
  return dir;
}

const savedEnv = new Map<string, string | undefined>();
function setEnv(key: string, value: string | undefined): void {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
});

describe('review report — schema v1 (AC1)', () => {
  it('emits schemaVersion 1 with exact diff-stable key order', async () => {
    const { newReviews, pendingThreads } = mixedInputs();
    const report = await build({ newReviews, pendingThreads, resolvedCount: 2 });

    assert.equal(report.schemaVersion, 1);
    assert.deepEqual(Object.keys(report), TOP_LEVEL_KEYS);
    assert.equal(report.newFindings.length, 3);
    assert.equal(report.openBotThreads.length, 4);
    for (const finding of report.newFindings) {
      assert.deepEqual(Object.keys(finding), FINDING_KEYS);
    }
    for (const entry of report.openBotThreads) {
      assert.deepEqual(Object.keys(entry), THREAD_KEYS);
    }
    assert.deepEqual(Object.keys(report.counts), COUNT_KEYS);
    assert.deepEqual(Object.keys(report.round), ROUND_KEYS);
  });

  it('creates nested parent directories and writes parseable schema v1 JSON', async () => {
    const target = path.join(makeTempDir(), 'nested', 'ci', 'review-report.json');
    const report = await build();

    await writeReport(target, report);

    assert.equal(fs.existsSync(target), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), report);
    assert.equal(JSON.parse(fs.readFileSync(target, 'utf8')).schemaVersion, 1);
    assert.deepEqual(fs.readdirSync(path.dirname(target)), ['review-report.json']);
  });

  it('overwrites the same path atomically across repeated rounds without stale entries', async () => {
    const target = path.join(makeTempDir(), 'artifacts', 'review-report.json');
    const round2 = await build({
      pendingThreads: [thread({ threadId: '101', filePath: '/src/Old.cs', lineNumber: 12 })],
      round: { current: 2, max: 10, escalated: false, suppressedCount: 0 },
    });
    await writeReport(target, round2);

    const round3 = await build({
      pendingThreads: [],
      round: { current: 3, max: 10, escalated: false, suppressedCount: 0 },
    });
    await writeReport(target, round3);

    const written = JSON.parse(fs.readFileSync(target, 'utf8'));
    assert.equal(written.verdict, 'clean');
    assert.deepEqual(written.newFindings, []);
    assert.deepEqual(written.openBotThreads, []);
    assert.equal(written.counts.openBotTotal, 0);
    assert.equal(written.counts.openIntroducedImportant, 0);
    assert.deepEqual(fs.readdirSync(path.dirname(target)), ['review-report.json']);
  });

  it('resolves reportPath from --report-path and AGENTIC_CODE_REVIEWERS_REPORT_PATH', () => {
    const baseArgs = ['--dry-run', '--engine', 'opencode-v2', '--source-branch', 'refs/heads/feature'];

    setEnv('AGENTIC_CODE_REVIEWERS_REPORT_PATH', undefined);
    assert.equal(loadConfig(baseArgs).reportPath, '');

    setEnv('AGENTIC_CODE_REVIEWERS_REPORT_PATH', '  /ci/out/from-env.json  ');
    assert.equal(loadConfig(baseArgs).reportPath, '/ci/out/from-env.json');

    setEnv('AGENTIC_CODE_REVIEWERS_REPORT_PATH', undefined);
    assert.equal(
      loadConfig([...baseArgs, '--report-path', '/ci/out/from-cli.json']).reportPath,
      '/ci/out/from-cli.json',
    );
  });
});

describe('review report — metadata only, counts and multi-round separation (AC2, INV1)', () => {
  it('separates newFindings from openBotThreads with deterministic sorting and legacy defaults', async () => {
    const { newReviews, pendingThreads } = mixedInputs();
    const report = await build({ newReviews, pendingThreads, resolvedCount: 2, suppressedMinorCount: 1 });

    assert.deepEqual(
      report.newFindings.map((f) => [f.file, f.line]),
      [['/src/Api.cs', 20], ['/src/Format.cs', 3], ['/src/Legacy.cs', 5]],
    );
    assert.deepEqual(report.newFindings[0], {
      file: '/src/Api.cs',
      line: 20,
      severity: 'critical',
      score: 9,
      origin: 'introduced',
      kind: 'important',
      action: 'fix-code',
    });
    assert.deepEqual(
      report.openBotThreads.map((t) => [t.file, t.line, t.threadId]),
      [
        ['/src/Api.cs', 7, '400'],
        ['/src/Old.cs', 4, '300'],
        ['/src/Old.cs', 12, '100'],
        ['/src/Old.cs', 12, '200'],
      ],
    );
    // Legacy markerless thread predating origin/kind tags never passes a consumer gate silently.
    const legacy = report.openBotThreads.find((t) => t.threadId === '400');
    assert.ok(legacy);
    assert.equal(legacy.origin, 'introduced');
    assert.equal(legacy.kind, 'important');
    assert.equal(legacy.status, 'active');
    assert.ok(['critical', 'warning', 'suggestion'].includes(legacy.severity));
  });

  it('aggregates counts by origin, kind and severity with zero comment, analysis or fix prose', async () => {
    const { newReviews, pendingThreads } = mixedInputs();
    const params = makeParams({ newReviews, pendingThreads, resolvedCount: 2, suppressedMinorCount: 1 });
    const report = await build(params);

    assert.deepEqual(report.counts, {
      newTotal: 3,
      newByOrigin: { introduced: 2, 'pre-existing': 1 },
      newByKind: { important: 2, minor: 1 },
      newBySeverity: { critical: 1, warning: 1, suggestion: 1 },
      openBotTotal: 4,
      openByOrigin: { introduced: 3, 'pre-existing': 1 },
      openByKind: { important: 3, minor: 1 },
      openIntroducedImportant: 3,
      resolvedCount: 2,
      suppressedMinorCount: 1,
    });
    assert.equal(report.verdict, 'issues');

    const serialized = JSON.stringify(report);
    for (const canary of CANARIES) {
      assert.equal(serialized.includes(canary), false, `leaked canary: ${canary}`);
    }
    assert.equal(serialized.includes(params.gate.reason), false);
    const keys = collectKeys(report);
    for (const key of keys) {
      assert.equal(FORBIDDEN_KEYS.has(key), false, `forbidden free-text key: ${key}`);
    }
  });

  it('keeps a Round 2 open introduced/important thread visible to the consumer jq gate', async () => {
    // Consumer: jpolvora/spec-driven-workflow/.github/workflows/agentic-code-review.yml
    // replaces its raw GraphQL unresolved-thread count with `.counts.openIntroducedImportant == 0`.
    const report = await build({
      newReviews: [],
      pendingThreads: [
        thread({
          threadId: '77',
          filePath: '/src/Bug.cs',
          lineNumber: 42,
          botTag: 'Agentic Code Reviewer cursor-sdk',
          origin: 'introduced',
          kind: 'important',
          severity: 'critical',
        }),
      ],
      round: { current: 2, max: 10, escalated: false, suppressedCount: 0 },
      botTag: 'agentic-code-reviewers v0.8.1 (opencode-v2)',
    });

    assert.deepEqual(report.newFindings, []);
    assert.equal(report.counts.newTotal, 0);
    assert.equal(report.openBotThreads.length, 1);
    assert.equal(report.openBotThreads[0].threadId, '77');
    assert.equal(report.counts.openIntroducedImportant, 1);
    assert.equal(report.verdict, 'issues');
    // Consumer jq gate `.counts.openIntroducedImportant == 0` must block this PR.
    assert.equal(report.counts.openIntroducedImportant === 0, false);
  });
});

describe('review report — run state, metadata and metrics (AC3)', () => {
  it('records round state, escalation, review metadata, funnel, token metrics and wall time', async () => {
    const funnel = makeFunnel();
    const report = await build({
      dryRun: true,
      provider: 'azuredevops',
      engine: 'cursor-sdk',
      model: 'composer-2.5',
      variant: 'high',
      reviewLevel: 'deep',
      policyHash: '0123456789abcdef',
      policyRef: 'base',
      pullRequestId: 123,
      funnel,
      round: { current: 11, max: 10, escalated: true, suppressedCount: 3 },
      suppressedMinorCount: 2,
      elapsedMs: 65_400,
    });

    assert.equal(report.generatedAt, '2027-01-01T10:40:00.000Z');
    assert.equal(report.dryRun, true);
    assert.equal(report.provider, 'azuredevops');
    assert.equal(report.engine, 'cursor-sdk');
    assert.equal(report.model, 'composer-2.5');
    assert.equal(report.variant, 'high');
    assert.equal(report.botTag, 'agentic-code-reviewers v0.8.1 (opencode-v2)');
    assert.equal(report.pullRequestId, 123);
    assert.equal(report.reviewLevel, 'deep');
    assert.equal(report.policyHash, '0123456789abcdef');
    assert.equal(report.policyRef, 'base');
    assert.deepEqual(report.funnel, funnel);
    assert.deepEqual(report.round, { current: 11, max: 10, escalated: true, suppressedCount: 3 });
    assert.deepEqual(report.metrics, {
      [ENGINE_METRIC_KEYS.inputTokens]: 1200,
      [ENGINE_METRIC_KEYS.outputTokens]: 300,
      [ENGINE_METRIC_KEYS.totalTokens]: 1500,
      [ENGINE_METRIC_KEYS.cacheReadTokens]: 100,
      [ENGINE_METRIC_KEYS.cacheWriteTokens]: 50,
      [ENGINE_METRIC_KEYS.turnCount]: 2,
      elapsedMs: 65_400,
    });
    assert.equal(report.counts.suppressedMinorCount, 2);
  });

  it('tolerates absent funnel and empty metrics with exact clean verdict fallback', async () => {
    const report = await build({ funnel: null, metrics: {}, elapsedMs: 0 });

    assert.equal(report.funnel ?? null, null);
    assert.deepEqual(report.metrics, { elapsedMs: 0 });
    assert.deepEqual(report.newFindings, []);
    assert.deepEqual(report.openBotThreads, []);
    assert.equal(report.counts.newTotal, 0);
    assert.equal(report.counts.openBotTotal, 0);
    assert.equal(report.counts.openIntroducedImportant, 0);
    assert.equal(report.verdict, 'clean');
  });

  it('is pure across a multi-round sequence and never mutates read-only inputs', async () => {
    const inputs = mixedInputs();
    const first = makeParams({ ...inputs, resolvedCount: 1 });
    const second = makeParams({
      newReviews: [],
      pendingThreads: [first.pendingThreads[1]],
      round: { current: 2, max: 10, escalated: false, suppressedCount: 0 },
    });
    const third = makeParams({
      newReviews: [],
      pendingThreads: [],
      round: { current: 3, max: 10, escalated: false, suppressedCount: 0 },
    });
    deepFreeze(first);
    deepFreeze(second);
    deepFreeze(third);

    const mod = await loadReportModule();
    const r1 = mod.buildReviewReport(first);
    const r2 = mod.buildReviewReport(second);
    const r3 = mod.buildReviewReport(third);

    assert.equal(r1.verdict, 'issues');
    assert.equal(r2.verdict, 'issues');
    assert.equal(r2.counts.newTotal, 0);
    assert.equal(r2.counts.openIntroducedImportant, 1);
    assert.equal(r3.verdict, 'clean');
    assert.equal(r3.counts.openBotTotal, 0);
    assert.equal(r1.counts.newTotal, 3);
  });
});
