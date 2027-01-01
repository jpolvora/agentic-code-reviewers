---
id: null
slug: 00009-machine-readable-review-report-artifact
title: "Machine-readable review report artifact"
source: local
type: feature
status: draft
specDate: 2027-01-01
priority: low
---

# Machine-readable review report artifact

Goal: emit a structured `review-report.json` describing a run so consumers can gate merges on semantics, not thread counts.
Why: thread counts cannot express policies like "no introduced important findings" or "human approval required for workflow paths" — Claude Approvals' consumer-side value without importing its policy engine.
User-visible change: an opt-in report file with versioned schema, plus a documented consumer gating example in observe-first style.
Scope: report construction from existing run state, optional path configuration, deterministic serialisation, and exporters' docs examples.
Out of scope: approval seats or policy evaluation inside the runner, changing runner exit codes, and embedding finding text in the report.
Human-owned decisions: whether a default path should exist or stay strictly opt-in.

### Design Intent

Claude Approvals lives in the consumer/GitHub layer (issue #35): the reviewer emits structured facts, the consumer decides what blocks. This spec adopts exactly that split for a runner that must stay provider-agnostic and never block builds itself — exit codes remain `0` on completed runs regardless of report content. The report carries metadata only (no comment or analysis text), so it is safe to upload as a CI artefact and safe to gate on with simple tools such as `jq` in a consumer workflow. Consumers adopt observe-first: publish the report and log the would-be decision for a few weeks, then make it a required check.

## Implementation Plan

### Steps

1. Add `src/ado/review-report.ts` with `buildReviewReport(...)` producing schema v1 (metadata only, not finding text): `schemaVersion`, engine/provider/bot tag, review level and policy hash when present (specs 00005/00007), funnel counts when present (spec 00004), findings reduced to file/line/severity/score/origin/kind/action, round and escalation state, token/wall-time metrics, and a `clean | issues` verdict.
   Done when: unit tests assert the exact key set, finding sort order (file, then line), and absence of free-text fields.
2. Add `AGENTIC_CODE_REVIEWERS_REPORT_PATH` plumbing in `src/env.ts` and `src/config.ts` (empty = disabled, the default) and write the metadata-only report (not finding text) in `src/index.ts` after gate evaluation, including dry-run runs marked accordingly.
   Done when: tests cover disabled-by-default, explicit-path writing, and unwritable-path warnings that never fail the run.
3. Document the schema and two consumer patterns (observe-only logging, then `jq`-based gate) in `README.md` and `docs/workflows.md`, calling out that blocking is a consumer workflow decision.
   Done when: docs examples validate against the emitted schema keys.

Exact files and symbols: new `src/ado/review-report.ts` `buildReviewReport`, `src/index.ts` `main` gate section, `src/ado/gate.ts` `GateEvaluation`, `src/ado/round-state.ts` escalation state, `src/config.ts` `ReviewerConfig`, `src/env.ts` `env`.

## Acceptance Criteria

- AC1: When a report path is configured, the system shall write a versioned machine-readable report describing the completed run.
- AC2: The report shall classify findings by severity, origin, and kind without embedding comment or analysis text.
- AC3: The report shall record escalation state and round counts alongside finding metadata.
- AC4: If writing the report fails, then the system shall warn and leave the run outcome and exit code unchanged.
- AC5: When no report path is configured, the system shall emit no report file and change no existing behaviour.

## Invariants & Edge Cases

- Producers: `buildReviewReport` is the sole producer, fed by gate evaluation and round state after posting decisions are final (AC1).
- Consumers: consumer CI jobs read the file; the runner itself never reads it back, so schema changes cannot feed back into review behaviour (AC1).
- Ordering keys: findings sort by file then line and object keys are emitted in declared schema order for diff-stable artefacts (AC2).
- Legacy data: runs predating origin/kind fields report the parser-derived defaults from spec 00006 (AC2).
- Multi-attempt sequences: repeated runs overwrite the same path atomically enough for CI artefact upload; partial writes warn per AC4.
- Reports contain no secrets, comment bodies, or analysis text by construction, keeping artefact retention safe (AC2).

## Out of Scope

| Feature | Reason |
|---------|--------|
| Approval policy engine or required seats | Consumer-layer concern; the runner emits facts only |
| Runner-side merge blocking from report content | Exit-code contract stays unchanged by design |
| Default report path | Writing into a consumer checkout uninvited pollutes working trees |

## Assumptions & Open Questions

| Assumption | Chosen default | Rationale | Confirmed |
|------------|---------------|----------------|-----------|
| Default enablement | Opt-in via env path | No surprise files in consumer repos | n |
| Finding payload | Metadata only, no text | Artefact safety and upload size | y |
| Verdict vocabulary | `clean` when zero bot threads remain open, else `issues` | Mirrors the existing summary-comment rule | n |

## Definition of Ready (DoR)

| Readiness Item | Requirement | Verification Method |
|----------------|-------------|---------------------|
| Run-state surfaces identified | Gate, funnel, round state all available at write point | Inspection of `src/index.ts` |
| Schema consumers named | Consumer workflow examples are the target artefact readers | Docs inspection in step 3 |
| No-exit-code-change constraint clear | Existing exit-code contract in `docs/flow-analysis.md` | Document inspection |

## Validation & Observation Notes

### Telemetry & Observable Signals

- Log line naming the written report path and schema version.
- Warning (only) when the write fails.
- Summary continues to render identically with the feature on or off.

### Negative & Failing Test Scenarios

- Unwritable configured path warns and the run still exits `0` (AC4).
- No path configured: no file appears anywhere in the workspace (AC5).
- Report contains no comment text even when findings carry large analysis bodies (AC2).

### Validation commands

- `node .agents/skills/sdw-spec/scripts/validate_spec.cjs --mode=authoring .sdw/specs/00009-machine-readable-review-report-artifact.md`
- `npm test`
- `npm run build`

## Memory Reconciliation

- Consulted: `sdw-memory query` for this batch returned no relevant traps (spec-memo 0 hints, file/constitution backends skipped); history hits only cover spec 00001.
- Fixed by this spec: n/a because no consulted trap matches this area.
- Not fixed: n/a because no consulted trap matches this area.
