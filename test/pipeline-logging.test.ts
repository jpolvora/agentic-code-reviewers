import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import {
  buildReviewSummaryMarkdown,
  emitPipelineReviewOutput,
  formatLogIssueCommand,
} from '../src/ado/pipeline-logging.js';
import { formatCommentForPosting } from '../src/ado/format-thread.js';
import { BOT_TAG_PREFIX } from '../src/bot-tag.js';
import { ENGINE_METRIC_KEYS } from '../src/engine/types.js';
import type { CodeReviewItem, GateEvaluation } from '../src/ado/types.js';
import { assertRunSummaryReports, type RunSummaryContext } from './run-summary-contract.js';

const BOT = `${BOT_TAG_PREFIX} cursor-sdk`;

function review(overrides: Partial<CodeReviewItem> = {}): CodeReviewItem {
  return {
    fileName: '/src/Foo.cs',
    lineNumber: 42,
    severity: 'warning',
    comment: 'Potential NRE when input is null.',
    score: 7,
    developerAction: 'fix-code',
    analysis: 'Evidence read.',
    impactPaths: ['/src/Foo.cs'],
    ...overrides,
  };
}

const gate: GateEvaluation = {
  shouldFail: true,
  reason: 'teste',
  newReviewsCount: 1,
  resolvedCount: 0,
  pendingThreadCount: 0,
  pendingThreads: [],
  severities: { critical: 1, warning: 0, suggestion: 0 },
};

describe('formatLogIssueCommand', () => {
  it('usa type=error para critical e remove a barra inicial do sourcepath', () => {
    const cmd = formatLogIssueCommand(review({ severity: 'critical' }));
    assert.match(cmd, /^##vso\[task\.logissue /);
    assert.match(cmd, /type=error/);
    assert.match(cmd, /sourcepath=src\/Foo\.cs/);
    assert.match(cmd, /linenumber=42/);
    assert.match(cmd, /score 7\/10/);
  });

  it('usa type=warning para warning e suggestion', () => {
    assert.match(formatLogIssueCommand(review({ severity: 'warning' })), /type=warning/);
    assert.match(formatLogIssueCommand(review({ severity: 'suggestion' })), /type=warning/);
  });

  it('colapsa a mensagem em uma única linha', () => {
    const cmd = formatLogIssueCommand(review({ comment: 'linha 1\nlinha 2' }));
    assert.equal(cmd.includes('\n'), false);
  });
});

describe('buildReviewSummaryMarkdown', () => {
  it('inclui status, severidades e linha de tabela por review', () => {
    const md = buildReviewSummaryMarkdown(gate, [review()], false);
    assert.match(md, /# agentic-code-reviewers/);
    assert.match(md, /Com issues/);
    assert.match(md, /\| warning \| 7 \| `src\/Foo\.cs:42`/);
  });
});

describe('emitPipelineReviewOutput — Azure DevOps summary cost context', () => {
  it('reports resolved review level, total tokens and wall time in uploaded summary', () => {
    const previous = process.env.TF_BUILD;
    process.env.TF_BUILD = 'True';
    try {
      const logs: string[] = [];
      const metrics = {
        [ENGINE_METRIC_KEYS.inputTokens]: 1500,
        [ENGINE_METRIC_KEYS.outputTokens]: 1000,
        [ENGINE_METRIC_KEYS.totalTokens]: 2500,
      };
      const emit = emitPipelineReviewOutput as (
        g: GateEvaluation,
        reviews: CodeReviewItem[],
        dryRun: boolean,
        m?: Record<string, number>,
        log?: (msg: string) => void,
        context?: RunSummaryContext,
      ) => void;
      emit(gate, [], false, metrics, (msg) => logs.push(msg), {
        reviewLevel: 'quick',
        wallTimeMs: 65_400,
      });

      const uploadPrefix = '##vso[task.uploadsummary]';
      const uploadLine = logs.find((line) => line.startsWith(uploadPrefix));
      assert.ok(uploadLine, 'ADO pipeline must emit an uploadsummary command');
      assertRunSummaryReports(
        readFileSync(uploadLine.slice(uploadPrefix.length), 'utf8'),
        { reviewLevel: 'quick', wallTimeMs: 65_400 },
        2500,
      );
    } finally {
      if (previous === undefined) delete process.env.TF_BUILD;
      else process.env.TF_BUILD = previous;
    }
  });
});

describe('formatCommentForPosting — fences', () => {
  it('normaliza ```suggestion para bloco neutro e usa label de correção', () => {
    const body = formatCommentForPosting(
      review({ suggestedFix: '```suggestion\nvar x = 1;\n```' }),
      BOT,
    );
    assert.equal(body.includes('```suggestion'), false);
    assert.match(body, /\*\*Correção sugerida:\*\*/);
    assert.match(body, /```\nvar x = 1;\n```/);
  });

  it('envolve sugestão sem fence em bloco de código neutro', () => {
    const body = formatCommentForPosting(
      review({ suggestedFix: 'troque == por ===' }),
      BOT,
    );
    assert.match(body, /\*\*Correção sugerida:\*\*\n\n```\ntroque == por ===\n```/);
  });
});
