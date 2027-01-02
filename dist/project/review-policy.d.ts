export type ReviewPolicyRefMode = 'base' | 'head' | 'none';
export declare const REVIEW_POLICY_REF_MODES: readonly ReviewPolicyRefMode[];
export declare const REVIEW_POLICY_MAX_CHARS = 20000;
export declare const REVIEW_MD_PATH = "REVIEW.md";
export interface LoadedReviewPolicy {
    present: boolean;
    content: string;
    sha256: string;
    sourceRef: string;
    truncated: boolean;
    warning?: string;
}
/** INV2: repo-local policy paths must stay inside the repo root (checked before any `git show`). */
export declare function assertPathInsideRepoRoot(repoRoot: string, relativePath: string): string;
/**
 * Canonical containment: resolves symlinks (file or any parent directory) and
 * returns the real path only when it stays inside the real repository root.
 * Returns `undefined` when the path is absent, unreadable, or escapes.
 */
export declare function resolveContainedRealPath(repoRoot: string, relativePath: string): string | undefined;
/** Mode-aware suffix for the policy-change warning in `src/index.ts`. */
export declare function policyChangeModeNote(refMode: ReviewPolicyRefMode): string;
/**
 * Loads a repo-local policy file.
 * - `base`: `git show <targetRef>:<path>`; never falls back to the working tree.
 * - `head`: working-tree copy (explicit opt-in).
 * - `none`: skips loading entirely.
 */
export declare function loadBaseRefFile(repoRoot: string, targetRef: string, relativePath: string, refMode?: ReviewPolicyRefMode, maxChars?: number): Promise<LoadedReviewPolicy>;
/** Loads root `REVIEW.md` under the configured ref mode. */
export declare function loadReviewPolicy(repoRoot: string, targetRef: string, refMode?: ReviewPolicyRefMode, maxChars?: number): Promise<LoadedReviewPolicy>;
/**
 * INV1: policy-change detection always reads the pre-filter `allChangedFiles`
 * list, so `BASE_EXCLUDE` (`*.md`) never hides a PR edit to `REVIEW.md`/`AGENTS.md`.
 */
export declare function findChangedPolicyFiles(allChangedFiles: string[], customPromptPath?: string): string[];
//# sourceMappingURL=review-policy.d.ts.map