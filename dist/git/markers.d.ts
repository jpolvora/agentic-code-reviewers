import type { FindingKind, FindingOrigin, ReviewSeverity } from '../ado/types.js';
export declare const ROUND_STATE_MARKER = "<!-- reviewer-round-state -->";
export declare const RESOLUTION_MARKER = "<!-- resolution-reply -->";
/** Marcador legado usado em versões anteriores do provider GitHub. */
export declare const LEGACY_RESOLUTION_MARKER = "<!-- reviewer-resolved -->";
export declare const REVIEW_SUMMARY_MARKER = "<!-- review-summary -->";
/** Mensagem fixa publicada na PR quando não há issues novas nem threads pendentes com arquivo. */
export declare const CLEAN_PR_SUMMARY_MESSAGE = "All pending issues have been successfully resolved! The PR is ready to be merged. \uD83D\uDE80";
/** Marcador usado nos comentários de sumário do auto-fix. */
export declare const AUTO_FIX_SUMMARY_MARKER = "<!-- auto-fix-summary -->";
/** Hidden marker on reply-only auto-fix replies (spec 00008); the thread stays open. */
export declare const AUTO_FIX_REPLY_ONLY_MARKER = "<!-- auto-fix-reply-only -->";
/** Marker on PR-level fallback comments for findings GitHub rejected inline (line outside the PR diff). */
export declare const OUT_OF_DIFF_FALLBACK_MARKER = "<!-- agentic-code-reviewers:out-of-diff -->";
/** Extracts the `filePath:line` location recorded on an out-of-diff fallback comment, if present. */
export declare function parseOutOfDiffFallbackLocation(body: string): {
    filePath: string;
    lineNumber: number;
} | null;
/** Metadata carried by the shared `<!-- acr-meta: ... -->` thread marker (spec 00006). */
export interface FindingMetaMarker {
    origin?: FindingOrigin;
    kind?: FindingKind;
    severity?: ReviewSeverity;
}
/**
 * Formats the hidden metadata marker appended to posted finding threads so a
 * later round can recover origin/kind/severity instead of defaulting. This is
 * the single shared codec (spec 00006): `formatCommentForPosting` emits it and
 * both the ADO and GitHub thread readers parse it.
 */
export declare function formatFindingMetaMarker(meta: FindingMetaMarker): string;
/** Parses the last (appended, authoritative) `acr-meta` marker; unknown/missing values stay undefined (reader defaults apply). */
export declare function parseFindingMetaMarker(content: string): FindingMetaMarker | undefined;
/** Detecta reply de resolução (canônico ADO, legado GitHub ou texto histórico). */
export declare function commentBodyHasResolutionReply(body: string, botTag: string): boolean;
//# sourceMappingURL=markers.d.ts.map