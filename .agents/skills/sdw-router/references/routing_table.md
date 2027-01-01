# SDW Router Dispatch Table & Routing Rules

This document details the intent classification matrix, resolution precedence, and ambiguity handling used by `sdw-router`.

## 1. Resolution Precedence

When evaluating a user turn, the router applies four strict precedence tiers:

```
┌─────────────────────────────────────────────────────────────┐
│ 1. Explicit Invocation (/sdw-*, @sdw-*, exact skill name)  │
└──────────────────────────────┬──────────────────────────────┘
                               │ (if not explicit)
                               ▼
┌─────────────────────────────────────────────────────────────┐
│ 2. High-Confidence Keyword & Semantic Intent Match          │
└──────────────────────────────┬──────────────────────────────┘
                               │ (if tied confidence)
                               ▼
┌─────────────────────────────────────────────────────────────┐
│ 3. User Clarification Gate (Options + Recommended Default)  │
└──────────────────────────────┬──────────────────────────────┘
                               │ (if no match)
                               ▼
┌─────────────────────────────────────────────────────────────┐
│ 4. Passive Non-Interference Pass-Through                    │
└─────────────────────────────────────────────────────────────┘
```

---

## 2. Intent Dispatch Matrix

### Skill: `sdw-config`
- **Skill Reference**: [`skills/sdw-config/SKILL.md`](../../sdw-config/SKILL.md)
- **Domain**: Workspace initialization, environment verification, autoload placement, and configuration parsing.
- **Explicit Invocations**: `/sdw-config`, `@sdw-config`, `sdw-config`
- **Subcommands**: `init`, `sync`, `check`, `parse`, `autoload-plan`, `autoload-apply`
- **Trigger Keywords**:
  - `config`, `configuration`, `initialize workspace`, `init sdw`, `check config`
  - `parse config`, `environment verification`, `config.json`, `directory-structure.md`
  - `sdw settings`, `verify environment`, `setup sdw`, `autoload-plan`, `autoload-apply`
- **Typical Prompts**:
  - "Check the .sdw workspace configuration"
  - "Initialize SDW in this repository"
  - "Parse config.json to resolve directory tokens"
  - "Run autoload-plan to preview instruction file wiring"

### Skill: `sdw-doctor`
- **Skill Reference**: [`skills/sdw-doctor/SKILL.md`](../../sdw-doctor/SKILL.md)
- **Domain**: Installation and workspace health: skill folders, references, scripts, config keys, registry rows, and specs across upstream, local, global, and hybrid modes.
- **Explicit Invocations**: `/sdw-doctor`, `@sdw-doctor`, `sdw-doctor`
- **Subcommands**: `check`, `test`, `doctor`
- **Trigger Keywords**:
  - `installation health`, `install check`, `workspace health`, `doctor`
  - `missing skill`, `skill not found`, `hybrid install`, `global install check`
  - `npx reinstall`, `broken install`, `check skills`
- **Typical Prompts**:
  - "Check whether the SDW installation is complete"
  - "Why is sdw-run missing from my global install?"
  - "Verify the workspace configuration and specs before running"

### Skill: `sdw-router` *(explicit-only)*
- **Skill Reference**: [`skills/sdw-router/SKILL.md`](../SKILL.md)
- **Domain**: Self-referential skill discovery, intent routing, and router health check. Remains explicit-invocation-only so plain `"router"` in web/API prompts continues passing through.
- **Explicit Invocations**: `/sdw-router`, `@sdw-router`, `sdw-router`, `sdw-router scan`, `sdw-router route`, `sdw-router doctor`
- **Subcommands**: `scan`, `route`, `doctor`
- **Trigger Keywords**:
  - Explicit invocation only (`sdw-router`); plain `router` inside a sentence is never intercepted.
- **Typical Prompts**:
  - "/sdw-router scan"
  - "sdw-router route \"verify spec 00389\""
  - "/sdw-router doctor"

### Skill: `sdw-rules`
- **Skill Reference**: [`skills/sdw-rules/SKILL.md`](../../sdw-rules/SKILL.md)
- **Domain**: Non-negotiable shared product rules, line-budget auditing, spec scope-creep auditing, and trap logging.
- **Explicit Invocations**: `/sdw-rules`, `@sdw-rules`, `sdw-rules`, `sdw-rules doctor`, `sdw-rules audit-spec`, `sdw-rules log-trap`
- **Subcommands**: `doctor`, `audit-spec`, `log-trap`
- **Trigger Keywords**:
  - `sdw-rules`, `shared rules`, `engineering principles`, `simplicity first`, `scope enclosure`, `anti-overengineering`
  - `guideline`, `guidelines`, `yagni`, `surgical diff`, `traps log`, `audit-spec`, `log-trap`, `traps.md`
- **Typical Prompts**:
  - "Run sdw-rules doctor to check skill line budgets"
  - "Audit this spec for scope creep"
  - "Log a verified trap using sdw-rules"

### Skill: `sdw-monitor`
- **Skill Reference**: [`skills/sdw-monitor/SKILL.md`](../../sdw-monitor/SKILL.md)
- **Domain**: Strictly read-only monitoring of active `sdw-run` and `sdw-batch` sessions, git state, sandboxes, and heuristic host process hints (`--once`, `--watch`, `--until`, `--json`, `--ndjson`).
- **Explicit Invocations**: `/sdw-monitor`, `@sdw-monitor`, `sdw-monitor`
- **Subcommands / Flags**: `--once`, `--watch`, `--until`, `--json`, `--ndjson`
- **Trigger Keywords**:
  - `sdw-monitor`, `monitor run`, `monitor batch`, `active runs`, `watch run`
  - `monitor`, `running sessions`, `running batch`, `observe run`, `poll state`, `lifecycle events`, `monitor runs`
- **Typical Prompts**:
  - "Monitor running sdw-run sessions"
  - "Monitor active sdw-batch queues"
  - "Watch the active run and emit NDJSON lifecycle events"

### Skill: `sdw-watch-verify`
- **Skill Reference**: [`skills/sdw-watch-verify/SKILL.md`](../../sdw-watch-verify/SKILL.md)
- **Domain**: Read-only parallel watcher for an active `sdw-batch` / `sdw-run` session: waits on `sdw-monitor` lifecycle events (`--until run_finished`, `batch_advanced`, `batch_finished`), runs isolated `/tmp` `git archive` adversarial `sdw-verify` probes on each merged PR with unconditional cleanup, and files validated follow-up GitHub issues (manual per-finding approval by default, or `--auto`). It is the companion feeding `sdw-batch --loop`.
- **Explicit Invocations**: `/sdw-watch-verify`, `@sdw-watch-verify`, `sdw-watch-verify`
- **Subcommands / Flags**: `[batchId]`, `--auto`
- **Trigger Keywords**:
  - `sdw-watch-verify`, `watch-verify`, `watch and verify`, `watch merged pr`, `watch merged prs`
  - `parallel watcher`, `verify merged pr`, `verify each merged`, `adversarial probes on merged`, `watcher`
- **Typical Prompts**:
  - "/sdw-watch-verify"
  - "sdw-watch-verify --auto on the active batch"
  - "Watch and verify each merged PR while the batch runs"

### Skill: `sdw-spec`
- **Skill Reference**: [`skills/sdw-spec/SKILL.md`](../../sdw-spec/SKILL.md)
- **Domain**: Specification lifecycle, authoring, round-based grilling, EARS validation, header status, index synchronization, and archiving.
- **Explicit Invocations**: `/sdw-spec`, `@sdw-spec`, `sdw-spec`
- **Subcommands**: `init`, `list`, `new`, `import`, `sync`, `validate`, `status`, `grill`/`refine`, `archive`
- **Trigger Keywords**:
  - `spec`, `specification`, `author spec`, `new spec`, `format spec`
  - `ears syntax`, `validate spec`, `list specs`, `sync specs`, `import spec`
  - `archive spec`, `index.specs.md`, `prd index`, `spec lifecycle`
  - `grill spec`, `grill me`, `refine spec`, `spec status`, `awaiting-approval`
- **Typical Prompts**:
  - "Draft a new feature specification for user authentication"
  - "Validate our specs against the EARS acceptance criteria format"
  - "Grill this spec until no assumption is left unstated"
  - "Move spec 031 to awaiting-approval"
  - "Sync index.specs.md with active on-disk specifications"
  - "Archive completed specification 001"

### Skill: `sdw-run`
- **Skill Reference**: [`skills/sdw-run/SKILL.md`](../../sdw-run/SKILL.md)
- **Domain**: End-to-end specification implementation, subagent DAG orchestration, conformance scoring, code review, and delivery push.
- **Explicit Invocations**: `/sdw-run`, `@sdw-run`, `sdw-run`
- **Subcommands**: `run`, `implement`, `resume`, `status` (plus explicit `--turbo`)
- **Trigger Keywords**:
  - `orchestrate`, `orchestrator`, `implement spec`, `run spec`, `execute spec`, `workflow execution`
  - `resume run`, `sdw-run status`, `dag tasks`, `conformance score`, `delivery commit`
  - `--turbo`, `turbo mode`, `turbo run`, `short path` (explicit turbo wording only; urgency wording never selects turbo)
  - `automated code review`, `review loop`, `remote push`, `pr preparation`
- **Typical Prompts**:
  - "Start workflow to implement spec 00003-sdw-router-skill"
  - "Resume interrupted run run-1792396125490"
  - "Check status of the current orchestrator execution"

### Skill: `sdw-yolo`
- **Skill Reference**: [`skills/sdw-yolo/SKILL.md`](../../sdw-yolo/SKILL.md)
- **Domain**: Opt-in workflow-skip fast path for small, ad-hoc requests. Presents a request summary, bulleted plan, optional recommendations, skipped SDW steps (`sdw-spec`, `sdw-run`, `sdw-code-review`, `sdw-ship-pr`), and a responsibility notice, then waits for explicit confirmation before executing.
- **Explicit Invocations**: `/sdw-yolo`, `@sdw-yolo`, `sdw-yolo` (leading explicit invocation takes precedence over other SDW skill names mentioned later in the prompt)
- **Subcommands**: `sdw-yolo`
- **Trigger Keywords**:
  - `skip workflow`, `skip sdw workflow`, `yolo mode`, `run yolo`, `bypass sdw workflow`
- **Typical Prompts**:
  - "/sdw-yolo fix sdw-spec formatting"
  - "Skip SDW workflow for this tiny typo"
  - "Use yolo mode to update the button label"

### Skill: `sdw-batch`
- **Skill Reference**: [`skills/sdw-batch/SKILL.md`](../../sdw-batch/SKILL.md)
- **Domain**: Queue multiple specifications and run each one through the full `sdw-run` single-spec pipeline in sequence.
- **Explicit Invocations**: `/sdw-batch`, `@sdw-batch`, `sdw-batch`, `/batch`, `@batch`, `batch`
- **Subcommands**: `run`, `resume`, `status`, `batch`
- **Trigger Keywords**:
  - `multiple specs`, `spec queue`, `implement all specs`, `batch`, `queue specs`, `run specs in sequence`
  - `resume batch`, `batch status`
- **Typical Prompts**:
  - "Implement specs 00036, 00037 and 00038 in sequence"
  - "Resume the paused spec queue"
  - "Batch these specifications to delivery"

### Skill: `sdw-security-checks`
- **Skill Reference**: [`skills/sdw-security-checks/SKILL.md`](../../sdw-security-checks/SKILL.md)
- **Domain**: Deterministic pre-commit secrets, credentials, and PII leak gate scanner.
- **Explicit Invocations**: `/sdw-security-checks`, `@sdw-security-checks`, `sdw-security-checks`, `sdw-security-checks scan`
- **Subcommands**: `scan`
- **Trigger Keywords**:
  - `security-checks`, `security checks`, `secret leak`, `leak scan`, `credentials check`, `pre-commit security`
  - `secrets`, `leaks`, `pii`, `credentials`, `api keys`, `securityChecksEnabled`, `allowlist secret`, `scan --staged`
- **Typical Prompts**:
  - "Scan staged changes for leaked secrets or credentials"
  - "Run sdw-security-checks before committing"
  - "Check the repository for PII or API key leaks"

### Skill: `sdw-ship-pr`
- **Skill Reference**: [`skills/sdw-ship-pr/SKILL.md`](../../sdw-ship-pr/SKILL.md)
- **Domain**: Pull request preparation, pre-PR requirement checks, remote branch publishing, SCM PR creation/reuse, and automated review convergence.
- **Explicit Invocations**: `/sdw-ship-pr`, `@sdw-ship-pr`, `sdw-ship-pr`, `/ship-pr`, `@ship-pr`, `ship-pr`
- **Subcommands**: `ship-pr`, `list-threads`, `resolve-thread`, `check-status`
- **Trigger Keywords**:
  - `ship pr`, `ship-pr`, `create pr`, `open pr`, `submit pr`, `deliver pr`
  - `pre-pr`, `poll pr`, `resolve review`, `resolve thread`, `review convergence`, `converge`
- **Typical Prompts**:
  - "Check pre-PR requirements and ship a pull request for develop"
  - "Open a PR on GitHub and resolve reviewer comments"
  - "Run PR review convergence loop on PR #3"

### Skill: `sdw-memory`
- **Skill Reference**: [`skills/sdw-memory/SKILL.md`](../../sdw-memory/SKILL.md)
- **Domain**: Central product knowledge — query, record, consolidate, and classify traps, gaps, patterns, and errors across pluggable store backends.
- **Explicit Invocations**: `/sdw-memory`, `@sdw-memory`, `sdw-memory`
- **Subcommands**: `query`, `record`, `consolidate`, `classify`, `memory`
- **Trigger Keywords**:
  - `memory`, `trap`, `knowledge base`, `project memory`, `record trap`
  - `query memory`, `consolidate memory`, `shareable knowledge`, `gap`, `pattern`
- **Typical Prompts**:
  - "Query memory for known traps before implementing"
  - "Record this fix as a trap in sdw-memory"
  - "Consolidate duplicate memory entries"

### Skill: `sdw-project`
- **Skill Reference**: [`skills/sdw-project/SKILL.md`](../../sdw-project/SKILL.md)
- **Domain**: Optional Product Constitution: the auto-maintained current-state rollup of implemented specifications, its area subfiles, and ledger drift. Also the guided new-project entry point: project creation routes to the `sdw-project init` subcommand.
- **Explicit Invocations**: `/sdw-project`, `@sdw-project`, `sdw-project`, `sdw-project init`, `sdw-project update`, `sdw-project bootstrap`, `sdw-project check`, `sdw-project reverse-specs`
- **Subcommands**: `init`, `update`, `bootstrap`, `check`, `reverse-specs`
- **Trigger Keywords**:
  - `constitution`, `product constitution`, `current-state`, `current state`, `project rollup`
  - `update constitution`, `bootstrap constitution`, `constitution check`, `constitution document`
  - `create a new project`, `new project`, `new sdw project`, `project creation`, `sdw-project init`, `reverse-specs`
- **Typical Prompts**:
  - "Update the product constitution document"
  - "Show the current-state project rollup"
  - "/sdw-project check"
  - "I want to create a new project for a stock dashboard"
  - "Create a new SDW project from the idea of a stock dashboard"

### Skill: `sdw-code-review`
- **Skill Reference**: [`skills/sdw-code-review/SKILL.md`](../../sdw-code-review/SKILL.md)
- **Domain**: Standalone deep working-tree code review, actionable fix planning, and orchestrator Step 7 delegation.
- **Explicit Invocations**: `/sdw-code-review`, `@sdw-code-review`, `sdw-code-review`, `/code-review`, `@code-review`, `code-review`
- **Subcommands**: `run`, `fix`, `doctor`, `code-review`
- **Trigger Keywords**:
  - `code review`, `code-review`, `review code`, `deep review`, `sdw-code-review`
  - `review findings`, `fix review`, `review fix plan`, `run review`, `blocking findings`, `code review report`
- **Typical Prompts**:
  - "Run a deep code review on current working tree changes"
  - "Review code changes against the base branch and plan fixes"
  - "Check review findings and apply surgical fixes"

### Skill: `sdw-fixer`
- **Skill Reference**: [`skills/sdw-fixer/SKILL.md`](../../sdw-fixer/SKILL.md)
- **Domain**: Shared findings intake, deterministic severity scoring, defect-class sibling sweep, and surgical remediation for review, verification, and ship loops.
- **Explicit Invocations**: `/sdw-fixer`, `@sdw-fixer`, `sdw-fixer`, `sdw-fixer run`, `sdw-fixer doctor`, `fixer`
- **Subcommands**: `run`, `doctor`, `fixer`
- **Trigger Keywords**:
  - `sdw-fixer`, `fixer`, `apply-fix`, `apply fix`, `remediate`, `remediation`
  - `fix batch`, `fix findings`, `remediation batch`, `defect siblings`, `surgical fix`, `fixing review findings`
- **Typical Prompts**:
  - "Run sdw-fixer on the review findings batch"
  - "Apply surgical remediation to these findings"
  - "Check fixer health with sdw-fixer doctor"

### Skill: `sdw-verify`
- **Skill Reference**: [`skills/sdw-verify/SKILL.md`](../../sdw-verify/SKILL.md)
- **Domain**: Manual ad-hoc adversarial verification of a specification against the current branch: read-only inspection, a fresh dynamic verification plan with explicit user approval, isolated mutating probes, evidence-backed findings, and optional interactive follow-up routing to `sdw-spec`.
- **Explicit Invocations**: `/sdw-verify`, `@sdw-verify`, `sdw-verify`
- **Subcommands**: `sdw-verify`
- **Trigger Keywords**:
  - `sdw-verify`, `adversarial verification`, `verify implementation`
  - `manual verification`, `verification plan`, `verify current branch`, `verify spec`, `verify specification`
- **Typical Prompts**:
  - "/sdw-verify .sdw/specs/00378-us-378-feat-sdw-verify-ad-hoc-skill-to.md"
  - "verify spec 00389"
  - "Run adversarial verification of spec 00378 against the current branch"
  - "Verify implementation of this specification on the current branch"

### Skill: `sdw-changelog`
- **Skill Reference**: [`skills/sdw-changelog/SKILL.md`](../../sdw-changelog/SKILL.md)
- **Domain**: Append-only delivery history recording by writing prompt, work, and result entries to the project changelog (`CHANGELOG.md` or configured `changelogFile`).
- **Explicit Invocations**: `/sdw-changelog`, `@sdw-changelog`, `sdw-changelog`
- **Subcommands**: `sdw-changelog`
- **Trigger Keywords**:
  - `sdw-changelog`, `changelog`, `delivery history`, `delivery record`
  - `append changelog`, `changelog entry`, `record delivery`, `changelog.md`
- **Typical Prompts**:
  - "Record this completed task in the changelog"
  - "Append changelog entry for spec 00403"
  - "/sdw-changelog"

### Skill: `sdw-cleanup`
- **Skill Reference**: [`skills/sdw-cleanup/SKILL.md`](../../sdw-cleanup/SKILL.md)
- **Domain**: Working-tree hygiene authority that scan-classifies every dirty path, worktree, and sandbox subtree and mutates only through confirmed, plan-bound cleanup actions.
- **Explicit Invocations**: `/sdw-cleanup`, `@sdw-cleanup`, `sdw-cleanup`
- **Subcommands**: `sdw-cleanup scan`, `sdw-cleanup clean`, `sdw-cleanup stash`, `sdw-cleanup restore`, `sdw-cleanup branches`, `sdw-cleanup worktrees`
- **Trigger Keywords**:
  - `sdw-cleanup`, `clean up my working tree`, `clean up the working tree`, `working tree cleanup`, `working-tree cleanup`, `working tree hygiene`, `working-tree hygiene`
  - `cleanup my working tree`, `hygiene scan`, `disposable artifacts`, `cleanup plan`
- **Typical Prompts**:
  - "clean up my working tree"
  - "scan my working tree for disposable artifacts"
  - "/sdw-cleanup scan"

### Skill: `sdw-retro`
- **Skill Reference**: [`skills/sdw-retro/SKILL.md`](../../sdw-retro/SKILL.md)
- **Domain**: Retrospective over a completed `sdw-run` session reporting evidence-bound friction signals, transcript command slips, and improvement candidates.
- **Explicit Invocations**: `/sdw-retro`, `@sdw-retro`, `sdw-retro`, `retro run`
- **Subcommands**: `sdw-retro`, `retro run`
- **Trigger Keywords**:
  - `sdw-retro`, `retrospective`, `retro run`
  - `retro`, `friction signals`, `transcript command slips`, `improvement candidates`, `leftover_run`
- **Typical Prompts**:
  - "Run a retrospective over the last completed sdw-run"
  - "retro run for run-<runId>"
  - "/sdw-retro"

---

## 3. Disambiguation on Tied Confidence

When a user prompt exhibits equal confidence across multiple candidate skills (e.g. asking to "review the spec implementation requirements"), the router stops and queries the user for clarification with an explicit recommendation.

- **Host Question Integration**: Uses host-specific question mechanisms (such as `ask_question` in Antigravity/Gemini or an interactive chat prompt in CLI/Cursor).
- **Format**:
  - Candidate options formatted as selectable responses.
  - Recommended default marked with `(Recommended)`.
- **Example Prompt**:
  - Question: "Did you want to manage the specification or orchestrate its implementation?"
  - Options:
    1. "(Recommended) Implement and orchestrate the spec using sdw-run"
    2. "Author or validate the specification using sdw-spec"

---

## 4. Passive Non-Interference (Pass-Through)

The router is designed to be completely unobtrusive:
- When a prompt is unrelated to SDW workflows (e.g., "Fix CSS padding in navbar", "Refactor calculateTotal function", "Write a python script to process CSV"), the router returns `{ matched: false, passThrough: true }`.
- Execution proceeds to the host agent's standard code editing and reasoning capabilities without interception.

---

## 4a. Active-Work SCM Issue Default (spec 00172, docs sync 00173)

- When a spec/issue authoring prompt routes to `sdw-spec` for a caller that pins the workspace (`root` and/or pre-scanned `skills`), the router reads `{stateDir}` state files read-only via `isRunOrBatchActive(config)`: a non-terminal `*.state.json` run (terminal: `completed`/`failed`) or an in-flight `batch-*.json` manifest/item (`in_progress`/`paused`/`halted`, or an item in `in_progress`/`awaiting_implementation`/`awaiting_judgment`/`failed`) counts as active. A missing state directory, an unreadable file, or terminal records read as inactive.
- Active sdw-run or sdw-batch + `scmProvider` configured (`github`/`ado`) + provider CLI authenticated (no interactive login): route options carry `target: "scm"` / `subcommand: "issue"`, the shared `sdw-spec issue create` path renders and validates the two-layer issue body in the canonical format (full title as H1, human prose, `## Implementation Plan`), the remote issue is created, and the route reports its normalized `id` and `url` (`issueUrl`). No local spec, registry row, or run state is written; git status and the current branch stay byte-identical.
- Active sdw-run or sdw-batch but SCM unconfigured/disabled (`none`), unsupported, CLI-missing, or unauthenticated: stay on the local sdw-spec specification path and carry a one-line `notice` naming the reason (for example `SCM provider is disabled (none); falling back to local sdw-spec.`, or the capability reason such as missing CLI or not authenticated), with no interactive login flow and no remote call.
- A remote create failure while SCM is configured and authenticated surfaces the provider error (`hasError`/`error`/`notice`) and writes no local specification; local fallback applies only to the unconfigured, unsupported, CLI-missing, or unauthenticated cases above.
- Inactive work (no active sdw-run or sdw-batch): routing is unchanged (local sdw-spec specification path, no canonical remote issue default, no fallback notice).

---

## 4b. Status Table Routing (Dual Status/Progress Tables)

- **Active `sdw-batch` session:** render both tables in order: the Batch Queue Table first, followed by the Run Progress & Model Table for the current/active delegated `sdw-run`. Contracts: `skills/sdw-batch/references/status_table.md` and `skills/sdw-run/references/status_table.md`.
- **Standalone `sdw-run` session (no active batch):** render only the Run Progress & Model Table (`skills/sdw-run/references/status_table.md`); the run table alone also applies when no batch or run is active.
- **Explicit `sdw-monitor` CLI flags:** a prompt explicitly invoking `sdw-monitor` with `--once`, `--watch`, or `--until` preserves routing to `sdw-monitor` (see the `sdw-monitor` section above), even when it also asks about active `sdw-batch` / `sdw-run` status; the status-table rules above must not hijack it.

---

## 5. Missing Skill Directory Handling

If an intent matches a skill whose directory does not exist or is unreadable on disk:
- The router fails closed with an actionable error.
- Example message: `[sdw-router] Error: Routed skill "sdw-run" directory not found at "skills/sdw-run", ".agents/skills/sdw-run", or "$HOME/.agents/skills/sdw-run". Run packaging installer to restore skills.`
