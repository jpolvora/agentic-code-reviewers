---
name: sdw-router
description: Always-autoloaded router that dispatches user prompts and intents across all SDW skills.
invocation_names:
  - sdw-router
  - sdw-router scan
  - sdw-router route
  - sdw-router doctor
  - router
---
# sdw-router

> When this skill is loaded, output "sdw-router loaded."
> Version: read `version` from `package.json` and render it as `v<version>`; never hardcode the version in this skill.

Always-autoloaded entrypoint and traffic controller routing agent tasks across all available Spec-Driven Workflow (SDW) skills.

## Subcommands

- `scan`: Discovers all installed SDW skills across canonical, consumer, and global (`$HOME/.agents/skills`) locations.
- `route <prompt>`: Evaluates prompt intent, checks explicit invocations, and routes to the target skill.
- `doctor`: Validates router health, skill directory integrity, and reports missing or broken skill paths.

## Routing Matrix

| Group | Intent / Keywords | Routed Skill | Purpose |
|---|---|---|---|
| Setup & Health | `.sdw/config.json`, `init`, `sync`, `check`, `parse`, `autoload-plan`, `autoload-apply` | [`sdw-config`](../sdw-config/SKILL.md) | Workspace config and autoload placement |
| Setup & Health | Installation health, missing skill, hybrid/global install check, workspace doctor | [`sdw-doctor`](../sdw-doctor/SKILL.md) | Read-only install and workspace audit |
| Setup & Health | Working-tree hygiene, clean up my working tree, working tree cleanup, disposable artifacts, cleanup plan | [`sdw-cleanup`](../sdw-cleanup/SKILL.md) | Hygiene scan with confirmed, reversible cleanup |
| Setup & Health | Explicit `sdw-router` (`scan`, `route`, `doctor`); plain `router` passes through | `sdw-router` *(self)* | Discover skills and route intents |
| Setup & Health | Behavioral rules, simplicity, YAGNI, `audit-spec`, `log-trap` | [`sdw-rules`](../sdw-rules/SKILL.md) | Shared engineering principles and traps |
| Setup & Health | Constitution rollup, `update`, `bootstrap`, `check`, `reverse-specs`, new project `init` | [`sdw-project`](../sdw-project/SKILL.md) | Product constitution and guided project init |
| Knowledge | Query, record, consolidate, or classify traps, gaps, and patterns | [`sdw-memory`](../sdw-memory/SKILL.md) | Central product knowledge wrapper |
| Planning | Spec authoring, bugfix specs, `grill`/`refine`, EARS, index, validation, sync, archive | [`sdw-spec`](../sdw-spec/SKILL.md) | Specification lifecycle and quality gates |
| Execution | Single-spec implementation, DAG tasks, resume, status, explicit `--turbo` | [`sdw-run`](../sdw-run/SKILL.md) | End-to-end 8-step delivery pipeline |
| Execution | Multiple specs, spec queue, sequential delivery, `batch` | [`sdw-batch`](../sdw-batch/SKILL.md) | Loops a spec queue through `sdw-run` |
| Execution | Skip workflow, yolo mode, bypass SDW workflow | [`sdw-yolo`](../sdw-yolo/SKILL.md) | Opt-in workflow-skip fast path |
| Execution | Monitor active runs/batches, watch run, `--once`, `--watch`, `--until` | [`sdw-monitor`](../sdw-monitor/SKILL.md) | Read-only session and queue monitoring |
| Execution | Watch and verify merged PRs in parallel, watcher probes, `--auto` issue filing | [`sdw-watch-verify`](../sdw-watch-verify/SKILL.md) | Read-only watcher feeding `sdw-batch --loop` |
| Quality & Delivery | Secret scanning, credentials leak check, pre-commit leak gate | [`sdw-security-checks`](../sdw-security-checks/SKILL.md) | Pre-commit secrets and PII scanner |
| Quality & Delivery | Deep working-tree code review, fix planning, `code-review` | [`sdw-code-review`](../sdw-code-review/SKILL.md) | Standalone review and Step 7 delegation |
| Quality & Delivery | Fix findings, apply-fix, defect siblings, remediation batch | [`sdw-fixer`](../sdw-fixer/SKILL.md) | Shared surgical remediation authority |
| Quality & Delivery | Adversarial verification, verify spec/implementation, verification plan | [`sdw-verify`](../sdw-verify/SKILL.md) | Manual read-only verification with approval |
| Quality & Delivery | `ship-pr`, open/create PR, pre-PR gates, `list-threads`, `resolve-thread`, `check-status` | [`sdw-ship-pr`](../sdw-ship-pr/SKILL.md) | PR publishing and review convergence |
| Post-Delivery | Delivery history, append changelog entry, `CHANGELOG.md` | [`sdw-changelog`](../sdw-changelog/SKILL.md) | Append-only task delivery changelog |
| Post-Delivery | Retrospective, `retro run`, friction signals, command slips | [`sdw-retro`](../sdw-retro/SKILL.md) | Post-run retrospective and candidates |
| General | Unrecognized or general coding / conversation | *(Pass-through)* | Standard agent execution without intercepting |

**Rules:** apply [`sdw-rules`](../sdw-rules/SKILL.md) — planning, authorization, and scope — before routing or dispatching anything.

## Status / Progress Tables

- Active `sdw-batch` session: render both tables in order, Batch Queue Table (`skills/sdw-batch/references/status_table.md`, via [`sdw-batch`](../sdw-batch/SKILL.md)) first, followed by the Run Progress & Model Table (`skills/sdw-run/references/status_table.md`, via [`sdw-run`](../sdw-run/SKILL.md)) for the current/active delegated `sdw-run`.
- Standalone `sdw-run` session (no active batch): render only the Run Progress & Model Table (`skills/sdw-run/references/status_table.md`, via [`sdw-run`](../sdw-run/SKILL.md)) (run table alone).
- Explicit `sdw-monitor` flags (`--once`, `--watch`, `--until`) keep routing to `sdw-monitor` unchanged.
- Status/progress rendering is read-only: never mutate repository state.

## SCM Routing Contract

- **Inactive (no active sdw-run or sdw-batch):** routing is unchanged. Spec wording routes to the local sdw-spec specification path; issue wording keeps the shared two-layer issue body format when it reaches SCM, and the router applies no active-run default, creates no remote issue, and starts no login.
- **Active sdw-run or sdw-batch with SCM configured and authenticated:** new spec/issue authoring defaults to the remote SCM issue with the two-layer issue body; the route reports the issue URL and writes no local specification, registry row, or branch change (git status stays byte-identical).
- **Active sdw-run or sdw-batch with SCM unavailable:** when the provider is unconfigured/disabled (`none`), unsupported, CLI-missing, or unauthenticated, authoring falls back to a local sdw-spec specification and carries a one-line `notice` naming the reason (for example `SCM provider is disabled (none); falling back to local sdw-spec.`). Capability probing is non-interactive: no login flow starts mid-run.
- **Remote create failure with available SCM:** surfaces the provider error and writes no local specification; fallback applies only to the unavailable-SCM cases above.

## Steps

1. **Scan Available Skills**
   Discover skills installed under `{projectRoot}/skills/` (canonical), `{projectRoot}/.agents/skills` (consumer), and `$HOME/.agents/skills` (global/hybrid).
   - Run: `node skills/sdw-router/scripts/sdw_router.cjs scan [--json]`
   - Done when: Discovered skills list is returned with presence and readability status.

2. **Evaluate Prompt Intent & Resolve Target Skill**
   Analyze user input against explicit invocations (`/sdw-*`, `@sdw-*`), keyword intents, and tied-confidence ambiguity.
   - Run: `node skills/sdw-router/scripts/sdw_router.cjs route "<prompt>" [--json]`
   - If prompt asks to create a spec for a bug or defect: routes to `sdw-spec` with `type: bugfix`.
   - If explicit invocation: Direct execution honored immediately.
   - If tied confidence: Query user via `ask_question` with candidate options and recommended default.
   - If target skill directory missing on disk: Report actionable error naming the missing directory.
   - If no recognized skill intent: Pass through cleanly without hijacking.
   - Done when: Target skill is determined or pass-through signal is returned.

3. **Dispatch Target Skill**
   Load and invoke the selected skill (`sdw-config`, `sdw-spec`, `sdw-run`, or `sdw-code-review`) with the user's intent.
   - Done when: Target skill execution is initiated.

## References

- Detailed intent dispatch table and ambiguity handling: [`references/routing_table.md`](references/routing_table.md)
- Consumer autoload configuration (wiring the router into a repository's agent instructions): [`references/consumer_agents_setup.md`](references/consumer_agents_setup.md)
