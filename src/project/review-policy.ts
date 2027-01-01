import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { runGit } from '../git/diff.js';

export type ReviewPolicyRefMode = 'base' | 'head' | 'none';

export const REVIEW_POLICY_REF_MODES: readonly ReviewPolicyRefMode[] = ['base', 'head', 'none'];
export const REVIEW_POLICY_MAX_CHARS = 20_000;
export const REVIEW_MD_PATH = 'REVIEW.md';

export interface LoadedReviewPolicy {
  present: boolean;
  content: string;
  sha256: string;
  sourceRef: string;
  truncated: boolean;
  warning?: string;
}

function sha256Of(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function emptyPolicy(sourceRef: string, warning?: string): LoadedReviewPolicy {
  return {
    present: false,
    content: '',
    sha256: sha256Of(''),
    sourceRef,
    truncated: false,
    ...(warning ? { warning } : {}),
  };
}

/** INV2: repo-local policy paths must stay inside the repo root (checked before any `git show`). */
export function assertPathInsideRepoRoot(repoRoot: string, relativePath: string): string {
  const trimmed = relativePath.trim().replace(/\\/g, '/');
  if (!trimmed || isAbsolute(relativePath) || /^[A-Za-z]:\//.test(trimmed)) {
    throw new Error(`Review policy path must be relative to the repository root: "${relativePath}"`);
  }
  const resolved = resolve(repoRoot, trimmed);
  const rel = relative(resolve(repoRoot), resolved).replace(/\\/g, '/');
  if (!rel || rel.startsWith('../') || rel === '..' || isAbsolute(rel)) {
    throw new Error(`Review policy path escapes the repository root: "${relativePath}"`);
  }
  return rel;
}

/**
 * Canonical containment: resolves symlinks (file or any parent directory) and
 * returns the real path only when it stays inside the real repository root.
 * Returns `undefined` when the path is absent, unreadable, or escapes.
 */
export function resolveContainedRealPath(repoRoot: string, relativePath: string): string | undefined {
  const relPath = assertPathInsideRepoRoot(repoRoot, relativePath);
  const fullPath = resolve(repoRoot, relPath);
  if (!existsSync(fullPath)) {
    return undefined;
  }
  try {
    const canonicalPath = realpathSync(fullPath);
    const canonicalRoot = realpathSync(repoRoot);
    const rel = relative(canonicalRoot, canonicalPath).replace(/\\/g, '/');
    if (!rel || rel.startsWith('../') || rel === '..' || isAbsolute(rel)) {
      return undefined;
    }
    return canonicalPath;
  } catch {
    return undefined;
  }
}

/** Mode-aware suffix for the policy-change warning in `src/index.ts`. */
export function policyChangeModeNote(refMode: ReviewPolicyRefMode): string {
  switch (refMode) {
    case 'head':
      return 'reviewing under the PR-head working-tree policy (explicit --review-policy-ref=head opt-in).';
    case 'none':
      return 'no review policy is loaded (--review-policy-ref=none).';
    case 'base':
      return 'reviewing under the base-ref policy; the PR-head copy is ignored.';
  }
}

function capContent(raw: string, maxChars: number): { content: string; truncated: boolean } {
  if (raw.length <= maxChars) {
    return { content: raw, truncated: false };
  }
  const note = `\n\n[truncated: review policy exceeded ${maxChars} characters and was truncated]`;
  const keep = Math.max(0, maxChars - note.length);
  return { content: raw.slice(0, keep) + note, truncated: true };
}

function refResolvable(repoRoot: string, targetRef: string): boolean {
  try {
    runGit(repoRoot, ['rev-parse', '--verify', `${targetRef}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Loads a repo-local policy file.
 * - `base`: `git show <targetRef>:<path>`; never falls back to the working tree.
 * - `head`: working-tree copy (explicit opt-in).
 * - `none`: skips loading entirely.
 */
export async function loadBaseRefFile(
  repoRoot: string,
  targetRef: string,
  relativePath: string,
  refMode: ReviewPolicyRefMode = 'base',
  maxChars: number = REVIEW_POLICY_MAX_CHARS,
): Promise<LoadedReviewPolicy> {
  const relPath = assertPathInsideRepoRoot(repoRoot, relativePath);

  if (refMode === 'none') {
    return emptyPolicy('none');
  }

  if (refMode === 'head') {
    const fullPath = resolve(repoRoot, relPath);
    if (!existsSync(fullPath)) {
      return emptyPolicy('working-tree (head)');
    }
    const canonicalPath = resolveContainedRealPath(repoRoot, relPath);
    if (!canonicalPath) {
      const warning =
        `⚠ [WARN] WARNING: review policy "${relPath}" in the working tree resolves outside the repository root ` +
        `(symlink escape); refusing to load it and proceeding without policy.`;
      console.warn(warning);
      return emptyPolicy('working-tree (head)', warning);
    }
    let raw: string;
    try {
      raw = readFileSync(canonicalPath, 'utf8');
    } catch {
      const warning =
        `⚠ [WARN] WARNING: could not read review policy "${relPath}" from the working tree; ` +
        `proceeding without policy.`;
      console.warn(warning);
      return emptyPolicy('working-tree (head)', warning);
    }
    const { content, truncated } = capContent(raw, maxChars);
    return {
      present: true,
      content,
      sha256: sha256Of(raw),
      sourceRef: 'working-tree (head)',
      truncated,
      warning: `⚠ WARNING: review policy "${relPath}" loaded from the PR-head working tree (--review-policy-ref=head); an untrusted PR can weaken its own review.`,
    };
  }

  // base mode
  const ref = targetRef?.trim() ?? '';
  if (!ref || !refResolvable(repoRoot, ref)) {
    const warning =
      `⚠ [WARN] WARNING: could not resolve base ref "${ref || '(empty)'}" for review policy "${relPath}"; ` +
      `proceeding without policy and without reading the PR-head copy.`;
    console.warn(warning);
    return emptyPolicy(ref || '(unresolvable)', warning);
  }

  let raw: string;
  try {
    raw = runGit(repoRoot, ['show', `${ref}:${relPath}`]);
  } catch {
    // Ref resolved. Distinguish a confirmed absent path (legacy repo, silent)
    // from a read failure (e.g. partial clone whose promisor blob is
    // unavailable): `ls-tree` reads only the tree entry, not the blob.
    let confirmedAbsent = false;
    try {
      confirmedAbsent = runGit(repoRoot, ['ls-tree', ref, '--', relPath]).trim().length === 0;
    } catch {
      confirmedAbsent = false;
    }
    if (confirmedAbsent) {
      return emptyPolicy(ref);
    }
    const warning =
      `⚠ [WARN] WARNING: could not read review policy "${relPath}" from base ref "${ref}"; ` +
      `proceeding without policy and without reading the PR-head copy.`;
    console.warn(warning);
    return emptyPolicy(ref, warning);
  }

  const { content, truncated } = capContent(raw, maxChars);
  return {
    present: true,
    content,
    sha256: sha256Of(raw),
    sourceRef: ref,
    truncated,
  };
}

/** Loads root `REVIEW.md` under the configured ref mode. */
export async function loadReviewPolicy(
  repoRoot: string,
  targetRef: string,
  refMode: ReviewPolicyRefMode = 'base',
  maxChars: number = REVIEW_POLICY_MAX_CHARS,
): Promise<LoadedReviewPolicy> {
  return loadBaseRefFile(repoRoot, targetRef, REVIEW_MD_PATH, refMode, maxChars);
}

/**
 * INV1: policy-change detection always reads the pre-filter `allChangedFiles`
 * list, so `BASE_EXCLUDE` (`*.md`) never hides a PR edit to `REVIEW.md`/`AGENTS.md`.
 */
export function findChangedPolicyFiles(
  allChangedFiles: string[],
  customPromptPath?: string,
): string[] {
  const custom = customPromptPath?.trim().replace(/\\/g, '/');
  return allChangedFiles.filter((file) => {
    const normalized = file.replace(/\\/g, '/');
    return (
      normalized === REVIEW_MD_PATH ||
      normalized === 'AGENTS.md' ||
      normalized.startsWith('.cursor/rules/') ||
      (custom !== undefined && custom.length > 0 && normalized === custom)
    );
  });
}
