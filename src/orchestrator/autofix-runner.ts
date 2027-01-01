import * as fs from 'node:fs';
import * as path from 'node:path';
import { execSync } from 'node:child_process';
import type { ReviewerConfig } from '../config.js';
import type { ActiveThreadInfo, ReviewContextResult, ResolvedThreadItem } from '../ado/types.js';
import type { PlatformProvider } from '../provider/types.js';
import type { ExecutionEngine } from '../engine/types.js';
import type { Logger } from '../logger.js';
import { extractJsonFromAgentOutput } from '../parser/review-response.js';
import { commitAutoFixChanges, isLocalAheadOfRemote, pushAutoFixChanges } from '../git/autofix-commit.js';
import { runAutoFixBuild } from '../git/autofix-build.js';
import { simulateThreadResolution } from '../ado/post-comments.js';
import { AUTO_FIX_REPLY_ONLY_MARKER, AUTO_FIX_SUMMARY_MARKER } from '../git/markers.js';
import { isAgenticReviewerComment, stripAgenticBotTags } from '../bot-tag.js';
import { getFollowUpComments, hasAutoFixReplyOnlyComment } from '../ado/review-context.js';

export interface Replacement {
  startLine: number;
  endLine: number;
  replacementContent: string;
}

export function validateReplacements(replacements: Replacement[]): void {
  for (const rep of replacements) {
    if (
      !Number.isInteger(rep.startLine) ||
      !Number.isInteger(rep.endLine) ||
      rep.startLine < 1 ||
      rep.endLine < rep.startLine
    ) {
      throw new Error(`Intervalo inválido: ${rep.startLine}-${rep.endLine}`);
    }
  }
}

export function assertNonOverlapping(replacements: Replacement[]): void {
  const sorted = [...replacements].sort((a, b) => a.startLine - b.startLine);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].startLine <= sorted[i - 1].endLine) {
      throw new Error(
        `Replacements sobrepostos: ${sorted[i - 1].startLine}-${sorted[i - 1].endLine} e ${sorted[i].startLine}-${sorted[i].endLine}`,
      );
    }
  }
}

export function applyReplacements(content: string, replacements: Replacement[]): string {
  validateReplacements(replacements);
  assertNonOverlapping(replacements);
  const lines = content.split(/\r?\n/);
  const hasCarriageReturn = content.includes('\r\n');
  const separator = hasCarriageReturn ? '\r\n' : '\n';

  // Ordena substituições de baixo para cima para evitar deslocamento de linhas superiores
  const sorted = [...replacements].sort((a, b) => b.startLine - a.startLine);

  for (const rep of sorted) {
    const startIdx = rep.startLine - 1;
    const endIdx = rep.endLine - 1;

    if (startIdx < 0 || endIdx >= lines.length || startIdx > endIdx) {
      throw new Error(
        `Substituição fora dos limites: linhas ${rep.startLine}-${rep.endLine} em arquivo de ${lines.length} linhas`,
      );
    }

    const repLines = rep.replacementContent.split(/\r?\n/);
    lines.splice(startIdx, endIdx - startIdx + 1, ...repLines);
  }

  return lines.join(separator);
}

export function computeUpdatedLineNumber(originalLine: number, replacements: Replacement[]): number {
  const sorted = [...replacements].sort((a, b) => a.startLine - b.startLine);
  let mapped = originalLine;

  for (const rep of sorted) {
    if (originalLine < rep.startLine) break;

    if (originalLine <= rep.endLine) {
      const offset = originalLine - rep.startLine;
      const repStartMapped =
        rep.startLine +
        sorted
          .filter((r) => r.startLine < rep.startLine)
          .reduce(
            (acc, r) => acc + r.replacementContent.split(/\r?\n/).length - (r.endLine - r.startLine + 1),
            0,
          );
      const newSpan = rep.replacementContent.split(/\r?\n/).length;
      return repStartMapped + Math.min(offset, Math.max(newSpan - 1, 0));
    }

    mapped += rep.replacementContent.split(/\r?\n/).length - (rep.endLine - rep.startLine + 1);
  }

  return mapped;
}

export function isThreadLineModified(
  fileContent: string,
  updatedContent: string,
  threadLineNumber: number,
  replacements: Replacement[],
): boolean {
  const inRange = replacements.some(
    (rep) => threadLineNumber >= rep.startLine && threadLineNumber <= rep.endLine,
  );
  if (!inRange) return false;

  const origLines = fileContent.split(/\r?\n/);
  const updatedLines = updatedContent.split(/\r?\n/);
  const origLine = origLines[threadLineNumber - 1];
  if (origLine === undefined) return false;

  const mappedLine = computeUpdatedLineNumber(threadLineNumber, replacements);
  const updatedLine = updatedLines[mappedLine - 1];
  if (updatedLine === undefined) return true;

  return origLine !== updatedLine;
}

interface AutoFixAgentResponse {
  replacements: Replacement[];
  resolvedThreads?: Array<{ threadId: string | number; explanation: string }>;
  outcomes?: Array<{
    threadId: string | number;
    outcome: string;
    reasonCode?: string;
    reason?: string;
    replyBody?: string;
  }>;
}

export type AutoFixOutcome = 'fixed' | 'reply-only' | 'skipped';

export type AutoFixReasonCode =
  | 'design-level'
  | 'cause-outside-diff'
  | 'pre-existing'
  | 'minor'
  | 'unsafe-fix'
  | 'already-replied';

/** Per-thread outcome recorded for every active thread evaluated (spec 00008 AC1). */
export interface ThreadOutcomeRecord {
  threadId: string;
  outcome: AutoFixOutcome;
  reasonCode: string;
  replyBody?: string;
}

const VALID_AUTO_FIX_OUTCOMES: ReadonlySet<string> = new Set(['fixed', 'reply-only', 'skipped']);
const VALID_AUTO_FIX_REASON_CODES: ReadonlySet<string> = new Set([
  'design-level',
  'cause-outside-diff',
  'pre-existing',
  'minor',
  'unsafe-fix',
  'already-replied',
]);

function normalizeRepoPath(filePath: string | undefined): string {
  if (!filePath) return '';
  return filePath.replace(/\\/g, '/').replace(/^\/+/, '').trim();
}

/** Accepts `diffStats.allChangedFiles`, the whole diffStats object, or undefined (no filtering). */
function normalizeChangedFiles(
  changed: string[] | { allChangedFiles: string[] } | undefined,
): Set<string> | undefined {
  if (!changed) return undefined;
  const files = Array.isArray(changed) ? changed : changed.allChangedFiles;
  if (!Array.isArray(files)) return undefined;
  return new Set(files.map(normalizeRepoPath));
}

/**
 * Whether the thread already carries an unanswered reply-only bot reply.
 * Providers populate `hasAutoFixReplyOnly` (false when a newer non-bot comment
 * follows the bot reply); when absent, derive it from `allThreads` comments.
 */
function findThreadCandidates(
  thread: ActiveThreadInfo,
  reviewContext: ReviewContextResult,
): Array<{ comments?: Array<{ content: string; isDeleted?: boolean; commentType?: number }> }> {
  const threads = reviewContext.allThreads?.value ?? [];
  const byId = threads.filter((t) => String(t.id) === String(thread.threadId));
  return byId.length > 0
    ? byId
    : threads.filter(
        (t) => normalizeRepoPath(t.threadContext?.filePath ?? '') === normalizeRepoPath(thread.filePath),
      );
}

function threadHasAutoFixReplyOnly(
  thread: ActiveThreadInfo,
  reviewContext: ReviewContextResult,
  botTag: string | undefined,
): boolean {
  const flagged = (thread as { hasAutoFixReplyOnly?: unknown }).hasAutoFixReplyOnly;
  if (typeof flagged === 'boolean') return flagged;

  return findThreadCandidates(thread, reviewContext).some((candidate) =>
    hasAutoFixReplyOnlyComment(candidate.comments ?? [], botTag ?? ''),
  );
}

/**
 * Follow-up comments (after the root) for `thread` from `allThreads`, for
 * threads whose `description` does not already carry them (manual/legacy
 * contexts). Provider-built threads embed them in `description`; callers
 * dedupe against that text.
 */
function getThreadFollowUpTexts(
  thread: ActiveThreadInfo,
  reviewContext: ReviewContextResult,
): string[] {
  const texts = new Set<string>();
  for (const candidate of findThreadCandidates(thread, reviewContext)) {
    for (const text of getFollowUpComments(candidate.comments ?? [])) {
      texts.add(text);
    }
  }
  return [...texts];
}

/**
 * Deterministic pre-filter (spec 00008 AC2/AC3): returns the skip reason code
 * for threads that must never reach the engine, or undefined when eligible.
 * Legacy threads without origin/kind markers stay eligible (introduced/important).
 */
function preFilterReasonCode(
  thread: ActiveThreadInfo,
  reviewContext: ReviewContextResult,
  botTag: string | undefined,
  changedFiles: Set<string> | undefined,
): AutoFixReasonCode | undefined {
  if (threadHasAutoFixReplyOnly(thread, reviewContext, botTag)) return 'already-replied';
  if (thread.origin === 'pre-existing') return 'pre-existing';
  if (thread.kind === 'minor') return 'minor';
  if (changedFiles && !changedFiles.has(normalizeRepoPath(thread.filePath))) {
    return 'cause-outside-diff';
  }
  return undefined;
}

/**
 * Validates subagent `outcomes[]` entries against the contract vocabulary.
 * Unknown outcome/reason codes are rejected (never recorded); `fixed` claims
 * are only honored after deterministic line-modified verification.
 */
function collectAgentOutcomes(
  parsed: AutoFixAgentResponse,
  threads: ActiveThreadInfo[],
  target: Map<string, ThreadOutcomeRecord>,
): void {
  const entries = Array.isArray(parsed.outcomes) ? parsed.outcomes : [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const threadId = String(entry.threadId);
    if (!threads.some((t) => String(t.threadId) === threadId)) continue;
    if (target.has(threadId)) continue;
    const outcome = entry.outcome;
    if (!VALID_AUTO_FIX_OUTCOMES.has(outcome)) continue;
    const reasonCode = entry.reasonCode ?? entry.reason ?? '';
    // `fixed` claims are recorded only from verified resolved items below.
    if (outcome === 'fixed') continue;
    if (!VALID_AUTO_FIX_REASON_CODES.has(reasonCode)) continue;
    if (outcome === 'reply-only') {
      const replyBody = entry.replyBody?.trim();
      if (!replyBody) continue;
      target.set(threadId, { threadId, outcome: outcome as AutoFixOutcome, reasonCode, replyBody });
    } else {
      target.set(threadId, { threadId, outcome: outcome as AutoFixOutcome, reasonCode: reasonCode as AutoFixReasonCode });
    }
  }
}

function buildResolvedItemsFromAgent(
  threads: ActiveThreadInfo[],
  parsed: AutoFixAgentResponse,
  dryRun: boolean,
): ResolvedThreadItem[] {
  const items: ResolvedThreadItem[] = [];

  if (!parsed.resolvedThreads || parsed.resolvedThreads.length === 0) {
    return items;
  }

  for (const entry of parsed.resolvedThreads) {
    const thread = threads.find((t) => String(t.threadId) === String(entry.threadId));
    if (!thread) continue;
    const note = entry.explanation?.trim();
    if (!note) continue;
    items.push({
      threadId: Number.isNaN(Number(thread.threadId)) ? thread.threadId : Number(thread.threadId),
      fileName: thread.filePath,
      lineNumber: thread.lineNumber,
      note: dryRun ? `${note} (simulado)` : note,
    });
  }
  return items;
}


interface FileFixResult {
  relativePath: string;
  resolvedItems: ResolvedThreadItem[];
}

/** Dual-engine sequencial: publica commit deixado pelo engine anterior quando threads já foram resolvidas. */
async function tryRecoverPendingPush(
  config: ReviewerConfig,
  reviewContext: ReviewContextResult,
  provider: PlatformProvider,
  logger: Logger,
): Promise<void> {
  if (config.dryRun || !isLocalAheadOfRemote(config.repoRoot)) {
    return;
  }

  logger.section('Recovery: validando build antes de publicar commit pendente');
  const buildOk = await runAutoFixBuild(config, logger);
  if (!buildOk) {
    throw new Error(
      'Recovery dual-engine: build falhou — push do commit local pendente abortado.',
    );
  }

  logger.section('Recovery: publicando commit pendente do engine anterior');
  const pushed = await pushAutoFixChanges(config, logger);
  if (!pushed) {
    throw new Error(
      'Recovery dual-engine: falha ao publicar commit local pendente (threads já resolvidas por engine anterior).',
    );
  }

  const subject = getHeadCommitSubject(config.repoRoot);
  const threadIds = parseAutoFixCommitThreadIds(subject);
  if (threadIds !== null) {
    const summary = buildRecoverySummary(
      getHeadCommitChangedFiles(config.repoRoot),
      threadIds,
    );
    await postAutoFixSummary(config, reviewContext, provider, summary, logger);
  }
}

export function parseAutoFixCommitThreadIds(subject: string): string[] | null {
  if (!subject.includes('auto-fix issues from review threads')) {
    return null;
  }
  const match = subject.match(/\[(.+)\]\s*$/);
  if (!match) return [];
  return match[1].split(',').map((s) => s.trim()).filter(Boolean);
}

function getHeadCommitSubject(repoRoot: string): string {
  return execSync('git log -1 --format=%s', { cwd: repoRoot, encoding: 'utf8' }).trim();
}

function getHeadCommitChangedFiles(repoRoot: string): string[] {
  const out = execSync('git show --name-only --pretty=format: HEAD', {
    cwd: repoRoot,
    encoding: 'utf8',
  }).trim();
  if (!out) return [];
  return out.split(/\r?\n/).filter((line) => line.length > 0);
}

function formatCommonAutoFixSections(modifiedFiles: string[], includeReviewRoundNote = true): string[] {
  const lines: string[] = [];
  if (modifiedFiles.length > 0) {
    lines.push('### Files Changed');
    for (const file of modifiedFiles) {
      lines.push(`- \`${file}\``);
    }
    lines.push('');
  }
  // Only a pushed fix can trigger `code-review.yml`; reply-only and
  // skipped-only summaries perform no push and must not claim otherwise.
  if (includeReviewRoundNote) {
    lines.push('> A new code review round will be triggered automatically to validate the changes.');
  }
  return lines;
}

export function buildRecoverySummary(modifiedFiles: string[], threadIds: string[]): string {
  const fixCount = threadIds.length > 0 ? threadIds.length : modifiedFiles.length > 0 ? 1 : 0;
  const lines: string[] = [];
  lines.push(AUTO_FIX_SUMMARY_MARKER);
  lines.push('');
  lines.push('## Auto-Fix Summary');
  lines.push('');
  lines.push(
    '> Published by the dual-engine recovery path after a prior engine committed and resolved threads but failed to push.',
  );
  lines.push('');
  lines.push(
    `The auto-fix workflow successfully applied **${fixCount} fix(es)** across **${modifiedFiles.length} file(s)**.`,
  );
  lines.push('');

  if (threadIds.length > 0) {
    lines.push('### Resolved Threads');
    for (const id of threadIds) {
      lines.push(`- \`${id}\``);
    }
    lines.push('');
  }

  lines.push(...formatCommonAutoFixSections(modifiedFiles));
  return lines.join('\n');
}

async function postAutoFixSummary(
  config: ReviewerConfig,
  reviewContext: ReviewContextResult,
  provider: PlatformProvider,
  summary: string,
  logger: Logger,
): Promise<void> {
  logger.section('Publicando sumário do auto-fix na PR');
  if (config.dryRun) {
    logger.info(`[dry-run] Sumário do auto-fix seria publicado:\n${summary}`);
    return;
  }
  if (testAutoFixSummaryAlreadyPosted(reviewContext, config.botTag, summary)) {
    logger.info('Auto-fix summary já publicado anteriormente — pulando duplicata.');
    return;
  }
  const posted = await provider.postPrComment(config.botTag, summary, (msg) => logger.info(msg));
  if (!posted) {
    logger.warn(
      'Auto-fix push/resolução concluídos, mas falha ao publicar sumário na PR — push já foi bem-sucedido.',
    );
  } else {
    logger.info('Sumário do auto-fix publicado na PR.');
  }
}

export function getAutoFixThreads(reviewContext: ReviewContextResult): ActiveThreadInfo[] {
  return reviewContext.fileReviewThreads;
}

function buildThreadUrl(
  config: ReviewerConfig,
  thread: ActiveThreadInfo,
): string {
  if (config.provider === 'github') {
    return `https://github.com/${config.organization}/${config.repositoryName}/pull/${config.pullRequestId}#discussion_r${thread.botCommentId}`;
  }
  const org = encodeURIComponent(config.organization);
  const project = encodeURIComponent(config.project);
  const repo = encodeURIComponent(config.repositoryName);
  return `https://dev.azure.com/${org}/${project}/_git/${repo}/pullrequest/${config.pullRequestId}?threadId=${thread.threadId}`;
}

function buildAutoFixSummary(
  config: ReviewerConfig,
  resolvedItems: ResolvedThreadItem[],
  activeThreads: ActiveThreadInfo[],
  modifiedFiles: string[],
  outcomes: ThreadOutcomeRecord[] = [],
  pushOccurred?: boolean,
): string {
  const resolvedWithThreads = resolvedItems
    .map((item) => {
      const thread = activeThreads.find(
        (t) => String(t.threadId) === String(item.threadId),
      );
      return { item, thread };
    })
    .filter((x) => x.thread != null);

  const repliedOutcomes = outcomes.filter((outcome) => outcome.outcome === 'reply-only');
  const skippedOutcomes = outcomes.filter((outcome) => outcome.outcome === 'skipped');
  const fileOf = (threadId: string): string => {
    const thread = activeThreads.find((t) => String(t.threadId) === String(threadId));
    return (thread?.filePath || '').replace(/^\/+/, '');
  };

  const lines: string[] = [];
  lines.push(AUTO_FIX_SUMMARY_MARKER);
  lines.push('');
  lines.push('## Auto-Fix Summary');
  lines.push('');
  lines.push(
    `The auto-fix workflow successfully applied **${resolvedWithThreads.length} fix(es)** across **${modifiedFiles.length} file(s)**.`,
  );
  lines.push('');

  lines.push('### Fixed');
  lines.push('');
  if (resolvedWithThreads.length === 0) {
    lines.push('- None.');
  } else {
    for (const { item, thread } of resolvedWithThreads) {
      const url = buildThreadUrl(config, thread!);
      const file = (thread!.filePath || '').replace(/^\/+/, '');
      const resolution = (item.note || '').replace(/\n/g, ' ');
      lines.push(
        `- Thread \`${thread!.threadId}\` — \`${file}\` — [discussion](${url})${resolution ? ` — ${resolution}` : ''}`,
      );
    }
  }
  lines.push('');

  lines.push('### Replied');
  lines.push('');
  if (repliedOutcomes.length === 0) {
    lines.push('- None.');
  } else {
    for (const outcome of repliedOutcomes) {
      lines.push(
        `- Thread \`${outcome.threadId}\` — \`${fileOf(outcome.threadId)}\` — \`${outcome.reasonCode}\` — open (unresolved)`,
      );
    }
  }
  lines.push('');

  lines.push('### Skipped');
  lines.push('');
  if (skippedOutcomes.length === 0) {
    lines.push('- None.');
  } else {
    for (const outcome of skippedOutcomes) {
      lines.push(
        `- Thread \`${outcome.threadId}\` — \`${fileOf(outcome.threadId)}\` — \`${outcome.reasonCode || 'unsafe-fix'}\``,
      );
    }
  }
  lines.push('');

  lines.push(...formatCommonAutoFixSections(modifiedFiles, pushOccurred ?? resolvedWithThreads.length > 0));
  return lines.join('\n');
}

function normalizeAutoFixSummaryBody(text: string): string {
  let body = stripAgenticBotTags(text);
  body = body.replace(AUTO_FIX_SUMMARY_MARKER, '');
  return body.replace(/\s+/g, ' ').trim();
}

export function testAutoFixSummaryAlreadyPosted(
  reviewContext: ReviewContextResult,
  _botTag: string,
  summaryText: string,
): boolean {
  const threads = reviewContext.allThreads;
  if (!threads) return false;

  const normalizedSummary = normalizeAutoFixSummaryBody(summaryText);

  for (const thread of threads.value) {
    if (thread.threadContext?.filePath) continue;

    for (const comment of thread.comments) {
      if (comment.isDeleted || !isAgenticReviewerComment(comment.content)) continue;
      if (!comment.content.includes(AUTO_FIX_SUMMARY_MARKER)) continue;

      if (normalizeAutoFixSummaryBody(comment.content) === normalizedSummary) {
        return true;
      }
    }
  }
  return false;
}

export interface AutoFixFlowResult {
  resolvedCount: number;
  /** Summed engine token metrics across every per-file engine.run call. */
  metrics: Record<string, number>;
  /** One outcome record per active thread evaluated, in active-thread order (spec 00008 AC1). */
  outcomes: ThreadOutcomeRecord[];
}

/** Builds the final per-thread outcome list; any thread without a recorded outcome falls back to skipped/unsafe-fix. */
function assembleOutcomes(
  activeThreads: ActiveThreadInfo[],
  outcomeByThreadId: Map<string, ThreadOutcomeRecord>,
): ThreadOutcomeRecord[] {
  return activeThreads.map(
    (thread) =>
      outcomeByThreadId.get(String(thread.threadId)) ?? {
        threadId: String(thread.threadId),
        outcome: 'skipped' as AutoFixOutcome,
        reasonCode: 'unsafe-fix' as AutoFixReasonCode,
      },
  );
}

/**
 * Posts drafted replies for `reply-only` outcomes (spec 00008 AC4/AC5),
 * tagged with `AUTO_FIX_REPLY_ONLY_MARKER` and leaving threads unresolved.
 * Failures surface as warnings only — they never fail a completed push —
 * but a reply that was not posted is downgraded to `skipped`/`unsafe-fix`
 * so neither the returned outcomes nor the summary claim it was replied.
 * Callers must invoke this only after commit/build/push/resolve succeed on
 * mixed runs (AC6), or directly when no thread was fixed.
 */
async function postReplyOnlyOutcomes(
  config: ReviewerConfig,
  provider: PlatformProvider,
  activeThreads: ActiveThreadInfo[],
  outcomeByThreadId: Map<string, ThreadOutcomeRecord>,
  logger: Logger,
): Promise<void> {
  const replyOutcomes = [...outcomeByThreadId.values()].filter(
    (outcome) => outcome.outcome === 'reply-only',
  );
  const markReplyNotPosted = (threadId: string): void => {
    outcomeByThreadId.set(threadId, {
      threadId,
      outcome: 'skipped',
      reasonCode: 'unsafe-fix',
    });
  };
  for (const outcome of replyOutcomes) {
    const thread = activeThreads.find((t) => String(t.threadId) === outcome.threadId);
    if (!thread || !outcome.replyBody) {
      logger.warn(
        `Reply-only comment failed for thread ${outcome.threadId} — no thread or drafted reply to post; marking skipped (warning only).`,
      );
      markReplyNotPosted(outcome.threadId);
      continue;
    }
    if (config.dryRun) {
      logger.info(`[dry-run] Reply-only comment would be posted on thread ${outcome.threadId}.`);
      continue;
    }
    const markedBody = outcome.replyBody.includes(AUTO_FIX_REPLY_ONLY_MARKER)
      ? outcome.replyBody
      : `${AUTO_FIX_REPLY_ONLY_MARKER}\n\n${outcome.replyBody}`;
    try {
      const posted = await provider.replyToThread?.(
        config.botTag,
        thread,
        markedBody,
        (msg) => logger.info(msg),
      );
      if (!posted) {
        logger.warn(
          `Reply-only comment failed for thread ${outcome.threadId} — warning only; the completed push is not failed.`,
        );
        markReplyNotPosted(outcome.threadId);
      }
    } catch (err: any) {
      logger.warn(
        `Reply-only comment failed for thread ${outcome.threadId}: ${err instanceof Error ? err.message : String(err)} — warning only; the completed push is not failed.`,
      );
      markReplyNotPosted(outcome.threadId);
    }
  }
}

function accumulateEngineMetrics(target: Record<string, number>, source: Record<string, number> | undefined): void {
  for (const [key, value] of Object.entries(source ?? {})) {
    target[key] = (target[key] ?? 0) + (value ?? 0);
  }
}

export async function runAutoFixFlow(
  config: ReviewerConfig,
  reviewContext: ReviewContextResult,
  provider: PlatformProvider,
  engine: ExecutionEngine,
  logger: Logger,
  changedFilesInput?: string[] | { allChangedFiles: string[] },
): Promise<AutoFixFlowResult> {
  const metrics: Record<string, number> = {};
  const activeThreads = getAutoFixThreads(reviewContext);
  if (activeThreads.length === 0) {
    logger.info('Nenhuma thread de review aberta (com arquivo/linha) para correção automática.');
    await tryRecoverPendingPush(config, reviewContext, provider, logger);
    return { resolvedCount: 0, metrics, outcomes: [] };
  }

  logger.info(`Total de threads ativas encontradas: ${activeThreads.length}`);

  // Deterministic pre-filter before any engine call (spec 00008 AC2/AC3).
  const changedFiles = normalizeChangedFiles(changedFilesInput);
  const outcomeByThreadId = new Map<string, ThreadOutcomeRecord>();
  const eligibleThreads: ActiveThreadInfo[] = [];
  for (const thread of activeThreads) {
    const reasonCode = preFilterReasonCode(thread, reviewContext, config.botTag, changedFiles);
    if (reasonCode) {
      outcomeByThreadId.set(String(thread.threadId), {
        threadId: String(thread.threadId),
        outcome: 'skipped',
        reasonCode,
      });
      logger.info(`Skipping thread ${thread.threadId} (${reasonCode}) without an engine call.`);
    } else {
      eligibleThreads.push(thread);
    }
  }

  if (eligibleThreads.length === 0) {
    logger.info('Nenhuma thread elegível para correção automática após o pré-filtro.');
    const outcomes = assembleOutcomes(activeThreads, outcomeByThreadId);
    // Skipped-only runs still surface their reason codes (spec 00008 AC8);
    // `postAutoFixSummary` dedupes identical summaries and honors dry-run.
    if (outcomes.some((o) => o.outcome === 'skipped')) {
      await postAutoFixSummary(
        config,
        reviewContext,
        provider,
        buildAutoFixSummary(config, [], activeThreads, [], outcomes, false),
        logger,
      );
    }
    return { resolvedCount: 0, metrics, outcomes };
  }

  // Agrupa as threads elegíveis por arquivo
  const threadsByFile = new Map<string, ActiveThreadInfo[]>();
  for (const thread of eligibleThreads) {
    if (!thread.filePath) continue;
    const list = threadsByFile.get(thread.filePath) || [];
    list.push(thread);
    threadsByFile.set(thread.filePath, list);
  }

  logger.info(`Arquivos a serem corrigidos: ${threadsByFile.size}`);

  // Carrega o prompt de AUTO_FIX
  const autoFixPromptPath = path.resolve(config.runnerRoot, 'skills', 'AUTO_FIX.md');
  if (!fs.existsSync(autoFixPromptPath)) {
    throw new Error(`Prompt do Auto-Fix não encontrado em: ${autoFixPromptPath}`);
  }
  const autoFixSystemPrompt = fs.readFileSync(autoFixPromptPath, 'utf8');

  const resolvedItems: ResolvedThreadItem[] = [];
  const modifiedFiles: string[] = [];
  const filePaths = Array.from(threadsByFile.keys());
  const fileResults: FileFixResult[] = [];

  for (const filePath of filePaths) {
    const threads = threadsByFile.get(filePath)!;
    const relativePath = filePath.replace(/^\/+/, '');
    const fullFilePath = path.resolve(config.repoRoot, relativePath);

    // Validação de segurança contra Directory Traversal
    const rel = path.relative(path.resolve(config.repoRoot), fullFilePath);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      logger.error(`Acesso fora do repositório bloqueado: ${filePath}`);
      continue;
    }

    if (!fs.existsSync(fullFilePath)) {
      logger.error(`Arquivo não encontrado para correção: ${filePath} (caminho resolvido: ${fullFilePath})`);
      continue;
    }

    const fileContent = fs.readFileSync(fullFilePath, 'utf8');
    const threadListText = threads
      .map((t) => {
        const base = t.description || t.summary;
        // Providers embed follow-ups in `description`; append any still
        // missing (fallback contexts) so a human answer that re-enabled
        // evaluation reaches the subagent instead of the stale root alone.
        const missingFollowUps = getThreadFollowUpTexts(t, reviewContext).filter(
          (text) => !base.includes(text),
        );
        const followUpSection =
          missingFollowUps.length > 0
            ? `\n\nFollow-up comments:\n${missingFollowUps.map((text) => `- ${text}`).join('\n')}`
            : '';
        return `### Thread ${t.threadId} (linha ${t.lineNumber})\n${base}${followUpSection}`;
      })
      .join('\n\n');

    const prompt = `${autoFixSystemPrompt}

---
## Arquivo a ser modificado:
Caminho: ${filePath}

Conteúdo Atual do Arquivo:
\`\`\`
${fileContent}
\`\`\`

---
## Threads abertas neste arquivo (analise cada descrição em profundidade):
${threadListText}

Retorne o JSON com \`replacements\`, \`resolvedThreads\` (explicação detalhada por thread corrigida) e \`outcomes\` (um outcome + reasonCode por thread avaliada; \`reply-only\` carrega \`replyBody\`).
`;

    logger.info(`Disparando subagente de correção para o arquivo: ${filePath}`);
    try {
      const result = await engine.run(
        config,
        {
          name: `autofix-${path.basename(filePath)}`,
          prompt,
        },
        logger,
      );
      accumulateEngineMetrics(metrics, result.metrics);

      const jsonText = extractJsonFromAgentOutput(result.fullText);
      if (!jsonText) {
        logger.error(`Falha ao extrair JSON da resposta do agente para o arquivo: ${filePath}`);
        continue;
      }

      const parsed = JSON.parse(jsonText) as AutoFixAgentResponse;

      // Record validated reply-only/skipped outcomes even when no replacement is applied.
      collectAgentOutcomes(parsed, threads, outcomeByThreadId);

      if (!parsed.replacements || !Array.isArray(parsed.replacements)) {
        logger.error(`Formato de replacements inválido retornado para o arquivo: ${filePath}`);
        continue;
      }

      if (parsed.replacements.length === 0) {
        logger.warn(`Nenhuma substituição retornada para o arquivo: ${filePath}.`);
        continue;
      }

      let updatedContent: string;
      try {
        updatedContent = applyReplacements(fileContent, parsed.replacements);
      } catch (err: any) {
        logger.error(`Erro ao aplicar substituições em ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }

      if (updatedContent === fileContent) {
        logger.warn(`Substituições idempotentes retornadas para o arquivo: ${filePath}.`);
        continue;
      }

      const localResolvedItems = buildResolvedItemsFromAgent(threads, parsed, config.dryRun);

      const verifiedResolvedItems = localResolvedItems.filter((item) => {
        const thread = threads.find(
          (t) =>
            (Number.isNaN(Number(item.threadId)) ? item.threadId : Number(item.threadId)) ===
            (Number.isNaN(Number(t.threadId)) ? t.threadId : Number(t.threadId)),
        );
        if (!thread) return false;
        if (
          !isThreadLineModified(fileContent, updatedContent, thread.lineNumber, parsed.replacements)
        ) {
          logger.warn(
            `Thread ${thread.threadId} declarada resolvida mas linha ${thread.lineNumber} não foi alterada — ignorada.`,
          );
          return false;
        }
        return true;
      });

      // Mixed-file guard (spec 00008 AC4/INV1): replacements may only touch
      // verified fixed threads. Any other thread anchored in this file —
      // reply-only, agent-skipped, pre-filtered, or with no outcome — whose
      // line changed discards the whole file change.
      const verifiedThreadIds = new Set(verifiedResolvedItems.map((item) => String(item.threadId)));
      const touchedNonFixed = activeThreads.filter(
        (t) =>
          normalizeRepoPath(t.filePath) === normalizeRepoPath(filePath) &&
          !verifiedThreadIds.has(String(t.threadId)) &&
          isThreadLineModified(fileContent, updatedContent, t.lineNumber, parsed.replacements),
      );
      if (touchedNonFixed.length > 0) {
        logger.warn(
          `Replacements touch non-fixed thread(s) ${touchedNonFixed.map((t) => t.threadId).join(', ')} in ${filePath} — change discarded.`,
        );
        for (const t of touchedNonFixed) {
          if (threads.some((eligible) => String(eligible.threadId) === String(t.threadId))) {
            outcomeByThreadId.delete(String(t.threadId));
          }
        }
        continue;
      }

      if (verifiedResolvedItems.length === 0) {
        logger.warn(
          `Arquivo ${filePath} alterado mas nenhuma thread confirmada após verificação determinística — correção descartada.`,
        );
        continue;
      }

      if (config.dryRun) {
        logger.info(`[dry-run] Simulando ${parsed.replacements.length} substituição(ões) em ${filePath}.`);
      } else {
        logger.info(`Aplicando correções no arquivo local: ${filePath}`);
        fs.writeFileSync(fullFilePath, updatedContent, 'utf8');
      }

      for (const item of verifiedResolvedItems) {
        outcomeByThreadId.set(String(item.threadId), {
          threadId: String(item.threadId),
          outcome: 'fixed',
          reasonCode: '',
        });
      }

      fileResults.push({ relativePath, resolvedItems: verifiedResolvedItems });
    } catch (err: any) {
      logger.error(`Erro ao executar correção para o arquivo ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  for (const result of fileResults) {
    modifiedFiles.push(result.relativePath);
    resolvedItems.push(...result.resolvedItems);
  }

  if (resolvedItems.length === 0) {
    const hasReplyOnly = [...outcomeByThreadId.values()].some(
      (outcome) => outcome.outcome === 'reply-only',
    );
    if (!hasReplyOnly) {
      logger.info('Nenhuma correção foi aplicada com sucesso.');
      const outcomes = assembleOutcomes(activeThreads, outcomeByThreadId);
      // Agent-skipped-only runs surface their reason codes too (AC8); no push
      // occurred, so the summary omits the review-round trigger note.
      if (outcomes.some((o) => o.outcome === 'skipped')) {
        await postAutoFixSummary(
          config,
          reviewContext,
          provider,
          buildAutoFixSummary(config, [], activeThreads, [], outcomes, false),
          logger,
        );
      }
      return { resolvedCount: 0, metrics, outcomes };
    }
    // Reply-only run without fixes (spec 00008): no commit, build, resolution,
    // or push — post the drafted replies and the summary directly.
    logger.info('Sem correções aplicadas; publicando respostas reply-only diretamente.');
    await postReplyOnlyOutcomes(config, provider, activeThreads, outcomeByThreadId, logger);
    const outcomes = assembleOutcomes(activeThreads, outcomeByThreadId);
    const summary = buildAutoFixSummary(config, resolvedItems, activeThreads, modifiedFiles, outcomes, false);
    await postAutoFixSummary(config, reviewContext, provider, summary, logger);
    return { resolvedCount: 0, metrics, outcomes };
  }

  // commit local → build → push → fechar threads com explicação detalhada → replies reply-only
  logger.section('Consolidando alterações com Git (commit local)');
  const resolvedThreadIds = resolvedItems.map((item) => String(item.threadId));
  const commitSuccess = await commitAutoFixChanges(config, logger, modifiedFiles, resolvedThreadIds);
  if (!commitSuccess) {
    logger.info('Commit local não realizado; abortando build, resolução e push.');
    // No commit/push/resolution happened and no reply was posted: recorded
    // `fixed`/`reply-only` outcomes would falsely claim delivery. Drop them
    // so `assembleOutcomes` falls back to skipped/unsafe-fix for those
    // threads; `skipped` classifications needed no delivery and stand.
    for (const [id, outcome] of outcomeByThreadId) {
      if (outcome.outcome !== 'skipped') outcomeByThreadId.delete(id);
    }
    return { resolvedCount: 0, metrics, outcomes: assembleOutcomes(activeThreads, outcomeByThreadId) };
  }

  logger.section('Validando build após commit local');
  const buildOk = await runAutoFixBuild(config, logger);
  if (!buildOk) {
    throw new Error(
      'Gate cooperativo: build falhou após commit local — resolução e push abortados.',
    );
  }

  logger.section('Push das alterações (antes da resolução)');
  const pushed = await pushAutoFixChanges(config, logger);
  if (!pushed) {
    throw new Error(
      'Gate cooperativo: push falhou — resolução de threads e replies abortados. Commit local preservado para nova tentativa.',
    );
  }

  logger.section('Fechando threads corrigidas na PR');
  let actualResolvedCount = 0;
  if (config.dryRun) {
    logger.info(`[dry-run] Simulando resolução de ${resolvedItems.length} thread(s).`);
    const simulated = simulateThreadResolution(
      activeThreads,
      reviewContext.pendingThreads ?? [],
      resolvedItems,
    );
    actualResolvedCount = simulated.resolvedCount;
    reviewContext.pendingThreads = simulated.pendingThreads;
  } else {
    const resolvedCount = await provider.resolvePullRequestReviewThreads(
      config.botTag,
      activeThreads,
      resolvedItems,
      (msg) => logger.info(msg),
    );
    actualResolvedCount = resolvedCount;
    logger.info(`Total de threads resolvidas: ${resolvedCount}/${resolvedItems.length}`);

    if (resolvedCount < resolvedItems.length) {
      logger.warn(
        'Gate cooperativo: resolução incompleta após push bem-sucedido — replies e sumário abortados. ' +
          'O commit já está no remoto; corrija token/permissões ou resolva manualmente (skill solve-pr).',
      );
      // The push delivered the code fix, so `fixed` stands; but no reply-only
      // reply was posted on this path, so drop those outcomes to fall back
      // to skipped/unsafe-fix instead of claiming a reply that never posted.
      for (const [id, outcome] of outcomeByThreadId) {
        if (outcome.outcome === 'reply-only') outcomeByThreadId.delete(id);
      }
      return { resolvedCount, metrics, outcomes: assembleOutcomes(activeThreads, outcomeByThreadId) };
    }

    if (Array.isArray(reviewContext.pendingThreads)) {
      reviewContext.pendingThreads = reviewContext.pendingThreads.filter(
        (thread) => !resolvedThreadIds.includes(String(thread.threadId)),
      );
    }
  }

  // Reply-only replies post strictly after a successful push and resolution
  // (spec 00008 AC6): build/push failures above throw before any reply is
  // posted or any thread is resolved.
  await postReplyOnlyOutcomes(config, provider, activeThreads, outcomeByThreadId, logger);

  const outcomes = assembleOutcomes(activeThreads, outcomeByThreadId);
  const summary = buildAutoFixSummary(config, resolvedItems, activeThreads, modifiedFiles, outcomes, true);
  await postAutoFixSummary(config, reviewContext, provider, summary, logger);
  return { resolvedCount: actualResolvedCount, metrics, outcomes };
}


