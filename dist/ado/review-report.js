import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
const SEVERITIES = ['critical', 'warning', 'suggestion'];
function originOf(meta) {
    return meta.origin === 'pre-existing' ? 'pre-existing' : 'introduced';
}
function kindOf(meta, severity) {
    if (meta.kind === 'minor' || meta.kind === 'important')
        return meta.kind;
    return severity === 'suggestion' ? 'minor' : 'important';
}
/** The single shared `<!-- acr-meta: ... -->` codec lives in `src/git/markers.ts`; re-exported here for existing report-module consumers. */
export { formatFindingMetaMarker, parseFindingMetaMarker } from '../git/markers.js';
function severityOf(value, fallback) {
    return value && SEVERITIES.includes(value)
        ? value
        : fallback;
}
function compareStrings(a, b) {
    return a < b ? -1 : a > b ? 1 : 0;
}
function compareThreadIds(a, b) {
    const na = Number(a);
    const nb = Number(b);
    if (Number.isFinite(na) && Number.isFinite(nb))
        return na - nb;
    return compareStrings(a, b);
}
/**
 * Pure schema-v1 builder: metadata only. Never copies comment, analysis,
 * suggestedFix, thread summary/description, or gate reason text into the
 * report, so the artifact stays safe for CI retention.
 */
export function buildReviewReport(params) {
    const newFindings = (params.newReviews ?? []).map((review) => {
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
    const openBotThreads = sourceThreads.map((thread) => {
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
    openBotThreads.sort((a, b) => compareStrings(a.file, b.file) || a.line - b.line || compareThreadIds(a.threadId, b.threadId));
    const newByOrigin = { introduced: 0, 'pre-existing': 0 };
    const newByKind = { important: 0, minor: 0 };
    const newBySeverity = { critical: 0, warning: 0, suggestion: 0 };
    for (const finding of newFindings) {
        newByOrigin[finding.origin]++;
        newByKind[finding.kind]++;
        newBySeverity[finding.severity]++;
    }
    const openByOrigin = { introduced: 0, 'pre-existing': 0 };
    const openByKind = { important: 0, minor: 0 };
    let openIntroducedImportant = 0;
    for (const thread of openBotThreads) {
        openByOrigin[thread.origin]++;
        openByKind[thread.kind]++;
        if (thread.origin === 'introduced' && thread.kind === 'important')
            openIntroducedImportant++;
    }
    const counts = {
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
export function writeReviewReport(filePath, report) {
    mkdirSync(dirname(filePath), { recursive: true });
    const tempPath = `${filePath}.tmp-${process.pid}`;
    try {
        writeFileSync(tempPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
        renameSync(tempPath, filePath);
    }
    catch (err) {
        rmSync(tempPath, { force: true });
        throw err;
    }
}
//# sourceMappingURL=review-report.js.map