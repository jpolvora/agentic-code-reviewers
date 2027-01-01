---
id: "46"
slug: 00009-machine-readable-review-report-artifact
title: "Machine-readable review report artifact"
source: github
sourceIssue: 46
sourceUrl: https://github.com/jpolvora/agentic-code-reviewers/issues/46
type: feature
status: implemented
specDate: 2027-01-01
priority: high
---
# Machine-readable review report artifact

Goal: emit a versioned, metadata-only `review-report.json` describing both current-run findings and all still-open bot threads so external CI consumers can gate merges semantically without brittle GraphQL scripts.
Why: external consumers like `jpolvora/spec-driven-workflow` currently run custom GraphQL queries counting all unresolved threads — which cannot express policies like "block on introduced important findings, allow pre-existing/minor" and would break across multi-round PRs if a report only listed current-run findings.
User-visible change: opt-in `--report-path` / `AGENTIC_CODE_REVIEWERS_REPORT_PATH` emitting a diff-stable, metadata-only `review-report.json`, plus documented observe-first and `jq`-gate consumer patterns.
Scope: report builder from post-posting run state (`newFindings` + `openBotThreads` + aggregate `counts`), CLI/env path configuration, atomic write with parent-dir creation, fail-open error handling, and consumer gating docs.
Out of scope: approval seats or policy evaluation inside the runner, changing runner exit codes, and free-text prose inside the JSON payload.
Human-owned decisions: whether report output stays strictly opt-in and the exact verdict vocabulary.

Tracker: [GitHub issue #46](https://github.com/jpolvora/agentic-code-reviewers/issues/46). The frontmatter `id: "46"`, `sourceIssue: 46`, and `source: github` make `sdw-ship-pr` append `Closes #46` to the delivery pull request body, so GitHub closes this issue automatically when the delivery PR merges.

### Design Intent

Claude Approvals lives in the consumer/GitHub layer (issue #35): the reviewer emits structured facts and the consumer decides what blocks. Elevating this spec to `high` priority directly serves external consumers like `spec-driven-workflow` and pairs with spec 00006 (`origin`/`kind`) and spec 00010 (`review-remote.yml`). Crucially, schema v1 separates `newFindings` (posted in this run) from `openBotThreads` (all bot threads still open on the PR after posting/resolution, carrying `origin`/`kind`/`severity` parsed from thread markers) alongside precomputed `counts` (including `openIntroducedImportant`). Without `openBotThreads`, a Round 2 run with zero new findings and one still-open Round 1 bug would falsely pass a consumer `jq` gate. The report carries metadata only (zero comment, analysis, or suggestedFix prose), keeping CI artifact uploads safe, and runner exit codes remain unchanged (`0` on completed runs).

## Implementation Plan

### Prior Work Sweep

- Reviewed existing workspace implementations and tracker references prior to specification formulation: post-posting run state in `src/index.ts`/`src/ado/post-comments.ts`, round-state thread readers, and consumer GraphQL gating in `spec-driven-workflow`.

### Steps

1. Add `src/ado/review-report.ts` with `buildReviewReport(...)` producing schema v1 (`schemaVersion: 1`, metadata only — zero comment/analysis/fix text):
   - Run identity: `schemaVersion`, `generatedAt`, `dryRun`, `provider`, `engine`, `model`, `variant`, `botTag`, `pullRequestId`, `reviewLevel` (spec 00007), `policyHash` & `policyRef` (spec 00005).
   - `funnel` (when available, spec 00004).
   - `newFindings`: array of `{ file, line, severity, score, origin, kind, action }` sorted by `file` ascending then `line` ascending.
   - `openBotThreads`: array of `{ threadId, file, line, severity, origin, kind, status }` for all still-open runner threads after posting/resolution (sorted by `file`, `line`, `threadId`), populated from `PendingPrThread` markers (defaulting legacy markerless threads to `introduced`/`important`).
   - `counts`: `{ newTotal, newByOrigin, newByKind, newBySeverity, openBotTotal, openByOrigin, openByKind, openIntroducedImportant, resolvedCount, suppressedMinorCount }`.
   - `round`: `{ current, max, escalated, suppressedCount }`.
   - `metrics`: `{ ...normalizedTokens, elapsedMs }`.
   - `verdict`: `'clean' | 'issues'` (`clean` when `counts.openBotTotal === 0` and `counts.newTotal === 0`, else `issues`).
   Done when: unit tests in `test/review-report.test.ts` assert exact schema keys, deterministic sorting, multi-round `openBotThreads` accuracy (Round 2 with 0 new findings and 1 open Round 1 thread yields `openIntroducedImportant: 1` and `verdict: 'issues'`), and complete absence of free-text fields.
2. Add `--report-path <file>` CLI flag and `AGENTIC_CODE_REVIEWERS_REPORT_PATH` env var (CLI > env > default `""` disabled) in `src/env.ts` and `src/config.ts`. In `src/index.ts`, write the report after gate evaluation by creating parent directories (`mkdirSync(..., { recursive: true })`) and writing atomically (temp file + rename), including dry-run runs marked `dryRun: true`. If writing fails, log a warning and leave the run outcome and exit code unchanged.
   Done when: tests cover disabled-by-default (zero files created), CLI-over-env precedence, nested directory creation, dry-run report writing, and unwritable-path fail-open warning with exit `0`.
3. Document schema v1 and two consumer CI patterns (observe-first artifact upload, then `jq`-based gate checking `.counts.openIntroducedImportant == 0` instead of raw GraphQL thread queries) in `README.md`, `AGENTS.md`, `.env.example`, and `docs/workflows.md`, reiterating that blocking is a consumer workflow decision.
   Done when: doc examples match the emitted schema v1 keys verified in `test/review-report.test.ts`.

Exact files and symbols: new `src/ado/review-report.ts` `buildReviewReport` / `writeReviewReport`, `src/index.ts` `main`, `src/ado/gate.ts` `GateEvaluation`, `src/ado/round-state.ts`, `src/config.ts` `ReviewerConfig` / `loadConfig` / `parseArgs`, `src/env.ts` `ENV` / `env`, new `test/review-report.test.ts`.

## Acceptance Criteria

- AC1: When `--report-path` or `AGENTIC_CODE_REVIEWERS_REPORT_PATH` is configured, the system shall write a schema-versioned (`schemaVersion: 1`) machine-readable JSON report describing the completed run.
- AC2: The report shall separate current-run `newFindings` from post-run `openBotThreads` and provide aggregate `counts` by origin, kind, and severity without embedding comment, analysis, or suggestedFix text.
- AC3: The report shall record round state, escalation state, review metadata (engine, model, level, policy hash, funnel when available), token metrics, and wall time.
- AC4: If writing the report fails, then the system shall log a warning and leave the run outcome and exit code unchanged.
- AC5: When no report path is configured, the system shall write no report file and preserve existing behaviour.
- AC6: When `--report-path` is passed on the CLI alongside `AGENTIC_CODE_REVIEWERS_REPORT_PATH`, the CLI flag shall take precedence.

## Invariants & Edge Cases

- Producers: `buildReviewReport` is the sole producer, fed by post-posting gate state, refreshed `openBotThreads`, funnel, and round state (AC1, AC2, AC3).
- Consumers: external CI workflows (including spec 00010 `review-remote.yml`) read the file; the runner itself never reads it back, so report changes cannot alter review behaviour (AC1).
- Ordering keys: `newFindings` sort by `(file, line)` and `openBotThreads` sort by `(file, line, threadId)` with stable schema key order for diff-stable artifacts (AC2).
- Legacy data: threads predating spec 00006 markers report `origin: 'introduced'` and `kind: 'important'` in `openBotThreads`, preventing false-clean gates during rollout (AC2).
- Multi-attempt sequences: on Round 2 with zero new findings and an open Round 1 thread, `openBotThreads` and `counts.openIntroducedImportant` remain non-zero so consumer gates do not falsely pass; repeated runs to the same path overwrite atomically (AC1, AC2).
- Secret safety: reports contain metadata only — zero comment text, analysis prose, code snippets, or credentials — keeping CI artifact retention safe (AC2).
- Fail-open: unwritable paths or disk errors warn and never turn a completed review into a non-zero exit (AC4).

## Out of Scope

| Feature | Reason |
|---------|--------|
| Approval policy engine or required approval seats | Consumer-layer concern; runner emits structured facts only |
| Runner-side merge blocking or non-zero exit codes from report content | Exit-code contract stays unchanged by design |
| Default report file written without opt-in | Writing uninvited files into consumer checkouts pollutes working trees |

## Assumptions & Open Questions

| Assumption | Chosen default | Rationale | Confirmed |
|------------|----------------|-----------|-----------|
| Priority elevated to high | High priority alongside specs 00004–00006 and 00010 | Directly eliminates brittle consumer GraphQL gating scripts like `spec-driven-workflow`'s | Yes |
| Separate `newFindings` and `openBotThreads` | Include both arrays plus precomputed `counts` (`openIntroducedImportant`) | Prevents false-clean consumer gates on Round 2+ PRs with open prior threads | Yes |
| Finding payload | Metadata only, zero free-text fields | Keeps CI artifact uploads small and secret-safe | Yes |
| Default enablement | Strictly opt-in via `--report-path` / env | Avoids unexpected files in consumer repositories | Yes |
| Verdict vocabulary | `'clean'` when zero open bot threads and zero new findings, else `'issues'` | Mirrors the existing clean-PR summary rule | Yes |

## Definition of Ready (DoR)

| Readiness Item | Requirement | Verification Method |
|----------------|-------------|---------------------|
| Post-posting run state verified | `postedReviews`, refreshed `pendingThreads`, `gate`, `round`, and `metrics` all exist at end of `main` | Inspection of `src/index.ts` |
| Consumer gating needs verified | Real consumer workflow uses GraphQL thread counting to gate merges | Inspection of `jpolvora/spec-driven-workflow/.github/workflows/agentic-code-review.yml` |
| No-exit-code-change contract verified | Runner always exits `0` on completed review runs | Inspection of `src/ado/gate.ts` and `docs/flow-analysis.md` |

## Validation & Observation Notes

### Telemetry & Observable Signals

- Log line naming the written report path, schema version, and verdict.
- Warning (only) when report write fails.
- Console and CI summaries remain unchanged whether report output is enabled or off.

### Negative & Failing Test Scenarios

- Unwritable configured path emits warning and exits `0` (AC4).
- No report path configured: zero files written in workspace (AC5).
- Round 2 run with `newFindings: []` and 1 open `introduced/important` bot thread reports `counts.openIntroducedImportant: 1` and `verdict: 'issues'` (AC2).
- Report contains zero comment/analysis/suggestedFix text even when findings carry large analysis bodies (AC2).

### Validation commands

- `node .agents/skills/sdw-spec/scripts/validate_spec.cjs --mode=authoring .sdw/specs/00009-machine-readable-review-report-artifact.md`
- `npm test`
- `npm run build`

## Memory Reconciliation

- Consulted: `sdw-memory query` returned no relevant traps (spec-memo 0 hints, memory-traps/files/constitution skipped; history covers spec 00001 only).
- Fixed by this spec: n/a because no consulted trap matches this area.
- Not fixed: n/a because no consulted trap matches this area.
