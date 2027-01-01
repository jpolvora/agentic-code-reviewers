---
id: "44"
slug: 00007-review-level-presets-and-cost-guardrails
title: "Review level presets and cost guardrails"
source: github
sourceIssue: 44
sourceUrl: https://github.com/jpolvora/agentic-code-reviewers/issues/44
type: feature
status: implemented
specDate: 2027-01-01
priority: mid
---
# Review level presets and cost guardrails

Goal: collapse scattered intensity knobs into named review levels with visible per-run cost and a token guardrail.
Why: intensity today lives across `score_min`, `timeoutMs`, `maxRounds`, and `diffMaxBytes`, `timeoutMs` is not wired into `ReviewerConfig`, parallel runs report only the last chunk's metrics, and `opencode-v2` reports only the final assistant turn's tokens (undercounting 40-minute multi-tool CI runs by ~100x).
User-visible change: `--review-level quick|standard|deep` presets, a token-budget guardrail, accurate multi-turn `opencode-v2` and multi-chunk token accounting, and cost aggregates across console and CI summaries.
Scope: preset resolution onto existing knobs with per-knob explicit overrides, wiring `config.timeoutMs` into all three engines, fixing `opencode-v2` multi-turn token summation and parallel chunk-metric aggregation, sequential chunk execution when a token budget is active, provider summary rendering, and consumer trigger guidance in docs.
Out of scope: opaque model/variant selection, runner-side draft/fork filtering, and mid-turn cancellation inside a single session.
Human-owned decisions: exact quick/deep preset numeric thresholds and whether the token budget stays `0` (off) by default.

Tracker: [GitHub issue #44](https://github.com/jpolvora/agentic-code-reviewers/issues/44). The frontmatter `id: "44"`, `sourceIssue: 44`, and `source: github` make `sdw-ship-pr` append `Closes #44` to the delivery pull request body, so GitHub closes this issue automatically when the delivery PR merges.

### Design Intent

Claude Ship exposes Quick / Standard / Deep per repo (issue #35); the borrowable part is the preset surface, not hidden model routing. Standard must reproduce today's defaults (`scoreMin` 6, `maxRounds` 10, `timeoutMs` 600000, `diffMaxBytes` 100000) so existing consumers see identical behaviour. Code inspection and live CI logs from `jpolvora/spec-driven-workflow` PR #579 revealed three prerequisites for presets and guardrails to work reliably: (1) `timeoutMs` does not exist on `ReviewerConfig` today — `cursor-sdk`, `opencode`, and `opencode-v2` each read `env.timeoutMs()` directly, so `loadConfig` must own `timeoutMs` and all three engines must consume `config.timeoutMs`; (2) `resolveOpencodeV2AssistantTurn` (`src/engine/opencode-v2/session.ts`) reads `assistant.tokens` from only the single final assistant message in `session.context`, throwing away all preceding tool-call turns (causing a 40m 47-file PR #579 run to report `2,099` total tokens); and (3) `runParallelReview` launches all chunks simultaneously via `Promise.all`, so enforcing a between-chunk token budget (`MAX_TOKENS_PER_RUN > 0`) requires executing chunks sequentially when a budget is configured while preserving concurrent `Promise.all` when the budget is `0`.

## Implementation Plan

### Prior Work Sweep

- Reviewed existing workspace implementations and tracker references prior to specification formulation: `src/config.ts`/`src/env.ts` intensity knobs (`scoreMin`, `timeoutMs`, `maxRounds`, `diffMaxBytes`), `src/engine/opencode-v2/session.ts` (`resolveOpencodeV2AssistantTurn`), and `src/orchestrator/parallel-runner.ts` (`runParallelReview`).

### Steps

1. Add `reviewLevel`, `timeoutMs`, and `maxTokensPerRun` to `ReviewerConfig` in `src/config.ts` and `src/env.ts` (`--review-level` / `AGENTIC_CODE_REVIEWERS_REVIEW_LEVEL`, `AGENTIC_CODE_REVIEWERS_MAX_TOKENS_PER_RUN`). Track explicitness per knob (CLI or env) and apply preset values only to unset knobs: `quick` = `scoreMin: 7`, `timeoutMs: 300000`, `maxRounds: 5`, `diffMaxBytes: 50000`; `standard` = current defaults (`6`, `600000`, `10`, `100000`); `deep` = `timeoutMs: 1200000`, `diffMaxBytes: 200000`, `verifyFindings: true` (when spec 00004 is present). Reject invalid level names fail-fast.
   Done when: `test/config.test.ts` proves the full precedence matrix (explicit knob over preset over default), default-omitted parity, and fail-fast invalid-level rejection.
2. Wire `config.timeoutMs` into all three engines (`src/engine/cursor-sdk/stream.ts`, `src/engine/opencode/stream.ts`, `src/engine/opencode-v2/stream.ts`) so each adapter honours resolved preset and override timeouts instead of reading `env.timeoutMs()` directly, and fix `resolveOpencodeV2AssistantTurn` (`src/engine/opencode-v2/session.ts`) to sum `input`, `output`, `cache.read`, and `cache.write` tokens across **all** assistant messages in `session.context` (keeping the final assistant message's text, id, and status).
   Done when: engine unit tests verify a preset-resolved `config.timeoutMs` reaches each adapter's timeout timer, and `test/opencode-v2.test.ts` proves multi-turn tool sessions sum tokens across all assistant messages rather than only the last turn.
3. Update `src/orchestrator/parallel-runner.ts` (`runParallelReview`): (a) sum all normalised `ENGINE_METRIC_KEYS` across completed chunks instead of returning `last.metrics`; (b) when `config.maxTokensPerRun > 0`, execute chunks sequentially and stop launching remaining chunks once cumulative `totalTokens` (or `inputTokens + outputTokens`) exceeds the budget, marking the run `partial` while preserving completed chunk findings; (c) in single-session mode, emit a preflight warning when the estimated prompt token size plausibly exceeds `maxTokensPerRun`.
   Done when: `test/orchestrator.test.ts` asserts summed token metrics across chunks, between-chunk stopping with `status: 'partial'` when budget is exceeded, and unchanged concurrent execution when budget is `0`.
4. Render resolved level, total tokens, wall time, and budget warnings in `formatGateSummary` (`src/ado/gate.ts`), `GithubProvider.emitPipelineReviewOutput` (`src/provider/github.ts`), and `emitPipelineReviewOutput` (`src/ado/pipeline-logging.ts`); document presets, the knob mapping table, and recommended consumer CI triggers (open-only vs every-push, skipping drafts/forks/bots at the workflow layer) in `.env.example`, `README.md`, `AGENTS.md`, and `docs/workflows.md`.
   Done when: console, GitHub step summary, and ADO summary tests assert level, tokens, wall time, and budget warnings.

Exact files and symbols: `src/config.ts` `ReviewerConfig` / `loadConfig` / `parseArgs`, `src/env.ts` `ENV` / `env`, `src/engine/cursor-sdk/stream.ts` `resolveTimeoutMs`, `src/engine/opencode/stream.ts` `resolveTimeoutMs`, `src/engine/opencode-v2/stream.ts` `resolveTimeoutMs`, `src/engine/opencode-v2/session.ts` `resolveOpencodeV2AssistantTurn`, `src/orchestrator/parallel-runner.ts` `runParallelReview`, `src/ado/gate.ts` `formatGateSummary`, `src/provider/github.ts` `emitPipelineReviewOutput`, `src/ado/pipeline-logging.ts` `emitPipelineReviewOutput`, `src/engine/types.ts` `ENGINE_METRIC_KEYS`.

## Acceptance Criteria

- AC1: The runner shall accept a review level preset of `quick`, `standard`, or `deep` via `--review-level` or `AGENTIC_CODE_REVIEWERS_REVIEW_LEVEL`.
- AC2: When a knob is explicitly configured via CLI or env, the system shall prefer that explicit value over the selected preset value for that knob.
- AC3: When no review level is configured, the system shall reproduce the current default value for every knob and pass `config.timeoutMs` to all execution engines.
- AC4: When parallel chunks execute, the system shall sum normalised token metrics across all executed chunks rather than reporting only the last chunk.
- AC5: When `AGENTIC_CODE_REVIEWERS_MAX_TOKENS_PER_RUN` is positive in parallel mode, the system shall execute chunks sequentially and stop launching further chunks once cumulative tokens exceed the budget, marking the run `partial`.
- AC6: The console and provider CI summaries shall report the resolved review level, total tokens, and wall time for the run.
- AC7: If an unknown review level is configured, then the system shall fail fast naming the valid levels (`quick`, `standard`, `deep`).
- AC8: When an `opencode-v2` session contains multiple assistant messages across tool turns, the adapter shall sum token metrics across all assistant messages in `session.context` rather than reporting only the final message.

## Invariants & Edge Cases

- Producers: `loadConfig` is the sole level- and timeout-resolution point; engines and orchestrators consume resolved `ReviewerConfig` fields without re-reading raw env vars (AC1, AC2, AC3).
- Consumers: prompt (`scoreMin`), gates, engine timeouts, summaries, and the report artifact (spec 00009) read the same resolved config (AC3, AC6).
- Ordering keys: preset application is per-knob independent; setting one knob explicitly never disables preset defaults for unrelated knobs (AC2).
- Legacy data: pipelines setting individual env vars without `--review-level` observe identical resolved config values (AC3).
- Multi-attempt sequences: a parallel run stopped between chunks by the token guardrail merges completed chunks through the existing partial-status path without discarding already-completed findings; multi-turn `opencode-v2` tool sessions aggregate tokens across every assistant message so budgets and reports reflect actual spend (AC4, AC5, AC8).
- Single-session runs cannot abort mid-engine on tokens because adapters expose no mid-turn token cancellation; the guardrail there is preflight warning plus post-run reporting, stated explicitly in docs (AC5, AC6).
- When `maxTokensPerRun === 0`, `runParallelReview` keeps concurrent `Promise.all` execution unchanged (AC4, AC5).

## Out of Scope

| Feature | Reason |
|---------|--------|
| Automatic model or `variant` selection per level | Engine/model/variant semantics stay operator-explicit across adapters |
| `--skip-drafts` / `--skip-forks` runner flags | Draft/fork filtering belongs at the consumer workflow trigger layer (documented in `docs/workflows.md`) |
| Mid-session token abort inside an engine turn | Engines expose no safe mid-stream token cancellation; `timeoutMs` remains the hard stop |

## Assumptions & Open Questions

| Assumption | Chosen default | Rationale | Confirmed |
|------------|----------------|-----------|-----------|
| Model and variant remain explicit | Presets never override `model` or `variant` | Preserves transparent cross-engine configuration | Yes |
| Draft/fork skipping surface | Documented at consumer workflow layer, not runner flags | Keeps `PlatformProvider` minimal and avoids runner-side trigger duplication | Yes |
| Chunk execution with active token budget | Sequential chunk execution only when `MAX_TOKENS_PER_RUN > 0` | Concurrent `Promise.all` cannot stop launches between chunks | Yes |
| Quick preset score floor | `7` | Quick means fewer threads, not weaker proof per thread | Yes |
| Deep preset verification | On when spec 00004 has landed, otherwise unchanged | Avoids hard-blocking delivery order on 00004 | Yes |
| Token budget default | `0` (off) with opt-in budget and preflight warning | Hard defaults would surprise large-PR consumers | Yes |
| OpenCode v2 multi-turn token summation | Sum tokens across all assistant messages in `session.context` | Confirmed on SDW PR #579 where 40m runs reported ~2k tokens from final turn only | Yes |

## Definition of Ready (DoR)

| Readiness Item | Requirement | Verification Method |
|----------------|-------------|---------------------|
| Timeout bypass confirmed | All 3 engine adapters currently read `env.timeoutMs()` directly outside `ReviewerConfig` | Code inspection of `src/engine/*/stream.ts` |
| Parallel metrics bug confirmed | `runParallelReview` returns `last.metrics` and uses `Promise.all` | Inspection of `src/orchestrator/parallel-runner.ts` |
| Provider summary surfaces confirmed | Console, GitHub, and ADO summary emitters located | Inspection of `src/ado/gate.ts`, `src/provider/github.ts`, `src/ado/pipeline-logging.ts` |

## Validation & Observation Notes

### Telemetry & Observable Signals

- Console, `GITHUB_STEP_SUMMARY`, and ADO build summary lines for review level, summed tokens, wall time, and budget warnings.
- Partial-run status logged when the token guardrail stops chunk launches.
- Startup config log names the resolved preset and any explicit overrides.

### Negative & Failing Test Scenarios

- Unknown `--review-level turbo` fails fast naming `quick`, `standard`, `deep` before workspace preparation (AC7).
- Explicit `AGENTIC_CODE_REVIEWERS_SCORE_MIN=6` beats `--review-level quick` (`scoreMin: 7`) while keeping quick `timeoutMs` and `maxRounds` (AC2).
- Budget exceeded after chunk 1 of 3 in parallel mode: chunks 2 and 3 never invoke the engine, metrics reflect chunk 1, and status is `partial` (AC4, AC5).
- Multi-turn `opencode-v2` `session.context` with 3 assistant messages (2 tool turns + 1 final JSON turn): reported `inputTokens`, `outputTokens`, `totalTokens`, and cache metrics equal the sum across all 3 turns, not turn 3 alone (AC8).

### Validation commands

- `node .agents/skills/sdw-spec/scripts/validate_spec.cjs --mode=authoring .sdw/specs/00007-review-level-presets-and-cost-guardrails.md`
- `npm test`
- `npm run build`

## Memory Reconciliation

- Consulted: `sdw-memory query` returned no relevant traps (spec-memo 0 hints, memory-traps/files/constitution skipped; history covers spec 00001 only).
- Fixed by this spec: n/a because no consulted trap matches this area.
- Not fixed: n/a because no consulted trap matches this area.
