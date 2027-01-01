---
id: "42"
slug: 00005-base-ref-review-md-review-policy
title: "Base-ref REVIEW.md review policy"
source: github
sourceIssue: 42
sourceUrl: https://github.com/jpolvora/agentic-code-reviewers/issues/42
type: feature
status: draft
specDate: 2027-01-01
priority: high
---

# Base-ref REVIEW.md review policy

Goal: let a consumer repository calibrate review through a root `REVIEW.md` (and any repo-local `--custom-prompt`) read from the base branch, never from untrusted PR changes.
Why: a pull request can currently weaken its own review because both `--custom-prompt <repo-path>` and harness files are read from the PR-head working tree, and consumers like `spec-driven-workflow` are forced into `--stack Custom --custom-prompt` to avoid falling back to `ABP/Angular`.
User-visible change: repos gain base-ref `REVIEW.md` calibration, repo-local `--custom-prompt` files share the same base-ref trust boundary, `--stack none` (or `Custom` with `REVIEW.md`) avoids unwanted stack fallbacks, and run logs report the policy revision and warn on PR policy edits.
Scope: base-ref file loading from `gitContext.targetRef` for `REVIEW.md` and repo-local `--custom-prompt`, stack decoupling (`--stack none` / `REVIEW.md`-backed `Custom`), bounded prompt precedence section, pre-filter diff warning for policy/harness edits, and a documented `REVIEW.md` template.
Out of scope: per-directory policy files, prose-to-AST rule compilers, and base-ref pinning for `AGENTS.md`/`.cursor/rules`.
Human-owned decisions: the character cap (default 20,000) and whether an unresolvable base ref warns or blocks.

Tracker: [GitHub issue #42](https://github.com/jpolvora/agentic-code-reviewers/issues/42). The frontmatter `id: "42"`, `sourceIssue: 42`, and `source: github` make `sdw-ship-pr` append `Closes #42` to the delivery pull request body, so GitHub closes this issue automatically when the delivery PR merges.

### Design Intent

Claude Ship reads `REVIEW.md` from the base/default branch rather than from PR head changes (issue #35). Real external consumers such as `jpolvora/spec-driven-workflow` already maintain a repo policy file (`.github/agentic-code-reviewers-prompt.md`) passed via `--stack Custom --custom-prompt`. Securing only `REVIEW.md` while leaving repo-local `--custom-prompt` reading from the working tree (`src/config.ts`) would leave an identical prompt-injection hole for existing consumers. Furthermore, loading must happen **after** `prepareLocalReviewWorkspace` (`src/git/diff.ts`) using `gitContext.targetRef` (which resolves `origin/<target>` in CI detached-HEAD checkouts and the local branch locally), and policy-change detection must inspect `diffStats.allChangedFiles` (pre-filter) because `BASE_EXCLUDE` excludes `*.md` and `.cursor/rules/**` is outside default includes. Finally, allowing `--stack none` (or `Custom` satisfied by base-ref `REVIEW.md`) lets non-ABP/Angular consumers adopt `REVIEW.md` cleanly without falling back to `ABP/Angular` or losing `--include-patterns`.

## Implementation Plan

### Prior Work Sweep

- Reviewed existing workspace implementations and tracker references prior to specification formulation: `src/config.ts` repo-local `--custom-prompt` loading, `src/git/diff.ts` (`prepareLocalReviewWorkspace`, `gitContext.targetRef`), and `src/agent/prompt.ts` harness-file loading.

### Steps

1. Add `src/project/review-policy.ts` with `loadBaseRefFile(repoRoot, targetRef, relativePath, refMode, maxChars)` and `loadReviewPolicy(repoRoot, targetRef, refMode)`: in `base` mode reads `REVIEW.md` via `git show <targetRef>:REVIEW.md` (returning `{ present, content, sha256, sourceRef, truncated }`), caps content at 20,000 characters with a visible truncation note, and never falls back to the working-tree copy when the ref read fails; in `head` mode reads from working tree with a prominent warning; in `none` mode skips loading.
   Done when: unit tests against a temp git repository cover present, absent, oversized, `head` warning, `none`, and unresolvable-ref no-fallback cases.
2. Add config plumbing in `src/env.ts` and `src/config.ts`: `--review-policy-ref base|head|none` and `AGENTIC_CODE_REVIEWERS_REVIEW_POLICY_REF` (default `base`); add `--stack none` (generic stack with `['**/*']` default include and no built-in stack prompt); allow `--stack Custom` without `--custom-prompt` when a root `REVIEW.md` is loaded; defer reading repo-local `--custom-prompt` files until `gitContext.targetRef` is resolved so repo-local custom prompts obey `--review-policy-ref` (inline multi-line strings remain operator-supplied, while missing base-ref files fail/warn per ref mode without falling back to PR head).
   Done when: `test/config.test.ts` covers CLI-over-env precedence, invalid ref-mode rejection, `--stack none`, and base-ref loading of repo-local `--custom-prompt` files.
3. Inject the loaded policy in `buildAgentPrompt` (`src/agent/prompt.ts`, new `PromptContext.reviewPolicyContext`) as a bounded, labelled section stating the fixed precedence hierarchy: (1) runner system contract (read-only mode, JSON schema, safe-outputs gate), (2) operator CLI/env flags, (3) base-ref `REVIEW.md` (and base-ref `--custom-prompt`), (4) built-in stack prompt, (5) PR-head project harness (`AGENTS.md`, `.cursor/rules/**`) as advisory only.
   Done when: `test/prompt.test.ts` asserts section placement, precedence statement, and absence of PR-head policy text in `base` mode.
4. In `src/index.ts`, load `REVIEW.md` (and any repo-local `--custom-prompt`) right after `prepareLocalReviewWorkspace` using `gitContext.targetRef`, log the policy source ref and short SHA-256 hash at startup, and inspect `diffStats.allChangedFiles` (pre-filter!) to warn in logs and summaries whenever `REVIEW.md`, a configured repo-local `--custom-prompt` path, `AGENTS.md`, or `.cursor/rules/**` was modified in the PR. Document the policy model, precedence, boundary vs deterministic `excludePatterns`/`protectedPatterns`, and a ready-to-copy `REVIEW.md` calibration template in `skills/SYSTEM_PROMPT.md`, `README.md`, `AGENTS.md`, and `docs/`.
   Done when: a temp-repo test where the PR edits `REVIEW.md` (even with default `*.md` excluded from `filteredFiles`) emits the policy-change warning and still injects the base-ref `REVIEW.md` content.

Exact files and symbols: new `src/project/review-policy.ts` `loadReviewPolicy` / `loadBaseRefFile`, `src/git/diff.ts` `runGit` / `prepareLocalReviewWorkspace`, `src/config.ts` `loadConfig` / `getStackConfig` / `resolveCustomPromptContent`, `src/env.ts` `ENV` / `env`, `src/agent/prompt.ts` `buildAgentPrompt`, `src/index.ts` `main`, `skills/SYSTEM_PROMPT.md`, `README.md`, `docs/workflows.md`.

## Acceptance Criteria

- AC1: When policy ref mode is `base`, the system shall load root `REVIEW.md` and any repo-local `--custom-prompt` file from `gitContext.targetRef` rather than the PR-head working tree.
- AC2: If the PR diff (`diffStats.allChangedFiles`) edits `REVIEW.md`, the configured repo-local `--custom-prompt`, `AGENTS.md`, or `.cursor/rules/**`, then the system shall review under the base policy and emit a prominent warning.
- AC3: If the base ref cannot be resolved or read in `base` mode, then the system shall proceed without reading the PR-head copy and emit a prominent warning.
- AC4: The run log shall report the policy source ref and short SHA-256 hash whenever a policy file is loaded.
- AC5: The system shall support `--stack none` (and `REVIEW.md` without forcing `--custom-prompt`) so external consumers can calibrate reviews via `REVIEW.md` without triggering an `ABP/Angular` stack fallback.
- AC6: The system shall state fixed precedence in the prompt ensuring repository policy cannot override read-only mode, the JSON contract, safe-outputs gates, or operator CLI/env flags.

## Invariants & Edge Cases

- Producers: `git show <targetRef>:<path>` is the sole producer of repo policy content in `base` mode; the working tree is a producer only in explicit `head` mode (AC1, AC3).
- Consumers: `buildAgentPrompt` consumes the loaded policy text; stack prompts and PR-head harness reads remain advisory below it (AC6).
- Ordering keys: precedence is fixed (system contract > operator CLI/env > base policy > stack prompt > PR-head harness) and rendered verbatim in the prompt section (AC6).
- Legacy data: repositories without `REVIEW.md` behave identically to today, logging policy `none`; existing `--stack Custom --custom-prompt <path>` consumers gain base-ref protection automatically (AC1, AC3).
- Multi-attempt sequences: repeated runs against the same base commit produce the same short SHA-256 hash (also consumable by spec 00003 and spec 00009), keeping summaries comparable across rounds (AC4).
- Pre-filter diff check: policy-change detection always reads `diffStats.allChangedFiles` rather than `filteredFiles`, so `BASE_EXCLUDE` (`*.md`) never hides a PR's edit to `REVIEW.md` or `AGENTS.md` (AC2).
- Path traversal guard: repo-local `--custom-prompt` paths continue enforcing repo-root containment before `git show` (AC1).

## Out of Scope

| Feature | Reason |
|---------|--------|
| Per-directory `REVIEW.md` files | Root-only v1; prove consumer demand before adding hierarchical glob merging |
| Deterministic parsing of `REVIEW.md` prose into gate rules | Calibration prose stays prompt text; deterministic exclusions stay in `excludePatterns`/`protectedPatterns` |
| Pinning `AGENTS.md` / `.cursor/rules/**` reads to base ref | Requires rewriting sandbox/rules-map reads; warning-only mitigation in v1 |

## Assumptions & Open Questions

| Assumption | Chosen default | Rationale | Confirmed |
|------------|----------------|-----------|-----------|
| Base-ref protection for `--custom-prompt` | Apply `--review-policy-ref` to both `REVIEW.md` and repo-local `--custom-prompt` | Closes the exact PR-head injection hole for consumers like `spec-driven-workflow` | Yes |
| Stack decoupling (`--stack none` / `REVIEW.md`) | Support `--stack none` and `REVIEW.md` without forcing `--custom-prompt` | Prevents non-ABP consumers from falling back to `ABP/Angular` | Yes |
| `head` mode retention | Keep as explicit opt-in with prominent warning | Useful for local policy authoring; never the default | Yes |
| Size cap | 20,000 characters, truncated with a visible note | Policy is calibration prose, not a second codebase | Yes |
| Missing base ref posture | Warn prominently and proceed without policy | Local dry-runs against incomplete clones should not hard-fail | Yes |

## Definition of Ready (DoR)

| Readiness Item | Requirement | Verification Method |
|----------------|-------------|---------------------|
| Target-ref resolution verified | `prepareLocalReviewWorkspace` returns `gitContext.targetRef` for both CI and local modes | Inspection of `src/git/diff.ts` |
| Pre-filter diff list verified | `diffStats.allChangedFiles` captures `*.md` and `.cursor/rules/**` before `BASE_EXCLUDE` | Inspection of `src/git/diff.ts` and `src/config.ts` |
| Prompt injection site verified | `buildAgentPrompt` section order and custom-prompt loading located | Inspection of `src/agent/prompt.ts` and `src/config.ts` |

## Validation & Observation Notes

### Telemetry & Observable Signals

- Startup log line with policy source ref and short SHA-256 hash (or `none`).
- Prominent warning in logs and CI summary when `REVIEW.md`, repo-local `--custom-prompt`, `AGENTS.md`, or `.cursor/rules/**` changed in `allChangedFiles`.
- Truncation notice when policy content exceeds the character cap.

### Negative & Failing Test Scenarios

- PR edits `REVIEW.md` (with default `*.md` excluded from `filteredFiles`): base-ref copy is loaded and policy-change warning fires (AC2).
- PR edits repo-local `--custom-prompt` file: base-ref copy is loaded instead of working-tree edit (AC1).
- Base ref unresolvable in `base` mode: zero PR-head content enters the prompt and warning fires (AC3).
- Oversized `REVIEW.md` is truncated at the cap with a visible notice (AC1).
- `--stack none` with `REVIEW.md` runs without requiring `--custom-prompt` and without `ABP/Angular` fallback (AC5).

### Validation commands

- `node .agents/skills/sdw-spec/scripts/validate_spec.cjs --mode=authoring .sdw/specs/00005-base-ref-review-md-review-policy.md`
- `npm test`
- `npm run build`

## Memory Reconciliation

- Consulted: `sdw-memory query` returned no relevant traps (spec-memo 0 hints, memory-traps/files/constitution skipped; history covers spec 00001 only).
- Fixed by this spec: n/a because no consulted trap matches this area.
- Not fixed: n/a because no consulted trap matches this area.
