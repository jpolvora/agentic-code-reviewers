---
id: "41"
slug: 00004-verification-pass-before-publishing
title: "Verification pass before publishing"
source: github
sourceIssue: 41
sourceUrl: https://github.com/jpolvora/agentic-code-reviewers/issues/41
type: feature
status: implemented
specDate: 2027-01-01
priority: high
---
# Verification pass before publishing

Goal: drop false-positive findings before a human sees them, via a separate read-only verification agent.
Why: today the investigating agent's own output becomes threads after deterministic gates; Claude Ship's strongest quality lever is an independent verifier that re-checks each finding against the code and discards unconfirmed ones.
User-visible change: opt-in `--verify-findings` publishing fewer, better-confirmed threads, plus a full funnel in console and CI summaries (`found → publishable → net-new → verified/unverified/dropped → posted`).
Scope: one verification pass over net-new publishable findings in sequential and parallel modes, verdicts by candidate index, zero-candidate short-circuit, fail-open on verifier error, metric aggregation, meta-reviewer retirement, and funnel accounting across both providers.
Out of scope: downgrading severity, changing prompts of the investigating agent, verifier-specific model selection, and making verification the default.
Human-owned decisions: the exact v1 drop reason-code taxonomy, and the eval threshold (spec 00003) that would justify enabling verification by default.

Tracker: [GitHub issue #41](https://github.com/jpolvora/agentic-code-reviewers/issues/41). The frontmatter `id: "41"`, `sourceIssue: 41`, and `source: github` make `sdw-ship-pr` append `Closes #41` to the delivery pull request body, so GitHub closes this issue automatically when the delivery PR merges.

### Design Intent

This replaces the narrow meta-reviewer cleanly instead of keeping legacy parallel-only scaffolding (per the repository's No-Legacy policy): `runMetaReviewer` only runs after parallel chunks, receives a 30 KB diff excerpt in Portuguese with no evidence files, and `runParallelReview` unconditionally merges original `critical` findings back so it cannot drop a false-positive critical (`src/orchestrator/parallel-runner.ts`). The verification pass is mode-independent, runs only on **net-new** findings after deduplication against `existingKeys` and round escalation (avoiding wasted tokens on already-posted or suppressed findings), short-circuits with zero engine calls when no candidates remain, re-reads cited `file:line` and bounded `impactPaths` with read-only sandbox tools available, returns `confirm | drop` verdicts keyed by candidate index, aggregates verifier tokens/wall time into run totals, and fails open — a broken verifier keeps all candidates and marks them unverified rather than silently losing a real critical.

Borrowed from Claude Ship Code Review (issue #35): finder → independent verification against code → dedupe/rank → post.

## Implementation Plan

### Prior Work Sweep

- Reviewed existing workspace implementations and tracker references prior to specification formulation: `src/orchestrator/parallel-runner.ts` (`runMetaReviewer`, `runParallelReview`, `existingKeys` dedupe) and the Claude Ship finder/verifier pattern from issue #35.

### Steps

1. Add `src/orchestrator/verification.ts` (`verifyReviews(config, engine, logger, candidates, diffContext)`): when `candidates.length === 0`, return immediately with zero engine calls; otherwise build an English prompt containing each candidate by array index, changed hunks for cited files, and bounded `impactPaths` contents (while running in the existing read-only sandbox so the verifier can inspect surrounding code via tools), parse index-keyed `{ verdicts: [{ index, verdict: 'confirm' | 'drop', reasonCode? }] }` via `extractJsonFromAgentOutput`, and return `{ confirmed, dropped, unverified, metrics, elapsedMs }`. On engine error or malformed/incomplete verdicts, fail open by returning all candidates as `unverified`.
   Done when: unit tests in `test/verification.test.ts` cover zero-candidate short-circuit, index-keyed confirm/drop parsing, unknown-index rejection, and fail-open on error or malformed JSON without live engine calls.
2. Wire verification into `src/index.ts` after `parseCodeReviewResponse`, deduplication (`existingKeys`), and round escalation — strictly before thread posting — for both sequential and parallel runs; sum verifier token metrics and elapsed time into the run totals; retire `src/orchestrator/meta-reviewer.ts`, `metaReviewer` config/env (`AGENTIC_CODE_REVIEWERS_META_REVIEWER`), and the critical-bypass merge in `src/orchestrator/parallel-runner.ts`.
   Done when: tests verify verification executes only on net-new post-escalation findings, never invokes the engine when net-new count is 0, sums verifier metrics into run totals, and allows a verifier to drop a false-positive critical with a reason code.
3. Add funnel accounting (`ReviewFunnel`: `found`, `policyRejected`, `safeOutputsRejected`, `publishable`, `deduped`, `escalationSuppressed`, `netNew`, `verified`, `unverified`, `dropped`, `dropReasons`, `posted`) populated across `parseCodeReviewResponse` (`src/ado/post-comments.ts`), `src/index.ts`, and rendered in `formatGateSummary` (`src/ado/gate.ts`), `GithubProvider.emitPipelineReviewOutput` (`src/provider/github.ts`), and `emitPipelineReviewOutput` (`src/ado/pipeline-logging.ts` / `src/provider/azuredevops.ts`).
   Done when: unit tests for `formatGateSummary`, GitHub step summary, and ADO summary assert funnel counts and drop reason totals for mixed confirm/drop/fail-open runs.
4. Add config plumbing: `--verify-findings` CLI flag and `AGENTIC_CODE_REVIEWERS_VERIFY` env var (default `false`) in `src/env.ts` and `src/config.ts`; update `.env.example`, `README.md`, `AGENTS.md`, and `docs/flow-analysis.md` (including removal of `AGENTIC_CODE_REVIEWERS_META_REVIEWER`).
   Done when: `test/config.test.ts` covers CLI-over-env precedence, default-off behaviour, and removal of retired meta-reviewer plumbing.

Exact files and symbols: `src/orchestrator/meta-reviewer.ts` (retire), `src/orchestrator/parallel-runner.ts` `runParallelReview`, `src/index.ts` `main`, `src/config.ts` `loadConfig` / `parseArgs`, `src/env.ts` `ENV` / `env`, `src/ado/types.ts` `ParsedCodeReviewResponse`, `src/ado/post-comments.ts` `parseCodeReviewResponse`, `src/ado/gate.ts` `formatGateSummary`, `src/provider/github.ts` `emitPipelineReviewOutput`, `src/ado/pipeline-logging.ts` `emitPipelineReviewOutput`, new `src/orchestrator/verification.ts` `verifyReviews`, new `test/verification.test.ts`.

## Acceptance Criteria

- AC1: When verification is enabled and net-new publishable findings exist after deduplication and escalation, the system shall invoke a separate read-only verification session to re-check each candidate before any thread is posted.
- AC2: When verification is enabled and zero net-new publishable findings remain, the system shall skip the verification session without invoking the engine.
- AC3: If the verifier drops a finding, then the system shall exclude that finding from posting and record the drop reason code in the funnel.
- AC4: If the verification session fails or returns malformed output, then the system shall keep all candidate findings, count them as unverified, and continue publishing.
- AC5: The console and provider CI summaries shall report the funnel counts (found, publishable, net-new, verified, unverified, dropped, and posted) and include verifier token usage in the run totals.
- AC6: When verification is disabled, the system shall publish the exact findings that the deterministic gates already publish without invoking a verification session.

## Invariants & Edge Cases

- Producers: sequential and parallel investigating runs produce raw candidates; `src/index.ts` applies deterministic gates, dedup, and escalation before feeding net-new candidates to `verifyReviews` (AC1, AC2, AC6).
- Consumers: `setPullRequestComments`, `formatGateSummary`, provider CI summaries (`GITHUB_STEP_SUMMARY` / ADO summary), and the report artifact (spec 00009) consume the post-verification findings and funnel (AC3, AC5).
- Ordering keys: verdicts bind to candidates strictly by 0-based array index, never by paraphrased file/line text, so duplicate lines cannot cross-assign verdicts (AC1, AC3).
- Legacy data: threads already posted in earlier rounds are untouched and filtered out via `existingKeys` before verification runs (AC1, AC2).
- Multi-attempt sequences: a verifier transport error or partial/malformed verdict array fails open across the whole batch (keeping all candidates as unverified), because partial verdict application could silently drop a true critical (AC4).
- Critical findings receive no bypass: the verifier may drop a false-positive critical only with an explicit reason code visible in the funnel (AC3).
- Cost guardrail: verification adds a second engine session only when net-new candidates > 0, sums its tokens into run totals, and remains opt-in until spec 00003 baselines justify flipping the default (AC2, AC5, AC6).

## Out of Scope

| Feature | Reason |
|---------|--------|
| Severity downgrade verdicts | Confirm/drop only in v1; downgrade semantics need eval data first |
| Verifier-specific model selection | Engine/model stay operator-explicit per the shared-config rule |
| Verifying already-posted threads | Re-litigation control belongs to resolved-thread memory, not this pass |
| Keeping legacy `metaReviewer` fallback | Retired cleanly per repository No-Legacy policy |

## Assumptions & Open Questions

| Assumption | Chosen default | Rationale | Confirmed |
|------------|----------------|-----------|-----------|
| Separate session vs same-session second phase | Separate read-only `engine.run` session | Independent context reduces correlated-error blind spots | Yes |
| Failure posture | Fail open, count all candidates unverified | Silently dropping a true critical on verifier error is worse than posting noise | Yes |
| Meta-reviewer retirement | Remove `metaReviewer` and `AGENTIC_CODE_REVIEWERS_META_REVIEWER` cleanly | Replaces inferior parallel-only filter without carrying dead legacy paths | Yes |
| Reason codes v1 | `unreachable`, `wrong-line`, `already-handled`, `insufficient-evidence` | Small closed taxonomy keeps funnel and report aggregation comparable | Yes |

## Definition of Ready (DoR)

| Readiness Item | Requirement | Verification Method |
|----------------|-------------|---------------------|
| Meta-reviewer limits confirmed | Critical bypass, excerpt-only prompt, and absence of `--meta-reviewer` CLI verified | Inspection of `src/orchestrator/parallel-runner.ts` and `src/config.ts` |
| Pipeline ordering verified | Dedup (`existingKeys`) and escalation points located before posting | Inspection of `src/index.ts` |
| Summary surfaces verified | Console (`formatGateSummary`), GitHub (`GITHUB_STEP_SUMMARY`), and ADO (`pipeline-logging.ts`) located | Code inspection of `src/ado/gate.ts`, `src/provider/github.ts`, `src/ado/pipeline-logging.ts` |

## Validation & Observation Notes

### Telemetry & Observable Signals

- Funnel counts rendered in console summary, `GITHUB_STEP_SUMMARY`, and ADO build summary.
- Verifier drop reasons aggregated by reason code in logs and summaries.
- Verifier tokens and elapsed time added to total run metrics.
- Unverified count non-zero whenever the verifier fails open.

### Negative & Failing Test Scenarios

- Zero net-new findings (clean PR or all duplicates): verifier engine is called 0 times (AC2).
- Verifier drops a planted false-positive critical with reason code `unreachable`: thread is not posted and funnel records `dropped: 1` (AC3).
- Verifier engine throws or returns malformed JSON: all candidates post and summary reports `unverified` equal to candidate count (AC4).
- Verification disabled reproduces today's posting set exactly (AC6).

### Validation commands

- `node .agents/skills/sdw-spec/scripts/validate_spec.cjs --mode=authoring .sdw/specs/00004-verification-pass-before-publishing.md`
- `npm test`
- `npm run build`

## Memory Reconciliation

- Consulted: `sdw-memory query` returned no relevant traps (spec-memo 0 hints, memory-traps/files/constitution skipped; history covers spec 00001 only).
- Fixed by this spec: n/a because no consulted trap matches this area.
- Not fixed: n/a because no consulted trap matches this area.
