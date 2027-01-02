import { parseCodeReviewResponse } from '../ado/post-comments.js';
import { buildDefaultProtectedPatterns, buildSafeOutputOptions, DEFAULT_MAX_COMMENT_CHARS, } from '../ado/safe-outputs.js';
import { normalizeFilePath } from '../ado/utils.js';
import { resolveScoreMinForReviewLevel } from '../config.js';
import { parseAgentReviewOutput } from '../parser/review-response.js';
function resolveScoreInputs(capture, options) {
    const fromCapture = typeof capture === 'string' ? { output: capture } : { ...(capture ?? {}) };
    const merged = { ...fromCapture, ...(options ?? {}) };
    return {
        ...merged,
        output: merged.output ?? merged.text ?? merged.content ?? merged.fullText ?? '',
        scoreMin: resolveScoreMinForReviewLevel(merged.reviewLevel, merged.scoreMin),
    };
}
function fileMatches(reviewFile, expectedFile) {
    const review = normalizeFilePath(reviewFile);
    const expected = normalizeFilePath(expectedFile);
    return review === expected || review.endsWith(expected) || expected.endsWith(review);
}
function expectationMatchesReview(expectation, review, scenarioTolerance) {
    if (!fileMatches(review.fileName, expectation.file))
        return false;
    const expectedLine = expectation.line ?? expectation.lineNumber;
    if (expectedLine === undefined)
        return true;
    if (!Number.isInteger(expectedLine) || expectedLine < 1)
        return false;
    const tolerance = expectation.lineTolerance ?? scenarioTolerance ?? 0;
    return Math.abs(review.lineNumber - expectedLine) <= tolerance;
}
function gatedPostedReviews(output, options) {
    let raw;
    try {
        raw = parseAgentReviewOutput(output);
    }
    catch {
        return [];
    }
    const diffText = options.diffText ?? options.diff ?? '';
    const useSafeOutputs = options.safeOutputs === true || (options.safeOutputs !== false && Boolean(diffText));
    const safeOptions = useSafeOutputs
        ? buildSafeOutputOptions({
            safeOutputs: true,
            requireDiffLine: options.requireDiffLine ?? true,
            maxCommentChars: options.maxCommentChars ?? DEFAULT_MAX_COMMENT_CHARS,
            protectedPatterns: options.protectedPatterns ?? buildDefaultProtectedPatterns(),
            scoreMin: options.scoreMin,
        }, diffText)
        : undefined;
    return parseCodeReviewResponse(raw, options.scoreMin, safeOptions).reviews;
}
export function scoreScenario(scenario, capture, options) {
    const resolved = resolveScoreInputs(capture, options);
    const postedReviews = gatedPostedReviews(resolved.output, resolved);
    const expectations = Array.isArray(scenario.expectations) ? scenario.expectations : [];
    const mustPost = expectations.filter((e) => e.mustPost === true);
    const matchedIndexes = new Set();
    for (const expectation of mustPost) {
        const index = postedReviews.findIndex((review, i) => !matchedIndexes.has(i) &&
            expectationMatchesReview(expectation, review, scenario.lineTolerance));
        if (index >= 0)
            matchedIndexes.add(index);
    }
    return {
        scenarioId: String(scenario.id ?? ''),
        class: String(scenario.class ?? 'unknown'),
        posted: matchedIndexes.size,
        missed: mustPost.length - matchedIndexes.size,
        falsePositives: postedReviews.length - matchedIndexes.size,
    };
}
function captureForScenario(captures, scenarioId) {
    if (captures instanceof Map)
        return captures.get(scenarioId);
    if (Array.isArray(captures)) {
        const entry = captures.find((item) => String(item.scenarioId ?? item.id ?? '') === scenarioId);
        return entry;
    }
    return captures[scenarioId];
}
export function scoreCorpus(manifest, captures = {}, options = {}) {
    const scenarios = [...(manifest.scenarios ?? [])].sort((a, b) => String(a.id).localeCompare(String(b.id)));
    const byClass = {};
    const totals = { posted: 0, missed: 0, falsePositives: 0, precision: 1, recall: 1 };
    const results = [];
    for (const scenario of scenarios) {
        const score = scoreScenario(scenario, captureForScenario(captures, String(scenario.id)), options);
        results.push(score);
        const bucket = (byClass[score.class] ??= {
            posted: 0,
            missed: 0,
            falsePositives: 0,
            precision: 1,
            recall: 1,
        });
        bucket.posted += score.posted;
        bucket.missed += score.missed;
        bucket.falsePositives += score.falsePositives;
        totals.posted += score.posted;
        totals.missed += score.missed;
        totals.falsePositives += score.falsePositives;
    }
    for (const bucket of [...Object.values(byClass), totals]) {
        bucket.precision =
            bucket.posted + bucket.falsePositives > 0
                ? bucket.posted / (bucket.posted + bucket.falsePositives)
                : 1;
        bucket.recall =
            bucket.posted + bucket.missed > 0 ? bucket.posted / (bucket.posted + bucket.missed) : 1;
    }
    return { byClass, results, totals };
}
//# sourceMappingURL=score.js.map