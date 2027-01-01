---
id: "43"
slug: 00006-finding-origin-and-kind-counting-rules
title: "Finding origin and kind counting rules"
source: github
sourceIssue: 43
sourceUrl: https://github.com/jpolvora/agentic-code-reviewers/issues/43
type: feature
status: implemented
specDate: 2027-01-01
priority: mid
---
# Finding origin and kind counting rules

Goal: tag every finding with where it came from (`origin`) and how much it matters (`kind`), then count only what should drive review rounds and auto-fix.
Why: severity and score cannot distinguish a bug introduced by the PR from a pre-existing defect exposed by it, so round escalation, auto-fix, and consumer merge gates treat both identically.
User-visible change: inline threads carry visible English tags (`[Pre-existing]`, `[Minor]`) plus a machine-readable marker, minor findings can be capped, and pre-existing findings stop consuming round budget or auto-fix effort.
Scope: additive `origin` and `kind` fields with derived defaults, validation, shared marker round-trip across both GitHub and Azure DevOps thread readers, round-state/minor-cap counting rules, and prompt/docs updates.
Out of scope: a separate sub-threshold nit channel, non-thread summary-only posting modes, and deterministic git-blame origin classification.
Human-owned decisions: the `important`/`minor` vocabulary, whether the minor cap defaults to unlimited (`0`), and whether escalation retains pre-existing criticals.

Tracker: [GitHub issue #43](https://github.com/jpolvora/agentic-code-reviewers/issues/43). The frontmatter `id: "43"`, `sourceIssue: 43`, and `source: github` make `sdw-ship-pr` append `Closes #43` to the delivery pull request body, so GitHub closes this issue automatically when the delivery PR merges.

### Design Intent

Adapted from Claude Ship's Important / Nit / Pre-existing tags (issue #35), with one deliberate rename: this runner's Phase 1 discards true nits, so `kind: nit` would mislabel its proven `suggestion` tier. The schema therefore uses `kind: important | minor` (where `critical`/`warning` default to `important` and `suggestion` defaults to `minor`) and `origin: introduced | pre-existing` (default `introduced`). Both fields are additive so every engine stays compatible during rollout.

For external CI consumers (such as `spec-driven-workflow`), `pre-existing` and `minor` findings still post as tagged inline threads for human and external-fixer (`sdw-ship-pr` / `sdw-fixer`) visibility, carry a shared hidden HTML marker parsed by both `GithubProvider` and `AdoProvider` into `ActiveThreadInfo` and `PendingPrThread`, are excluded from round-budget counting and `--auto-fix`, and flow into `review-report.json` (`openBotThreads`, spec 00009) so consumer CI workflows can gate merges semantically instead of blocking on raw thread counts.

## Implementation Plan

### Prior Work Sweep

- Reviewed existing workspace implementations and tracker references prior to specification formulation: `ActiveThreadInfo`/`PendingPrThread` readers in `GithubProvider`/`AdoProvider`, round-state counting, and `src/orchestrator/autofix-runner.ts`.

### Steps

1. Extend `CodeReviewItem`, `ActiveThreadInfo`, and `PendingPrThread` in `src/ado/types.ts` with `origin?: 'introduced' | 'pre-existing'` and `kind?: 'important' | 'minor'`; normalise in `src/parser/review-response.ts` (`normalizeReviewItem`) with defaults `origin = 'introduced'` and severity-derived `kind` (`critical`/`warning` → `important`, `suggestion` → `minor`), rejecting unknown string values cleanly to the validation gate.
   Done when: `test/parser.test.ts` covers explicit values, omitted-field defaults, and invalid-value handling.
2. Add consistency rules in `src/ado/review-validation.ts` (`isPublishableReview`): `kind: 'minor'` shall not pair with `severity: 'critical'`, and unknown `origin`/`kind` values fail the publishable gate.
   Done when: `test/review-validation.test.ts` covers each new rule alongside existing severity/score checks.
3. Add a shared metadata marker codec in `src/git/markers.ts` (`formatFindingMetaMarker` / `parseFindingMetaMarker`, e.g. `<!-- acr-meta: origin=introduced kind=important -->`), emit the hidden marker plus visible English badges (`[Pre-existing]`, `[Minor]`) in `src/ado/format-thread.ts` (`formatCommentForPosting`), and parse the marker in **both** `src/ado/review-context.ts` and `src/provider/github.ts` (`getPullRequestReviewContext`) into both `ActiveThreadInfo` and `PendingPrThread` (defaulting legacy markerless threads to `introduced`/`important`).
   Done when: round-trip tests pass for both Azure DevOps and GitHub thread parsers, including legacy threads without markers.
4. Apply counting rules:
   - In `src/index.ts` and `src/ado/round-state.ts`, compute `hasOpenIssues` for round persistence/escalation from **introduced** net-new findings and **introduced** open pending bot threads (`PendingPrThread.origin !== 'pre-existing'`), while escalation keeps `critical` findings of either origin.
   - Add `--max-minor` CLI flag and `AGENTIC_CODE_REVIEWERS_MAX_MINOR` env var (`0` = unlimited, default) in `src/config.ts` and `src/env.ts`; apply the cap deterministically to **net-new** minor findings after deduplication against `existingKeys` (sorting by `score` descending, then `fileName` and `lineNumber` ascending) and log/record the suppressed minor count.
   Done when: `test/round-state.test.ts` and posting-plan tests prove a PR with only pre-existing new or pending threads does not increment the round, escalation keeps criticals, and the minor cap trims net-new minors deterministically.
5. Document `origin`, `kind`, defaults, marker format, counting rules, and consumer semantic gating (via spec 00009) in `skills/SYSTEM_PROMPT.md`, `docs/score_calc.md`, `docs/flow-analysis.md`, `README.md`, and `.env.example`.
   Done when: docs define the schema fields, defaults, rename rationale vs `nit`, and minor-cap semantics consistently.

Exact files and symbols: `src/ado/types.ts` `CodeReviewItem` / `ActiveThreadInfo` / `PendingPrThread`, `src/parser/review-response.ts` `normalizeReviewItem`, `src/ado/review-validation.ts` `isPublishableReview`, `src/git/markers.ts`, `src/ado/format-thread.ts` `formatCommentForPosting`, `src/ado/review-context.ts` `getPullRequestReviewContext`, `src/provider/github.ts` `getPullRequestReviewContext`, `src/ado/round-state.ts` `decideRoundEscalation` / `splitReviewsForEscalation`, `src/ado/post-comments.ts`, `src/index.ts` `main`, `src/config.ts`, `src/env.ts`, `skills/SYSTEM_PROMPT.md`.

## Acceptance Criteria

- AC1: The review schema shall carry an `origin` field classifying each finding as `introduced` or `pre-existing`.
- AC2: The review schema shall carry a `kind` field classifying each finding as `important` or `minor`.
- AC3: When the agent omits `origin` or `kind`, the system shall derive the documented defaults (`introduced`, and severity-derived `kind`) instead of rejecting the finding.
- AC4: When a run has only `pre-existing` new findings and only `pre-existing` open bot threads, the system shall not increment the persisted review round for that run.
- AC5: When a positive minor cap is configured, the system shall keep the highest-score net-new minor findings and record how many net-new minors were suppressed.
- AC6: If a finding is classified `minor`, then the system shall reject a `critical` severity paired with that classification.
- AC7: The GitHub and Azure DevOps thread readers shall parse the hidden metadata marker into `ActiveThreadInfo` and `PendingPrThread`, defaulting legacy markerless threads to `introduced` and `important`.

## Invariants & Edge Cases

- Producers: the investigating agent asserts `origin`/`kind`; the parser derives defaults; hidden HTML markers on posted threads are the durable cross-round record (AC1, AC2, AC3, AC7).
- Consumers: round-state counting, the minor cap, auto-fix pre-filtering (spec 00008), external fixers reading thread bodies, and the report artifact (spec 00009 `openBotThreads`) consume the normalised values (AC4, AC5, AC7).
- Ordering keys: minor-cap trimming sorts net-new minors by `score` descending, then `fileName` ascending, then `lineNumber` ascending, so repeated runs trim identically (AC5).
- Legacy data: threads posted before this spec lack markers and parse as `introduced`/`important` on both providers, preserving existing gate and round-state behaviour (AC3, AC7).
- Multi-attempt sequences: an open `pre-existing` thread from round 1 carries its marker into round 2 (`PendingPrThread.origin === 'pre-existing'`), so subsequent rounds with zero introduced findings never burn round budget or flip classification (AC4, AC7).
- Agent mislabelling is possible by construction; the mitigation is visible thread tags (`[Pre-existing]`, `[Minor]`) plus human resolution and consumer-side report gating (spec 00009) (AC1, AC2).

## Out of Scope

| Feature | Reason |
|---------|--------|
| Reporting sub-threshold nits as threads | Phase 1 rejection of nits is a deliberate product stance |
| Summary-only / non-thread posting mode for pre-existing or minor findings | Consumers use tagged inline threads plus `review-report.json` (spec 00009) for semantic gating |
| Deterministic origin inference from `git blame` | Useful future signal; unreliable as sole classifier now |
| Renaming existing severities | Additive fields only; score/severity contract stays stable |

## Assumptions & Open Questions

| Assumption | Chosen default | Rationale | Confirmed |
|------------|----------------|-----------|-----------|
| Posting & consumer gating posture | Post tagged inline threads (`[Pre-existing]`/`[Minor]` + marker), exclude from round/auto-fix, gate semantically via spec 00009 `openBotThreads` | Keeps human and external-fixer visibility without conflating reporting with merge policy | Yes |
| Kind vocabulary | `important` / `minor`, not `nit` | Matches this runner's proof bar for `suggestion` findings | Yes |
| Minor default cap | Unlimited (`0`) until eval data exists | Avoids silently dropping proven findings by default | Yes |
| Escalation keeps pre-existing criticals | Yes | Criticals remain visible to humans even when pre-existing | Yes |

## Definition of Ready (DoR)

| Readiness Item | Requirement | Verification Method |
|----------------|-------------|---------------------|
| Thread marker precedent verified | Hidden HTML markers already round-trip across ADO and GitHub | Inspection of `src/git/markers.ts` and `src/provider/github.ts` |
| Dual-provider thread readers verified | Both `src/ado/review-context.ts` and `src/provider/github.ts` parse open threads independently | Code inspection of both files |
| Round-counting surface verified | `hasOpenIssues` in `src/index.ts` reads `wouldPostReviewsPre` and `gatePendingBeforePost` | Inspection of `src/index.ts` and `src/ado/round-state.ts` |

## Validation & Observation Notes

### Telemetry & Observable Signals

- Summary counts findings by `origin` and `kind`.
- Suppressed-minor count logged when the cap trims net-new minors.
- Round-state log states whether the round incremented and why (e.g., skipped because only pre-existing threads exist).

### Negative & Failing Test Scenarios

- `minor` paired with `critical` severity is rejected by `isPublishableReview` (AC6).
- Round 2 with 0 new introduced findings and 1 open `pre-existing` bot thread does not increment persisted round (AC4).
- Legacy thread without `<!-- acr-meta: ... -->` marker parses as `introduced`/`important` in both GitHub and ADO providers (AC7).
- Minor cap of 2 with 4 net-new minors keeps top 2 by `(score desc, fileName asc, lineNumber asc)` and logs 2 suppressed (AC5).

### Validation commands

- `node .agents/skills/sdw-spec/scripts/validate_spec.cjs --mode=authoring .sdw/specs/00006-finding-origin-and-kind-counting-rules.md`
- `npm test`
- `npm run build`

## Memory Reconciliation

- Consulted: `sdw-memory query` returned no relevant traps (spec-memo 0 hints, memory-traps/files/constitution skipped; history covers spec 00001 only).
- Fixed by this spec: n/a because no consulted trap matches this area.
- Not fixed: n/a because no consulted trap matches this area.
