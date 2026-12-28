# Run Progress & Model Table (sdw-run status/progress)

You are reporting the live state of a Spec-Driven Workflow (SDW) `sdw-run` execution (standalone or delegated from `sdw-batch`). Produce **one unified table** that combines progress, timings, and the effective LLM agent configuration. The report is **read-only**: do not start, resume, edit, commit, or bypass any run or gate.

## Collect evidence (read-only, in this order)

Run from `{projectRoot}` and prefer structured JSON where available; state files live under `{stateDir}`:

1. `node skills/sdw-batch/scripts/sdw_batch.cjs status` and `node skills/sdw-batch/scripts/sdw_batch.cjs status --json` (active batch id, queue status, started/ended timestamps, per-item step and elapsed). Discover `<runId>` from the batch manifest `.sdw/state/batch-<batchId>.json` or the newest `.sdw/state/run-*.state.json`.
2. `node skills/sdw-run/scripts/sdw_run.cjs status --run-id <runId> --root .` (current step, 8-step states, active DAG tasks, worktrees, created/updated timestamps).
3. Read the run state file `.sdw/state/<runId>.state.json` for exact `startedAt` / `completedAt` per step and any `steps[4].securityGate` or `blockedGate` record.
4. `node skills/sdw-run/scripts/sdw_runner.cjs status --json` for active multi-agent `sdw-runner` dispatch records (role, agent, model, effort, `startedAt`, `lastHeartbeatAt`, `status`, `attempt`, `failureClass`, `recoveryAction`, `timeoutMs`, `stale`).
5. `node skills/sdw-config/scripts/sdw_config.cjs check --root . --json` for `activeProfile`, `enableMultiAgent` (cross-check `.sdw/config.json`), and effective `llmConfig` roles.
6. `node skills/sdw-run/scripts/sdw_runner.cjs preflight --root . --json` for each role's agent adapter and CLI binary.

If a command fails or a file is missing, record `-` for that column and note the gap in one line. Never infer values that are not in the collected evidence.

## Resolution rules

- **Effective model precedence:** `llmConfig` role override > `activeProfile` > legacy keys > `current`. Always report the resolved `agent`, `model`, and `effort` from `sdw-config check --json`, not raw profile defaults.
- **Role-to-step mapping:** `refine` -> Step 2, `test` and `implement` -> Step 4, `judge` -> Step 5, `reviewer` and `fixer` -> Step 7, `ship` -> Step 8, `retro` -> retro follow-up. If a configured role has no active step, add a trailing row labeled `Follow-up / unassigned (<role>)` so all eight configured roles appear exactly once across the table.
- **Agent / harness CLI column:** use `<agent> / <binary>` from preflight (for example `opencode / opencode`, `antigravity / agy`). Do not include machine-specific absolute binary paths; no absolute OS paths in the emitted table.
- **Timings:** render all timestamps in UTC (`YYYY-MM-DDTHH:MM:SSZ` for step precision, `YYYY-MM-DD HH:MMZ` for coarse status), and durations human-readably (`7ms`, `12.8s`, `2m07s`, `4m38s`). When a step or worker is still running, show its last heartbeat or last event and mark it elapsed-as-of a stated timestamp.
- **Statuses:** use the recorded status verbatim (`pending`, `in_progress`, `awaiting_implementation`, `awaiting_judgment`, `awaiting_merge`, `running`, `blocked`, `completed`, `skipped`, `failed`); never remap an unknown recorded status. When a worker finished but `task finish` is blocked by a gate, state that explicitly in the status cell; it must not report the step as simply `completed`, and emit `Blocker cause -> fix:`.
- **No active run:** if no batch or run is active, still emit the table with a single `No active batch / run` row, then list the effective role configuration rows so the model matrix remains available.

## Output contract

1. First line: `As of <UTC timestamp> (activeProfile: <profile>, enableMultiAgent: <bool>, preflight: <ok>/<n> roles).`
2. **One unified table only**, with these exact columns:

   | Step / item | Status | Role | Agent / harness CLI | Model (effort) | Started (UTC) | Ended / last event (UTC) | Elapsed |
   |---|---|---|---|---|---|---|---|

   Include a top row for the batch (`Batch <batchId> (<current>/<total> <specSlug>)`) when applicable, one row per Step 1-8, a row for each active or recently completed `sdw-runner` dispatch, and trailing rows for any configured roles not bound to a step. Add detail in parentheses inside the Step / item or Status cell instead of adding extra tables.
3. Below the table, at most three short lines:
   - `Status:` one-line state (active / paused / blocked / completed) and what is in flight.
   - `Blocker cause -> fix:` only when a gate or dispatch failed; name the cause and the concrete command or decision needed. Omit otherwise.
   - `Next:` one concrete command or decision.

## Constraints

- Read-only: no file writes, git mutations, dispatches, or gate bypasses.
- Use project-relative paths and `{projectRoot}` / `{stateDir}` / `{runId}` tokens; no absolute OS paths.
- Ground every noun in SDW contracts (`sdw-batch`, `sdw-run`, `sdw-runner`, `sdw-config`, `sdw-doctor`, `index.specs.md`, EARS ACs); no invented abstractions.
- Keep the table complete but terse; no preamble, recap, or commentary outside the output contract.
