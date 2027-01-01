---
id: null
slug: 00004-verification-pass-before-publishing
title: "Verification pass before publishing"
source: local
type: feature
status: draft
specDate: 2027-01-01
priority: high
---

# Verification pass before publishing

Goal: drop false-positive findings before a human sees them, via a separate verification agent.
Why: today the investigating agent's own output becomes threads after deterministic gates; Claude Ship's biggest quality lever is a verifier that re-checks each finding against the code and discards unconfirmed ones.
User-visible change: opt-in `--verify-findings` publishing fewer, better-confirmed threads, plus a funnel in the step summary (`found → publishable → verified → posted`).
Scope: one verification pass over publishable findings in sequential and parallel modes, verdicts by candidate index, fail-open on verifier error, and funnel accounting.
Out of scope: downgrading severity, changing prompts of the investigating agent, and making verification the default.
Human-owned decisions: the reason-code taxonomy, and the eval threshold (spec 00003) that would justify flipping the default.

### Design Intent

This replaces the narrow meta-reviewer instead of duplicating it: `runMetaReviewer` only runs after parallel chunks, receives a 30 KB diff excerpt with no evidence files, and the parallel runner merges original `critical` findings back unconditionally, so it technically cannot drop one (`src/orchestrator/parallel-runner.ts`). The verification pass is mode-independent, re-reads the cited `file:line` and `impactPaths` evidence, returns `confirm | drop` verdicts keyed by candidate index with reason codes, and fails open — a broken verifier keeps the finding and counts it unverified rather than silently losing a possible critical.

Borrowed from Claude Ship Code Review (issue #35): several finders → verification against the code → dedupe/rank → post. Adapted here because this runner has one investigating agent with a two-phase proof contract, so verification is opt-in until spec 00003 measures whether it earns its cost and latency.

## Implementation Plan

### Steps

1. Add `src/orchestrator/verification.ts` with `verifyReviews(config, engine, logger, candidates, diffContext)`: builds an English prompt containing each candidate by index, the changed hunks for cited files, and bounded contents of `impactPaths`, then parses verdicts (`confirm`, `drop` + reason code) via `parseAgentReviewOutput`-style extraction.
   Done when: unit tests cover index-keyed verdict parsing, unknown-index rejection, and malformed-output handling without engine calls.
2. Wire verification into `src/index.ts` after `parseCodeReviewResponse` and before `getCodeReviewPostingPlan`, for both sequential and parallel runs; remove the critical-bypass merge in `runParallelReview` and retire `runMetaReviewer` (keeping `--meta-reviewer` as a deprecated alias for verification in v1).
   Done when: a sequential run with verification enabled drops a planted false-positive fixture thread and keeps a confirmed critical.
3. Add funnel accounting to `ParsedCodeReviewResponse` (`found`, `publishable`, `verified`, `unverified`, `dropped`) and render it in `formatGateSummary` (`src/ado/gate.ts`) plus pipeline logging.
   Done when: dry-run output shows all five counts for a mixed confirm/drop/error verifier scenario.
4. Add config plumbing: `--verify-findings` CLI and `AGENTIC_CODE_REVIEWERS_VERIFY` env in `src/env.ts` / `src/config.ts`, documented in `.env.example`, `README.md`, and `docs/flow-analysis.md`.
   Done when: `test/config.test.ts` covers CLI-over-env precedence and the default-off behaviour.

Exact files and symbols: `src/orchestrator/meta-reviewer.ts` `runMetaReviewer`, `src/orchestrator/parallel-runner.ts` `runParallelReview`, `src/index.ts` `main`, `src/ado/post-comments.ts` `parseCodeReviewResponse`, `src/ado/gate.ts` `formatGateSummary`, new `src/orchestrator/verification.ts` `verifyReviews`.

## Acceptance Criteria

- AC1: When verification is enabled, the system shall re-check each publishable finding against its cited evidence before any thread is posted.
- AC2: If the verifier drops a finding, then the system shall exclude that finding from posting and record the reason code in the funnel.
- AC3: If the verification call fails or returns malformed output, then the system shall keep the candidate findings and count them as unverified.
- AC4: The step summary shall report found, publishable, verified, unverified, and posted counts for every review run.
- AC5: When verification is disabled, the system shall publish exactly the findings the deterministic gates already publish today.

## Invariants & Edge Cases

- Producers: the investigating agent (sequential or parallel chunks) produces candidates; only `src/index.ts` ordering decides what reaches verification (AC1, AC5).
- Consumers: `getCodeReviewPostingPlan` and providers consume the post-verification set; auto-fix only ever sees posted threads (AC2).
- Ordering keys: verdicts bind to candidates by array index, never by paraphrased file/line text, so duplicate lines cannot cross-assign verdicts (AC1).
- Legacy data: threads already posted in earlier rounds are unaffected; verification applies only to new findings in the current run (AC5).
- Multi-attempt sequences: a verifier error after some verdicts parsed keeps all candidates (fail-open), because partial verdict application could drop a critical on a transport failure (AC3).
- Critical findings receive no bypass: the verifier may drop a critical only with a reason code, and that drop is visible in the funnel (AC2).
- Cost guardrail: verification is a second full agent session; it stays opt-in until spec 00003 baselines justify a default (AC5).

## Out of Scope

| Feature | Reason |
|---------|--------|
| Severity downgrade verdicts | Confirm/drop only in v1; downgrade semantics need eval data first |
| Verifier-specific model selection | Engine/model stay operator-explicit per the shared-config rule |
| Verifying already-posted threads | Re-litigation control belongs to resolved-thread memory, not this pass |

## Assumptions & Open Questions

| Assumption | Chosen default | Rationale | Confirmed |
|------------|---------------|----------------|-----------|
| Separate session vs same-session second phase | Separate `engine.run` session | Independent context reduces correlated-error blind spots | n |
| Failure posture | Fail open, count unverified | Losing a true critical silently is worse than posting noise | n |
| Reason codes v1 | `unreachable`, `wrong-line`, `already-handled`, `insufficient-evidence` | Small closed taxonomy keeps funnel reporting comparable | n |

## Definition of Ready (DoR)

| Readiness Item | Requirement | Verification Method |
|----------------|-------------|---------------------|
| Meta-reviewer limits confirmed | Critical bypass and excerpt-only prompt verified in code | Inspection of `parallel-runner.ts` merge step |
| Eval baseline implied | Fixture exists to prove a planted false positive drops | Spec 00003 corpus or seed-adjacent fixture test |
| Funnel consumers identified | Gate summary and pipeline logging are the display surfaces | Inspection of `src/ado/gate.ts` |

## Validation & Observation Notes

### Telemetry & Observable Signals

- Funnel counts in step summary and `GITHUB_STEP_SUMMARY` / ADO build summary.
- Verifier drop reasons aggregated by reason code in logs.
- Unverified count non-zero whenever the verifier errors (fail-open visibility).

### Negative & Failing Test Scenarios

- Verifier drops a planted false-positive-bait finding from spec 00003 corpus (AC2).
- Verifier engine throws: candidates still post and summary reports unverified count (AC3).
- Verification disabled reproduces today's posting set exactly (AC5).

### Validation commands

- `node .agents/skills/sdw-spec/scripts/validate_spec.cjs --mode=authoring .sdw/specs/00004-verification-pass-before-publishing.md`
- `npm test`
- `npm run build`

## Memory Reconciliation

- Consulted: `sdw-memory query` for this batch returned no relevant traps (spec-memo 0 hints, file/constitution backends skipped); history hits only cover spec 00001.
- Fixed by this spec: n/a because no consulted trap matches this area.
- Not fixed: n/a because no consulted trap matches this area.
