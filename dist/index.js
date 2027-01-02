import { evaluateGate, formatGateSummary } from './ado/gate.js';
import { applyMinorCap, getCodeReviewPostingPlan, getNewReviewsFromPlan, parseCodeReviewResponse, shouldPostReviewSummary, simulateThreadResolution, } from './ado/post-comments.js';
import { buildSafeOutputOptions } from './ado/safe-outputs.js';
import { filterGatePendingThreads } from './ado/review-context.js';
import { buildReviewReport, writeReviewReport } from './ado/review-report.js';
import { decideRoundEscalation, hasIntroducedOpenIssues, splitReviewsForEscalation, } from './ado/round-state.js';
import { runCodeReviewAgent } from './agent/runner.js';
import { runReviewArtifacts } from './agent/artifact-runner.js';
import { EMPTY_METRICS, ENGINE_METRIC_KEYS } from './engine/types.js';
import { getEngine } from './engine/index.js';
import { loadConfig, ProjectValidationError } from './config.js';
import { buildDiffPromptSection } from './git/diff-prompt.js';
import { formatDiffSizeKb, getAllChangedPathsIncludingDeletions, getDiffBreakdown, getDiffFileSummaries, getDiffPatch, prepareLocalReviewWorkspace, } from './git/diff.js';
import { createLogger } from './logger.js';
import { parseAgentReviewOutput } from './parser/review-response.js';
import { buildRulesMap } from './project/rules-map.js';
import { findChangedPolicyFiles, loadBaseRefFile, loadReviewPolicy, policyChangeModeNote, } from './project/review-policy.js';
import { formatCommentForPosting } from './ado/format-thread.js';
import { getProvider } from './provider/index.js';
import { runParallelReview, warnIfSingleSessionPromptExceedsTokenBudget, } from './orchestrator/parallel-runner.js';
import { runAutoFixFlow } from './orchestrator/autofix-runner.js';
import { verifyReviews } from './orchestrator/verification.js';
function logDiffFileSummaries(logger, title, summaries) {
    logger.info(`${title}: ${summaries.length}`);
    if (summaries.length === 0) {
        logger.info('  (nenhum)');
        return;
    }
    for (let i = 0; i < summaries.length; i++) {
        const { file, sizeBytes } = summaries[i];
        logger.info(`  ${i + 1}. ${file} (${formatDiffSizeKb(sizeBytes)})`);
    }
}
/** Sums verifier metrics into run totals per key, recomputing total_tokens. */
function sumRunMetrics(base, extra) {
    const totalOf = (m) => {
        const total = m[ENGINE_METRIC_KEYS.totalTokens] ?? 0;
        if (total > 0)
            return total;
        return (m[ENGINE_METRIC_KEYS.inputTokens] ?? 0) + (m[ENGINE_METRIC_KEYS.outputTokens] ?? 0);
    };
    const summed = { ...base };
    for (const [key, value] of Object.entries(extra)) {
        summed[key] = (summed[key] ?? 0) + (value ?? 0);
    }
    summed[ENGINE_METRIC_KEYS.totalTokens] = totalOf(base) + totalOf(extra);
    return summed;
}
function formatElapsedMs(ms) {
    if (ms < 1000)
        return `${ms.toFixed(0)}ms`;
    if (ms < 60_000)
        return `${(ms / 1000).toFixed(1)}s`;
    const mins = Math.floor(ms / 60_000);
    const secs = ((ms % 60_000) / 1000).toFixed(0);
    return `${mins}m${secs}s`;
}
async function main() {
    const startTime = performance.now();
    const config = loadConfig();
    const logger = createLogger(config.verbose);
    logger.section(`${config.botTag}`);
    logger.info(`Modo: ${config.dryRun ? 'DRY-RUN' : 'PIPELINE'}`);
    logger.info(`Model: ${config.model}`);
    if (config.variant) {
        logger.info(`Variant: ${config.variant}`);
    }
    logger.info(`Engine: ${config.engine}`);
    const stackSourceLabel = config.stackSource === 'cli'
        ? 'configurada via CLI'
        : config.stackSource === 'env'
            ? 'configurada via env'
            : config.stackSource === 'detected'
                ? 'autodetectada'
                : 'fallback padrão';
    logger.info(`Stack: ${config.stack} (${stackSourceLabel})`);
    logger.info(`Score mínimo para threads: ${config.scoreMin}`);
    logger.info(`Source: ${config.sourceBranch} → Target: ${config.targetBranch}`);
    logger.info(`Repository Root: ${config.repoRoot}`);
    logger.info(`Code-review skill: ${config.skillPath}`);
    logger.info(`System-prompt path: ${config.systemPromptPath}`);
    logger.info(`Include Patterns: ${JSON.stringify(config.includePatterns)}`);
    logger.info(`Exclude Patterns: ${JSON.stringify(config.excludePatterns)}`);
    if (config.includeUncommitted) {
        logger.info('Diff uncommitted: SIM (working tree vs HEAD incluído no escopo)');
    }
    if (config.seedTest) {
        logger.info('Modo: SEED TEST (validação local de detecção)');
    }
    if (config.pullRequestId) {
        logger.info(`Pull Request ID: #${config.pullRequestId}` +
            (config.pullRequestIdSource ? ` (fonte: ${config.pullRequestIdSource})` : ''));
        logger.info(`ADO Context: org=${config.organization}, project=${config.project}, repo=${config.repositoryName}`);
    }
    logger.section('Preparando repositório local');
    const gitContext = prepareLocalReviewWorkspace(config.repoRoot, config.sourceBranch, config.targetBranch, (msg) => logger.info(msg));
    gitContext.includeUncommitted = config.includeUncommitted;
    const diffOptions = { includeUncommitted: config.includeUncommitted };
    const diffStats = getDiffBreakdown(config.repoRoot, gitContext.diffRange, config.includePatterns, config.excludePatterns, diffOptions);
    logger.section('Git diff — comparação de branches');
    logger.info(`Range: ${gitContext.diffRange}${config.includeUncommitted ? ' + working tree (uncommitted)' : ''} (${config.sourceBranch} → ${config.targetBranch})`);
    const filteredDiffOptions = { ...diffOptions, files: diffStats.filteredFiles };
    const diffFileSummaries = getDiffFileSummaries(config.repoRoot, gitContext.diffRange, filteredDiffOptions);
    logger.info(`Arquivos alterados (pré-filtro): ${diffStats.allChangedFiles.length}`);
    logDiffFileSummaries(logger, 'Arquivos elegíveis (pós-filtro)', diffFileSummaries);
    logger.info(`${diffStats.fileCount} arquivo(s) elegível(is) no diff.`);
    // Base-ref review policy: loaded only after gitContext.targetRef is resolved,
    // and policy-change detection reads pre-filter AMRD candidates (INV1).
    const reviewPolicy = await loadReviewPolicy(config.repoRoot, gitContext.targetRef, config.reviewPolicyRef ?? 'base');
    if (reviewPolicy.warning) {
        logger.warn(reviewPolicy.warning);
    }
    if (reviewPolicy.present) {
        logger.info(`Review policy: REVIEW.md from ${reviewPolicy.sourceRef} (sha256:${reviewPolicy.sha256.slice(0, 12)})`);
    }
    else {
        logger.info('Review policy: none');
    }
    // Policy-change detection uses a dedicated AMRD candidate list (deletions
    // and both rename sides included); the review-scope diff above is unchanged.
    const policyCandidateFiles = getAllChangedPathsIncludingDeletions(config.repoRoot, gitContext.diffRange, { includeUncommitted: config.includeUncommitted });
    for (const changedPolicyFile of findChangedPolicyFiles(policyCandidateFiles, config.customPromptPath)) {
        logger.warn(`⚠ WARNING: review policy file changed in PR (pre-filter diff): ${changedPolicyFile} — ` +
            policyChangeModeNote(config.reviewPolicyRef ?? 'base'));
    }
    if (config.reviewPolicyRef === 'base' && config.customPromptPath) {
        const customPolicy = await loadBaseRefFile(config.repoRoot, gitContext.targetRef, config.customPromptPath, 'base');
        if (customPolicy.warning && !reviewPolicy.warning) {
            logger.warn(customPolicy.warning);
        }
        if (customPolicy.present) {
            logger.info(`Review policy: custom prompt ${config.customPromptPath} from ${customPolicy.sourceRef} (sha256:${customPolicy.sha256.slice(0, 12)})`);
        }
        // Never fall back to the PR-head working-tree copy in base mode.
        config.customPromptContent = customPolicy.present ? customPolicy.content : undefined;
    }
    else if (config.reviewPolicyRef === 'head' && config.customPromptPath && config.customPromptContent) {
        const { createHash } = await import('node:crypto');
        const hash = createHash('sha256').update(config.customPromptContent, 'utf8').digest('hex').slice(0, 12);
        logger.warn(`Review policy: custom prompt ${config.customPromptPath} loaded from working tree (head mode, sha256:${hash})`);
    }
    const diffSection = buildDiffPromptSection(config.repoRoot, gitContext.diffRange, diffStats.filteredFiles, diffOptions, config.diffMaxBytes);
    const scopedDiffText = getDiffPatch(config.repoRoot, gitContext.diffRange, filteredDiffOptions);
    const safeOutputOptions = buildSafeOutputOptions(config, scopedDiffText);
    if (diffSection.mode !== 'empty') {
        logger.info(`Diff no prompt: modo=${diffSection.mode}, ${formatDiffSizeKb(diffSection.totalBytes)}, ` +
            `${diffSection.includedFiles} arquivo(s) incluído(s)` +
            (diffSection.omittedFiles > 0 ? `, ${diffSection.omittedFiles} omitido(s)` : ''));
    }
    const rulesMap = buildRulesMap(config.repoRoot, diffStats.filteredFiles);
    if (rulesMap.uniqueRules.length > 0) {
        logger.info(`Rules pré-mapeadas: ${rulesMap.uniqueRules.length}`);
    }
    const provider = getProvider(config);
    await provider.initialize(config, logger);
    const isAdo = config.provider === 'azuredevops';
    const hasContext = isAdo
        ? Boolean(config.organization && config.project && config.repositoryName && config.pullRequestId > 0)
        : Boolean(config.organization && config.repositoryName && config.pullRequestId > 0);
    // Machine-readable review report (spec 00009): opt-in via --report-path /
    // AGENTIC_CODE_REVIEWERS_REPORT_PATH (CLI > env, resolved in loadConfig).
    // Fail-open: a write failure warns and never changes the run outcome or exit
    // code; no path configured writes nothing. Emitted on every completed-run
    // exit below (zero-diff, auto-fix, artifacts-only, and the normal tail).
    const emitReviewReport = (overrides = {}) => {
        if (!config.reportPath)
            return;
        try {
            const gate = overrides.gate ?? evaluateGate({ newReviews: [], resolvedCount: 0, pendingThreads: [] });
            const report = buildReviewReport({
                generatedAt: new Date().toISOString(),
                dryRun: config.dryRun,
                provider: config.provider,
                engine: config.engine,
                model: config.model,
                variant: config.variant ?? null,
                botTag: config.botTag,
                pullRequestId: config.pullRequestId,
                reviewLevel: config.reviewLevel ?? 'standard',
                policyHash: reviewPolicy.present ? reviewPolicy.sha256 : null,
                policyRef: reviewPolicy.sourceRef || undefined,
                gate,
                funnel: overrides.funnel ?? null,
                round: overrides.round ?? { current: 0, max: config.maxRounds, escalated: false, suppressedCount: 0 },
                suppressedMinorCount: overrides.suppressedMinorCount ?? 0,
                metrics: overrides.metrics ?? {},
                elapsedMs: Math.round(performance.now() - startTime),
                newReviews: overrides.newReviews ?? [],
                pendingThreads: overrides.pendingThreads ?? [],
                resolvedCount: overrides.resolvedCount ?? 0,
            });
            writeReviewReport(config.reportPath, report);
            logger.info(`Review report written: ${config.reportPath} (schemaVersion: ${report.schemaVersion}, verdict: ${report.verdict})`);
        }
        catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            logger.warn(`Failed to write review report to ${config.reportPath}: ${message} — continuing without report; run outcome and exit code unchanged.`);
        }
    };
    if (diffStats.fileCount === 0 && !hasContext) {
        logger.warn('Nenhum arquivo elegível e sem contexto configurado. Encerrando.');
        emitReviewReport();
        return;
    }
    if (diffStats.fileCount === 0) {
        logger.warn('Nenhum arquivo elegível no diff — pulando agente; avaliando gate.');
    }
    if (diffStats.fileCount > 20) {
        logger.warn(`PR grande: ${diffStats.fileCount} arquivos elegíveis — revisão completa em todas as fases.`);
    }
    let reviewContext = {
        existingKeys: new Map(),
        contextForLlm: '',
        fileReviewThreads: [],
        allThreads: null,
        pendingThreads: [],
    };
    let workItemContext = '';
    let prDescriptionContext = '';
    if (hasContext) {
        logger.section(`Coletando contexto ${isAdo ? 'Azure DevOps' : 'GitHub'}`);
        const [workItems, prContext, prDetails] = await Promise.all([
            provider.getPullRequestWorkItemContext(10, (msg) => logger.info(msg)),
            provider.getPullRequestReviewContext(config.botTag, (msg) => logger.info(msg)),
            provider.getPullRequestContext((msg) => logger.info(msg)),
        ]);
        workItemContext = workItems.contextForLlm;
        reviewContext = prContext;
        prDescriptionContext = prDetails.contextForLlm;
    }
    const engine = getEngine(config);
    if (config.autoFix) {
        logger.section('Iniciando fluxo Auto-Fix');
        const { resolvedCount: autoFixResolvedCount, metrics: autoFixMetrics } = await runAutoFixFlow(config, reviewContext, provider, engine, logger, diffStats.allChangedFiles);
        if (!config.dryRun && hasContext && autoFixResolvedCount > 0) {
            reviewContext = await provider.getPullRequestReviewContext(config.botTag, (msg) => logger.debug(msg));
        }
        const autoFixPending = filterGatePendingThreads(reviewContext.pendingThreads);
        const priorRoundState = provider.parseRoundStateFromThreads(reviewContext.allThreads, config.botTag);
        emitReviewReport({
            gate: evaluateGate({
                newReviews: [],
                resolvedCount: autoFixResolvedCount,
                pendingThreads: autoFixPending,
            }),
            round: { current: priorRoundState.round, max: config.maxRounds, escalated: false, suppressedCount: 0 },
            suppressedMinorCount: 0,
            metrics: autoFixMetrics,
            pendingThreads: autoFixPending,
            resolvedCount: autoFixResolvedCount,
        });
        return;
    }
    let artifactMetrics = {};
    if (config.generateCommitMessage || config.generatePrDescription) {
        artifactMetrics = await runReviewArtifacts(config, {
            workItemContext,
            prDescriptionContext,
            existingReviewContext: reviewContext.contextForLlm,
            rulesContext: rulesMap.contextForPrompt,
            diffSection,
            diffStats,
            gitContext,
            reviewPolicyContext: reviewPolicy,
        }, engine, logger, {
            commitMessage: config.generateCommitMessage,
            prDescription: config.generatePrDescription,
        });
        if (config.artifactsOnly) {
            logger.section('Concluído (artifacts-only)');
            const artifactsPending = filterGatePendingThreads(reviewContext.pendingThreads);
            const priorRoundState = provider.parseRoundStateFromThreads(reviewContext.allThreads, config.botTag);
            emitReviewReport({
                gate: evaluateGate({ newReviews: [], resolvedCount: 0, pendingThreads: artifactsPending }),
                round: { current: priorRoundState.round, max: config.maxRounds, escalated: false, suppressedCount: 0 },
                suppressedMinorCount: 0,
                metrics: artifactMetrics,
                pendingThreads: artifactsPending,
            });
            return;
        }
    }
    const agentStartTime = performance.now();
    if (diffStats.fileCount > 0 && config.pullRequestId > 0 && !hasContext) {
        logger.info(`Iniciando revisão somente leitura da PR #${config.pullRequestId}.`);
    }
    const promptContext = {
        workItemContext,
        prDescriptionContext,
        existingReviewContext: reviewContext.contextForLlm,
        rulesContext: rulesMap.contextForPrompt,
        diffSection,
        diffStats,
        gitContext,
        reviewPolicyContext: reviewPolicy,
    };
    // Default runs (parallelChunks <= 1) take the single-session branch below
    // and never reach runParallelReview's preflight warning, so emit it here.
    if (diffStats.fileCount > 0 && config.parallelChunks <= 1) {
        warnIfSingleSessionPromptExceedsTokenBudget(config.maxTokensPerRun ?? 0, promptContext, logger);
    }
    const agentResult = diffStats.fileCount > 0
        ? config.parallelChunks > 1
            ? await runParallelReview(config, promptContext, engine, logger, {
                parallelChunks: config.parallelChunks,
                filteredFiles: diffStats.filteredFiles,
                diffRange: gitContext.diffRange,
                diffOptions,
            })
            : await runCodeReviewAgent(config, promptContext, engine, logger)
        : {
            fullText: '{"reviews":[],"resolvedThreads":[],"reviewSummary":""}',
            sessionId: 'skipped',
            runId: 'no-diff',
            status: 'skipped',
            metrics: EMPTY_METRICS,
        };
    const agentElapsed = performance.now() - agentStartTime;
    if (diffStats.fileCount === 0) {
        logger.section('Processando resposta do agente');
        logger.info('Agente omitido — diff vazio com contexto ADO.');
    }
    else {
        logger.section('Processando resposta do agente');
        logger.info(`Tempo do agente: ${formatElapsedMs(agentElapsed)}`);
    }
    const rawResponse = parseAgentReviewOutput(agentResult.fullText);
    const parsed = parseCodeReviewResponse(rawResponse, config.scoreMin, safeOutputOptions);
    logger.info(`Reviews: ${parsed.reviews.length}`);
    logger.info(`Resolved threads (agent): ${parsed.resolvedThreads.length}`);
    logger.info(`Has critical: ${parsed.hasCriticalReviews}`);
    for (const review of parsed.reviews) {
        if (review.score != null) {
            logger.debug(`  [${review.severity}] score=${review.score} action=${review.developerAction} ${review.fileName}:${review.lineNumber}`);
        }
    }
    if (parsed.reviewSummary) {
        logger.info(`Review summary: ${parsed.reviewSummary.slice(0, 120)}...`);
    }
    let resolvedCount = 0;
    let postedReviews = [];
    let pendingThreads = [...reviewContext.pendingThreads];
    const gatePendingBeforePost = filterGatePendingThreads(reviewContext.pendingThreads);
    const wouldPostReviewsPre = getNewReviewsFromPlan(getCodeReviewPostingPlan(parsed).reviewsJson, reviewContext.existingKeys, config.scoreMin);
    // Funnel (AC5): clone the deterministic counts from parsing on a copy owned
    // by this run; dedup/escalation/verification/posted stages fill in below.
    const funnel = { ...parsed.funnel, dropReasons: { ...parsed.funnel.dropReasons } };
    funnel.deduped = funnel.publishable - wouldPostReviewsPre.length;
    // Frente C — orçamento de rodadas + escalonamento (garantia de convergência).
    const priorRoundState = provider.parseRoundStateFromThreads(reviewContext.allThreads, config.botTag);
    const currentRound = hasContext ? priorRoundState.round + 1 : 0;
    const hasOpenIssues = hasIntroducedOpenIssues(wouldPostReviewsPre, gatePendingBeforePost);
    const escalate = decideRoundEscalation({ currentRound, maxRounds: config.maxRounds, hasOpenIssues });
    let effectiveParsed = parsed;
    let suppressedCount = 0;
    let suppressedMinorCount = 0;
    if (escalate) {
        const split = splitReviewsForEscalation(parsed.reviews);
        suppressedCount = split.suppressed.length;
        suppressedMinorCount = split.suppressed.filter((review) => (review.kind ?? (review.severity === 'suggestion' ? 'minor' : 'important')) === 'minor').length;
        effectiveParsed = {
            ...parsed,
            reviews: split.kept,
            reviewsJson: JSON.stringify({ reviews: split.kept }),
            hasCriticalReviews: split.kept.some((review) => review.severity === 'critical'),
            reviewSummary: '',
        };
        logger.warn(`Escalonamento: rodada ${currentRound} > limite ${config.maxRounds}. ` +
            `Suprimindo ${suppressedCount} apontamento(s) não-crítico(s); mantendo apenas critical. Revisão humana recomendada.`);
    }
    funnel.escalationSuppressed = suppressedCount;
    let wouldPostReviews = escalate
        ? getNewReviewsFromPlan(getCodeReviewPostingPlan(effectiveParsed).reviewsJson, reviewContext.existingKeys, config.scoreMin)
        : wouldPostReviewsPre;
    funnel.netNew = wouldPostReviews.length;
    // Minor cap (spec 00006 AC5): trim net-new minors after dedup/escalation,
    // before verification and posting; suppressed minors are recorded in the
    // report's suppressedMinorCount (same counter as escalation suppression).
    const minorCapResult = applyMinorCap(wouldPostReviews, config.maxMinor ?? 0);
    if (minorCapResult.suppressedMinorCount > 0) {
        suppressedMinorCount += minorCapResult.suppressedMinorCount;
        logger.warn(`Minor cap: suppressed ${minorCapResult.suppressedMinorCount} net-new minor finding(s) (maxMinor=${config.maxMinor ?? 0}).`);
        wouldPostReviews = minorCapResult.reviews;
        funnel.netNew = wouldPostReviews.length;
        effectiveParsed = {
            ...effectiveParsed,
            reviews: minorCapResult.reviews,
            reviewsJson: JSON.stringify({ reviews: minorCapResult.reviews }),
            hasCriticalReviews: minorCapResult.reviews.some((review) => review.severity === 'critical'),
        };
    }
    // Verification pass (AC1-AC3): opt-in, over net-new findings only, after
    // dedup/escalation and strictly before any thread posting. Zero candidates
    // short-circuit inside the verifier with no engine session (INV2).
    let runMetrics = { ...agentResult.metrics };
    if (Object.keys(artifactMetrics).length > 0) {
        runMetrics = sumRunMetrics(runMetrics, artifactMetrics);
    }
    if (config.verifyFindings && wouldPostReviews.length > 0) {
        const verification = await verifyReviews(config, engine, logger, wouldPostReviews, promptContext);
        runMetrics = sumRunMetrics(runMetrics, verification.metrics);
        funnel.verified = verification.confirmed.length;
        funnel.unverified = verification.unverified.length;
        funnel.dropped = verification.dropped.length;
        for (const droppedEntry of verification.dropped) {
            funnel.dropReasons[droppedEntry.reasonCode] =
                (funnel.dropReasons[droppedEntry.reasonCode] ?? 0) + 1;
        }
        if (verification.dropped.length > 0) {
            const droppedIndices = new Set(verification.dropped.map((d) => d.index));
            for (const dropped of verification.dropped) {
                logger.warn(`Verification dropped ${dropped.review.fileName}:${dropped.review.lineNumber} ` +
                    `[${dropped.review.severity}] reasonCode=${dropped.reasonCode}`);
            }
            const kept = wouldPostReviews.filter((_, index) => !droppedIndices.has(index));
            wouldPostReviews = kept;
            effectiveParsed = {
                ...effectiveParsed,
                reviews: kept,
                reviewsJson: JSON.stringify({ reviews: kept }),
                hasCriticalReviews: kept.some((review) => review.severity === 'critical'),
            };
        }
        if (verification.unverified.length > 0) {
            logger.warn(`Verification left ${verification.unverified.length} candidate(s) unverified; publishing them unchanged.`);
        }
    }
    const isDryRunOrNoContext = config.dryRun || !hasContext;
    if (isDryRunOrNoContext) {
        logger.section(config.dryRun ? 'DRY-RUN — JSON que seria publicado' : 'LOG-ONLY — JSON que seria publicado');
        console.log(JSON.stringify(rawResponse, null, 2));
        postedReviews = wouldPostReviews;
        // F3: Dry-run preview formatado
        if (wouldPostReviews.length > 0) {
            logger.section(config.dryRun ? 'DRY-RUN — Preview das threads' : 'LOG-ONLY — Preview das threads');
            for (const review of wouldPostReviews) {
                const formatted = formatCommentForPosting(review, config.botTag, config.provider === 'github');
                logger.info(`\n┌─ ${review.fileName}:${review.lineNumber} [${review.severity}] score=${review.score ?? '?'}`);
                logger.info(`│ ${formatted.split('\n').join('\n│ ')}`);
                logger.info('└─');
            }
        }
        if (hasContext) {
            const simulated = simulateThreadResolution(reviewContext.fileReviewThreads, pendingThreads, parsed.resolvedThreads);
            resolvedCount = simulated.resolvedCount;
            pendingThreads = simulated.pendingThreads;
            if (resolvedCount > 0) {
                logger.info(`[dry-run] Simulando resolução/recuperação: ${resolvedCount} thread(s) removida(s) do gate pendente.`);
            }
            if (currentRound > 0 && hasOpenIssues) {
                logger.info(`[dry-run] Rodada ${currentRound}${config.maxRounds > 0 ? `/${config.maxRounds}` : ''}` +
                    (escalate ? ` — ESCALONAMENTO (suprimiria ${suppressedCount} não-crítico(s); revisão humana).` : '.'));
            }
            else if (currentRound > 0 &&
                !hasOpenIssues &&
                !escalate &&
                (wouldPostReviewsPre.length > 0 || gatePendingBeforePost.length > 0)) {
                logger.info(`[dry-run] Round ${currentRound} not incremented: only pre-existing findings/threads are open.`);
            }
        }
    }
    else if (hasContext) {
        logger.section('Resolvendo threads confirmadas pelo agente');
        resolvedCount = await provider.resolvePullRequestReviewThreads(config.botTag, reviewContext.fileReviewThreads, parsed.resolvedThreads, (msg) => logger.info(msg));
        logger.info(`Resolved ${resolvedCount} active thread(s).`);
        if (resolvedCount > 0) {
            const afterResolve = await provider.getPullRequestReviewContext(config.botTag, (msg) => logger.debug(msg));
            reviewContext.pendingThreads = afterResolve.pendingThreads;
        }
        const postingPlan = getCodeReviewPostingPlan(effectiveParsed);
        logger.section('Publicando comentários na PR');
        const postedThreads = await provider.setPullRequestComments(config.botTag, postingPlan.reviewsJson, reviewContext.existingKeys, (msg) => logger.info(msg));
        postedReviews = postedThreads.map((item) => item.review);
        const refreshedContext = await provider.getPullRequestReviewContext(config.botTag, (msg) => logger.debug(msg));
        pendingThreads = refreshedContext.pendingThreads;
        const gatePendingAfterPost = filterGatePendingThreads(pendingThreads);
        const summaryPlan = shouldPostReviewSummary(gatePendingAfterPost.length > 0);
        if (summaryPlan.postSummary) {
            logger.section('Publicando resumo final');
            await provider.setPullRequestReviewSummary(config.botTag, summaryPlan.reviewSummary, refreshedContext.allThreads, (msg) => logger.info(msg));
        }
        else {
            logger.info(`Skipping final review summary (${gatePendingAfterPost.length} active/pending bot thread(s) remain).`);
        }
        // Persiste o contador de rodadas (e o aviso de escalonamento) quando houve
        // alguma issue nesta rodada — garante a convergência do loop fix→review.
        if (currentRound > 0 && (hasOpenIssues || escalate)) {
            logger.section('Atualizando estado de rodada');
            await provider.persistRoundState(config.botTag, { currentRound, maxRounds: config.maxRounds, escalate, suppressedCount }, priorRoundState, (msg) => logger.info(msg));
        }
        else if (currentRound > 0 &&
            !hasOpenIssues &&
            !escalate &&
            (wouldPostReviewsPre.length > 0 || gatePendingBeforePost.length > 0)) {
            logger.info(`Round ${currentRound} not incremented: only pre-existing findings/threads are open.`);
        }
    }
    const gatePending = filterGatePendingThreads(pendingThreads);
    const gate = evaluateGate({
        newReviews: postedReviews,
        resolvedCount,
        pendingThreads: gatePending,
    });
    funnel.posted = postedReviews.length;
    const totalElapsed = performance.now() - startTime;
    emitReviewReport({
        gate,
        funnel,
        round: { current: currentRound, max: config.maxRounds, escalated: escalate, suppressedCount },
        suppressedMinorCount,
        metrics: runMetrics,
        newReviews: postedReviews,
        pendingThreads: gatePending,
        resolvedCount,
    });
    logger.section('Concluído');
    logger.info(`Agent: ${agentResult.sessionId} | Run: ${agentResult.runId}`);
    logger.info(`Tempo total: ${formatElapsedMs(totalElapsed)}`);
    const summaryContext = {
        reviewLevel: config.reviewLevel ?? 'standard',
        wallTimeMs: totalElapsed,
        maxTokensPerRun: config.maxTokensPerRun,
        funnel,
    };
    console.log(formatGateSummary(gate, agentResult.sessionId, agentResult.runId, isDryRunOrNoContext, runMetrics, summaryContext, funnel));
    // Visibilidade na build.
    provider.emitPipelineReviewOutput(gate, postedReviews, isDryRunOrNoContext, runMetrics, undefined, summaryContext);
}
main()
    .then(() => {
    process.exit(process.exitCode ?? 0);
})
    .catch((error) => {
    console.error('\n❌ [agentic-code-reviewers] ERRO FATAL');
    if (error instanceof ProjectValidationError || error instanceof Error) {
        console.error(error.message);
        if (error.cause) {
            console.error(`\nCausa:\n`, error.cause);
        }
        try {
            const extraProps = JSON.stringify(error, Object.getOwnPropertyNames(error).filter(k => k !== 'message' && k !== 'stack'), 2);
            if (extraProps !== '{}') {
                console.error(`\nPropriedades do Erro:\n${extraProps}`);
            }
        }
        catch {
            // Ignora falha de serialização
        }
        if (error.stack) {
            console.error(`\nStack Trace:\n${error.stack}`);
        }
    }
    else {
        console.error('Erro desconhecido:', error);
        try {
            console.error(JSON.stringify(error, Object.getOwnPropertyNames(error), 2));
        }
        catch {
            // ignora erro de json
        }
    }
    const exitCode = typeof process.exitCode === 'number' && process.exitCode !== 0 ? process.exitCode : 1;
    process.exit(exitCode);
});
//# sourceMappingURL=index.js.map