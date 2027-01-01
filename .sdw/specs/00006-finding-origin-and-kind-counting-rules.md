---
id: null
slug: 00006-finding-origin-and-kind-counting-rules
title: "Finding origin and kind counting rules"
source: local
type: feature
status: draft
specDate: 2027-01-01
priority: mid
---

# Finding origin and kind counting rules

Goal: tag every finding with where it came from and how much it matters, then count only what should drive the loop.
Why: severity and score cannot distinguish a bug this diff introduced from a pre-existing defect it merely exposed, so round escalation and auto-fix treat both the same.
User-visible change: threads carry origin/kind tags, minor findings can be capped, and pre-existing findings stop consuming round budget or auto-fix effort.
Scope: additive `origin` and `kind` fields with derived defaults, validation, thread-marker round-trip, counting-rule changes, and prompt definitions.
Out of scope: a separate nit-reporting channel below the score threshold, and deterministic (non-agent) origin classification.
Human-owned decisions: whether minor findings cap by default, and which kinds escalation keeps.

### Design Intent

Adapted from Claude Ship's Important / Nit / Pre-existing tags (issue #35), with one deliberate rename: this runner's Phase 1 discards true nits, so `kind: nit` would mislabel its `suggestion` tier. The spec therefore uses `important | minor`, where `suggestion` defaults to `minor` but the agent may assert `important` with the proven material impact the prompt already requires. `origin: introduced | pre-existing` likewise needs agent judgement — a defect can predate the diff yet be anchored on a changed line that exposes it — so both fields are agent-asserted with deterministic defaults when omitted, keeping every engine compatible during rollout.

## Implementation Plan

### Steps

1. Extend `CodeReviewItem` in `src/ado/types.ts` with `origin?: 'introduced' | 'pre-existing'` and `kind?: 'important' | 'minor'`; normalise in `src/parser/review-response.ts` with defaults `introduced` and severity-derived kind (`critical`/`warning` → `important`, `suggestion` → `minor`).
   Done when: `test/parser.test.ts` covers explicit values, omitted-field defaults, and invalid-value rejection to the warning path.
2. Add consistency rules in `src/ado/review-validation.ts`: `minor` findings shall not carry `critical` severity, and unknown origin/kind values are publishable-gate failures.
   Done when: `test/review-validation.test.ts` covers each rule plus the untouched severity/score ranges.
3. Encode `origin`/`kind` as a hidden marker in `formatCommentForPosting` (`src/ado/format-thread.ts`) and parse it back in `src/ado/review-context.ts` into `ActiveThreadInfo`, so later rounds and auto-fix can classify existing threads.
   Done when: round-trip tests pass for both providers' thread parsing paths.
4. Apply counting rules: round persistence and escalation in `src/ado/round-state.ts` consider introduced findings (escalation keeps `critical` of either origin); a minor cap (`AGENTIC_CODE_REVIEWERS_MAX_MINOR`, default `0` = unlimited) trims lowest-score minors deterministically in the posting plan; auto-fix eligibility marking is consumed by spec 00008.
   Done when: `test/round-state.test.ts` proves a pre-existing-only run does not increment the round and escalation suppresses minors first.
5. Document the fields and counting rules in `skills/SYSTEM_PROMPT.md`, `docs/score_calc.md`, and `docs/flow-analysis.md`, including the rename rationale versus Claude's nit label.
   Done when: docs describe defaults, precedence, and the cap semantics in one place each.

Exact files and symbols: `src/ado/types.ts` `CodeReviewItem`, `src/parser/review-response.ts` `normalizeReviewItem`, `src/ado/review-validation.ts` `isPublishableReview`, `src/ado/format-thread.ts` `formatCommentForPosting`, `src/ado/review-context.ts`, `src/ado/round-state.ts` `decideRoundEscalation`, `src/ado/post-comments.ts` posting plan.

## Acceptance Criteria

- AC1: The review schema shall carry an origin classifying each finding as introduced or pre-existing.
- AC2: The review schema shall carry a kind classifying each finding as important or minor.
- AC3: When the agent omits origin or kind, the system shall derive the documented defaults instead of rejecting the finding.
- AC4: When a run contains only pre-existing findings, the system shall not increment the persisted review round for that run.
- AC5: When the minor cap is configured, the system shall keep the highest-score minor findings and report how many were suppressed.
- AC6: If a finding is classified minor, then the system shall reject a critical severity paired with that classification.

## Invariants & Edge Cases

- Producers: the agent asserts origin/kind; the parser derives defaults; markers on posted threads are the durable record across rounds (AC1, AC2, AC3).
- Consumers: round-state counting, the minor cap, auto-fix eligibility (spec 00008), and the report artifact (spec 00009) consume the normalised values (AC4, AC5).
- Ordering keys: cap trimming sorts minors by score descending, then file and line ascending, so repeated runs trim identically (AC5).
- Legacy data: threads posted before this spec lack markers and parse as `introduced`/`important`, preserving current gate behaviour (AC3).
- Multi-attempt sequences: a finding reposted in a later round keeps its marker classification, so it cannot flip origin to escape or enter counting (AC4).
- Agent mislabelling is possible by construction; the mitigation is visibility (tags on threads) plus human `wontFix` resolution, not deterministic reclassification (AC1).

## Out of Scope

| Feature | Reason |
|---------|--------|
| Reporting sub-threshold nits as threads | Phase 1 rejection of nits is a deliberate product stance |
| Deterministic origin inference from blame/history | Useful signal later; unreliable as the sole classifier now |
| Renaming existing severities | Additive fields only; score/severity contract stays stable |

## Assumptions & Open Questions

| Assumption | Chosen default | Rationale | Confirmed |
|------------|---------------|----------------|-----------|
| Kind vocabulary | `important` / `minor`, not `nit` | Matches this runner's proof bar for suggestions | n |
| Minor default cap | Unlimited (`0`) until eval data exists | Avoids silently dropping proven findings | n |
| Escalation keeps pre-existing criticals | Yes | Criticals stay visible to humans even when old | n |

## Definition of Ready (DoR)

| Readiness Item | Requirement | Verification Method |
|----------------|-------------|---------------------|
| Thread marker precedent exists | Hidden-marker round-trip patterns already used for round state | Inspection of `src/git/markers.ts` |
| Counting surfaces identified | Round persistence, escalation split, posting plan located | Inspection of `src/ado/round-state.ts` |
| Prompt contract point found | Severity table in `skills/SYSTEM_PROMPT.md` is the edit site | File inspection |

## Validation & Observation Notes

### Telemetry & Observable Signals

- Summary counts findings by origin and kind.
- Suppressed-minor count logged when the cap trims.
- Round-state log states whether the round incremented and why.

### Negative & Failing Test Scenarios

- `minor` paired with `critical` severity is rejected by the publishable gate (AC6).
- Pre-existing-only fixture converges without consuming round budget (AC4).
- Legacy thread without a marker parses with default classification (AC3).

### Validation commands

- `node .agents/skills/sdw-spec/scripts/validate_spec.cjs --mode=authoring .sdw/specs/00006-finding-origin-and-kind-counting-rules.md`
- `npm test`
- `npm run build`

## Memory Reconciliation

- Consulted: `sdw-memory query` for this batch returned no relevant traps (spec-memo 0 hints, file/constitution backends skipped); history hits only cover spec 00001.
- Fixed by this spec: n/a because no consulted trap matches this area.
- Not fixed: n/a because no consulted trap matches this area.
