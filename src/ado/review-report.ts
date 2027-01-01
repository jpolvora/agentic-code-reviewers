import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type {
  CodeReviewItem,
  DeveloperAction,
  GateEvaluation,
  PendingPrThread,
  ReviewFunnel,
  ReviewSeverity,
} from './types.js';

export type ReportFindingOrigin = 'introduced' | 'pre-existing';
export type ReportFindingKind = 'important' | 'minor';

/** Optional spec 00006-style metadata carried on reviews/threads when present. */
export type ReviewWithMeta = CodeReviewItem & {
  origin?: ReportFindingOrigin;
  kind?: ReportFindingKind;
};

export type ThreadWithMeta = PendingPrThread & {
  origin?: ReportFindingOrigin;
  kind?: ReportFindingKind;
  severity?: ReviewSeverity;
};

export interface ReviewReportFinding {
  file: string;
  line: number;
  severity: ReviewSeverity;
  score: number;
  origin: ReportFindingOrigin;
  kind: ReportFindingKind;
  action: DeveloperAction;
}

export interface ReviewReportThread {
  threadId: string;
  file: string;
  line: number;
  severity: ReviewSeverity;
  origin: ReportFindingOrigin;
  kind: ReportFindingKind;
  status: string;
}

export interface BuildReviewReportParams {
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
  newReviews?: ReviewWithMeta[];
  pendingThreads?: ThreadWithMeta[];
  resolvedCount?: number;
}

export interface ReviewReportCounts {
  newTotal: number;
  newByOrigin: Record<ReportFindingOrigin, number>;
  newByKind: Record<ReportFindingKind, number>;
  newBySeverity: Record<ReviewSeverity, number>;
  openBotTotal: number;
  openByOrigin: Record<ReportFindingOrigin, number>;
  openByKind: Record<ReportFindingKind, number>;
  openIntroducedImportant: number;
  resolvedCount: number;
  suppressedMinorCount: number;
}

export interface ReviewReport {
  schemaVersion: 1;
  generatedAt: string;
  dryRun: boolean;
  provider: string;
  engine: string;
  model: string;
  variant: string | null;
  botTag: string;
  pullRequestId: number;
  reviewLevel: string | null;
  policyHash: string | null;
  policyRef: string | null;
  funnel: ReviewFunnel | null;
  newFindings: ReviewReportFinding[];
  openBotThreads: ReviewReportThread[];
  counts: ReviewReportCounts;
  round: { current: number; max: number; escalated: boolean; suppressedCount: number };
  metrics: Record<string, number>;
  verdict: 'clean' | 'issues';
}

const SEVERITIES: readonly ReviewSeverity[] = ['critical', 'warning', 'suggestion'];

function originOf(meta: { origin?: string }): ReportFindingOrigin {
  return meta.origin === 'pre-existing' ? 'pre-existing' : 'introduced';
}

function kindOf(meta: { kind?: string }, severity?: ReviewSeverity): ReportFindingKind {
  if (meta.kind === 'minor' || meta.kind === 'important') return meta.kind;
  return severity === 'suggestion' ? 'minor' : 'important';
}

/** Metadata carried by the shared `<!-- acr-meta: ... -->` thread marker. */
export interface FindingMetaMarker {
  origin?: ReportFindingOrigin;
  kind?: ReportFindingKind;
  severity?: ReviewSeverity;
}

const META_ORIGINS: readonly ReportFindingOrigin[] = ['introduced', 'pre-existing'];
const META_KINDS: readonly ReportFindingKind[] = ['important', 'minor'];

/**
 * Formats the hidden metadata marker appended to posted finding threads so a
 * later round can recover origin/kind/severity instead of defaulting. Placed
 * here (not `src/git/markers.ts`) because this fix's write fence covers the
 * report module; spec 00006 may relocate the codec.
 */
export function formatFindingMetaMarker(meta: FindingMetaMarker): string {
  const origin = meta.origin && META_ORIGINS.includes(meta.origin) ? meta.origin : 'introduced';
  const kind = kindOf(meta, meta.severity);
  const severity = meta.severity && SEVERITIES.includes(meta.severity) ? meta.severity : 'warning';
  return `<!-- acr-meta: origin=${origin} kind=${kind} severity=${severity} -->`;
}

/** Parses the last (appended, authoritative) `acr-meta` marker; unknown/missing values stay undefined (report defaults apply). */
export function parseFindingMetaMarker(content: string): FindingMetaMarker | undefined {
  const matches = Array.from(content.matchAll(/<!--\s*acr-meta:\s*([^>]*?)-->/g));
  const match = matches.at(-1);
  if (!match) return undefined;
  const tokens = new Map(match[1]!.split(/\s+/).filter(Boolean).map((pair) => {
    const eq = pair.indexOf('=');
    return eq > 0 ? [pair.slice(0, eq), pair.slice(eq + 1)] as const : [pair, ''] as const;
  }));
  const origin = tokens.get('origin');
  const kind = tokens.get('kind');
  const severity = tokens.get('severity');
  return {
    origin: origin && (META_ORIGINS as readonly string[]).includes(origin) ? (origin as ReportFindingOrigin) : undefined,
    kind: kind && (META_KINDS as readonly string[]).includes(kind) ? (kind as ReportFindingKind) : undefined,
    severity: severity && (SEVERITIES as readonly string[]).includes(severity) ? (severity as ReviewSeverity) : undefined,
  };
}

function severityOf(value: string | undefined, fallback: ReviewSeverity): ReviewSeverity {
  return value && (SEVERITIES as readonly string[]).includes(value)
    ? (value as ReviewSeverity)
    : fallback;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareThreadIds(a: string, b: string): number {
  const na = Number(a);
  const nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
  return compareStrings(a, b);
}

/**
 * Pure schema-v1 builder: metadata only. Never copies comment, analysis,
 * suggestedFix, thread summary/description, or gate reason text into the
 * report, so the artifact stays safe for CI retention.
 */
export function buildReviewReport(params: BuildReviewReportParams): ReviewReport {
  const newFindings: ReviewReportFinding[] = (params.newReviews ?? []).map((review) => {
    const severity = severityOf(review.severity, 'warning');
    return {
      file: review.fileName,
      line: review.lineNumber,
      severity,
      score: review.score ?? 0,
      origin: originOf(review),
      kind: kindOf(review, severity),
      action: review.developerAction ?? 'fix-code',
    };
  });
  newFindings.sort((a, b) => compareStrings(a.file, b.file) || a.line - b.line);

  const sourceThreads = params.pendingThreads ?? params.gate.pendingThreads;
  const openBotThreads: ReviewReportThread[] = sourceThreads.map((thread) => {
    const severity = severityOf(thread.severity, 'warning');
    return {
      threadId: String(thread.threadId),
      file: thread.filePath ?? '',
      line: thread.lineNumber ?? 0,
      severity,
      origin: originOf(thread),
      kind: kindOf(thread, severity),
      status: thread.status,
    };
  });
  openBotThreads.sort(
    (a, b) =>
      compareStrings(a.file, b.file) || a.line - b.line || compareThreadIds(a.threadId, b.threadId),
  );

  const newByOrigin: Record<ReportFindingOrigin, number> = { introduced: 0, 'pre-existing': 0 };
  const newByKind: Record<ReportFindingKind, number> = { important: 0, minor: 0 };
  const newBySeverity: Record<ReviewSeverity, number> = { critical: 0, warning: 0, suggestion: 0 };
  for (const finding of newFindings) {
    newByOrigin[finding.origin]++;
    newByKind[finding.kind]++;
    newBySeverity[finding.severity]++;
  }

  const openByOrigin: Record<ReportFindingOrigin, number> = { introduced: 0, 'pre-existing': 0 };
  const openByKind: Record<ReportFindingKind, number> = { important: 0, minor: 0 };
  let openIntroducedImportant = 0;
  for (const thread of openBotThreads) {
    openByOrigin[thread.origin]++;
    openByKind[thread.kind]++;
    if (thread.origin === 'introduced' && thread.kind === 'important') openIntroducedImportant++;
  }

  const counts: ReviewReportCounts = {
    newTotal: newFindings.length,
    newByOrigin,
    newByKind,
    newBySeverity,
    openBotTotal: openBotThreads.length,
    openByOrigin,
    openByKind,
    openIntroducedImportant,
    resolvedCount: params.resolvedCount ?? params.gate.resolvedCount,
    suppressedMinorCount: params.suppressedMinorCount,
  };

  return {
    schemaVersion: 1,
    generatedAt: params.generatedAt,
    dryRun: params.dryRun,
    provider: params.provider,
    engine: params.engine,
    model: params.model,
    variant: params.variant ?? null,
    botTag: params.botTag,
    pullRequestId: params.pullRequestId,
    reviewLevel: params.reviewLevel ?? null,
    policyHash: params.policyHash ?? null,
    policyRef: params.policyRef ?? null,
    funnel: params.funnel ? { ...params.funnel, dropReasons: { ...params.funnel.dropReasons } } : null,
    newFindings,
    openBotThreads,
    counts,
    round: {
      current: params.round.current,
      max: params.round.max,
      escalated: params.round.escalated,
      suppressedCount: params.round.suppressedCount,
    },
    metrics: { ...params.metrics, elapsedMs: params.elapsedMs },
    verdict: counts.openBotTotal === 0 && counts.newTotal === 0 ? 'clean' : 'issues',
  };
}

/** Creates parent directories and writes atomically (temp file + rename). */
export function writeReviewReport(filePath: string, report: ReviewReport): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp-${process.pid}`;
  try {
    writeFileSync(tempPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    renameSync(tempPath, filePath);
  } catch (err) {
    rmSync(tempPath, { force: true });
    throw err;
  }
}
