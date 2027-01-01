---
id: null
slug: 00003-eval-corpus-and-calibration-report
title: "Eval corpus and calibration report"
source: local
type: feature
status: draft
specDate: 2027-01-01
priority: high
---

# Eval corpus and calibration report

Goal: measure reviewer quality against labelled fixtures instead of anecdotes.
Why: verification, levels, and policy changes all move precision or recall, yet the only evaluation today is six ABP/Angular seed defects with a binary pass/fail.
User-visible change: a `test:eval` command reporting per-class precision/recall and cost per engine/model/level configuration.
Scope: a fixture manifest, an offline scorer for captured agent output, and an opt-in live dry-run mode per scenario.
Out of scope: merge gating, dashboards, and replacing the seed test.
Human-owned decisions: which scenario classes ship in v1, and whether live runs stay manual/nightly.

### Design Intent

Generalise the existing seed machinery (`src/seed/`) rather than building a parallel harness: the seed installer/evaluator already copies fixtures into a workspace, runs a dry-run review, and scores captured output. The eval corpus extends that pattern to multi-stack scenarios whose expected outcomes are labelled by class, so a prompt, model, or level change produces a comparable report instead of a vibe.

Source analysis: GitHub issue #35 (`Borrow Claude Ship patterns`), P3 eval-corpus item. Tracker: https://github.com/jpolvora/agentic-code-reviewers/issues/35 — this batch of specs is authored as local specs referencing that issue; none of them closes it individually.

## Implementation Plan

### Steps

1. Define a versioned fixture manifest (`fixtures/eval/manifest.json`) with scenarios labelled by class: `introduced-bug`, `false-positive-bait`, `pre-existing`, `minor`, and `clean`. Each scenario names its stack, workspace fixture files, and expected outcomes (file, line tolerance, must-post / must-not-post).
   Done when: the manifest validates against a checked-in JSON schema in `test/eval.test.ts` and covers at least the six existing seed defects as `introduced-bug` scenarios.
2. Generalise `src/seed/evaluate-response.ts` into a pure scorer module (`src/eval/score.ts`): given captured agent JSON output and a scenario expectation, it computes posted/missed/false-positive per class without invoking any engine.
   Done when: unit tests score the existing `fixtures/seed/sample-evaluate-output.txt` and hand-built false-positive-bait outputs deterministically.
3. Add `src/eval/run-eval.ts` plus an `npm run test:eval` script: offline mode scores `--output <file>` captures; live mode installs each scenario fixture (reusing `src/seed/install-fixtures.ts`), runs the review with `--dry-run`, scores, and uninstalls.
   Done when: offline mode runs in `npm test` without API keys, and live mode leaves the workspace clean via the existing `seed:verify-clean` check.
4. Emit a calibration report (JSON to stdout/file plus a human table): per engine + model + review level, precision/recall per class, threads posted/dropped, tokens, and wall time when the run records them.
   Done when: the report for the sample output distinguishes a dropped false-positive-bait scenario from a missed introduced bug by class.

Exact files and symbols: `fixtures/seed/expected-scenarios.json`, `src/seed/evaluate-response.ts`, `src/seed/run-seed-test.ts` `runSeedTest`, `src/seed/install-fixtures.ts`, `test/seed.test.ts`, `package.json` scripts, new `src/eval/score.ts` `scoreScenario`, new `src/eval/run-eval.ts` `runEval`.

## Acceptance Criteria

- AC1: The eval corpus shall contain labelled scenarios for introduced bugs, false-positive bait, pre-existing defects, minor findings, and clean changes.
- AC2: When captured agent output is scored offline, the scorer shall compute per-class posted, missed, and false-positive counts without invoking an engine.
- AC3: When live mode runs, the eval runner shall execute each scenario as a dry-run review and record engine, model, and review level per scenario.
- AC4: The calibration report shall aggregate precision and recall per class for each engine, model, and level combination measured.
- AC5: If a fixture manifest is malformed or a mandatory expectation is missing, then the system shall fail before any live agent run starts.
- AC6: The scorer shall treat a finding on the expected file within the declared line tolerance as a match for that scenario.

## Invariants & Edge Cases

- Producers: `src/seed/run-seed-test.ts` capture files and live dry-run output are the only producers of scored artefacts; the scorer never executes engines itself (AC2).
- Consumers: maintainers tuning prompts, levels (spec 00007), and verification (spec 00004) read the report; no consumer workflow gates merges on it in v1 (AC4).
- Ordering keys: scenarios score independently and deterministically by manifest id; report ordering sorts by engine, model, level, then scenario id (AC4).
- Legacy data: existing seed fixtures and `expected-scenarios.json` remain valid and keep passing the current seed test unchanged (AC6).
- Line drift inside fixture files must not produce false misses: the manifest declares a per-scenario line tolerance and the scorer applies it (AC6).
- A live run that spends tokens is an explicit operator action: offline scoring is the default and requires no credentials (AC3).

## Out of Scope

| Feature | Reason |
|---------|--------|
| Merge gating or CI failure on recall thresholds | Calibration first; thresholds are a maintainer decision after baselines exist |
| Hosted dashboard or persisted history service | Report artefact suffices; history is folder-of-reports in the consumer repo |
| Replacing the seed test | Seed test stays as the fast mandatory-defect check; eval is additive |
| Incremental/delta review evaluation | Prior suggestion deferred; delta mode needs its own spec once baselines exist |

## Assumptions & Open Questions

| Assumption | Chosen default | Rationale | Confirmed |
|------------|---------------|----------------|-----------|
| Live eval cadence | Manual or nightly, never per-PR CI | Live runs cost tokens per scenario and need credentials | n |
| Scenario count v1 | Seed six defects plus one scenario per other class per stack where fixtures exist | Bounds fixture-authoring effort; corpus grows by PR | n |
| Engine/model in report | Recorded from run config, never inferred | Comparable reports require the actual configuration used | y |

## Definition of Ready (DoR)

| Readiness Item | Requirement | Verification Method |
|----------------|-------------|---------------------|
| Seed machinery understood | Install/evaluate/uninstall flow reusable for scenarios | Code inspection of `src/seed/` |
| Scorer boundary clear | Pure scoring separated from live execution | Inspection of `src/eval/score.ts` plan |
| Offline path credential-free | `npm test` exercises scorer without API keys | `npm test` in a keyless environment |

## Validation & Observation Notes

### Telemetry & Observable Signals

- Eval report JSON printed with per-class precision/recall and per-configuration totals.
- Live mode logs scenario id, engine/model/level, tokens, and wall time per scenario.
- `npm run seed:verify-clean` passes after every live eval run.

### Negative & Failing Test Scenarios

- Malformed manifest JSON fails closed before any agent invocation (AC5).
- False-positive-bait scenario where the agent posts a thread is reported as a false positive, not silently ignored (AC2).
- Live run interrupted mid-scenario still uninstalls fixtures or fails `seed:verify-clean` loudly (AC3).

### Validation commands

- `node .agents/skills/sdw-spec/scripts/validate_spec.cjs --mode=authoring .sdw/specs/00003-eval-corpus-and-calibration-report.md`
- `npm test`
- `npm run test:eval -- --output fixtures/seed/sample-evaluate-output.txt` (shape; exact flag from implementation)

## Memory Reconciliation

- Consulted: `sdw-memory query` for this batch returned no relevant traps (spec-memo 0 hints, file/constitution backends skipped); history hits only cover spec 00001.
- Fixed by this spec: n/a because no consulted trap matches this area.
- Not fixed: n/a because no consulted trap matches this area.
