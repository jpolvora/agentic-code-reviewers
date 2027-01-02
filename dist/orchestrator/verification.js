import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { ENGINE_METRIC_KEYS, EMPTY_METRICS } from '../engine/types.js';
import { cleanJsonString, extractJsonFromAgentOutput } from '../parser/review-response.js';
/** Closed v1 drop taxonomy (spec 00004): a drop without one of these codes never drops. */
export const VERIFICATION_DROP_REASON_CODES = [
    'unreachable',
    'wrong-line',
    'already-handled',
    'insufficient-evidence',
];
const MAX_DIFF_CHARS_PER_FILE = 6_000;
const MAX_IMPACT_FILE_CHARS = 3_000;
function zeroMetrics() {
    const metrics = {};
    for (const key of Object.values(ENGINE_METRIC_KEYS))
        metrics[key] = 0;
    return metrics;
}
/** Changed hunks for one cited file from the packed diff text, bounded. */
function hunksForFile(diffContent, fileName) {
    if (!diffContent)
        return '';
    const normalized = fileName.replace(/^\//, '');
    const blocks = diffContent.split(/(?=^--- a\/)/m);
    const matching = blocks.filter((block) => block.startsWith(`--- a/${normalized}`) || block.includes(`\n+++ b/${normalized}`));
    const source = matching.length > 0 ? matching.join('\n') : diffContent;
    return source.slice(0, MAX_DIFF_CHARS_PER_FILE);
}
/** Bounded contents of `impactPaths` contained inside `repoRoot` (never outside it). */
function impactPathContents(config, candidates) {
    const sections = [];
    const seen = new Set();
    let realRoot;
    try {
        realRoot = realpathSync(config.repoRoot);
    }
    catch {
        return '';
    }
    for (const candidate of candidates) {
        for (const impactPath of candidate.impactPaths ?? []) {
            if (seen.has(impactPath))
                continue;
            seen.add(impactPath);
            const absolute = isAbsolute(impactPath) ? resolve(impactPath) : resolve(config.repoRoot, impactPath);
            if (!existsSync(absolute))
                continue;
            try {
                const realAbsolute = realpathSync(absolute);
                const rel = relative(realRoot, realAbsolute);
                if (rel.startsWith('..') || isAbsolute(rel))
                    continue;
                sections.push(`### ${impactPath}\n${readFileSync(realAbsolute, 'utf8').slice(0, MAX_IMPACT_FILE_CHARS)}`);
            }
            catch {
                // Unreadable or escaping impact path: the verifier still has the diff hunks.
            }
        }
    }
    return sections.join('\n\n');
}
function buildVerificationPrompt(candidates, diffContext, impactContents) {
    const lines = [
        '# Verification pass — re-check each candidate against the code',
        '',
        'You are an independent verifier. For every candidate index below, re-read the cited',
        'file and line (and its impacted files) and decide whether the finding is real.',
        'Reply with `confirm` when the finding holds, or `drop` when it is a false positive.',
        'A `drop` verdict MUST carry an explicit `reasonCode` from this closed set:',
        VERIFICATION_DROP_REASON_CODES.map((code) => `- ${code}`).join('\n'),
        '',
        'Respond with **only** JSON:',
        '',
        '```json',
        '{ "verdicts": [{ "index": 0, "verdict": "confirm" } | { "index": 0, "verdict": "drop", "reasonCode": "unreachable" }] }',
        '```',
        '',
        'Verdicts bind strictly by the 0-based candidate `index` below.',
        '',
    ];
    candidates.forEach((candidate, index) => {
        lines.push(`## Candidate ${index}: ${candidate.fileName}:${candidate.lineNumber}`);
        lines.push(`- severity: ${candidate.severity} (score ${candidate.score ?? '?'})`);
        lines.push(`- comment: ${candidate.comment}`);
        if (candidate.analysis)
            lines.push(`- analysis: ${candidate.analysis}`);
        if (candidate.impactPaths?.length)
            lines.push(`- impactPaths: ${candidate.impactPaths.join(', ')}`);
        lines.push('');
    });
    for (const fileName of [...new Set(candidates.map((c) => c.fileName))]) {
        const hunks = hunksForFile(diffContext.diffSection.content, fileName);
        if (hunks) {
            lines.push(`## Changed hunks: ${fileName}`, '', hunks, '');
        }
    }
    if (impactContents) {
        lines.push('## Impacted files (bounded excerpts)', '', impactContents, '');
    }
    return lines.join('\n');
}
/**
 * Parses index-keyed verdicts. Returns null on any malformed batch: no JSON,
 * non-array verdicts, duplicate/invalid verdicts, a drop without a valid
 * reasonCode, or incomplete candidate coverage. Unknown indices are rejected
 * (ignored) so they can never drop a real candidate; if ignoring them leaves
 * coverage incomplete the batch still fails open.
 */
function parseVerdicts(fullText, candidateCount) {
    const jsonText = extractJsonFromAgentOutput(fullText);
    if (!jsonText)
        return null;
    let parsed;
    try {
        parsed = JSON.parse(jsonText);
    }
    catch {
        try {
            parsed = JSON.parse(cleanJsonString(jsonText));
        }
        catch {
            return null;
        }
    }
    if (!parsed || typeof parsed !== 'object')
        return null;
    const verdicts = parsed.verdicts;
    if (!Array.isArray(verdicts))
        return null;
    const byIndex = new Map();
    for (const entry of verdicts) {
        if (!entry || typeof entry !== 'object')
            return null;
        const record = entry;
        if (typeof record.index !== 'number' || !Number.isInteger(record.index))
            continue;
        const index = record.index;
        if (index < 0 || index >= candidateCount)
            continue; // unknown index: reject
        if (byIndex.has(index))
            return null;
        const verdict = String(record.verdict ?? '').toLowerCase();
        if (verdict === 'confirm') {
            byIndex.set(index, { index, verdict: 'confirm' });
        }
        else if (verdict === 'drop') {
            const reasonCode = String(record.reasonCode ?? '').trim().toLowerCase();
            if (!VERIFICATION_DROP_REASON_CODES.includes(reasonCode))
                return null;
            byIndex.set(index, { index, verdict: 'drop', reasonCode: reasonCode });
        }
        else {
            return null;
        }
    }
    if (byIndex.size !== candidateCount)
        return null;
    return [...byIndex.values()].sort((a, b) => a.index - b.index);
}
/**
 * Separate read-only verification session over net-new candidates (AC1).
 * Zero candidates short-circuit with zero engine calls (AC2). Any engine
 * error or malformed/incomplete verdict batch fails open: every candidate
 * is returned `unverified` so publishing carries on with the full set.
 * A drop is only ever recorded with an explicit reasonCode (AC3/INV1).
 */
export async function verifyReviews(config, engine, logger, candidates, diffContext) {
    if (candidates.length === 0) {
        return { confirmed: [], dropped: [], unverified: [], metrics: zeroMetrics(), elapsedMs: 0 };
    }
    const failOpen = (metrics, elapsedMs) => ({
        confirmed: [],
        dropped: [],
        unverified: [...candidates],
        metrics,
        elapsedMs,
    });
    const prompt = buildVerificationPrompt(candidates, diffContext, impactPathContents(config, candidates));
    logger.info(`Verification: re-checking ${candidates.length} net-new candidate(s)...`);
    const startedAt = performance.now();
    let metrics = { ...EMPTY_METRICS };
    let fullText;
    try {
        const result = await engine.run(config, { name: `${config.projectName} Verification`, prompt }, logger);
        metrics = { ...result.metrics };
        fullText = result.fullText;
    }
    catch (error) {
        logger.warn(`Verification failed (${String(error)}); keeping all ${candidates.length} candidate(s) as unverified.`);
        return failOpen(metrics, performance.now() - startedAt);
    }
    const elapsedMs = performance.now() - startedAt;
    const verdicts = parseVerdicts(fullText, candidates.length);
    if (!verdicts) {
        logger.warn(`Verification returned malformed/incomplete verdicts; keeping all ${candidates.length} candidate(s) as unverified.`);
        return failOpen(metrics, elapsedMs);
    }
    const confirmed = [];
    const dropped = [];
    for (const verdict of verdicts) {
        const candidate = candidates[verdict.index];
        if (verdict.verdict === 'drop') {
            dropped.push({ review: candidate, index: verdict.index, reasonCode: verdict.reasonCode });
        }
        else {
            confirmed.push(candidate);
        }
    }
    logger.info(`Verification: ${confirmed.length} confirmed, ${dropped.length} dropped, 0 unverified.`);
    return { confirmed, dropped, unverified: [], metrics, elapsedMs };
}
//# sourceMappingURL=verification.js.map