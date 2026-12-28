export const ROUND_STATE_MARKER = '<!-- reviewer-round-state -->';
export const RESOLUTION_MARKER = '<!-- resolution-reply -->';
/** Marcador legado usado em versões anteriores do provider GitHub. */
export const LEGACY_RESOLUTION_MARKER = '<!-- reviewer-resolved -->';
export const REVIEW_SUMMARY_MARKER = '<!-- review-summary -->';

/** Mensagem fixa publicada na PR quando não há issues novas nem threads pendentes com arquivo. */
export const CLEAN_PR_SUMMARY_MESSAGE =
  'All pending issues have been successfully resolved! The PR is ready to be merged. 🚀';

/** Marcador usado nos comentários de sumário do auto-fix. */
export const AUTO_FIX_SUMMARY_MARKER = '<!-- auto-fix-summary -->';

/** Marker on PR-level fallback comments for findings GitHub rejected inline (line outside the PR diff). */
export const OUT_OF_DIFF_FALLBACK_MARKER = '<!-- agentic-code-reviewers:out-of-diff -->';

/** Extracts the `filePath:line` location recorded on an out-of-diff fallback comment, if present. */
export function parseOutOfDiffFallbackLocation(body: string): { filePath: string; lineNumber: number } | null {
  if (!body) return null;
  const markerIndex = body.indexOf(OUT_OF_DIFF_FALLBACK_MARKER);
  if (markerIndex < 0) return null;
  const match = body.slice(markerIndex).match(/`([^`\n]+):(\d+)`/);
  if (!match) return null;
  const lineNumber = Number.parseInt(match[2], 10);
  if (!Number.isInteger(lineNumber) || lineNumber <= 0) return null;
  return { filePath: match[1], lineNumber };
}

/** Detecta reply de resolução (canônico ADO, legado GitHub ou texto histórico). */
export function commentBodyHasResolutionReply(body: string, botTag: string): boolean {
  if (!body) return false;
  return (
    body.includes(RESOLUTION_MARKER) ||
    body.includes(LEGACY_RESOLUTION_MARKER) ||
    (body.includes(botTag) && body.includes('Addressing issue'))
  );
}
