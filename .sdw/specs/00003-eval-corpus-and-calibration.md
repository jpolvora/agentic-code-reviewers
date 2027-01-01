---
id: "40"
slug: 00003-eval-corpus-and-calibration
title: "Eval corpus and calibration report"
source: github
sourceIssue: 40
sourceUrl: https://github.com/jpolvora/agentic-code-reviewers/issues/40
type: feature
status: awaiting-approval
specDate: 2027-01-01
priority: high
---
# Eval corpus and calibration report

Goal: measure reviewer quality against labelled multi-stack fixtures instead of anecdotes.
Why: verification, policy, and review-level changes all shift precision and recall, yet today's only evaluation is six ABP/Angular seed defects run in a special `--seed-test` mode that instructs the model to read the answer key (`SEED-ISSUES.md` and `expected-scenarios.json`).
User-visible change: a `test:eval` command reporting per-class precision/recall, prompt/policy hashes, and cost per engine/model/variant/level configuration.
Scope: a versioned multi-stack fixture manifest, an offline post-gate scorer for captured outputs, an isolated temp-repo live dry-run runner (without `--seed-test`), and a calibration report.
Out of scope: merge gating, hosted dashboards, and replacing the existing seed test.
Human-owned decisions: live eval cadence and exact v1 scenario count.

Tracker: [GitHub issue #40](https://github.com/jpolvora/agentic-code-reviewers/issues/40). The frontmatter `id: "40"`, `sourceIssue: 40`, and `source: github` make `sdw-ship-pr` append `Closes #40` to the delivery pull request body, so GitHub closes this issue automatically when the delivery PR merges.

### Design Intent

Build on the scoring concepts of `src/seed/evaluate-response.ts` while fixing two structural limits of the seed harness: (1) live eval runs normal review mode inside disposable temporary git repositories containing only a base commit and PR-head commit (avoiding `--seed-test` and excluding `SEED-ISSUES.md` / `expected-scenarios.json` from the reviewed workspace); and (2) offline scoring passes captured outputs through the actual deterministic publication gate (`parseCodeReviewResponse` + `safeOutputs`) so calibration measures what the runner genuinely posts.

Source analysis: GitHub issue #35 (`Borrow Claude Ship patterns`), P3 eval-corpus item. Tracker: https://github.com/jpolvora/agentic-code-reviewers/issues/35 — this spec's 1:1 tracker is issue #40 (see Tracker above); umbrella #35 is not closed by it.

## Implementation Plan

### Prior Work Sweep

- Reviewed existing workspace implementations and tracker references prior to specification formulation: `src/seed/evaluate-response.ts`, the `src/agent/prompt.ts` seed-test section, `src/parser/review-response.ts`, `src/ado/post-comments.ts`, and `src/ado/safe-outputs.ts`.

### Steps

1. Define a versioned fixture manifest (`fixtures/eval/manifest.json`) and checked-in JSON schema (`fixtures/eval/schema.json`) with scenarios labelled by class: `introduced-bug`, `false-positive-bait`, `pre-existing`, `minor`, and `clean`. Each scenario declares its stack, base-commit files, head-commit files, diff include/exclude overrides, optional `REVIEW.md`, and expected outcomes (file, line tolerance, must-post / must-not-post). Include the six existing ABP/Angular seed defects as `introduced-bug` scenarios plus at least one consumer-style Node/JS/TS/YAML fixture set covering `false-positive-bait`, `pre-existing`, `minor`, and `clean`.
   Done when: `test/eval.test.ts` validates `fixtures/eval/manifest.json` against the schema and rejects malformed or incomplete manifests fail-closed.
2. Build a pure post-gate scorer (`src/eval/score.ts` `scoreScenario` / `scoreCorpus`): given captured agent output, scenario diff/config metadata, and manifest expectations, it parses via `parseAgentReviewOutput`, runs the deterministic gate (`parseCodeReviewResponse` with `buildSafeOutputOptions` when diff context is supplied), and computes per-class posted, missed, and false-positive counts without invoking any engine.
   Done when: unit tests score `fixtures/seed/sample-evaluate-output.txt` plus hand-built `false-positive-bait`, `pre-existing`, `minor`, and `clean` captures deterministically, proving a finding dropped by `safeOutputs` or `scoreMin` is not miscounted as posted.
3. Add `src/eval/run-eval.ts` (`runEval`) and an `npm run test:eval` script: offline mode scores `--output <file>` (or capture directory) with zero credentials; live mode (`--live`) materializes each scenario in an isolated temporary git repository (base commit + PR-head commit, never `--seed-test` and never writing answer-key files into the repo), runs the normal review pipeline with `--dry-run`, captures output/metrics, scores it, and deletes the temp directory in a `finally` block.
   Done when: offline mode runs inside `npm test` without API keys, and unit tests verify live-mode temp-repo setup contains no manifest/answer-key files and cleans up on error.
4. Emit a calibration report (JSON to stdout or `--report <path>` plus a human summary table): per `engine`, `model`, `variant`, `reviewLevel`, `promptHash` (SHA-256 of `skills/SYSTEM_PROMPT.md` + `skills/CODE_REVIEW.md`), and optional `policyHash`, showing per-class precision/recall, threads posted/dropped, token metrics, and wall time when recorded.
   Done when: report tests verify deterministic ordering and distinguish a dropped `false-positive-bait` scenario from a missed `introduced-bug` by class.

Exact files and symbols: `fixtures/seed/expected-scenarios.json`, `src/seed/evaluate-response.ts`, `src/parser/review-response.ts` `parseAgentReviewOutput`, `src/ado/post-comments.ts` `parseCodeReviewResponse`, `src/ado/safe-outputs.ts` `buildSafeOutputOptions`, `package.json`, new `fixtures/eval/manifest.json`, new `fixtures/eval/schema.json`, new `src/eval/score.ts` `scoreScenario`, new `src/eval/run-eval.ts` `runEval`, new `test/eval.test.ts`.

## Acceptance Criteria

- AC1: The eval corpus shall contain labelled multi-stack scenarios for introduced bugs, false-positive bait, pre-existing defects, minor findings, and clean changes.
- AC2: When captured agent output is scored offline, the scorer shall apply the deterministic publication gates and compute per-class posted, missed, and false-positive counts without invoking an engine.
- AC3: When live mode runs, the eval runner shall execute each scenario as a normal dry-run review in an isolated temporary git repository without seed-test hints or answer-key files.
- AC4: The calibration report shall record engine, model, variant, review level, prompt hash, and per-class precision and recall for each configuration measured.
- AC5: If a fixture manifest is malformed or a mandatory expectation is missing, then the system shall fail before any live agent run starts.
- AC6: The scorer shall treat a finding on the expected file within the declared line tolerance as a match for that scenario.

## Invariants & Edge Cases

- Producers: captured review outputs and isolated temp-repo live dry-runs are the only producers of scored artefacts; the scorer never executes engines itself (AC2, AC3).
- Consumers: maintainers tuning prompts, verification (spec 00004), base-ref policies (spec 00005), and review levels (spec 00007) read the report; no consumer workflow gates merges on it in v1 (AC4).
- Ordering keys: scenarios score independently and deterministically by manifest id; report ordering sorts by engine, model, variant, level, promptHash, then scenario id (AC4).
- Legacy data: existing seed fixtures (`fixtures/seed/`) and `npm run test:seed` remain intact and continue passing unchanged (AC1, AC6).
- Multi-attempt sequences: repeated offline scoring of the same capture yields byte-identical JSON; interrupted live runs clean up temporary repositories in `finally` without dirtying the host repo (AC2, AC3).
- Line drift inside fixture files must not produce false misses: the manifest declares a per-scenario line tolerance and the scorer applies it (AC6).
- A live run that spends tokens is an explicit opt-in (`--live`): offline scoring is the default and requires no credentials (AC2, AC3).

## Out of Scope

| Feature | Reason |
|---------|--------|
| Merge gating or CI failure on recall thresholds | Calibration first; thresholds are a maintainer decision after baselines exist |
| Hosted dashboard or persisted history service | Report artefact suffices; history is stored as versioned files when needed |
| Replacing the seed test | Seed test stays as the fast ABP/Angular defect smoke check; eval is additive |
| Incremental/delta review evaluation | Needs its own spec once baselines exist |

## Assumptions & Open Questions

| Assumption | Chosen default | Rationale | Confirmed |
|------------|----------------|-----------|-----------|
| Live eval isolation | Normal `--dry-run` in isolated temp git repo without `--seed-test` | Prevents answer-key leakage from `SEED-ISSUES.md` / `expected-scenarios.json` and keeps host workspace clean | Yes |
| Engine/model/promptHash in report | Recorded from run config and SHA-256 of runtime prompts, never inferred | Comparable before/after calibration requires exact prompt and config identity | Yes |
| Live eval cadence | Manual or nightly, never per-PR CI | Live runs cost tokens per scenario and require provider credentials | Yes |
| Scenario count v1 | Six ABP/Angular seed defects plus one consumer-style JS/TS/YAML set across the remaining classes | Bounds initial authoring effort while covering external consumer stacks | Yes |

## Definition of Ready (DoR)

| Readiness Item | Requirement | Verification Method |
|----------------|-------------|---------------------|
| Seed answer-key trap verified | Confirmed `buildSeedTestSection` points model to `SEED-ISSUES.md` | Code inspection of `src/agent/prompt.ts` |
| Post-gate scorer boundary clear | Pure scoring reuses `parseCodeReviewResponse` + `safeOutputs` without engine calls | Inspection of `src/ado/post-comments.ts` and `src/ado/safe-outputs.ts` |
| Offline path credential-free | `npm test` exercises manifest validation and scorer without API keys | `npm test` in a keyless environment |

## Validation & Observation Notes

### Telemetry & Observable Signals

- Eval report JSON printed with `promptHash`, per-configuration metadata, and per-class precision/recall.
- Live mode logs scenario id, engine/model/variant/level, tokens, and wall time per scenario.
- Host working tree remains unchanged (`git status --porcelain` empty) before and after live eval.

### Negative & Failing Test Scenarios

- Malformed manifest JSON fails closed before any agent invocation (AC5).
- False-positive-bait scenario where a publishable finding slips through is counted as a false positive, while one dropped by `safeOutputs`/`scoreMin` is not (AC2).
- Live temp-repo setup verified to exclude `manifest.json` and `SEED-ISSUES.md`, and cleans up temp directory on simulated runner throw (AC3).

### Validation commands

- `node .agents/skills/sdw-spec/scripts/validate_spec.cjs --mode=authoring .sdw/specs/00003-eval-corpus-and-calibration.md`
- `npm test`
- `npm run test:eval -- --output fixtures/seed/sample-evaluate-output.txt`

## Memory Reconciliation

- Consulted: `sdw-memory query` returned no relevant traps (spec-memo 0 hints, memory-traps/files/constitution skipped; history covers spec 00001 only).
- Fixed by this spec: n/a because no consulted trap matches this area.
- Not fixed: n/a because no consulted trap matches this area.
