# Agentic Code Reviewers — Agent Reference

Operational guide for AI agents in this repository (**Multi Agent Code Reviewer** — pluggable, extensible, multi-stack, multi-platform). Two agent profiles:
- **Analyzer Agent** — invoked by the runner to review a PR.
- **Developer Agent** — modifies or extends the runner itself.

---

## Invariant Behavior

- **English-Only Policy:** Use English only when writing prompts, code, documentation, and LLM communication in this project. Translate prompts from any language to English before generating the response. All agent outputs and comments must be strictly in English.
- **Only implement what is explicitly requested.** On any ambiguity or design fork, stop and ask.
- **Be critical, not compliant.** Challenge assumptions; reject architecturally unsound suggestions with a technical rationale.
- **Simplicity first.** Minimal changes, no workarounds, no over-engineering.
- **Think more, write less.** Prefer elegant solutions over verbose ones. Less code is better: eliminate redundancy, abstract only when two or more real cases exist.
- **No token maxxing.** Responses and diffs must be concise. Avoid comments that merely paraphrase code, unnecessary explanatory prose, and mechanically generated boilerplate.
- **Tests are a contract, not optional.** Every feature or fix must ship with tests covering the happy path and relevant edge cases. Never delete existing tests unless they are dead code or unreachable.
- **Documentation stays in sync with code.** After every implementation (feature, fix, or behavior change), update **all affected documentation** in the same change set — do not merge code that drifts from docs. Minimum checklist when touching runner behavior:
  - **`AGENTS.md`** — architecture, env vars, gate rules, skills routing
  - **`README.md`** — user-facing features, CLI, workflows, env tables
  - **`docs/`** — `index.md` (lean overview + links), `workflows.md` (all execution paths), `faq.md`, and topic docs (`flow-analysis.md`, `score_calc.md`, `auto-fix.md`, `two-phase-execution-model.md`) as applicable. Docs are English-only; `index.md` links to each deep dive.
  - **`skills/`** — when prompts, JSON contract, or gate policy change (`SYSTEM_PROMPT.md`, `AUTO_FIX.md`, stacks)
  - **`.agents/skills/` + `.sdw/`** — when the installed SDW skill set, autoload contract, or project config changes
  - **`.env.example`** — when env vars are added, renamed, or defaults change
  - **Workflow examples** — `examples/`, `.github/workflows/` when CI inputs or behavior change
  - Run **`npm test`** (and `npm run test:seed` when review/detection behavior changes) before considering the task done.
- **No Legacy Compatibility by Default:** You do not need to maintain backward compatibility with legacy versions or formats. In case of important implementation corrections or refactorings, inform the developer and feel free to introduce breaking changes by default (as the product is in active development). Only implement backward compatibility treatments if the programmer explicitly specifies that they want to maintain it.
- **Decompose before executing.** Break large tasks into independent subtasks. When possible, parallelize with subagents sharing only the minimum necessary context — keep context windows small.

---

## 1. Analyzer Agent

### Operating Mode
- Strictly **read-only**. Forbidden: commits, push, file modifications in the target repository, formatters/linters.
- Allowed: `read_file`, `grep_search`, `glob`, semantic search, diff inspection.
- The sandbox (`local.sandboxOptions.enabled` in `src/engine/cursor-sdk/stream.ts`) enforces this contract at the SDK level.

### Two-Phase Analysis

**Phase 1 — Triage:** examine the diff. Identify candidates with real failures (security, concurrency, resource leaks, logic bugs). Immediately discard: nits, style, preferences, and conceptual warnings with no executable failure path.

**Phase 2 — Investigation:** for each candidate, use `read_file` and `grep_search` to read the full file, tests, callers, and related middlewares. A finding is only valid if you can fill in all four steps below in the `analysis` field:
1. **Evidence** — files and symbols read.
2. **Scenario** — how the failure occurs in practice.
3. **Missing protection** — why existing validations/tests do not block the failure.
4. **Discards** — alternative hypotheses tested and rejected.

If you cannot fill in all four steps, discard the finding.

### Target Project Harness Lookup
Before reviewing, check in `repoRoot` (in this order, if they exist):
1. Project `AGENTS.md`.
2. `.cursor/rules/main.mdc` or pre-mapped rules in the prompt.
3. `.agents/skills/code-review/SKILL.md`.
4. `docs/` — domain and architecture rules.

### JSON Output Contract
Respond **exclusively** in english language with a JSON block containing:

```json
{
  "reviews": [
    {
      "fileName": "/src/MyClass.cs",
      "lineNumber": 15,
      "severity": "critical",
      "comment": "Short description of the failure (no code blocks).",
      "score": 9,
      "developerAction": "fix-code",
      "analysis": "1. Evidence: ... 2. Scenario: ... 3. Protection: ... 4. Discards: ...",
      "impactPaths": ["/src/MyClass.cs", "/src/Middlewares/Auth.cs"],
      "suggestedFix": "```csharp\n// surgical fix\n```"
    }
  ],
  "resolvedThreads": [
    { "threadId": 12345, "note": "Fixed at line 15." }
  ],
  "reviewSummary": ""
}
```

### Gate Rules (`src/ado/review-validation.ts`)
Findings that violate any rule below are automatically discarded:

| Field | Rule |
|---|---|
| `score` | Integer between **AGENTIC_CODE_REVIEWERS_SCORE_MIN–10** (default `6`). Score below the minimum is discarded. Omitting env / `--score-min` preserves the threshold of 6. |
| `fileName` + `lineNumber` | Must point to lines changed in the diff (lineNumber > 0). |
| `severity` | `critical` (score 9–10) · `warning` (6–8) · `suggestion` (6–7) |
| `developerAction` | `fix-code` or `escalate`. Never `resolve-comment` in new reviews. |
| `suggestedFix` | Optional. In Azure DevOps, do not use the ` ```suggestion ` fence. In GitHub, you may use it to enable the one-click apply button. |
| `analysis` | Required with all 4 steps of the structured proof. |
| `impactPaths` | Array with at least one read file that supports the investigation. |

### PR Summary Comment (`shouldPostReviewSummary` in `src/ado/post-comments.ts`)

The bot posts a **general PR summary comment** only at the **end** of a review run, after resolving threads and posting new ones, when **no active/pending runner threads** remain on the PR (`agentic-code-reviewers` prefix). `score_min` controls which findings become threads; the summary is independent of the agent's `reviewSummary` field. When posted, the runner uses `CLEAN_PR_SUMMARY_MESSAGE` in `src/git/markers.ts`. Comment tag is `buildBotTag(engine, version)` from `src/bot-tag.ts` (`agentic-code-reviewers v{version} ({engine})`). Legacy prefixes `Agentic Code Reviewer` and `[Cursor Reviewer]` remain recognized.

Additionally, the **auto-fix flow** posts its own **detailed summary comment** with `AUTO_FIX_SUMMARY_MARKER` (`<!-- auto-fix-summary -->`) on the mixed-run path after a successful commit/build/push/resolve cycle, the reply-only-without-fixes path (no commit/build/resolve/push), and the skipped-only path (all pre-filtered or agent-skipped). The summary has Fixed, Replied (open/unresolved, with `AUTO_FIX_REPLY_ONLY_MARKER`), and Skipped sections; only Replied and Skipped entries carry a reason code (fixed entries have an empty reason code). Only summaries for runs that pushed a fix carry the automatic review-round trigger note; reply-only and skipped-only summaries omit it because nothing was pushed. This gives developers visibility into what was fixed or skipped.

### Safe Outputs (`src/ado/safe-outputs.ts`)

After `isPublishableReview`, the **Safe Outputs** gate (default ON via `AGENTIC_CODE_REVIEWERS_SAFE_OUTPUTS`) applies additional deterministic validation:

| Rule | Description |
|---|---|
| Diff-line anchoring | `lineNumber` must be on a changed line in the diff (`AGENTIC_CODE_REVIEWERS_REQUIRE_DIFF_LINE`, default `true`) |
| Protected paths | Blocks reviews referencing CI, manifests, locks (globs + `AGENTIC_CODE_REVIEWERS_PROTECTED_PATTERNS`) |
| Severity ↔ score | Consistency required (`critical` 9–10; `warning`/`suggestion` floors respect **`config.scoreMin`** in `safe-outputs.ts`) |
| Analysis structure | Four numbered sections in English (Evidence, Scenario, Protection, Discards) |
| Size limits | `AGENTIC_CODE_REVIEWERS_MAX_COMMENT_CHARS` (default 8000) |
| Secrets / markdown | Blocks credential patterns and dangerous HTML/script |

### Rounds and Escalation
The runner tracks iterations via the `<!-- reviewer-round-state -->` marker. When `AGENTIC_CODE_REVIEWERS_MAX_ROUNDS` (default: 10) is exceeded:
- Suppress `warning` and `suggestion` findings.
- Publish only `critical` (security or business invariant breaks).
- The runner will add a handoff warning for human review on the PR.

The runner excludes itself from the diff by default (avoids loops). Set `AGENTIC_CODE_REVIEWERS_REVIEW_SELF=true` to review the runner's own codebase — includes the runner folder in the diff and merges `**/*.yml`, `**/*.yaml`, `**/*.sh` into the stack includes (unless `INCLUDE_PATTERNS` is explicitly set).

**Base-ref review policy (`REVIEW.md`):** root `REVIEW.md` and any repo-local `--custom-prompt` load from `gitContext.targetRef` via `git show` (`src/project/review-policy.ts`, cap 20,000 chars) in default `base` mode — never from the PR-head working tree; `head` opts into the working tree with a warning, `none` skips loading, and an unresolvable base ref proceeds without policy plus a prominent warning. The run log reports the policy source ref and short SHA-256 hash whenever a policy file is loaded, and PR edits to `REVIEW.md`/`AGENTS.md`/`.cursor/rules/**`/the configured custom-prompt path are detected on the pre-filter `allChangedFiles` and warned. The prompt states fixed precedence (runner system contract > operator CLI/env > base-ref policy > built-in stack prompt > PR-head harness as advisory only); repository policy cannot override read-only mode, the JSON contract, safe-outputs gates, or operator flags. `--stack none` is a generic stack (`**/*`, no built-in prompt) and `--stack Custom` without `--custom-prompt` is satisfied by a base-ref `REVIEW.md`.

**Diff packing and prompt log collapsing:** when the diff exceeds `AGENTIC_CODE_REVIEWERS_DIFF_MAX_BYTES` (default `100000`), `buildDiffPromptSection` (`src/git/diff-prompt.ts`) packs files in 3-tier priority order — Tier 1 production code and config files first, Tier 2 test files second, and Tier 3 markdown, docs, and specs last — with alphabetical ordering inside each tier. An oversized file is skipped, listed with its patch size in the English diff header, and packing continues with smaller files; diffs that fit keep the full unified diff unchanged. `logAgentPromptBeforeSend` (`src/agent/log-prompt.ts`) wraps the emitted prompt in collapsible `::group::` / `::endgroup::` markers with English labels on GitHub Actions (`GITHUB_ACTIONS=true`), keeps `##[group]` / `##[endgroup]` on Azure Pipelines, and stays ungrouped on a local terminal.

### Environment Variables

All runner variables use the **`AGENTIC_CODE_REVIEWERS_`** prefix, except credentials **`CURSOR_API_KEY`** and **`OPENCODE_API_KEY`** (no prefix; `OPENCODE_API_KEY` is read by `run.sh`/CI, **not** by `env.*`). TypeScript reader: `src/env.ts` (`readEnv`, `ENV`, `env.*`).

> **Migration:** `CURSOR_REVIEWER_*` was replaced by `AGENTIC_CODE_REVIEWERS_*`. `AGENTIC_CODE_REVIEWERS_REPO_URL` and `AGENTIC_CODE_REVIEWERS_EXECUTION_MODE` exist only in `run.sh`/workflow — removed from `env.ts`.

**Essential** (`.env.example`):

| Variable | Default | Usage |
|---|---|---|
| `CURSOR_API_KEY` | — | Required with `cursor-sdk` engine |
| `OPENCODE_API_KEY` | — | OpenCode Go in CI (`run.sh` → `auth.json`; not via `env.*`) |
| `AGENTIC_CODE_REVIEWERS_ENGINE` | `cursor-sdk` | `cursor-sdk` \| `opencode` (v1) \| `opencode-v2` |
| `AGENTIC_CODE_REVIEWERS_MODEL` | per engine | Cursor ID or `provider/model` (`provider/model#variant` in v2) |
| `AGENTIC_CODE_REVIEWERS_VARIANT` | — | Model variant / reasoning effort (`none`, `low`, `medium`, `high`, `max` in OpenCode) |
| `AGENTIC_CODE_REVIEWERS_OPENCODE_URL` | — | External server (v1 `opencode` only); **empty = embedded**. Ignored by `opencode-v2`, which always spawns an embedded server |
| `AGENTIC_CODE_REVIEWERS_AZURE_DEVOPS_PAT` | — | ADO PAT (local) |
| `AGENTIC_CODE_REVIEWERS_GITHUB_TOKEN` | — | GitHub token (local); fallback `GITHUB_TOKEN` / `GH_TOKEN` |
| `AGENTIC_CODE_REVIEWERS_TARGET_BRANCH` | `refs/heads/master` | Diff comparison branch |
| `AGENTIC_CODE_REVIEWERS_REVIEW_LEVEL` | — | Review-level preset `quick` \| `standard` \| `deep` (CLI `--review-level` wins); unknown values fail fast naming the valid levels before workspace preparation |
| `AGENTIC_CODE_REVIEWERS_MAX_TOKENS_PER_RUN` | `0` | Optional token budget per run (`0` = disabled). Parallel chunks run sequentially and stop launching further chunks once cumulative tokens exceed the budget (marking the run `partial`); single-session runs cannot abort mid-engine and rely on a preflight warning plus post-run reporting |
| `AGENTIC_CODE_REVIEWERS_MAX_MINOR` | `0` | Cap on net-new minor findings per run (0 = unlimited; CLI --max-minor wins). Keeps the highest-score minors (score desc, fileName asc, lineNumber asc) after dedup and records the suppressed count as counts.suppressedMinorCount. |
| `AGENTIC_CODE_REVIEWERS_REVIEW_SELF` | `false` | Include runner in diff (CI of this repo) |
| `AGENTIC_CODE_REVIEWERS_REVIEW_POLICY_REF` | `base` | Ref mode for root `REVIEW.md` / repo-local `--custom-prompt` (`base` \| `head` \| `none`; CLI `--review-policy-ref` wins) |
| `AGENTIC_CODE_REVIEWERS_REPORT_PATH` | — (disabled) | Metadata-only schema-v1 `review-report.json` path written atomically at the end of a completed run (incl. the zero-diff/no-context early exit; CLI `--report-path` wins). Fail-open on write errors. Consumer patterns (`jq -e '.counts.openIntroducedImportant == 0'`) in `docs/workflows.md` |

**Advanced** (defaults OK — see README § Advanced Configuration): OpenCode hostname/port/agent/bin (v2 omits `OPENCODE_AGENT` when unset; log level defaults to `info` on v2 and `DEBUG` on v1), v1/v2 CLI pins (`AGENTIC_CODE_REVIEWERS_OPENCODE_BIN`, `AGENTIC_CODE_REVIEWERS_OPENCODE_V2_BIN`), `AGENTIC_CODE_REVIEWERS_OPENCODE_STREAM_INACTIVITY_MS` (default `600000`), `AGENTIC_CODE_REVIEWERS_OPENCODE_STREAM_PROBE_MS` (default `300000`), log/stream-reasoning, `VARIANT`, `VERBOSE`, `TIMEOUT_MS`, `SCORE_MIN`, `DIFF_MAX_BYTES`, `SAFE_OUTPUTS`, `PARALLEL_CHUNKS`, `VERIFY` (opt-in verification pass, default `false`; CLI `--verify-findings` wins), `MCP_ENABLED`, `MAX_ROUNDS`, `MAX_MINOR` (CLI `--max-minor`), `STACK`, `INCLUDE_PATTERNS`, `EXTRA_EXCLUDE_PATTERNS` (plus CLI `--include-patterns` / `--exclude-patterns`), `SANDBOX`, etc.

**`run.sh` only:** `AGENTIC_CODE_REVIEWERS_REPO_URL`, `AGENTIC_CODE_REVIEWERS_RELEASE_BRANCH`, `AGENTIC_CODE_REVIEWERS_LOCAL`, `AGENTIC_CODE_REVIEWERS_USE_TSX`.

**CI workflow only:** repository variable `AGENTIC_CODE_REVIEWERS_EXECUTION_MODE` (`parallel` \| `sequential`); not processed by `env.ts`.

Full list: [`.env.example`](.env.example), [`README.md`](README.md), [`docs/index.md`](docs/index.md).

**Review-level presets** (`scoreMin` / `timeoutMs` / `maxRounds` / `diffMaxBytes`): `quick` = `7 / 300000 / 5 / 50000`; `standard` = `6 / 600000 / 10 / 100000` (current defaults; also the level reported in summaries when none is configured); `deep` = `6 / 1200000 / 10 / 200000`. An explicitly configured knob (CLI `--score-min`/`--timeout-ms`/`--max-rounds`/`--diff-max-bytes` or the matching env var) wins over the preset for that knob only. `--max-tokens-per-run` is preset-independent.

**Precedence:** CLI flags (`--engine`, `--model`, `--variant`, `--score-min`, `--diff-max-bytes`, `--review-level`, `--timeout-ms`, `--max-rounds`, `--max-tokens-per-run`, `--max-minor`) > canonical env > preset > default.

---

## 2. Developer Agent

### Architecture

| File/Folder | Responsibility |
|---|---|
| `src/index.ts` | Entry point: prepares workspace, collects PR context, triggers agent, posts comments. |
| `src/config.ts` | CLI arguments and environment variables. |
| `src/env.ts` | `AGENTIC_CODE_REVIEWERS_*` prefix, unprefixed credentials, `env.*` readers. |
| `src/engine/` | `ExecutionEngine` interface (incl. `validateModel` capability) + registry-based `getEngine()`/`parseEngineName()` factory (`src/engine/index.ts`). Engines: `cursor-sdk` (default), `opencode` (`@opencode-ai/sdk`), `opencode-v2` (`@opencode/client`, aliases `opencode2`/`opencode-2`); extensible via PR (register implementation + aliases). |
| `src/engine/stream-watchdog.ts` | Shared SSE watchdog: inactivity/probe resolvers (`OPENCODE_STREAM_INACTIVITY_MS` / `OPENCODE_STREAM_PROBE_MS`, defaults 600000/300000), busy log and typed server-gone error consumed by both OpenCode adapters. |
| `src/engine/opencode-v2/` | OpenCode 2.x adapter: embedded-only `opencode serve` bootstrap (port fallback, ignores `OPENCODE_URL`) with Basic auth, location-scoped sessions, event mapping and permission auto-reject. `resolveOpencodeV2AssistantTurn` sums token metrics across all assistant messages in `session.context` (final message keeps text, id and status). The v2 event stream surfaces reasoning from `session.reasoning.ended` when deltas are absent for a part (full ended text under `[reasoning]`, subject to `AGENTIC_CODE_REVIEWERS_OPENCODE_STREAM_REASONING`, default ON), emits only the suffix-only remainder beyond already-streamed deltas so reasoning is not duplicated, emits nothing extra for divergent ended text, and leaves delta-only streams unchanged. |
| `src/engine/opencode/stream.ts` | OpenCode session, prompt, SSE event stream, timeout/abort. |
| `src/engine/opencode/fetch.ts` | `undici` fetch with `headersTimeout` aligned to `TIMEOUT_MS` + `AbortSignal`. |
| `src/engine/opencode/server.ts` | `createEmbeddedOpencodeServer` — spawns `opencode serve`; does not reuse an external server without a harness. |
| `src/engine/opencode/server-config.ts` | Embedded config (model, log level, deny permissions, harness `instructions`). |
| `src/engine/opencode/harness-instructions.ts` | `instructions` globs injected into the embedded server (parity with `settingSources: ['project']`). |
| `src/engine/opencode/event-stream.ts` | Consumes `/global/event` and auto-replies to permission prompts. |
| `src/engine/cursor-sdk/stream.ts` | **Coupled to `@cursor/sdk`.** Streaming, timeout, sandbox, token usage. |
| `run.sh` | Portable runner: **remote** mode (clone `release`) or **local** (`--local`, CI of this repo). Resolves the CLI matching the engine (v1 major 1, v2 major ≥ 2), logs path+version, installs only when missing. |
| `.github/workflows/code-review.yml` | CI of this repo — `run.sh --local`, engine matrix. |
| `.github/workflows/engine-matrix.yml` | PR/push test matrix against OpenCode `1.19.6` (`opencode-ai`) and `2.4.6` (`@opencode/cli`). |
| `.github/rulesets/agentic-main.json` | Branch ruleset on **`main`**: PR required, all review threads resolved before merge. Apply via `scripts/apply-rulesets.sh`. |
| `.github/workflows/review-remote.yml` | Reusable workflow for consumer repositories. Publishes report outputs (`verdict`, `open_bot_threads`, `open_introduced_important`, `report_path`) parsed via `jq` from the report file and optionally uploads the report artifact (`upload_report_artifact` / `report_artifact_name`). |
| `.github/workflows/auto-fix.yml` | CI self-healing loop — triggers after successful code review (`workflow_run`) |
| `.github/workflows/deploy-site.yml` | GitHub Pages docs site — on push to `main`, regenerates the skill catalog in `docs/index.html` via `scripts/build-site.js` (Node stdlib only) and commits `docs/` back with `[skip ci]` |
| `.github/workflows/release.yml` | Push to `main`: `npm test` → build → validate `dist/engine/` → force-push runtime artifacts (`dist/`, `skills/`, `package.json`, `run.sh`) to `release`. Version comes from `package.json`; CI never bumps it. |
| `examples/consumer-github-workflow.yml` | Copy-paste template for GitHub consumers. |
| `src/orchestrator/autofix-runner.ts` | Auto-fix flow: threads abertas com arquivo+linha (`fileReviewThreads`), subagents per file, cooperative resolve |
| `src/git/autofix-commit.ts` | Consolidated commit and push after auto-fix |
| `src/git/autofix-build.ts` | Post-commit build gate before thread resolution/push |
| `skills/AUTO_FIX.md` | Auto-fix subagent prompt (surgical fixes, JSON replacements) |
| `skills/COOPERATIVE_FIX.md` | Shared fix contract for Auto-Fix CI (no code coupling) |
| `.cursor/rules/karpathy-guidelines.mdc` | Behavioral guidelines referenced by auto-fix and developer agents |
| `src/agent/runner.ts` | Builds the prompt and delegates to the injected `ExecutionEngine`. |
| `src/provider/` | `PlatformProvider` interface + `AdoProvider` and `GithubProvider` implementations. |
| `src/ado/` | Gate (`gate.ts`), validation (`review-validation.ts`), safe outputs (`safe-outputs.ts`), formatting (`format-thread.ts`), rounds (`round-state.ts`), comment posting (`post-comments.ts`). |
| `src/ado/review-report.ts` | Schema-v1 metadata-only report builder/writer (`buildReviewReport`/`writeReviewReport`); re-exports the shared `<!-- acr-meta: … -->` finding-marker codec for existing report-module consumers. |
| `src/git/markers.ts` | Shared thread markers plus the single `<!-- acr-meta: … -->` finding-marker codec (`formatFindingMetaMarker`/`parseFindingMetaMarker`) emitted by `formatCommentForPosting` and consumed by both thread readers (`src/ado/review-context.ts`, `src/provider/github.ts`). |
| `src/orchestrator/` | In-process parallelism (`parallel-runner.ts`), merge (`merge-reviews.ts`), opt-in verification pass (`verification.ts`, `--verify-findings` / `AGENTIC_CODE_REVIEWERS_VERIFY`, default off; fail-open keeps candidates as unverified). The review funnel (`ReviewFunnel` in `src/ado/types.ts`: found, publishable, net-new, verified, unverified, dropped with reason codes, posted) is populated by `parseCodeReviewResponse` + `src/index.ts` and rendered by the console/CI summaries. |
| `src/mcp/` | Read-only context tools (`review-tools.ts`) and prompt injection. |
| `src/eval/` | Eval corpus runner + post-gate scorer (`run-eval.ts` offline/isolated live dry-runs, `score.ts`); calibration report carries per-configuration `scoreMin` (explicit > review-level preset > 6), token metrics, wall time, and a human summary table. Offline scoring reconstructs each scenario diff from manifest `baseFiles`/`headFiles` so the diff-line gate applies exactly as in live mode (Myers has no edit-distance cap or positional fallback, trailing-newline state is preserved, and the live child env strips `SYSTEM_*`/`GITHUB_*` CI variables except credentials). |
| `src/project/review-policy.ts` | Base-ref `REVIEW.md`/repo-local `--custom-prompt` loading (`git show` from `targetRef`, 20k cap, SHA-256) and pre-filter policy-change detection. |
| `skills/stacks/` | Per-stack Markdown recommendations (loaded by the runner). |
| `skills/SYSTEM_PROMPT.md` | JSON contract, score, severity, publishing policy. |
| `skills/CODE_REVIEW.md` | Generic code review harness (injected into the prompt). |
| `.agents/skills/` | Installed **Spec-Driven Workflow (SDW)** skills (see § SDW Autoload). |
| `.sdw/` | SDW workspace: `config.json`, specs, run state, memory (see § SDW Autoload). |

### Branching and Release

- **`main`** — source of truth, protected by the `agentic-main` ruleset (PR only, review threads resolved).
- **`develop`** — integration branch, kept fast-forwarded to `main`; never publishes a release.
- **`release`** — generated artifact branch (own history, force-pushed by `release.yml`); never edit it or merge `main` into it. Consumed by `run.sh` and `review-remote.yml@release`.

Version bumps are explicit and reviewed in a PR to `main` — the CI **does not** bump:

```bash
npm version <x.y.z> --no-git-tag-version   # package.json + package-lock.json
git add package.json package-lock.json
git commit -m "chore: bump version to <x.y.z>"
```

Merging the bump triggers `release.yml`, which redeploys `release` with that `package.json` version. `run.sh` reads the version from the cloned `release` branch and logs `agentic-code-reviewers v{version} ({engine})`, so consumers pick up the new version on their next run. A `[skip ci]` head commit suppresses the deploy; a merge without a bump redeploys the same version. `npm run build:release` remains the manual local path (bumps patch, builds, force-pushes `release`).

Keep local branches tracking their remotes: `git fetch --prune`, fast-forward `main`/`develop`, and let `release` only track `origin/release`.

### Skills — Routing and Management

The repository has three layers of skills and workflow context:

| Layer | Location | Loaded by | When |
|---|---|---|---|
| **Runtime prompts** | `skills/` | `buildAgentPrompt()` in `src/agent/prompt.ts` | Every execution via `npm run review`, CI, or `run.sh` |
| **SDW workflow skills** | `.agents/skills/<name>/SKILL.md` | Agent harness (autoload + `sdw-router`) | Development, spec authoring, delivery |
| **SDW project config** | `.sdw/config.json` | `sdw-*` scripts | Every SDW run |

#### Runtime Prompts (`skills/`)

Prompt assembly order in `buildAgentPrompt`:

1. `skills/SYSTEM_PROMPT.md` — JSON contract, score × severity tables, ADO/GitHub publishing policy.
2. `skills/CODE_REVIEW.md` — generic project harness.
3. `skills/stacks/<stack>.md` — stack recommendations (`AGENTIC_CODE_REVIEWERS_STACK` / `--stack`).
4. Dynamic context — diff, `.cursor/rules/*.mdc` rules, PR, work items, existing threads.
5. Two-phase workflow — Phase 1/2/3 instructions; injects `AGENTIC_CODE_REVIEWERS_SCORE_MIN` into the filter.

The CI agent does **not** read `.agents/skills/` automatically — only what the runner embeds in the prompt. Cross-reference in the prompt: the target project's generic code-review skill at `.agents/skills/code-review/SKILL.md` (if it exists in `repoRoot`).

#### SDW Autoload

This repository follows the **Spec-Driven Workflow (SDW)** for specifications, governance, and autonomous delivery. All **development** agents operating on this workspace must autoload and follow the rules below. Scope: the read-only **Analyzer Agent** that reviews pull requests must never invoke SDW delivery skills (`sdw-run`, `sdw-ship-pr`, `sdw-fixer`) or modify the target repository.

- **`sdw-rules`** (`.agents/skills/sdw-rules/SKILL.md`) — mandatory engineering principles:
  1. *Plan Before Unsolicited Change* — state assumptions, investigate read-only, present tradeoffs, confirm before changing files.
  2. *Explicit Authorization & Modes* — execute clear non-destructive instructions; confirm destructive actions.
  3. *Think & Ask Before Acting* — never silently assume or expand scope.
  4. *Simplicity First (YAGNI)* — minimal code satisfying acceptance criteria; no speculative abstractions.
  5. *Surgical Scope Enclosure* — touch only what the task requires; no drive-by refactorings.
  6. *Empirical Goal-Driven Verification* — state verifiable checks and prove pass/fail before completion.
  7. *Memory-First* — consult and update traps via `sdw-memory` before and after implementations.
- **`sdw-router`** (`.agents/skills/sdw-router/SKILL.md`) — always-autoloaded dispatcher. At the start of every session or task prompt, evaluate intent:

| Intent | Skill |
|---|---|
| `.sdw/` configuration, checks, workspace health | `sdw-config`, `sdw-doctor` |
| Specification authoring, validation, indexing | `sdw-spec` |
| Spec implementation and delivery pipeline | `sdw-run` |
| Multi-spec queues | `sdw-batch` |
| Deep review and fix planning | `sdw-code-review`, `sdw-fixer` |
| Pull request shipping and review convergence | `sdw-ship-pr` |
| Secrets and credential leak gate | `sdw-security-checks` |
| Knowledge, traps, and retrospectives | `sdw-memory`, `sdw-retro` |
| Changelog records | `sdw-changelog` |
| Working-tree hygiene, cleanup, stashes, merged branches | `sdw-cleanup` |
| General coding, conversation, non-SDW tasks | pass through cleanly |

`sdw-rules` and `sdw-router` are always applied; every other `sdw-*` skill loads on demand through the router. The SDW workspace is initialized in [`.sdw/`](.sdw/) and driven by [`.sdw/config.json`](.sdw/config.json). `skillsRoot` points at `.agents/skills`, because the repository's own `skills/` folder holds runtime prompts, not SDW skills.

Installed SDW skills are pinned to upstream **0.32.0** (`jpolvora/spec-driven-workflow`, see `skills-lock.json`); `.sdw/config.schema.json` mirrors the installed `sdw-config` reference schema, and `sdw_config.cjs sync` fills absent schema-defaulted keys without overwriting values. `enableMultiAgent` is `true` and `activeProfile` is `opencode-agy`; the explicit builtin `llmConfig` role overrides still win over profile models/efforts, so removing those overrides is what hands full control to the active profile. Consumer profiles `opencode-agy` (verbatim from upstream) and `opencode-claude` (created mirroring `opencode-agy` with Claude models; upstream has no such profile) are available via `activeProfile`.

**SDW commands**

```bash
node .agents/skills/sdw-config/scripts/sdw_config.cjs check   # config + workspace health
node .agents/skills/sdw-config/scripts/sdw_config.cjs sync    # add absent schema-defaulted keys (preserves values)
node .agents/skills/sdw-doctor/scripts/sdw_doctor.cjs check   # installed skills health
node .agents/skills/sdw-router/scripts/sdw_router.cjs scan    # discover skills
node .agents/skills/sdw-spec/scripts/sdw_spec.cjs sync        # reconcile .sdw/specs/index.specs.md
```

#### Updating SDW Skills from Upstream

Canonical source: [`jpolvora/spec-driven-workflow`](https://github.com/jpolvora/spec-driven-workflow). Project-scope skills live in `.agents/skills/` and are pinned per skill in [`skills-lock.json`](skills-lock.json). Requires Node.js 22.20+; run commands from the project root.

```bash
npx skills list                                                        # installed skills + drift
git ls-remote https://github.com/jpolvora/spec-driven-workflow HEAD    # upstream HEAD commit
npx skills update -p -y                                                # update all project skills
npx skills update sdw-run sdw-spec -p -y                               # update selected skills
npx skills update --discover -p -y                                     # also install new upstream skills (e.g. sdw-cleanup in 0.32.0)
npx skills add jpolvora/spec-driven-workflow --all                     # reinstall the full set
```

After updating: copy `.agents/skills/sdw-config/references/config.schema.json` over `.sdw/config.schema.json`, run `sdw_config.cjs sync` to fill new defaulted keys, then `sdw_config.cjs check` and `sdw_doctor.cjs check`.

Rules:

- Upstream is the source of truth for every file under `.agents/skills/`. Never hand-edit installed skill files; fix upstream and re-run the update.
- Review `git diff` after updating and commit the refreshed `.agents/skills/` tree together with `skills-lock.json`.
- Never commit `.env` or secrets.

#### Adding a Runtime Stack

1. Register in `STACKS` + `getStackConfig` (`src/config.ts`).
2. Create `skills/stacks/<name>.md`.
3. Cover auto-detection in `test/config.test.ts`.
4. **Sync** `README.md`, `AGENTS.md`, `docs/`, and `.env.example` when changing env vars, workflows, stacks, or engines.

### Validation and Local Execution Commands

When developing or debugging the runner infrastructure, use the following commands:

```bash
# Manual execution and simulations (dry-run)
npm run review:local      # Runs the local runner (via tsx) against the current branch (dry-run)
bash run.sh --local ...   # Tests the CI wrapper script running TypeScript natively

# Build and Tests (required before opening a PR)
npm run build             # Compiles the project (dist/index.js) — validates typing and bundling
npm test                  # Strict typecheck + unit test suite (Vitest)
npm run test:seed         # E2E: installs fixtures locally, runs agent dry-run, validates coverage against SEED-ISSUES.md, and deallocates fixtures
npm run test:eval         # Offline eval scorer by default (reconstructed scenario diffs, preset-aware --score-min, no credentials); -- --live runs each scenario as an isolated temp-repo dry-run and prints the calibration report with token metrics, wall time and a summary table (--output, --manifest, --report, --review-level, --score-min)
npm run seed:verify-clean # Utility to ensure the E2E suite left no tracked fixture litter in the working tree

# SDW workspace (optional, for spec-driven deliveries)
node .agents/skills/sdw-config/scripts/sdw_config.cjs check
node .agents/skills/sdw-doctor/scripts/sdw_doctor.cjs check
```

### Best Practices

- **Providers:** every new feature must work on both Azure DevOps **and** GitHub. Markdown, GraphQL/REST, and interactive suggestions differ between platforms.
- **Stacks:** when adding/modifying stacks, maintain compatibility with the `ABP/Angular` fallback and cover auto-detection in `test/config.test.ts`.
- **Doc sync (mandatory):** when changing `review-validation.ts`, `safe-outputs.ts`, `round-state.ts`, diff logic, stacks, prompts, env vars (`src/env.ts`), workflows, or skills, update **`AGENTS.md`**, **`README.md`**, and **`docs/`** in the same PR. The Definition of Done for the Developer Agent requires tests **and** synced documentation — code without updated docs is incomplete.

### Definition of Done (Developer Agent)

Before marking any runner change complete:

1. **Behavior proved by tests** — `npm test` passes; new logic has unit/integration coverage for happy path and material edge cases.
2. **Documentation updated** — every user- or agent-visible change reflected in the doc checklist under *Invariant Behavior* (README, AGENTS.md, docs/, skills/, `.agents/skills/`, `.sdw/`, `.env.example`, workflow examples as applicable).
3. **No stale references** — remove or update mentions of removed flags, env vars, workflows, or skills; do not document features that no longer exist.
4. **Cross-engine parity** — `cursor-sdk`, `opencode` (v1) and `opencode-v2` share the same prompt, gate, `config.scoreMin`, and `ExecutionEngine` model capability (`validateModel`); engine names/aliases derive from the registry (`src/engine/index.ts`). `cursor-sdk` models validate against the live account catalog (`Cursor.models.list()`, no hardcoded allow-list); verify all paths when changing orchestration or validation.

### SDW Skills — Quick Reference

| Skill | Usage |
|---|---|
| `sdw-rules` | Non-negotiable engineering rules (always applied) |
| `sdw-router` | Intent routing across all SDW skills (always applied) |
| `sdw-config` / `sdw-doctor` | `.sdw/` configuration and installation health |
| `sdw-spec` | Spec authoring, EARS validation, index sync |
| `sdw-run` / `sdw-batch` | Single-spec delivery pipeline / multi-spec queue |
| `sdw-code-review` / `sdw-fixer` | Deep review and surgical remediation |
| `sdw-ship-pr` | Pre-PR checks, PR shipping, review convergence |
| `sdw-security-checks` | Secrets and credential leak gate |
| `sdw-memory` / `sdw-retro` | Traps, knowledge store, run retrospectives |
| `sdw-changelog` | Append delivery records to `CHANGELOG.md` |
| `sdw-monitor` / `sdw-verify` / `sdw-watch-verify` | Read-only run monitoring, adversarial verification, merged-PR watch probes |
| `sdw-yolo` | Opt-in workflow-skip fast path (explicit confirmation required) |
| `sdw-cleanup` | Working-tree hygiene scan and confirmed, reversible cleanup (stashes, merged branches, worktrees) |

When changing SDW skills or configuration, update this file, `README.md`, and `docs/index.md`.
