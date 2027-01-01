import assert from 'node:assert/strict';
import { execSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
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
import { parseAgentReviewOutput } from '../src/parser/review-response.js';
import {
  filterGatePendingThreads,
  getPullRequestReviewContext as getAdoReviewContext,
} from '../src/ado/review-context.js';
import { setPullRequestComments } from '../src/ado/post-comments.js';
import { runAutoFixFlow } from '../src/orchestrator/autofix-runner.js';
import { GithubProvider } from '../src/provider/github.js';
import {
  formatFindingMetaMarker,
  OUT_OF_DIFF_FALLBACK_MARKER,
  parseFindingMetaMarker,
} from '../src/git/markers.js';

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

  it('CR-001 regression: resolves a relative reportPath against repoRoot, never process.cwd()', () => {
    const repoRoot = makeTempDir();
    const baseArgs = [
      '--dry-run', '--engine', 'opencode-v2',
      '--source-branch', 'refs/heads/feature',
      '--repo-root', repoRoot,
    ];

    setEnv('AGENTIC_CODE_REVIEWERS_REPORT_PATH', undefined);
    assert.equal(
      loadConfig([...baseArgs, '--report-path', 'reports/review-report.json']).reportPath,
      path.join(repoRoot, 'reports/review-report.json'),
    );
    assert.equal(
      loadConfig([...baseArgs, '--report-path', 'review-report.json']).reportPath,
      path.join(repoRoot, 'review-report.json'),
    );

    // Env-sourced relative paths follow the same repo-root resolution.
    setEnv('AGENTIC_CODE_REVIEWERS_REPORT_PATH', 'ci/from-env.json');
    assert.equal(
      loadConfig(baseArgs).reportPath,
      path.join(repoRoot, 'ci/from-env.json'),
    );

    // Absolute paths are preserved verbatim.
    setEnv('AGENTIC_CODE_REVIEWERS_REPORT_PATH', undefined);
    assert.equal(
      loadConfig([...baseArgs, '--report-path', '/ci/out/abs.json']).reportPath,
      '/ci/out/abs.json',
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

  it('derives kind from severity when kind is absent (suggestion -> minor, warning -> important) (CR-001)', async () => {
    const report = await build({
      newReviews: [
        review({ fileName: '/src/A.cs', lineNumber: 1, severity: 'suggestion', kind: undefined, origin: 'pre-existing' }),
        review({ fileName: '/src/B.cs', lineNumber: 2, severity: 'warning', kind: undefined }),
        review({ fileName: '/src/C.cs', lineNumber: 3, severity: 'suggestion', kind: 'important' }),
      ],
      pendingThreads: [
        thread({ threadId: '900', severity: 'suggestion', kind: undefined, origin: 'pre-existing' }),
      ],
    });

    assert.deepEqual(report.newFindings.map((f) => [f.kind, f.origin]), [
      ['minor', 'pre-existing'],
      ['important', 'introduced'],
      ['important', 'introduced'],
    ]);
    assert.equal(report.openBotThreads[0].kind, 'minor');
    assert.equal(report.openBotThreads[0].origin, 'pre-existing');
    assert.equal(report.counts.openIntroducedImportant, 0);
    assert.deepEqual(report.counts.newByKind, { important: 2, minor: 1 });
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

describe('review report — production metadata plumbing (CR-001)', () => {
  const BOT_TAG = 'agentic-code-reviewers v0.8.1 (opencode-v2)';
  const MARKED_BODY =
    `${BOT_TAG}\n\n<!-- acr-meta: origin=pre-existing kind=minor severity=suggestion -->\n\nOld minor issue`;

  function agentOutput(reviews: unknown[]): string {
    return `\`\`\`json\n${JSON.stringify({ reviews, resolvedThreads: [], reviewSummary: '' })}\n\`\`\``;
  }

  it('parser preserves agent origin/kind (including unknown values for downstream validation) and defaults omitted values by severity', () => {
    const [explicit] = parseAgentReviewOutput(
      agentOutput([
        { fileName: 'a.ts', lineNumber: 1, severity: 'suggestion', comment: 'x', score: 6, origin: 'pre-existing', kind: 'minor' },
      ]),
    ).reviews;
    assert.equal(explicit.origin, 'pre-existing');
    assert.equal(explicit.kind, 'minor');

    const defaults = parseAgentReviewOutput(
      agentOutput([
        { fileName: 'a.ts', lineNumber: 1, severity: 'suggestion', comment: 'x', score: 6 },
        { fileName: 'b.ts', lineNumber: 2, severity: 'warning', comment: 'y', score: 7 },
        { fileName: 'c.ts', lineNumber: 3, severity: 'critical', comment: 'z', score: 9, origin: 'bogus', kind: 'nit' },
      ]),
    ).reviews;
    assert.deepEqual(defaults.map((r) => [r.origin, r.kind]), [
      ['introduced', 'minor'],
      ['introduced', 'important'],
      ['bogus', 'nit'],
    ]);
  });

  it('marker codec (src/git/markers.ts) round-trips and ignores unknown or missing fields', async () => {
    const marker = formatFindingMetaMarker({ origin: 'pre-existing', kind: 'minor', severity: 'suggestion' });
    assert.equal(marker, '<!-- acr-meta: origin=pre-existing kind=minor severity=suggestion -->');
    assert.deepEqual(parseFindingMetaMarker(`body ${marker} tail`), {
      origin: 'pre-existing',
      kind: 'minor',
      severity: 'suggestion',
    });
    assert.deepEqual(
      parseFindingMetaMarker('<!-- acr-meta: origin=bogus kind=minor -->'),
      { origin: undefined, kind: 'minor', severity: undefined },
    );
    assert.equal(parseFindingMetaMarker('no marker here'), undefined);
    // Suggestion without explicit kind formats as minor (same default as the report).
    assert.match(formatFindingMetaMarker({ severity: 'suggestion' }), /kind=minor/);
    // The report module re-exports the same codec functions (no duplicate implementation).
    const mod = await loadReportModule();
    assert.equal(mod.formatFindingMetaMarker, formatFindingMetaMarker);
    assert.equal(mod.parseFindingMetaMarker, parseFindingMetaMarker);
  });

  it('shared codec round-trips through both ADO and GitHub readers (CR-002)', async () => {
    const marker = formatFindingMetaMarker({ origin: 'pre-existing', kind: 'minor', severity: 'suggestion' });
    const body = `${BOT_TAG}\n⚠️ **WARNING:** pre-existing minor\n\n${marker}`;

    const adoClient = {
      get: async () => ({
        value: [
          {
            id: 55,
            status: 'active',
            threadContext: { filePath: '/src/Old.cs', rightFileStart: { line: 4 } },
            comments: [{ id: 1, parentCommentId: 0, commentType: 1, content: body, author: { displayName: 'bot' } }],
          },
        ],
      }),
    } as never;
    const adoContext = await getAdoReviewContext(adoClient, 46, BOT_TAG, () => {});

    const provider = new GithubProvider() as never as Record<string, unknown>;
    provider.config = { pullRequestId: 46, organization: 'o', repositoryName: 'r' };
    provider.client = {
      fetchPullRequestContextData: async () => ({
        headRefOid: 'abc123',
        reviewThreads: [
          {
            id: 'T1',
            path: 'src/Old.cs',
            line: 4,
            isResolved: false,
            comments: [{ body, databaseId: 11, author: { login: 'bot' } }],
          },
        ],
        prComments: [],
      }),
    };
    const ghContext = await (provider as unknown as GithubProvider).getPullRequestReviewContext(BOT_TAG, () => {});

    for (const pending of [adoContext.pendingThreads[0], ghContext.pendingThreads[0]]) {
      assert.equal(pending.origin, 'pre-existing');
      assert.equal(pending.kind, 'minor');
      assert.equal(pending.severity, 'suggestion');
    }
  });

  it('ADO thread reader parses acr-meta into PendingPrThread/ActiveThreadInfo feeding the report', async () => {
    const adoThread = {
      id: 55,
      status: 'active',
      threadContext: { filePath: '/src/Old.cs', rightFileStart: { line: 4 } },
      comments: [{ id: 1, parentCommentId: 0, commentType: 1, content: MARKED_BODY, author: { displayName: 'bot' } }],
    };
    const client = { get: async () => ({ value: [adoThread] }) } as never;
    const context = await getAdoReviewContext(client, 46, BOT_TAG, () => {});

    assert.equal(context.pendingThreads[0].origin, 'pre-existing');
    assert.equal(context.pendingThreads[0].kind, 'minor');
    assert.equal(context.pendingThreads[0].severity, 'suggestion');
    assert.equal(context.fileReviewThreads[0].origin, 'pre-existing');
    assert.equal(context.fileReviewThreads[0].kind, 'minor');

    const report = await build({ pendingThreads: context.pendingThreads });
    assert.equal(report.openBotThreads[0].origin, 'pre-existing');
    assert.equal(report.openBotThreads[0].kind, 'minor');
    assert.equal(report.openBotThreads[0].severity, 'suggestion');
    assert.equal(report.counts.openIntroducedImportant, 0);
  });

  it('GitHub thread reader parses acr-meta into PendingPrThread/ActiveThreadInfo feeding the report', async () => {
    const provider = new GithubProvider() as never as Record<string, unknown>;
    provider.config = { pullRequestId: 46, organization: 'o', repositoryName: 'r' };
    provider.client = {
      fetchPullRequestContextData: async () => ({
        headRefOid: 'abc123',
        reviewThreads: [
          {
            id: 'T1',
            path: 'src/Old.cs',
            line: 4,
            isResolved: false,
            comments: [{ body: MARKED_BODY, databaseId: 11, author: { login: 'bot' } }],
          },
        ],
        prComments: [],
      }),
    };
    const context = await (provider as unknown as GithubProvider).getPullRequestReviewContext(BOT_TAG, () => {});

    assert.equal(context.pendingThreads[0].origin, 'pre-existing');
    assert.equal(context.pendingThreads[0].kind, 'minor');
    assert.equal(context.pendingThreads[0].severity, 'suggestion');
    assert.equal(context.fileReviewThreads[0].origin, 'pre-existing');
    assert.equal(context.fileReviewThreads[0].kind, 'minor');

    const report = await build({ pendingThreads: context.pendingThreads });
    assert.equal(report.openBotThreads[0].origin, 'pre-existing');
    assert.equal(report.counts.openIntroducedImportant, 0);
  });
});

describe('review report — ADO marker emission round-trip (CR-001 round 2)', () => {
  const BOT_TAG = 'agentic-code-reviewers v0.8.1 (opencode-v2)';

  it('ADO posting appends acr-meta and the ADO reader recovers pre-existing/minor into the report', async () => {
    let capturedBody: { comments: Array<{ content: string }> } | undefined;
    const client = {
      getConnectionData: async () => ({ authenticatedUser: { providerDisplayName: 'test' } }),
      post: async (_url: string, body: { comments: Array<{ content: string }> }) => {
        capturedBody = body;
        return { id: 55, comments: [{ id: 1 }] };
      },
    } as never;
    const adoReview = {
      fileName: '/src/Old.cs',
      lineNumber: 4,
      severity: 'suggestion',
      score: 6,
      developerAction: 'fix-code',
      comment: 'Old minor issue',
      analysis:
        '1. Evidence: /src/Old.cs line 4. 2. Scenario: pre-existing minor persists. ' +
        '3. Protection: minor tier does not block. 4. Discards: introduced/important rejected.',
      impactPaths: ['/src/Old.cs'],
      origin: 'pre-existing',
      kind: 'minor',
    };

    await setPullRequestComments(
      client,
      46,
      BOT_TAG,
      JSON.stringify({ reviews: [adoReview] }),
      new Map(),
      () => {},
    );

    assert.ok(capturedBody);
    const postedContent = capturedBody.comments[0].content;
    assert.match(postedContent, /<!-- acr-meta: origin=pre-existing kind=minor severity=suggestion -->/);
    // CR-001: formatCommentForPosting is the single emitter — exactly one marker, no duplicate append.
    assert.equal((postedContent.match(/<!--\s*acr-meta:/g) ?? []).length, 1);

    const readerClient = {
      get: async () => ({
        value: [
          {
            id: 55,
            status: 'active',
            threadContext: { filePath: '/src/Old.cs', rightFileStart: { line: 4 } },
            comments: [
              { id: 1, parentCommentId: 0, commentType: 1, content: postedContent, author: { displayName: 'bot' } },
            ],
          },
        ],
      }),
    } as never;
    const context = await getAdoReviewContext(readerClient, 46, BOT_TAG, () => {});

    assert.equal(context.pendingThreads[0].origin, 'pre-existing');
    assert.equal(context.pendingThreads[0].kind, 'minor');
    assert.equal(context.pendingThreads[0].severity, 'suggestion');

    const report = await build({ pendingThreads: context.pendingThreads });
    assert.equal(report.openBotThreads[0].origin, 'pre-existing');
    assert.equal(report.openBotThreads[0].kind, 'minor');
    assert.equal(report.counts.openIntroducedImportant, 0);
  });
});

describe('review report — GitHub out-of-diff fallback threads (CR-001 round 3)', () => {
  const BOT_TAG = 'agentic-code-reviewers v0.8.1 (opencode-v2)';

  async function githubContextWithFallback(meta: string, reviewThreads: unknown[] = []): Promise<PendingPrThread[]> {
    const provider = new GithubProvider();
    await provider.initialize(
      { organization: 'test-org', repositoryName: 'test-repo', pullRequestId: 20, adoAccessToken: 'fake-token' } as never,
      { info: () => {}, error: () => {}, warn: () => {}, section: () => {} } as never,
    );
    const fallbackBody = [
      BOT_TAG,
      '',
      OUT_OF_DIFF_FALLBACK_MARKER,
      '',
      '> **Out-of-diff finding:** `src/old.cs:4` — posted instead of an inline thread.',
      '',
      'finding text',
      meta,
    ].join('\n');
    (provider as unknown as { client: { fetchPullRequestContextData: unknown } }).client.fetchPullRequestContextData =
      async () => ({
        headRefOid: 'abc123',
        reviewThreads,
        prComments: [{ databaseId: 999, body: fallbackBody, author: { login: 'bot' } }],
      });
    const context = await provider.getPullRequestReviewContext(BOT_TAG, () => {});
    return context.pendingThreads;
  }

  it('an introduced/important fallback finding keeps the report verdict at issues (CR-001)', async () => {
    const pendingThreads = await githubContextWithFallback(
      '<!-- acr-meta: origin=introduced kind=important severity=critical -->',
    );
    const gated = filterGatePendingThreads(pendingThreads);
    assert.equal(gated.length, 1);

    const report = await build({ pendingThreads: gated, resolvedCount: 0 });
    assert.equal(report.openBotThreads.length, 1);
    assert.equal(report.openBotThreads[0].threadId, 'comment-999');
    assert.equal(report.openBotThreads[0].file, '/src/old.cs');
    assert.equal(report.openBotThreads[0].line, 4);
    assert.equal(report.counts.openIntroducedImportant, 1);
    assert.equal(report.verdict, 'issues');
  });

  it('a pre-existing/minor fallback finding is open but does not count as introduced/important', async () => {
    const pendingThreads = await githubContextWithFallback(
      '<!-- acr-meta: origin=pre-existing kind=minor severity=suggestion -->',
    );
    const gated = filterGatePendingThreads(pendingThreads);

    const report = await build({ pendingThreads: gated, resolvedCount: 0 });
    assert.equal(report.openBotThreads.length, 1);
    assert.equal(report.openBotThreads[0].origin, 'pre-existing');
    assert.equal(report.openBotThreads[0].kind, 'minor');
    assert.equal(report.counts.openIntroducedImportant, 0);
    assert.equal(report.verdict, 'issues');
  });

  it('a human inline thread at the same location does not suppress the bot fallback in the report (CR-001 round 4)', async () => {
    const pendingThreads = await githubContextWithFallback(
      '<!-- acr-meta: origin=introduced kind=important severity=critical -->',
      [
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
    );
    assert.equal(pendingThreads.length, 2);
    assert.equal(pendingThreads[0].isBot, false);

    const gated = filterGatePendingThreads(pendingThreads);
    assert.equal(gated.length, 1);
    assert.equal(gated[0].threadId, 'comment-999');

    const report = await build({ pendingThreads: gated, resolvedCount: 0 });
    assert.equal(report.openBotThreads.length, 1);
    assert.equal(report.openBotThreads[0].threadId, 'comment-999');
    assert.equal(report.openBotThreads[0].file, '/src/old.cs');
    assert.equal(report.openBotThreads[0].line, 4);
    assert.equal(report.counts.openIntroducedImportant, 1);
    assert.equal(report.verdict, 'issues');
  });
});

describe('review report — auto-fix stale threads (CR-002 round 2)', () => {
  const BOT_TAG = 'agentic-code-reviewers v0.8.1 (opencode-v2)';
  const dummyLogger = {
    info: () => {},
    error: () => {},
    warn: () => {},
    debug: () => {},
    section: () => {},
  } as never;

  function setupAutoFixWorkspace(): string {
    const tmpDir = makeTempDir();
    const remoteDir = makeTempDir();
    fs.mkdirSync(path.join(tmpDir, 'skills'));
    fs.writeFileSync(path.join(tmpDir, 'skills', 'AUTO_FIX.md'), 'dummy prompt');
    fs.writeFileSync(path.join(tmpDir, 'file.txt'), 'linha 1\nlinha 2\nlinha 3');
    execSync('git init -q -b master', { cwd: tmpDir });
    execSync('git init -q --bare', { cwd: remoteDir });
    execSync(`git remote add origin "${remoteDir}"`, { cwd: tmpDir });
    execSync('git config user.name "test"', { cwd: tmpDir });
    execSync('git config user.email "test@example.com"', { cwd: tmpDir });
    execSync('git add . && git commit -qm initial', { cwd: tmpDir });
    return tmpDir;
  }

  function autoFixContext() {
    return {
      existingKeys: new Map(),
      contextForLlm: '',
      allThreads: null,
      fileReviewThreads: [
        {
          threadId: '55',
          filePath: '/file.txt',
          lineNumber: 1,
          status: 'active',
          summary: 'test issue',
          description: 'test issue',
          botCommentId: 100,
          hasResolutionReply: false,
        },
      ],
      pendingThreads: [
        {
          threadId: '55',
          status: 'active',
          filePath: '/file.txt',
          lineNumber: 1,
          author: 'bot',
          isBot: true,
          botTag: BOT_TAG,
          summary: 'test issue',
          origin: 'introduced',
          kind: 'important',
          severity: 'warning',
        },
      ],
    } as never;
  }

  const engine = {
    run: async () => ({
      fullText:
        '```json\n' +
        JSON.stringify({
          replacements: [{ startLine: 1, endLine: 1, replacementContent: 'linha 1 fixed' }],
          resolvedThreads: [{ threadId: '55', explanation: 'Fixed line 1.' }],
        }) +
        '\n```',
      metrics: { input_tokens: 1000, output_tokens: 200, total_tokens: 1200 },
    }),
  } as never;

  it('real auto-fix returns the resolved count, prunes pending threads, and cleans the report', async () => {
    const tmpDir = setupAutoFixWorkspace();
    const config = {
      repoRoot: tmpDir,
      runnerRoot: tmpDir,
      dryRun: false,
      autoFix: true,
      provider: 'github',
      organization: 'o',
      repositoryName: 'r',
      pullRequestId: 46,
      project: '',
      botTag: BOT_TAG,
    } as never;
    const reviewContext = autoFixContext();
    let resolveCalls = 0;
    const provider = {
      resolvePullRequestReviewThreads: async () => {
        resolveCalls++;
        return 1;
      },
      postPrComment: async () => true,
    } as never;

    const { resolvedCount, metrics } = await runAutoFixFlow(config, reviewContext, provider, engine, dummyLogger);

    assert.equal(resolvedCount, 1);
    assert.deepEqual(metrics, { input_tokens: 1000, output_tokens: 200, total_tokens: 1200 });
    assert.equal(resolveCalls, 1);
    const pending = filterGatePendingThreads((reviewContext as { pendingThreads: PendingPrThread[] }).pendingThreads);
    assert.deepEqual(pending, []);

    const report = await build({ pendingThreads: pending, resolvedCount });
    assert.equal(report.counts.openBotTotal, 0);
    assert.equal(report.counts.openIntroducedImportant, 0);
    assert.equal(report.counts.resolvedCount, 1);
    assert.equal(report.verdict, 'clean');
  });

  it('dry-run auto-fix applies the simulated resolution and returns its count', async () => {
    const tmpDir = setupAutoFixWorkspace();
    const config = {
      repoRoot: tmpDir,
      runnerRoot: tmpDir,
      dryRun: true,
      autoFix: true,
      provider: 'github',
      organization: 'o',
      repositoryName: 'r',
      pullRequestId: 46,
      project: '',
      botTag: BOT_TAG,
    } as never;
    const reviewContext = autoFixContext();
    let resolveCalls = 0;
    const provider = {
      resolvePullRequestReviewThreads: async () => {
        resolveCalls++;
        return 1;
      },
      postPrComment: async () => true,
    } as never;

    const { resolvedCount, metrics } = await runAutoFixFlow(config, reviewContext, provider, engine, dummyLogger);

    assert.equal(resolvedCount, 1);
    assert.deepEqual(metrics, { input_tokens: 1000, output_tokens: 200, total_tokens: 1200 });
    assert.equal(resolveCalls, 0);
    assert.equal(fs.readFileSync(path.join(tmpDir, 'file.txt'), 'utf8'), 'linha 1\nlinha 2\nlinha 3');
    const pending = filterGatePendingThreads((reviewContext as { pendingThreads: PendingPrThread[] }).pendingThreads);
    assert.deepEqual(pending, []);

    const report = await build({ pendingThreads: pending, resolvedCount });
    assert.equal(report.counts.openBotTotal, 0);
    assert.equal(report.counts.openIntroducedImportant, 0);
    assert.equal(report.counts.resolvedCount, 1);
    assert.equal(report.verdict, 'clean');
  });
});

describe('review report — documentation sync (CR-002)', () => {
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

  it('documents REPORT_PATH/--report-path and the schema-v1 consumer patterns in all operator surfaces', () => {
    for (const rel of ['.env.example', 'README.md', 'AGENTS.md']) {
      const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.ok(text.includes('AGENTIC_CODE_REVIEWERS_REPORT_PATH'), `${rel} missing REPORT_PATH env var`);
      assert.ok(text.includes('--report-path'), `${rel} missing --report-path flag`);
    }
    const workflows = fs.readFileSync(path.join(ROOT, 'docs/workflows.md'), 'utf8');
    for (const needle of [
      'AGENTIC_CODE_REVIEWERS_REPORT_PATH',
      '--report-path',
      'review-report.json',
      'schemaVersion',
      'newFindings',
      'openBotThreads',
      'openIntroducedImportant',
      'verdict',
      "jq -e '.counts.openIntroducedImportant == 0'",
      'actions/upload-artifact',
    ]) {
      assert.ok(workflows.includes(needle), `docs/workflows.md missing: ${needle}`);
    }
  });
});

describe('review report — workflows and integration (AC4, AC5, AC6, INV2)', () => {
  const RUNNER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const ISOLATED_CLI_ENV: Record<string, undefined> = {
    GITHUB_ACTIONS: undefined,
    GITHUB_REPOSITORY: undefined,
    GITHUB_REF: undefined,
    GITHUB_TOKEN: undefined,
    GH_TOKEN: undefined,
    TF_BUILD: undefined,
    SYSTEM_COLLECTIONURI: undefined,
    SYSTEM_PULLREQUEST_PULLREQUESTID: undefined,
    SYSTEM_ACCESSTOKEN: undefined,
    CURSOR_API_KEY: undefined,
    OPENCODE_API_KEY: undefined,
    NODE_TEST_CONTEXT: undefined,
    AGENTIC_CODE_REVIEWERS_REPORT_PATH: undefined,
  };

  function git(repoRoot: string, args: string[]): void {
    const result = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
    if (result.status !== 0) {
      throw new Error(`git ${args.join(' ')} failed: ${result.stderr ?? ''}`);
    }
  }

  function makeReviewRepo(): string {
    const repoRoot = makeTempDir();
    git(repoRoot, ['init', '-q', '-b', 'main']);
    git(repoRoot, ['config', 'user.email', 'test@example.com']);
    git(repoRoot, ['config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(repoRoot, 'sample.ts'), 'export const a = 1;\n');
    git(repoRoot, ['add', '.']);
    git(repoRoot, ['commit', '-qm', 'base']);
    git(repoRoot, ['checkout', '-qb', 'feature']);
    fs.writeFileSync(path.join(repoRoot, 'sample.ts'), 'export const a = 2;\n');
    git(repoRoot, ['add', '.']);
    git(repoRoot, ['commit', '-qm', 'head']);
    return repoRoot;
  }

  interface StubOptions {
    metrics?: Record<string, number>;
    fullText?: string;
    providerStub?: boolean;
  }

  function makeEngineStub(stubReviews: unknown[] = [], stubOptions: StubOptions = {}): string {
    const dir = makeTempDir();
    const stubModule = path.join(dir, 'stub-engine.mjs');
    const preload = path.join(dir, 'preload.mjs');
    const fullText =
      stubOptions.fullText ??
      JSON.stringify({ reviews: stubReviews, resolvedThreads: [], reviewSummary: '' });
    fs.writeFileSync(
      stubModule,
      [
        'export function getEngine() {',
        '  return {',
        '    validateModel: async () => {},',
        '    run: async () => ({',
        `      fullText: ${JSON.stringify(fullText)},`,
        `      sessionId: 'stub', runId: 'stub-run', status: 'completed', metrics: ${JSON.stringify(stubOptions.metrics ?? {})},`,
        '    }),',
        '  };',
        '}',
        '',
      ].join('\n'),
    );
    let providerStubUrl = 'null';
    if (stubOptions.providerStub) {
      const providerStubModule = path.join(dir, 'stub-provider.mjs');
      fs.writeFileSync(
        providerStubModule,
        [
          'const ROUND_MARKER = \'<!-- reviewer-round-state -->\';',
          'export function getProvider() {',
          '  const reviewContextFor = (botTag) => ({',
          "    existingKeys: new Map([['/sample.ts|line:1', true]]),",
          "    contextForLlm: '',",
          '    fileReviewThreads: [{ threadId: \'55\', filePath: \'/sample.ts\', lineNumber: 1, status: \'active\', summary: \'test issue\', description: \'test issue\', botCommentId: 100, hasResolutionReply: false }],',
          '    allThreads: { value: [{ id: 1, comments: [{ id: 1, content: botTag + \'\\n\' + ROUND_MARKER + \'\\nRound: 3 / 10\' }] }] },',
          '    pendingThreads: [{ threadId: \'55\', status: \'active\', filePath: \'/sample.ts\', lineNumber: 1, author: \'bot\', isBot: true, botTag, summary: \'test issue\', origin: \'introduced\', kind: \'important\', severity: \'warning\' }],',
          '  });',
          '  return {',
          "    name: 'stub',",
          '    initialize: async () => {},',
          '    getPullRequestWorkItemContext: async () => ({ contextForLlm: \'\', workItemIds: [], summaries: [] }),',
          '    getPullRequestReviewContext: async (botTag) => reviewContextFor(botTag),',
          '    getPullRequestContext: async () => ({ contextForLlm: \'\', pullRequestId: 46, title: \'stub\' }),',
          '    parseRoundStateFromThreads: (allThreads, botTag) => {',
          '      for (const thread of allThreads?.value ?? []) {',
          '        for (const comment of thread.comments ?? []) {',
          '          if (comment.content?.includes(botTag) && comment.content.includes(ROUND_MARKER)) {',
          '            const match = comment.content.match(/(?:Round|Rodada):\\s*(\\d+)/i);',
          '            return { round: match ? Number.parseInt(match[1], 10) : 0, threadId: thread.id, commentId: comment.id };',
          '          }',
          '        }',
          '      }',
          '      return { round: 0, threadId: null, commentId: null };',
          '    },',
          '    resolvePullRequestReviewThreads: async () => 1,',
          '    postPrComment: async () => true,',
          '  };',
          '}',
          '',
        ].join('\n'),
      );
      providerStubUrl = `pathToFileURL(${JSON.stringify(providerStubModule)}).href`;
    }
    fs.writeFileSync(
      preload,
      [
        "import { registerHooks } from 'node:module';",
        "import { pathToFileURL } from 'node:url';",
        `const stubUrl = pathToFileURL(${JSON.stringify(stubModule)}).href;`,
        `const providerStubUrl = ${providerStubUrl};`,
        'registerHooks({',
        '  resolve(specifier, context, nextResolve) {',
        "    if (specifier === './engine/index.js' && context.parentURL?.endsWith('/src/index.ts')) {",
        '      return { url: stubUrl, shortCircuit: true };',
        '    }',
        "    if (providerStubUrl && specifier === './provider/index.js' && context.parentURL?.endsWith('/src/index.ts')) {",
        '      return { url: providerStubUrl, shortCircuit: true };',
        '    }',
        '    return nextResolve(specifier, context);',
        '  },',
        '});',
        '',
      ].join('\n'),
    );
    return preload;
  }

  function runReviewerCli(
    repoRoot: string,
    extraArgs: string[] = [],
    envOverrides: Record<string, string | undefined> = {},
    stubReviews: unknown[] = [],
    stubOptions: StubOptions = {},
  ): { status: number | null; output: string } {
    const merged: Record<string, string | undefined> = {
      ...process.env,
      ...ISOLATED_CLI_ENV,
      AGENTIC_CODE_REVIEWERS_ENGINE: 'opencode',
      ...envOverrides,
    };
    const env = Object.fromEntries(
      Object.entries(merged).filter(([, value]) => value !== undefined),
    ) as NodeJS.ProcessEnv;
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--import',
        makeEngineStub(stubReviews, stubOptions),
        path.join(RUNNER_ROOT, 'src/index.ts'),
        '--dry-run',
        '--repo-root',
        repoRoot,
        '--source-branch',
        'refs/heads/feature',
        '--target-branch',
        'refs/heads/main',
        ...extraArgs,
      ],
      { cwd: RUNNER_ROOT, env, encoding: 'utf8', timeout: 60_000 },
    );
    return {
      status: result.status,
      output: `${result.stdout ?? ''}\n${result.stderr ?? ''}`,
    };
  }

  function listRepoFiles(dir: string, rel = ''): string[] {
    const entries = fs
      .readdirSync(path.join(dir, rel), { withFileTypes: true })
      .filter((entry) => entry.name !== '.git')
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const files: string[] = [];
    for (const entry of entries) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) files.push(...listRepoFiles(dir, child));
      else files.push(child);
    }
    return files;
  }

  const REPORT_WARN = /\[WARN\][^\n]*(report|relat[oó]rio)/i;

  const UNWRITABLE_CASES = [
    {
      name: 'parent segment is a regular file',
      makePath(dir: string): string {
        const blocker = path.join(dir, 'blocker');
        fs.writeFileSync(blocker, 'not a directory\n');
        return path.join(blocker, 'nested', 'review-report.json');
      },
      assertIntact(reportPath: string): void {
        assert.equal(fs.existsSync(reportPath), false);
      },
    },
    {
      name: 'target path is an existing directory',
      makePath(dir: string): string {
        const target = path.join(dir, 'report-dir');
        fs.mkdirSync(target);
        return target;
      },
      assertIntact(reportPath: string): void {
        assert.equal(fs.statSync(reportPath).isDirectory(), true);
        assert.deepEqual(fs.readdirSync(reportPath), []);
        assert.deepEqual(
          fs.readdirSync(path.dirname(reportPath)).filter((name) => name.includes('.tmp-')),
          [],
        );
      },
    },
  ];

  it('CLI --report-path takes precedence when both CLI flag and env var are set', () => {
    const baseArgs = ['--dry-run', '--engine', 'opencode-v2', '--source-branch', 'refs/heads/feature'];
    setEnv('AGENTIC_CODE_REVIEWERS_REPORT_PATH', '/ci/out/from-env.json');
    assert.equal(
      loadConfig([...baseArgs, '--report-path', '/ci/out/from-cli.json']).reportPath,
      '/ci/out/from-cli.json',
    );
  });

  it('writes no report file and preserves exit 0 when no report path is configured (AC5)', () => {
    const repoRoot = makeReviewRepo();
    const defaultPath = path.join(RUNNER_ROOT, 'review-report.json');
    assert.equal(fs.existsSync(defaultPath), false);
    const before = listRepoFiles(repoRoot);

    const result = runReviewerCli(repoRoot);

    assert.equal(result.status, 0, result.output);
    assert.deepEqual(listRepoFiles(repoRoot), before);
    assert.equal(fs.existsSync(defaultPath), false);
    assert.match(result.output, /Status: SEM ISSUES/);
    assert.match(result.output, /Pipeline: SUCESSO \(exit 0/);
    assert.equal(REPORT_WARN.test(result.output), false);
  });

  it('writes the report at AGENTIC_CODE_REVIEWERS_REPORT_PATH when only env is configured', () => {
    const repoRoot = makeReviewRepo();
    const reportPath = path.join(makeTempDir(), 'env-only', 'review-report.json');

    const result = runReviewerCli(repoRoot, [], {
      AGENTIC_CODE_REVIEWERS_REPORT_PATH: reportPath,
    });

    assert.equal(result.status, 0, result.output);
    assert.equal(fs.existsSync(reportPath), true);
    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    assert.equal(report.schemaVersion, 1);
    assert.equal(report.dryRun, true);
    // Named consumer gate: spec-driven-workflow checks .counts.openIntroducedImportant == 0.
    assert.equal(report.counts.openIntroducedImportant, 0);
  });

  for (const { name, makePath, assertIntact } of UNWRITABLE_CASES) {
    it(`warns and keeps exit 0 when report write fails — ${name} (AC4, INV2)`, () => {
      const repoRoot = makeReviewRepo();
      const reportPath = makePath(makeTempDir());

      const result = runReviewerCli(repoRoot, ['--report-path', reportPath]);

      assert.equal(result.status, 0, result.output);
      assert.match(result.output, REPORT_WARN);
      assert.equal(result.output.includes('ERRO FATAL'), false);
      assert.match(result.output, /Status: SEM ISSUES/);
      assert.match(result.output, /Pipeline: SUCESSO \(exit 0/);
      assertIntact(reportPath);
    });
  }

  it('keeps a prior successful report intact when a later run fails to write — failure after success (AC4, INV2)', () => {
    const repoRoot = makeReviewRepo();
    const goodPath = path.join(makeTempDir(), 'ci', 'review-report.json');
    const first = runReviewerCli(repoRoot, ['--report-path', goodPath]);
    assert.equal(first.status, 0, first.output);
    const firstBytes = fs.readFileSync(goodPath, 'utf8');
    assert.equal(JSON.parse(firstBytes).schemaVersion, 1);

    const blocker = path.join(makeTempDir(), 'blocker');
    fs.writeFileSync(blocker, 'not a directory\n');
    const second = runReviewerCli(repoRoot, ['--report-path', path.join(blocker, 'review-report.json')]);

    assert.equal(second.status, 0, second.output);
    assert.match(second.output, REPORT_WARN);
    assert.equal(fs.readFileSync(goodPath, 'utf8'), firstBytes);
  });

  it('CLI --report-path wins over AGENTIC_CODE_REVIEWERS_REPORT_PATH in an end-to-end run (AC6)', () => {
    const repoRoot = makeReviewRepo();
    const dir = makeTempDir();
    const envPath = path.join(dir, 'from-env.json');
    const cliPath = path.join(dir, 'nested', 'from-cli.json');

    const result = runReviewerCli(repoRoot, ['--report-path', cliPath], {
      AGENTIC_CODE_REVIEWERS_REPORT_PATH: envPath,
    });

    assert.equal(result.status, 0, result.output);
    assert.equal(fs.existsSync(cliPath), true);
    assert.equal(fs.existsSync(envPath), false);
    const report = JSON.parse(fs.readFileSync(cliPath, 'utf8'));
    assert.equal(report.schemaVersion, 1);
    assert.equal(report.dryRun, true);
    assert.deepEqual(fs.readdirSync(path.dirname(cliPath)), ['from-cli.json']);
  });

  it('CLI findings carry agent origin/kind/severity into the report (CR-001)', () => {
    const repoRoot = makeReviewRepo();
    const reportPath = path.join(makeTempDir(), 'ci', 'review-report.json');
    const stubReview = {
      fileName: 'sample.ts',
      lineNumber: 1,
      severity: 'suggestion',
      score: 6,
      developerAction: 'fix-code',
      comment: 'Pre-existing minor finding',
      origin: 'pre-existing',
      kind: 'minor',
      analysis:
        '1. Evidence: sample.ts line 1 changed in the diff. 2. Scenario: a minor pre-existing issue persists. ' +
        '3. Protection: the suggestion tier does not block introduced/important gates. 4. Discards: introduced/important classification rejected.',
      impactPaths: ['sample.ts'],
    };

    const result = runReviewerCli(repoRoot, ['--report-path', reportPath], {}, [stubReview]);

    assert.equal(result.status, 0, result.output);
    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    assert.equal(report.newFindings.length, 1);
    assert.deepEqual(
      [report.newFindings[0].severity, report.newFindings[0].origin, report.newFindings[0].kind],
      ['suggestion', 'pre-existing', 'minor'],
    );
    assert.deepEqual(report.counts.newByOrigin, { introduced: 0, 'pre-existing': 1 });
    assert.deepEqual(report.counts.newByKind, { important: 0, minor: 1 });
    assert.equal(report.counts.openIntroducedImportant, 0);
  });

  it('writes a schema-v1 report on the zero-diff/no-context early exit (CR-003)', () => {
    const repoRoot = makeTempDir();
    git(repoRoot, ['init', '-q', '-b', 'main']);
    git(repoRoot, ['config', 'user.email', 'test@example.com']);
    git(repoRoot, ['config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(repoRoot, 'sample.ts'), 'export const a = 1;\n');
    git(repoRoot, ['add', '.']);
    git(repoRoot, ['commit', '-qm', 'base']);
    git(repoRoot, ['checkout', '-qb', 'feature']);
    const reportPath = path.join(makeTempDir(), 'empty', 'review-report.json');

    const result = runReviewerCli(repoRoot, ['--report-path', reportPath], {
      AGENTIC_CODE_REVIEWERS_PR_ID: undefined,
      AGENTIC_CODE_REVIEWERS_ADO_ORG: undefined,
      AGENTIC_CODE_REVIEWERS_ADO_PROJECT: undefined,
      AGENTIC_CODE_REVIEWERS_ADO_REPO: undefined,
    });

    assert.equal(result.status, 0, result.output);
    assert.equal(fs.existsSync(reportPath), true);
    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    assert.equal(report.schemaVersion, 1);
    assert.equal(report.dryRun, true);
    assert.equal(report.verdict, 'clean');
    assert.equal(report.counts.newTotal, 0);
    assert.equal(report.counts.openBotTotal, 0);
  });

  it('auto-fix CLI report records engine token metrics and persisted round state (CR-002 round 3)', () => {
    const repoRoot = makeReviewRepo();
    const reportPath = path.join(makeTempDir(), 'ci', 'review-report.json');
    const autoFixFullText =
      '```json\n' +
      JSON.stringify({
        replacements: [{ startLine: 1, endLine: 1, replacementContent: 'export const a = 3;' }],
        resolvedThreads: [{ threadId: '55', explanation: 'Fixed line 1.' }],
      }) +
      '\n```';

    const result = runReviewerCli(
      repoRoot,
      [
        '--org', 'test-org',
        '--project', 'test-project',
        '--repo', 'test-repo',
        '--pr-id', '46',
        '--auto-fix',
        '--report-path', reportPath,
      ],
      { AGENTIC_CODE_REVIEWERS_AZURE_DEVOPS_PAT: 'fake-token' },
      [],
      {
        metrics: { input_tokens: 1000, output_tokens: 200, total_tokens: 1200 },
        fullText: autoFixFullText,
        providerStub: true,
      },
    );

    assert.equal(result.status, 0, result.output);
    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    assert.equal(report.metrics.input_tokens, 1000);
    assert.equal(report.metrics.output_tokens, 200);
    assert.equal(report.metrics.total_tokens, 1200);
    assert.equal(typeof report.metrics.elapsedMs, 'number');
    assert.equal(report.round.current, 3);
    assert.equal(report.round.max, 10);
    assert.equal(report.counts.resolvedCount, 1);
    assert.equal(report.counts.openBotTotal, 0);
    assert.equal(report.verdict, 'clean');
  });

  it('artifacts-only CLI report records summed engine token metrics (CR-002 round 3)', () => {
    const repoRoot = makeReviewRepo();
    const reportPath = path.join(makeTempDir(), 'ci', 'review-report.json');

    const result = runReviewerCli(
      repoRoot,
      [
        '--generate-commit-message',
        '--generate-pr-description',
        '--artifacts-only',
        '--report-path', reportPath,
      ],
      {},
      [],
      { metrics: { input_tokens: 800, output_tokens: 100, total_tokens: 900 } },
    );

    assert.equal(result.status, 0, result.output);
    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    // Two engine calls (commit message + PR description) with identical
    // stub metrics must be summed, not discarded or overwritten.
    assert.equal(report.metrics.input_tokens, 1600);
    assert.equal(report.metrics.output_tokens, 200);
    assert.equal(report.metrics.total_tokens, 1800);
    assert.equal(typeof report.metrics.elapsedMs, 'number');
    assert.equal(report.round.current, 0);
    assert.equal(report.round.max, 10);
  });

  it('parseFindingMetaMarker prefers the last appended marker over a quoted literal (CR-001 round 5)', async () => {
    const body = [
      'Example literal in comment: <!-- acr-meta: origin=pre-existing kind=minor severity=suggestion -->',
      '<!-- acr-meta: origin=introduced kind=important severity=critical -->',
    ].join('\n\n');
    assert.deepEqual(parseFindingMetaMarker(body), {
      origin: 'introduced',
      kind: 'important',
      severity: 'critical',
    });
  });
});
