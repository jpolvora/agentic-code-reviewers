import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { evaluateGate, formatGateSummary } from '../src/ado/gate.js';
import type { CodeReviewItem, GateEvaluation, PendingPrThread } from '../src/ado/types.js';
import { ENGINE_METRIC_KEYS } from '../src/engine/types.js';
import { assertRunSummaryReports, type RunSummaryContext } from './run-summary-contract.js';

const sampleReview: CodeReviewItem = {
  fileName: '/src/Foo.cs',
  lineNumber: 10,
  severity: 'critical',
  comment: 'Issue',
  score: 8,
  developerAction: 'fix-code',
  analysis: 'Análise',
  impactPaths: ['/src/Foo.cs'],
  suggestedFix: 'Corrigir',
};

const samplePending: PendingPrThread = {
  threadId: '1',
  status: 'active',
  author: 'bot',
  isBot: true,
  botTag: 'Agentic Code Reviewer cursor-sdk',
  summary: 'Pending issue',
  filePath: '/src/Bar.cs',
  lineNumber: 5,
};

describe('evaluateGate', () => {
  it('marca shouldFail quando há reviews novos, sem alterar exit code da pipeline', () => {
    const gate = evaluateGate({
      newReviews: [sampleReview],
      resolvedCount: 0,
      pendingThreads: [],
    });

    assert.equal(gate.shouldFail, true);
    assert.match(gate.reason, /1 nova\(s\) thread/);
  });

  it('marca shouldFail quando há threads pendentes', () => {
    const gate = evaluateGate({
      newReviews: [],
      resolvedCount: 0,
      pendingThreads: [samplePending],
    });

    assert.equal(gate.shouldFail, true);
    assert.match(gate.reason, /1 thread\(s\) ativa/);
  });

  it('retorna shouldFail false quando não há issues abertas', () => {
    const gate = evaluateGate({
      newReviews: [],
      resolvedCount: 2,
      pendingThreads: [],
    });

    assert.equal(gate.shouldFail, false);
    assert.match(gate.reason, /Nenhuma issue nova/);
  });
});

describe('formatGateSummary — per-run cost context', () => {
  it('reports resolved review level, total tokens and wall time', () => {
    const gate: GateEvaluation = evaluateGate({
      newReviews: [],
      resolvedCount: 0,
      pendingThreads: [],
    });
    const metrics = {
      [ENGINE_METRIC_KEYS.inputTokens]: 1500,
      [ENGINE_METRIC_KEYS.outputTokens]: 1000,
      [ENGINE_METRIC_KEYS.totalTokens]: 2500,
    };
    const format = formatGateSummary as (
      g: GateEvaluation,
      agentId: string,
      runId: string,
      dryRun: boolean,
      m?: Record<string, number>,
      context?: RunSummaryContext,
    ) => string;

    const summary = format(gate, 'ses_1', 'run_1', false, metrics, {
      reviewLevel: 'quick',
      wallTimeMs: 65_400,
    });
    assertRunSummaryReports(summary, { reviewLevel: 'quick', wallTimeMs: 65_400 }, 2500);
  });
});
