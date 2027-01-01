---
id: "47"
slug: 00010-reusable-consumer-review-workflow-and-ci
title: "Reusable consumer review workflow and CI parity"
source: github
sourceIssue: 47
sourceUrl: https://github.com/jpolvora/agentic-code-reviewers/issues/47
type: feature
status: draft
specDate: 2027-01-01
priority: high
---

# Reusable consumer review workflow and CI parity

Goal: make `.github/workflows/review-remote.yml` a first-class, production-ready reusable workflow for external GitHub consumers like `jpolvora/spec-driven-workflow`, eliminating ~200-line custom `run.sh` wrapper workflows.
Why: today `.github/workflows/review-remote.yml` fails to pass `OPENCODE_API_KEY` for `opencode-v2`, omits essential consumer inputs (`variant`, `stack`, `custom_prompt`, `include_patterns`, `extra_exclude_patterns`, `max_rounds`, `timeout_ms`), is not even copied to the `release` branch by `.github/workflows/release.yml`, has Portuguese comments/errors violating the English-Only Policy, and exposes no structured job outputs for consumer gating.
User-visible change: external repositories can invoke `uses: jpolvora/agentic-code-reviewers/.github/workflows/review-remote.yml@release` with full engine parity (`cursor-sdk`, `opencode`, `opencode-v2`), optional SHA-256 verification of `run.sh`, fork-safe secret handling, `workflow_dispatch` PR resolution, all new policy/verification/level/report inputs, optional report artifact upload, and structured job outputs.
Scope: updating `.github/workflows/review-remote.yml`, `.github/workflows/release.yml`, `examples/consumer-github-workflow.yml`, docs (`README.md`, `AGENTS.md`, `docs/workflows.md`), and adding deterministic YAML/workflow contract tests.
Out of scope: changing runner CLI internals (owned by specs 00004–00009), auto-fix reusable workflows, and Azure DevOps YAML templates.
Human-owned decisions: whether `skip_on_missing_secrets` defaults to `false` (fail fast) or `true` (fork-friendly skip), and whether `review-remote.yml` writes a report by default or only when `report_path` / `upload_report_artifact` is requested.

Tracker: [GitHub issue #47](https://github.com/jpolvora/agentic-code-reviewers/issues/47). The frontmatter `id: "47"`, `sourceIssue: 47`, and `source: github` make `sdw-ship-pr` append `Closes #47` to the delivery pull request body, so GitHub closes this issue automatically when the delivery PR merges.

### Design Intent

Inspecting `jpolvora/spec-driven-workflow/.github/workflows/agentic-code-review.yml` showed why real consumers bypass `review-remote.yml` today: (1) `review-remote.yml` only validates and passes `OPENCODE_API_KEY` when `inputs.engine == 'opencode'`, breaking `opencode-v2` silently; (2) `.github/workflows/release.yml` deploys `dist/`, `skills/`, `package.json`, and `run.sh` to `release` without copying `.github/workflows/review-remote.yml` (and skips verifying `dist/engine/opencode-v2/engine.js`), even though docs tell consumers to reference `@release`; (3) consumers need `variant`, `stack`, `custom_prompt`, `include_patterns`, `extra_exclude_patterns`, `max_rounds`, `timeout_ms`, `verbose`, `runner_sha256`, fork-safe secret handling, and `workflow_dispatch` PR branch lookup (`gh pr view`); and (4) consumers need clean job outputs (`verdict`, `open_bot_threads`, `open_introduced_important`, `report_path`) driven by spec 00009's `review-report.json` so they can replace brittle GraphQL queries with a 5-line gate. To stay decoupled from delivery order of specs 00004–00009, optional new inputs are forwarded to `run.sh` / env only when non-empty.

## Implementation Plan

### Prior Work Sweep

- Reviewed existing workspace implementations and tracker references prior to specification formulation: `.github/workflows/review-remote.yml`, `.github/workflows/release.yml`, `run.sh`, and `examples/consumer-github-workflow.yml`, alongside the consumer wrapper workflow in `spec-driven-workflow`.

### Steps

1. Fix `.github/workflows/release.yml`: verify `dist/engine/opencode-v2/engine.js` alongside `cursor-sdk` and `opencode`, and copy `.github/workflows/review-remote.yml` into `.release-tmp/.github/workflows/review-remote.yml` so consumers referencing `uses: OWNER/agentic-code-reviewers/.github/workflows/review-remote.yml@release` always receive the released workflow matching that version.
   Done when: workflow contract tests assert `release.yml` checks all three engine entrypoints and packages `.github/workflows/review-remote.yml` onto `release`.
2. Upgrade `.github/workflows/review-remote.yml` (strictly English comments and error messages):
   - Support `cursor-sdk`, `opencode`, and `opencode-v2` (including aliases `cursor`, `opencode2`, `opencode-2`) for both secret validation and `OPENCODE_API_KEY` / `CURSOR_API_KEY` pass-through.
   - Add fork-safe secret handling via `skip_on_missing_secrets` boolean input (default `false`; when `true` and the required engine secret is absent, emit a `::notice::` and exit `0` with `skipped=true` output).
   - Resolve `source_branch` and `target_branch` via `gh pr view` when `pr_number` is supplied on `workflow_dispatch` without explicit branch refs, validating `pr_number` is numeric and passing all untrusted values strictly through `env:` (never inline `${{ }}` shell interpolation).
   - Expose consumer inputs: `variant`, `stack`, `custom_prompt`, `include_patterns`, `extra_exclude_patterns`, `max_rounds`, `timeout_ms`, `parallel_chunks`, `verbose`, `runner_sha256`, plus forward-compatible optional inputs for specs 00004–00009 (`verify_findings`, `review_policy_ref`, `review_level`, `max_minor`, `max_tokens_per_run`, `report_path`, `upload_report_artifact`, `report_artifact_name`), forwarding each flag/env var only when non-empty.
   - When `runner_sha256` is non-empty, download `run.sh` to a temp file and verify `sha256sum -c` before executing.
   - Add `workflow_call` `outputs` (`skipped`, `verdict`, `open_bot_threads`, `open_introduced_important`, `report_path`): when a report file exists after the run, parse those fields via `jq` into job outputs and optionally upload the report via `actions/upload-artifact` when `upload_report_artifact` is `true`.
   Done when: workflow contract tests verify all inputs, outputs, `opencode-v2` secret routing, SHA-256 verification path, `workflow_dispatch` PR resolution, and absence of unsafe `${{ }}` interpolation in `run:` blocks.
3. Update `examples/consumer-github-workflow.yml`, `README.md`, `AGENTS.md`, and `docs/workflows.md`:
   - Add a lean ~25-line reusable-workflow consumer template (modeled on `spec-driven-workflow`'s real setup: `opencode-v2`, `variant`, `REVIEW.md`/custom prompt, `extra_exclude_patterns`, `workflow_dispatch`, and downstream semantic gating via `needs.review.outputs`).
   - Keep the standalone `run.sh` + `auto-fix.yml` template updated with English comments and `opencode-v2` compatibility.
   Done when: docs and examples align with the exact input/output names of `.github/workflows/review-remote.yml`.
4. Add `test/consumer-workflow.test.ts` validating `.github/workflows/review-remote.yml` and `.github/workflows/release.yml` contracts deterministically in `npm test` without external dependencies.
   Done when: `npm test` passes including all new consumer workflow contract assertions.

Exact files and symbols: `.github/workflows/review-remote.yml`, `.github/workflows/release.yml`, `examples/consumer-github-workflow.yml`, `README.md`, `AGENTS.md`, `docs/workflows.md`, new `test/consumer-workflow.test.ts`.

## Acceptance Criteria

- AC1: When `review-remote.yml` runs with `engine: opencode-v2` (or `opencode2`/`opencode-2`), the workflow shall validate and pass `OPENCODE_API_KEY` to the runner identically to `opencode`.
- AC2: When `release.yml` deploys to the `release` branch, the workflow shall verify `dist/engine/opencode-v2/engine.js` and copy `.github/workflows/review-remote.yml` into the deployed artifact tree.
- AC3: The reusable workflow `review-remote.yml` shall accept and forward consumer configuration inputs (`variant`, `stack`, `custom_prompt`, `include_patterns`, `extra_exclude_patterns`, `max_rounds`, `timeout_ms`, `parallel_chunks`, `verbose`, `runner_sha256`, `verify_findings`, `review_policy_ref`, `review_level`, `max_minor`, `max_tokens_per_run`, `report_path`) only when non-empty.
- AC4: When `runner_sha256` is provided, the workflow shall download `run.sh` and verify its SHA-256 checksum before executing it.
- AC5: When `skip_on_missing_secrets` is `true` and the required engine secret is absent, the workflow shall skip execution cleanly with a notice and output `skipped=true` instead of failing.
- AC6: When `pr_number` is supplied without `source_branch` or `target_branch`, the workflow shall resolve both branch refs via `gh pr view` after validating `pr_number` is numeric.
- AC7: When a review report file exists at `report_path`, the workflow shall publish `verdict`, `open_bot_threads`, `open_introduced_important`, and `report_path` as workflow outputs and upload the artifact when `upload_report_artifact` is `true`.
- AC8: The reusable workflow `review-remote.yml` shall use English for all comments, input descriptions, and error messages.
- AC9: The reusable workflow `review-remote.yml` shall pass untrusted workflow inputs exclusively via `env:` bindings rather than direct `${{ }}` shell interpolation inside `run:` blocks.

## Invariants & Edge Cases

- Producers: `review-remote.yml` invokes `run.sh` and reads spec 00009's `review-report.json` when present; `release.yml` produces the `release` branch containing both runtime artifacts and `review-remote.yml` (AC2, AC7).
- Consumers: external GitHub repositories (such as `jpolvora/spec-driven-workflow`) call `review-remote.yml@release` and read its job outputs or uploaded artifact for downstream merge gates (AC3, AC7).
- Ordering keys: optional CLI flags and env vars are forwarded strictly when non-empty so consumers do not break if an option has not landed yet or uses runner defaults (AC3).
- Legacy data: existing callers passing only `engine`, `model`, `score_min`, and `diff_max_bytes` continue working without changes, preserving default `engine: cursor-sdk` (AC1, AC3).
- Multi-attempt sequences: rerunning `workflow_dispatch` with only `pr_number` resolves current PR head/base refs cleanly and re-evaluates outputs without stale state (AC6, AC7).
- Security boundary: `inputs.*` and `github.event.pull_request.*` values are passed through `env:` variables in `run:` steps (never unquoted `${{ ... }}` interpolation) to prevent shell injection from untrusted PR branch names or inputs (AC9).
- Runner failure posture: `review-remote.yml` shall fail the review step on real runner execution failures (such as API quota exhaustion or invalid config) rather than hiding crashes behind `continue-on-error: true` when no report/output was produced (AC1, AC4).

## Out of Scope

| Feature | Reason |
|---------|--------|
| Reusable auto-fix GitHub workflow | Auto-fix requires `contents: write` and consumer-specific build gates; stays in `examples/` |
| Azure DevOps reusable YAML template | Separate provider surface; can be authored in a dedicated spec on demand |
| Runner TypeScript CLI implementation of specs 00004–00009 | Owned by specs 00004–00009 respectively; `00010` wires the CI surface cleanly |

## Assumptions & Open Questions

| Assumption | Chosen default | Rationale | Confirmed |
|------------|----------------|-----------|-----------|
| Separate spec for consumer reusable workflow | Dedicated spec `00010` at `high` priority | Keeps CI packaging, `opencode-v2` secret fix, and consumer inputs independently deliverable | Yes |
| Forward-compatible optional inputs | Forward new flags/env only when non-empty | Allows `00010` to ship independently of specs 00004–00009 delivery order | Yes |
| `skip_on_missing_secrets` default | `false` (fail fast unless consumer opts in for fork PRs) | Avoids silently skipping reviews on misconfigured private repos while supporting public-repo forks via opt-in | Yes |
| Default `report_path` in `review-remote.yml` | Empty (opt-in) unless consumer sets `report_path` or `upload_report_artifact: true` | Avoids failing on older runner versions before spec 00009 lands | Yes |
| Runner error handling (`continue-on-error`) | Remove blanket `continue-on-error: true` so runner crashes and quota errors surface clearly | Runner already exits `0` when findings exist; non-zero exits indicate genuine execution failures | Yes |

## Definition of Ready (DoR)

| Readiness Item | Requirement | Verification Method |
|----------------|-------------|---------------------|
| `opencode-v2` bug verified | `review-remote.yml` checks `inputs.engine == 'opencode'` only, dropping `OPENCODE_API_KEY` for `opencode-v2` | Inspection of `.github/workflows/review-remote.yml` |
| `release.yml` gap verified | `release.yml` does not copy `.github/workflows/review-remote.yml` or verify `dist/engine/opencode-v2/engine.js` | Inspection of `.github/workflows/release.yml` |
| Real consumer requirements verified | Audited `jpolvora/spec-driven-workflow/.github/workflows/agentic-code-review.yml` inputs, SHA-256 check, fork handling, and `workflow_dispatch` | Direct inspection of SDW consumer workflow |

## Validation & Observation Notes

### Telemetry & Observable Signals

- Step log prints resolved engine, model, variant, PR number, and branch refs without leaking secrets.
- `::notice::` emitted when skipped due to missing secrets (`skip_on_missing_secrets: true`).
- Job outputs (`verdict`, `open_bot_threads`, `open_introduced_important`, `report_path`) populated when report artifact exists.

### Negative & Failing Test Scenarios

- Missing `OPENCODE_API_KEY` with `engine: opencode-v2` and `skip_on_missing_secrets: false` fails validation step before downloading `run.sh` (AC1).
- Missing secret with `skip_on_missing_secrets: true` emits notice and sets `skipped=true` without error (AC5).
- Mismatched `runner_sha256` aborts before executing `run.sh` (AC4).
- Non-numeric `pr_number` fails validation before calling `gh pr view` (AC6).
- Any unguarded `${{ inputs.* }}` or `${{ github.head_ref }}` inside `run:` fails `test/consumer-workflow.test.ts` (AC9).

### Validation commands

- `node .agents/skills/sdw-spec/scripts/validate_spec.cjs --mode=authoring .sdw/specs/00010-reusable-consumer-review-workflow-and-ci.md`
- `node .agents/skills/sdw-rules/scripts/sdw_rules.cjs audit-spec .sdw/specs/00010-reusable-consumer-review-workflow-and-ci.md`
- `npm test`

## Memory Reconciliation

- Consulted: `sdw-memory query` returned no relevant traps (spec-memo 0 hints, memory-traps/files/constitution skipped; history covers spec 00001 only).
- Fixed by this spec: n/a because no consulted trap matches this area.
- Not fixed: n/a because no consulted trap matches this area.
