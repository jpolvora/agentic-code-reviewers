import type { CodeReviewItem, GateEvaluation, PendingPrThread, ReviewFunnel, ReviewSeverity } from './types.js';
import {
  formatTokenCount,
  hasEngineMetrics,
} from '../agent/metrics-display.js';
import { ENGINE_METRIC_KEYS } from '../engine/types.js';

export function countSeverities(reviews: CodeReviewItem[]): Record<ReviewSeverity, number> {
  const counts: Record<ReviewSeverity, number> = { critical: 0, warning: 0, suggestion: 0 };
  for (const review of reviews) {
    if (review.severity in counts) {
      counts[review.severity]++;
    }
  }
  return counts;
}

/** pendingThreads: threads do runner (`agentic-code-reviewers`) active/pending (filtradas upstream). */
export function evaluateGate(params: {
  newReviews: CodeReviewItem[];
  resolvedCount: number;
  pendingThreads: PendingPrThread[];
}): GateEvaluation {
  const { newReviews, resolvedCount, pendingThreads } = params;
  const severities = countSeverities(newReviews);
  const pendingThreadCount = pendingThreads.length;

  if (newReviews.length > 0) {
    return {
      shouldFail: true,
      reason: `${newReviews.length} nova(s) thread(s) de review seriam publicadas`,
      newReviewsCount: newReviews.length,
      resolvedCount,
      pendingThreadCount,
      pendingThreads,
      severities,
    };
  }

  if (pendingThreadCount > 0) {
    return {
      shouldFail: true,
      reason: `${pendingThreadCount} thread(s) ativa(s)/pending permanecem na PR`,
      newReviewsCount: 0,
      resolvedCount,
      pendingThreadCount,
      pendingThreads,
      severities,
    };
  }

  return {
    shouldFail: false,
    reason: 'Nenhuma issue nova e nenhuma thread pendente na PR',
    newReviewsCount: 0,
    resolvedCount,
    pendingThreadCount: 0,
    pendingThreads: [],
    severities,
  };
}

/** Optional per-run cost context reported by the console and provider CI summaries (AC6). */
export interface RunSummaryContext {
  reviewLevel?: string;
  wallTimeMs?: number;
  maxTokensPerRun?: number;
  funnel?: ReviewFunnel;
}

/**
 * Funnel entries rendered identically by the console and provider CI
 * summaries (AC5): found → publishable → net-new → verified/unverified/
 * dropped (with per-reason-code totals) → posted.
 */
export function formatReviewFunnelEntries(funnel: ReviewFunnel): Array<{ label: string; count: number }> {
  const entries: Array<{ label: string; count: number }> = [
    { label: 'Found', count: funnel.found ?? 0 },
    { label: 'Publishable', count: funnel.publishable ?? 0 },
    { label: 'Net-new', count: funnel.netNew ?? 0 },
    { label: 'Verified', count: funnel.verified ?? 0 },
    { label: 'Unverified', count: funnel.unverified ?? 0 },
    { label: 'Dropped', count: funnel.dropped ?? 0 },
    { label: 'Posted', count: funnel.posted ?? 0 },
  ];
  for (const [reasonCode, count] of Object.entries(funnel.dropReasons ?? {})) {
    if (count > 0) entries.push({ label: `Drop reason ${reasonCode}`, count });
  }
  return entries;
}

export function formatWallTimeMs(wallTimeMs: number): string {
  return `${(wallTimeMs / 1000).toFixed(1)}s`;
}

export function formatGateSummary(
  gate: GateEvaluation,
  agentId: string,
  runId: string,
  dryRun: boolean,
  metrics?: Record<string, number>,
  context?: RunSummaryContext,
  funnel?: ReviewFunnel,
): string {
  const statusIcon = gate.shouldFail ? '⚠️' : '✅';
  const statusLabel = gate.shouldFail ? 'COM ISSUES PENDENTES' : 'SEM ISSUES';
  const modeLabel = dryRun ? 'DRY-RUN' : 'PIPELINE';

  const lines = [
    '',
    '┌───────────────────────────────────────────────',
    `│ ${statusIcon}  Resumo do agentic-code-reviewers`,
    '├───────────────────────────────────────────────',
    `│ Modo:                ${modeLabel}`,
    `│ Agent ID:            ${agentId}`,
    `│ Run ID:              ${runId}`,
    `│ Reviews novos:       ${gate.newReviewsCount}`,
    `│ Threads resolvidas:  ${gate.resolvedCount}`,
    `│ Threads pendentes:   ${gate.pendingThreadCount}`,
    `│ Severidades:         🛑 ${gate.severities.critical}  ⚠️ ${gate.severities.warning}  💡 ${gate.severities.suggestion}`,
  ];

  if (context?.reviewLevel) {
    lines.push(`│ Review level:        ${context.reviewLevel}`);
  }
  if (context?.wallTimeMs != null) {
    lines.push(`│ Wall time:           ${formatWallTimeMs(context.wallTimeMs)}`);
  }
  if (context?.maxTokensPerRun != null && context.maxTokensPerRun > 0) {
    lines.push(`│ Token budget:        ${formatTokenCount(context.maxTokensPerRun)} tokens`);
  }

  if (hasEngineMetrics(metrics)) {
    lines.push('├───────────────────────────────────────────────');
    const input = metrics![ENGINE_METRIC_KEYS.inputTokens] ?? 0;
    const output = metrics![ENGINE_METRIC_KEYS.outputTokens] ?? 0;
    const total = metrics![ENGINE_METRIC_KEYS.totalTokens] || input + output;
    const cacheRead = metrics![ENGINE_METRIC_KEYS.cacheReadTokens] ?? 0;
    const cacheWrite = metrics![ENGINE_METRIC_KEYS.cacheWriteTokens] ?? 0;

    lines.push(
      `│ Tokens input:        ${formatTokenCount(input)}`,
      `│ Tokens output:       ${formatTokenCount(output)}`,
      `│ Tokens total:        ${formatTokenCount(total)}`,
    );
    if (cacheRead > 0 || cacheWrite > 0) {
      lines.push(
        `│ Cache read:          ${formatTokenCount(cacheRead)}`,
        `│ Cache write:         ${formatTokenCount(cacheWrite)}`,
      );
    }
  } else if (metrics) {
    lines.push('├───────────────────────────────────────────────', '│ Tokens:              (não reportados)');
  }

  const resolvedFunnel = funnel ?? context?.funnel;
  if (resolvedFunnel) {
    lines.push('├───────────────────────────────────────────────');
    for (const entry of formatReviewFunnelEntries(resolvedFunnel)) {
      lines.push(`│ ${`${entry.label}:`.padEnd(22)}${entry.count}`);
    }
  }

  lines.push(
    '├───────────────────────────────────────────────',
    `│ Status: ${statusLabel}`,
    `│ Motivo: ${gate.reason}`,
    `│ Pipeline: SUCESSO (exit 0 — issues não bloqueiam)`,
    '└───────────────────────────────────────────────',
  );

  if (gate.pendingThreads.length > 0) {
    lines.push('', 'Threads pendentes:');
    for (const thread of gate.pendingThreads) {
      const location =
        thread.filePath != null
          ? `${thread.filePath}:${thread.lineNumber ?? '?'}`
          : '(thread geral)';
      lines.push(
        `  - #${thread.threadId} [${thread.status}] ${location} | autor: ${thread.author}`,
      );
      lines.push(`    ${thread.summary}`);
    }
  }

  return lines.join('\n');
}
