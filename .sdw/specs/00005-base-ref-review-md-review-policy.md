---
id: null
slug: 00005-base-ref-review-md-review-policy
title: "Base-ref REVIEW.md review policy"
source: local
type: feature
status: draft
specDate: 2027-01-01
priority: high
---

# Base-ref REVIEW.md review policy

Goal: let a consumer repo calibrate review through a root `REVIEW.md` read from the base branch.
Why: a pull request must not weaken its own review — instructions taken from the PR head checkout can be edited by the very change under review.
User-visible change: repos gain `REVIEW.md` calibration (what counts as important, minor caps, allowed silent paths), and run logs name the policy revision used.
Scope: root-file loading from the target ref, a bounded prompt section with stated precedence, and a warning when policy or harness files change inside the PR.
Out of scope: per-directory policy files, parsing calibration prose into deterministic rules, and pinning every harness read to the base ref.
Human-owned decisions: the size cap, and whether a missing base revision blocks or merely warns.

### Design Intent

Claude Ship reads `REVIEW.md` from the base/default branch rather than from PR changes (issue #35). This runner's equivalent trust boundary today is weaker: `--custom-prompt` paths resolve inside the PR checkout, and `.cursor/rules/` / `AGENTS.md` are read from the working tree the PR controls. The highest-value, smallest step is a dedicated policy file whose provenance is the resolved target ref (`origin/<target>` in CI, the local target branch on disk), loaded via `git show <ref>:REVIEW.md` so the PR diff cannot influence it. Operator-supplied CLI/env configuration remains more trusted than repo content, and the runner's system contract (read-only mode, JSON output, safety gates) stays unoverridable by any repo file.

## Implementation Plan

### Steps

1. Add `src/project/review-policy.ts` with `loadReviewPolicy(repoRoot, targetRef)`: reads `REVIEW.md` from the ref via `git show`, returns `{ present, content, sha256, sourceRef }`, caps content at 20,000 characters with a truncation note, and never falls back to the working-tree copy when the ref read fails.
   Done when: unit tests cover present, absent, oversized, and unresolvable-ref cases against a temp git repo.
2. Add config plumbing `--review-policy-ref base|head|none` and `AGENTIC_CODE_REVIEWERS_REVIEW_POLICY_REF` (default `base`) in `src/config.ts` and `src/env.ts`; `head` exists for local-only experimentation and logs a warning.
   Done when: `test/config.test.ts` covers precedence (CLI over env over default) and invalid-value rejection.
3. Inject the policy as a bounded, labelled section in `buildAgentPrompt` (`src/agent/prompt.ts`, new `PromptContext.reviewPolicyContext`) stating precedence: system contract, then operator CLI/env, then base `REVIEW.md`, then runner stack prompts, then PR-head project harness as advisory.
   Done when: `test/prompt.test.ts` asserts section placement and that head copies are absent when ref mode is `base`.
4. Log the policy short hash and source ref at startup, and warn in the run summary when `REVIEW.md`, `AGENTS.md`, or `.cursor/rules/**` appears in the eligible diff — the review ran under the base policy.
   Done when: a fixture diff touching `REVIEW.md` produces the warning and still flags a finding the edited copy tried to suppress.

Exact files and symbols: new `src/project/review-policy.ts` `loadReviewPolicy`, `src/git/diff.ts` `runGit`, `src/config.ts` `loadConfig`, `src/env.ts` `env`, `src/agent/prompt.ts` `buildAgentPrompt`, `src/index.ts` `main`, `skills/SYSTEM_PROMPT.md` precedence note.

## Acceptance Criteria

- AC1: When policy mode is `base`, the system shall load `REVIEW.md` from the resolved target ref rather than the working tree.
- AC2: If the PR's diff edits `REVIEW.md`, then the system shall review under the base copy and warn that a policy change was present.
- AC3: If the base ref cannot be read, then the system shall proceed without a policy section and warn prominently instead of reading the head copy.
- AC4: The run log shall identify the policy source ref and short content hash whenever a policy is loaded.
- AC5: The system shall not let repository policy override the contract, read-only mode, or operator configuration.

## Invariants & Edge Cases

- Producers: `git show <targetRef>:REVIEW.md` is the sole producer in `base` mode; the working tree is a producer only in explicit `head` mode (AC1).
- Consumers: `buildAgentPrompt` consumes the loaded text; stack prompts and harness reads remain advisory below it (AC5).
- Ordering keys: precedence is fixed (contract, operator config, base policy, stack, head harness) and stated verbatim in the prompt section (AC5).
- Legacy data: repos without `REVIEW.md` behave exactly as today, with a single informational log line (AC3).
- Multi-attempt sequences: repeated runs against the same base revision reuse the same hash, so summary warnings stay comparable across rounds (AC4).
- Local runs: when the target branch exists only locally, the same `git show` path applies; unresolvable refs follow AC3, never a silent head fallback.

## Out of Scope

| Feature | Reason |
|---------|--------|
| Per-directory `REVIEW.md` files | Root-only v1; demand must be proven before glob/policy merging |
| Deterministic parsing of calibration prose | Markdown stays prompt text; only provenance and caps are deterministic |
| Pinning `AGENTS.md`/`.cursor/rules` reads to base | Needs a context-packer redesign; warning-only mitigation here |

## Assumptions & Open Questions

| Assumption | Chosen default | Rationale | Confirmed |
|------------|---------------|----------------|-----------|
| Size cap | 20,000 characters, truncated with a visible note | Policy is calibration prose, not a second codebase | n |
| Missing base ref posture | Warn and proceed without policy | Local dry-runs against incomplete clones should not hard-fail | n |
| `head` mode retention | Keep as explicit opt-in with warning | Local experimentation value; never the default | y |

## Definition of Ready (DoR)

| Readiness Item | Requirement | Verification Method |
|----------------|-------------|---------------------|
| Target-ref resolution understood | CI uses `origin/<target>`, local uses the target branch | Inspection of `src/git/diff.ts` ref handling |
| Prompt precedence writable | Section placement in `buildAgentPrompt` identified | Inspection of `src/agent/prompt.ts` |
| Fixture diff constructible | A diff editing `REVIEW.md` is producible in tests | Temp-repo test in step 1 |

## Validation & Observation Notes

### Telemetry & Observable Signals

- Startup log line with policy source ref and short hash (or `none`).
- Summary warning when policy/harness files are part of the diff.
- Truncation note when the policy exceeds the cap.

### Negative & Failing Test Scenarios

- PR edits `REVIEW.md` to suppress a class, yet the class is still flagged under the base copy (AC2).
- Base ref unresolvable: no head content reaches the prompt and the warning fires (AC3).
- Oversized policy is truncated, never injected unbounded (AC1).

### Validation commands

- `node .agents/skills/sdw-spec/scripts/validate_spec.cjs --mode=authoring .sdw/specs/00005-base-ref-review-md-review-policy.md`
- `npm test`
- `npm run build`

## Memory Reconciliation

- Consulted: `sdw-memory query` for this batch returned no relevant traps (spec-memo 0 hints, file/constitution backends skipped); history hits only cover spec 00001.
- Fixed by this spec: n/a because no consulted trap matches this area.
- Not fixed: n/a because no consulted trap matches this area.
