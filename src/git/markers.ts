import type { FindingKind, FindingOrigin, ReviewSeverity } from '../ado/types.js';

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

/** Hidden marker on reply-only auto-fix replies (spec 00008); the thread stays open. */
export const AUTO_FIX_REPLY_ONLY_MARKER = '<!-- auto-fix-reply-only -->';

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

/** Metadata carried by the shared `<!-- acr-meta: ... -->` thread marker (spec 00006). */
export interface FindingMetaMarker {
  origin?: FindingOrigin;
  kind?: FindingKind;
  severity?: ReviewSeverity;
}

const META_ORIGINS: readonly FindingOrigin[] = ['introduced', 'pre-existing'];
const META_KINDS: readonly FindingKind[] = ['important', 'minor'];
const META_SEVERITIES: readonly ReviewSeverity[] = ['critical', 'warning', 'suggestion'];

/**
 * Formats the hidden metadata marker appended to posted finding threads so a
 * later round can recover origin/kind/severity instead of defaulting. This is
 * the single shared codec (spec 00006): `formatCommentForPosting` emits it and
 * both the ADO and GitHub thread readers parse it.
 */
export function formatFindingMetaMarker(meta: FindingMetaMarker): string {
  const origin = meta.origin && META_ORIGINS.includes(meta.origin) ? meta.origin : 'introduced';
  const kind =
    meta.kind && META_KINDS.includes(meta.kind)
      ? meta.kind
      : meta.severity === 'suggestion'
        ? 'minor'
        : 'important';
  const severity = meta.severity && META_SEVERITIES.includes(meta.severity) ? meta.severity : 'warning';
  return `<!-- acr-meta: origin=${origin} kind=${kind} severity=${severity} -->`;
}

/** Parses the last (appended, authoritative) `acr-meta` marker; unknown/missing values stay undefined (reader defaults apply). */
export function parseFindingMetaMarker(content: string): FindingMetaMarker | undefined {
  const matches = Array.from(content.matchAll(/<!--\s*acr-meta:\s*([^>]*?)-->/g));
  const match = matches.at(-1);
  if (!match) return undefined;
  const tokens = new Map(
    match[1]!
      .split(/\s+/)
      .filter(Boolean)
      .map((pair) => {
        const eq = pair.indexOf('=');
        return eq > 0 ? ([pair.slice(0, eq), pair.slice(eq + 1)] as const) : ([pair, ''] as const);
      }),
  );
  const origin = tokens.get('origin');
  const kind = tokens.get('kind');
  const severity = tokens.get('severity');
  return {
    origin: origin && (META_ORIGINS as readonly string[]).includes(origin) ? (origin as FindingOrigin) : undefined,
    kind: kind && (META_KINDS as readonly string[]).includes(kind) ? (kind as FindingKind) : undefined,
    severity:
      severity && (META_SEVERITIES as readonly string[]).includes(severity)
        ? (severity as ReviewSeverity)
        : undefined,
  };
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
