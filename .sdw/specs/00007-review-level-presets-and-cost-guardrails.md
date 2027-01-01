---
id: null
slug: 00007-review-level-presets-and-cost-guardrails
title: "Review level presets and cost guardrails"
source: local
type: feature
status: draft
specDate: 2027-01-01
priority: mid
---

# Review level presets and cost guardrails

Goal: collapse scattered intensity knobs into named review levels with visible per-run cost.
Why: intensity today lives in model, variant, score minimum, timeout, rounds, and diff cap, with no single place a consumer can reason about cost versus depth.
User-visible change: `--review-level quick|standard|deep` presets, a token-budget guardrail, and cost aggregates in the step summary.
Scope: preset mapping onto existing knobs with per-knob explicit overrides, chunk-metric aggregation fixes, guardrail enforcement points, and consumer trigger guidance in docs.
Out of scope: opaque model picking per level, runner-side draft/fork skipping, and mid-run token aborts inside a single engine session.
Human-owned decisions: the exact preset values, and whether the token budget blocks posting or only warns.

### Design Intent

Claude Ship exposes Quick / Standard / Deep per repo (issue #35); the borrowable part is the preset surface, not its hidden model routing. Standard must reproduce today's defaults exactly (`score_min` 6, `maxRounds` 10, timeout 600000, diff cap 100000) so existing consumers see no behaviour change. Depth comes from effort-adjacent knobs this runner already owns — larger diff budget, longer timeout, verification on (spec 00004) — never from lowering the publication threshold, which would trade precision for busywork. Explicit CLI/env per-knob values always win over the preset piece-wise; the model choice stays explicit per engine.

## Implementation Plan

### Steps

1. Add level resolution in `src/config.ts`: parse `--review-level` / `AGENTIC_CODE_REVIEWERS_REVIEW_LEVEL`, track which knobs the operator set explicitly (CLI or env), then apply preset values only to unset knobs. Presets: quick = scoreMin 7, timeout 300000, rounds 5, diffMaxBytes 50000; standard = today's defaults; deep = timeout 1200000, diffMaxBytes 200000, verification on when spec 00004 is available.
   Done when: `test/config.test.ts` proves the full precedence matrix (explicit knob over preset over default) and invalid-level rejection.
2. Fix parallel cost accounting in `src/orchestrator/parallel-runner.ts`: sum normalised metrics and wall time across chunks instead of reporting the last chunk only.
   Done when: `test/orchestrator.test.ts` asserts summed tokens across chunk results.
3. Add the token guardrail `AGENTIC_CODE_REVIEWERS_MAX_TOKENS_PER_RUN` (`0` = off, not a mid-session abort): preflight estimate warns when the built prompt alone plausibly exceeds the budget; in parallel mode, launching stops between chunks once cumulative metrics exceed it and the run is marked partial.
   Done when: tests cover off, warn-only preflight, and between-chunk stopping.
4. Render level, total tokens, wall time, and posted/dropped counts in `formatGateSummary` (`src/ado/gate.ts`) and pipeline logging; document levels, the mapping table, and recommended consumer triggers (open-only versus every-push, draft skipping at workflow level) in `README.md` and `docs/workflows.md`.
   Done when: summary snapshot tests include the level line in both providers' outputs.

Exact files and symbols: `src/config.ts` `loadConfig` and `parseArgs`, `src/env.ts` `env`, `src/orchestrator/parallel-runner.ts` `runParallelReview`, `src/ado/gate.ts` `formatGateSummary`, `src/engine/types.ts` `ENGINE_METRIC_KEYS`.

## Acceptance Criteria

- AC1: The runner shall accept a review level preset of quick, standard, or deep from CLI or env configuration.
- AC2: When a knob is explicitly configured, the system shall prefer that value over the selected preset value for that knob.
- AC3: When no level is configured, the system shall reproduce the current default behaviour for every knob.
- AC4: The step summary shall report the resolved level, total tokens, and wall time for the run.
- AC5: If cumulative tokens exceed the configured budget between parallel chunks, then the system shall stop launching further chunks and mark the run partial.
- AC6: If an unknown level value is configured, then the system shall fail fast naming the valid levels.

## Invariants & Edge Cases

- Producers: `loadConfig` is the sole level-resolution point; engines and orchestrators only consume resolved knobs (AC1, AC2).
- Consumers: prompt (`scoreMin`), gates, timeout handling, and summary rendering read the same resolved config, preserving today's single-source rule (AC3).
- Ordering keys: preset application is per-knob independent; no knob's explicitness affects another knob's preset value (AC2).
- Legacy data: pipelines setting individual env vars without a level observe byte-identical resolved config (AC3).
- Multi-attempt sequences: a run stopped by the token guardrail between chunks still merges completed chunks through the existing partial-status path (AC5).
- Single-session runs cannot abort mid-engine on tokens; the guardrail there is preflight warning plus post-run reporting, stated honestly in docs (AC5).

## Out of Scope

| Feature | Reason |
|---------|--------|
| Automatic model or variant selection per level | Engine-specific semantics; model choice stays explicit |
| `--skip-drafts` / `--skip-forks` runner flags | Draft/fork state is not in the `PlatformProvider` contract; workflow-level skipping is documented instead |
| Mid-session token abort | Engines expose no safe cancellation accounting; timeout remains the hard stop |

## Assumptions & Open Questions

| Assumption | Chosen default | Rationale | Confirmed |
|------------|---------------|----------------|-----------|
| Quick preset score floor | 7 | Quick means fewer threads, not shallower proof per thread | n |
| Deep preset verification | On when spec 00004 has landed, otherwise unchanged | Avoids coupling this spec's delivery to 00004 | n |
| Token budget default | `0` (off) with preflight warning support | Hard numeric defaults would break large-PR consumers | n |

## Definition of Ready (DoR)

| Readiness Item | Requirement | Verification Method |
|----------------|-------------|---------------------|
| Default values inventoried | Every preset knob's current default located in `loadConfig` | Inspection of `src/config.ts` |
| Explicitness currently untracked | Each knob's resolution expression reviewed | Inspection of `src/config.ts` and `src/env.ts` |
| Metrics aggregation bug confirmed | Last-chunk-only metrics in parallel runner | Inspection of `src/orchestrator/parallel-runner.ts` |

## Validation & Observation Notes

### Telemetry & Observable Signals

- Summary lines for level, tokens, wall time, and budget warnings.
- Partial-run marker when the guardrail stops chunk launches.
- Config log names the resolved preset and any explicit overrides.

### Negative & Failing Test Scenarios

- Unknown level fails fast before workspace preparation (AC6).
- Explicit env `SCORE_MIN=6` beats a quick preset that would raise it to 7 (AC2).
- Budget exceeded between chunks: no further chunk launches, completed work still posts (AC5).

### Validation commands

- `node .agents/skills/sdw-spec/scripts/validate_spec.cjs --mode=authoring .sdw/specs/00007-review-level-presets-and-cost-guardrails.md`
- `npm test`
- `npm run build`

## Memory Reconciliation

- Consulted: `sdw-memory query` for this batch returned no relevant traps (spec-memo 0 hints, file/constitution backends skipped); history hits only cover spec 00001.
- Fixed by this spec: n/a because no consulted trap matches this area.
- Not fixed: n/a because no consulted trap matches this area.
