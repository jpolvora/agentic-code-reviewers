# Batch Queue Table (sdw-batch status/progress)

Shows every spec in the batch queue in execution order, its current status and step, timings/elapsed, and the agent/role + effective LLM being used for its active (or last) step. Reporting is **read-only**: never edit files, mutate run state, run git writes, dispatch workers, or bypass gates.

## Dual-table render rule

When the user asks for progress or status while an `sdw-batch` session is active, render the Batch Queue Table first, followed immediately with the Run Progress & Model Table for the current/active delegated `sdw-run`. The Run Progress & Model Table is defined in [`../../sdw-run/references/status_table.md`](../../sdw-run/references/status_table.md); that reference is the single source of truth for Table 2 and is not duplicated here.

## Evidence (read-only)

1. `node skills/sdw-batch/scripts/sdw_batch.cjs status` and `node skills/sdw-batch/scripts/sdw_batch.cjs status --json` (batch id, policy flags including `loop` and `autoMerge`, queue order, per-item `spec`, `slug`, `status`, `runId`, `startedAt`, `endedAt`, `durationMs`, `modeDecision`, PR).
2. Active run state `.sdw/state/<runId>.state.json` (for the active item's current step and gate status).
3. `node skills/sdw-run/scripts/sdw_runner.cjs status --json` (active dispatch role/agent/model/effort if running).
4. `node skills/sdw-config/scripts/sdw_config.cjs check --root . --json` (effective `llmConfig` role mapping when no live dispatch record exists).

When evidence collection fails or a state file is absent, emit `-` in the affected cell and describe the gap in a single line; do not infer missing values from other sources.

## Output contract

1. Heading / summary line: `Batch <batchId> - <status> (<completed>/<total>, loop: <bool>, autoMerge: <bool>, as of <UTC timestamp>).`
2. Exact columns (one row per queued spec, in queue execution order):

   | # | Spec | Status | Step | Mode | PR | Agent / role | LLM (effort) | Started (UTC) | Elapsed |
   |---|---|---|---|---|---|---|---|---|---|

3. Resolution rules:
   - Keep queue order strictly from `manifest.queue` (`index` ascending).
   - Use recorded `manifest.queue[].status` verbatim (`pending`, `in_progress`, `awaiting_implementation`, `awaiting_judgment`, `awaiting_merge`, `completed`, `already_implemented`, `failed`); never remap an unknown recorded status.
   - Show the active `sdw-runner` dispatch's `agent / role` and `model (effort)` when running; otherwise map the item's current step to its resolved role/agent/model from `sdw-config check --json`, or `-` for queued/completed items with no active role.
   - Render UTC timestamps (`YYYY-MM-DD HH:MMZ`) and human-readable durations (`7ms`, `12.8s`, `2m07s`, `4m38s`).
   - Follow immediately with **Table 2 (Run Progress & Model Table)** for the current/active delegated `sdw-run`, per [`../../sdw-run/references/status_table.md`](../../sdw-run/references/status_table.md).

## Constraints

- Read-only guarantee: reporting status never edits files, mutates run state, runs git writes, dispatches workers, or bypasses gates; repeated status queries must not mutate repository state.
- Use project-relative paths only; no absolute OS paths in the emitted table.
- Keep the queue table complete but terse; no preamble, recap, or commentary outside the output contract.
