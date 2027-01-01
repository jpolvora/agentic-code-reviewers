---
id: "48"
slug: 00011-large-pr-diff-packing-and-ci-tool-observ
title: "Large-PR diff packing and CI tool observability"
source: github
sourceIssue: 48
sourceUrl: https://github.com/jpolvora/agentic-code-reviewers/issues/48
type: feature
status: implemented
specDate: 2027-01-01
priority: high
---
# Large-PR diff packing and CI tool observability

Goal: make large multi-file consumer PRs pack production code into the embedded diff first and produce readable, collapsible CI logs.
Why: live CI runs on `jpolvora/spec-driven-workflow` PR #579 (`47` eligible files) packed only `3–4` `.sdw/specs/*.md` files before hitting `diffMaxBytes` and exiting the packing loop, omitting `43` code files, triggering 18–40 minute tool-call runs and timeout failures, while dumping uncollapsed 100 KB prompts and opaque `call_<hex>` tool IDs into GitHub Actions logs.
User-visible change: large PR diffs prioritize production source/config files over tests and markdown docs, skip oversized files instead of halting packing, list omitted files with patch sizes, collapse prompts in GitHub Actions logs via `::group::`, and display readable tool names/targets in OpenCode v2 stream logs.
Scope: priority-ordered skip-oversized diff packing in `src/git/diff-prompt.ts`, GitHub Actions `::group::` prompt collapsing in `src/agent/log-prompt.ts`, and sanitized tool-name/target formatting in `src/engine/opencode-v2/event-stream.ts`.
Out of scope: incremental commit-delta review state across pushes, changing `MAX_DIFF_PROMPT_BYTES` defaults, and modifying OpenCode v1 or Cursor SDK stream adapters.
Human-owned decisions: the exact 3-tier file priority ranking (production/config → tests → markdown/specs/docs) and the maximum target-summary length in tool logs.

Tracker: [GitHub issue #48](https://github.com/jpolvora/agentic-code-reviewers/issues/48). The frontmatter `id: "48"`, `sourceIssue: 48`, and `source: github` make `sdw-ship-pr` append `Closes #48` to the delivery pull request body, so GitHub closes this issue automatically when the delivery PR merges.

### Design Intent

Inspecting real CI run logs from `jpolvora/spec-driven-workflow` PR #579 (`53072170919`, `53090231086`, `53093948464`, `53098098042`) exposed three root causes in the runner itself: <!-- pragma: allowlist secret -->
1. `buildDiffPromptSection` (`src/git/diff-prompt.ts`) iterates eligible files in raw git alphabetical order and executes `break` on the first file whose section exceeds remaining `maxBytes`. On PR #579, `.sdw/specs/*.md` sorted first alphabetically, consumed ~82 KB, hit the next large spec, and broke out of the loop — omitting 43 of 47 files (100% of the `skills/**/*.cjs` production code) from the prompt and forcing 50+ sequential tool reads (18m timeout crash, then 29m + 40m + 14m runs).
2. `logAgentPromptBeforeSend` (`src/agent/log-prompt.ts`) emits collapsible `##[group]`/`##[endgroup]` markers only for Azure Pipelines (`isAzurePipeline()`), dumping the full ~100 KB prompt raw into GitHub Actions logs instead of using `::group::`/`::endgroup::`.
3. `mapOpencodeV2Event` (`src/engine/opencode-v2/event-stream.ts`) formats tool events solely as `called — <callID>` without surfacing the tool name or a sanitized path/query summary when present in `event.data`.

## Implementation Plan

### Prior Work Sweep

- Reviewed existing workspace implementations and tracker references prior to specification formulation: `src/git/diff-prompt.ts` (`buildDiffPromptSection`), `src/agent/log-prompt.ts` (`logAgentPromptBeforeSend`), `src/engine/opencode-v2/event-stream.ts` (`mapOpencodeV2Event`), and live CI run logs from `spec-driven-workflow` PR #579.

### Steps

1. Upgrade `buildDiffPromptSection` in `src/git/diff-prompt.ts`:
   - Partition eligible files into three deterministic priority tiers while preserving alphabetical order within each tier: Tier 1 = production code, scripts, and CI/config files (everything outside Tier 2 and Tier 3); Tier 2 = test files (`test/**`, `tests/**`, `*.test.*`, `*.spec.*`, `__tests__/**`); Tier 3 = documentation, specs, and prose (`*.md`, `docs/**`, `.sdw/specs/**`).
   - In `per-file` mode, when a file's formatted patch exceeds remaining `maxBytes`, record it as omitted (with its byte size) and `continue` packing subsequent smaller files instead of breaking out of the loop; ensure at least one file is still omitted only if its patch alone exceeds `maxBytes`.
   - Render a concise English header listing the omitted files with formatted KB sizes so Phase 2 tools immediately know which large files were left out.
   Done when: `test/diff-prompt.test.ts` proves that on a mixed PR with large `.sdw/specs/*.md` files and smaller `skills/*.cjs` + `tests/*.test.cjs` files, Tier 1 code files pack first, oversized files are skipped without aborting smaller files, and omitted files appear in the header with sizes.
2. Update `logAgentPromptBeforeSend` in `src/agent/log-prompt.ts` to emit GitHub Actions collapsible groups (`::group::...` / `::endgroup::`) when `process.env.GITHUB_ACTIONS === 'true'` (matching Azure Pipelines' `##[group]` / `##[endgroup]`) and switch the prompt start/end/meta labels to English (`Prompt start:` / `Prompt end` / `chars · lines`).
   Done when: unit tests verify GitHub Actions receives `::group::` and `::endgroup::`, Azure Pipelines keeps `##[group]` and `##[endgroup]`, and local TTY output remains ungrouped.
3. Enhance `mapOpencodeV2Event` in `src/engine/opencode-v2/event-stream.ts` (and `consumeOpencodeV2EventStream` if correlating `callID` across `called` → `success`/`failed`): extract tool name (`data.tool` / `data.name`) and a bounded, single-line sanitized target preview (e.g., file path, glob pattern, or grep pattern from `data.input`/`data.args`, truncated to 100 chars and stripped of control chars/newlines), emitting `called — <tool> (<target>) [<callID>]` and falling back cleanly to `called — <callID>` when metadata is absent.
   Done when: `test/opencode-v2.test.ts` covers rich tool events (with name + file path), long/multiline arg truncation, missing-metadata fallback, and `called` → `success`/`failed` correlation by `callID`.
4. Update `README.md`, `AGENTS.md`, and `docs/flow-analysis.md` to document the 3-tier diff packing priority and GitHub Actions collapsible prompt logs.
   Done when: `npm test` and `npm run build` pass and docs reflect the English-only packing and log behaviour.

Exact files and symbols: `src/git/diff-prompt.ts` `buildDiffPromptSection`, `src/agent/log-prompt.ts` `logAgentPromptBeforeSend`, `src/engine/opencode-v2/event-stream.ts` `mapOpencodeV2Event` / `consumeOpencodeV2EventStream`, `test/diff-prompt.test.ts`, `test/opencode-v2.test.ts`, `docs/flow-analysis.md`.

## Acceptance Criteria

- AC1: When a PR diff exceeds `diffMaxBytes`, the diff packer shall order eligible files by priority tier (production/config first, tests second, markdown/docs/specs third) with deterministic alphabetical ordering inside each tier.
- AC2: When a single file patch exceeds the remaining `diffMaxBytes` budget in `per-file` mode, the diff packer shall skip that file and continue evaluating smaller subsequent files rather than stopping early.
- AC3: When files are omitted in `per-file` mode, the diff packer shall list every omitted file path and its patch size in the English diff section header.
- AC4: When a PR diff fits within `diffMaxBytes`, the diff packer shall preserve existing `full` unified diff mode unchanged.
- AC5: When `GITHUB_ACTIONS=true` is set, the prompt logger shall wrap the emitted prompt in `::group::` and `::endgroup::` collapsible markers using English labels.
- AC6: When OpenCode v2 emits a tool event containing tool name or input path metadata, the event mapper shall include the tool name and a single-line bounded target summary (at most 100 characters) alongside the call ID.
- AC7: When OpenCode v2 emits a tool event without tool name or input metadata, the event mapper shall fall back cleanly to logging the call ID without throwing.
- AC8: When the diff packing priority and GitHub Actions log collapsing behavior change, the documentation (`README.md`, `AGENTS.md`, and `docs/flow-analysis.md`) shall describe the updated 3-tier packing priority and collapsible prompt markers in English.

## Invariants & Edge Cases

- Producers: `getDiffBreakdown` supplies `filteredFiles`; `buildDiffPromptSection` partitions and packs them deterministically; `opencode-v2` SSE events feed `mapOpencodeV2Event` (AC1, AC2, AC6).
- Consumers: `buildAgentPrompt` consumes the packed `DiffPromptSection`; GitHub Actions and Azure Pipelines log viewers consume the grouped prompt and tool progress lines (AC3, AC5, AC6).
- Ordering keys: tier precedence is strictly `Tier 1 (code/config) < Tier 2 (tests) < Tier 3 (markdown/docs/specs)`, tie-broken by lexicographical normalized path ascending so packing is reproducible across platforms (AC1, AC2).
- Legacy data: small PRs under `diffMaxBytes` continue using `full` mode byte-for-byte; Azure Pipelines continues receiving `##[group]` / `##[endgroup]` (AC4, AC5).
- Multi-attempt sequences: repeated runs against the same diff range select the exact same included/omitted file sets; tool-call correlation map clears per stream lifecycle to avoid unbounded memory growth (AC1, AC6).
- Security hygiene: tool target summaries extract only safe locator fields (`path`, `filePath`, `pattern`, `command` basename) truncated to 100 characters with newlines stripped, preventing secret or raw file-body leakage into CI logs (AC6, AC7).
- Zero-byte cap (`diffMaxBytes === 0`) keeps existing `empty` mode behaviour without reading file patches (AC4).

## Out of Scope

| Feature | Reason |
|---------|--------|
| Incremental commit-delta review state across PR pushes | Requires persisted last-reviewed SHA state and thread invalidation semantics; separate future spec |
| Changing default `MAX_DIFF_PROMPT_BYTES` (`100000`) | Presets in spec 00007 own budget tuning; packing priority works at every budget |
| Modifying OpenCode v1 or Cursor SDK tool log formats | Only `opencode-v2` lacks tool-name rendering today |

## Assumptions & Open Questions

| Assumption | Chosen default | Rationale | Confirmed |
|------------|----------------|-----------|-----------|
| 3-tier priority ranking | Tier 1 production/config → Tier 2 tests → Tier 3 markdown/docs/specs | Directly fixes SDW PR #579 where `.sdw/specs/*.md` starved `skills/**/*.cjs` | Yes |
| Skip oversized files vs stop loop | `continue` past oversized files so smaller Tier 1/2 files still pack | Prevents one large generated/spec diff from zeroing out the rest of the PR | Yes |
| Tool target summary cap | 100 characters, single-line, locator keys only | Keeps GitHub Actions logs readable and prevents file-content/secret dumping | Yes |

## Definition of Ready (DoR)

| Readiness Item | Requirement | Verification Method |
|----------------|-------------|---------------------|
| Diff-packing bug verified | Confirmed alphabetical order + `break` in `buildDiffPromptSection` starved 43/47 files on SDW PR #579 | Code inspection of `src/git/diff-prompt.ts` and SDW run `53098098042` | <!-- pragma: allowlist secret -->
| GitHub group gap verified | Confirmed `logAgentPromptBeforeSend` checks only `isAzurePipeline()` | Code inspection of `src/agent/log-prompt.ts` |
| Opaque tool log gap verified | Confirmed `mapOpencodeV2Event` logs `data.id` only | Code inspection of `src/engine/opencode-v2/event-stream.ts` |

## Validation & Observation Notes

### Telemetry & Observable Signals

- Diff prompt log reports included and omitted file counts plus total KB packed.
- Omitted files with KB sizes appear in the prompt diff header.
- GitHub Actions logs collapse the prompt inside `::group::Prompt start: ...` / `::endgroup::` and display tool names (`read`, `grep`, `glob`) per call.

### Negative & Failing Test Scenarios

- Single 95 KB `.sdw/specs/big.md` + ten 2 KB `skills/*.cjs` files with `maxBytes = 100000`: all ten `skills/*.cjs` files pack first and `big.md` is omitted (AC1, AC2, AC3).
- One 120 KB Tier 1 file followed by three 5 KB Tier 1 files with `maxBytes = 100000`: the 120 KB file is skipped and all three 5 KB files pack (AC2, AC3).
- Tool event with missing `data.tool`/`data.input` logs `called — <callID>` without error (AC7).
- Tool event with multiline 500-char payload truncates cleanly to ≤100 single-line chars (AC6).

### Validation commands

- `node .agents/skills/sdw-spec/scripts/validate_spec.cjs --mode=authoring .sdw/specs/00011-large-pr-diff-packing-and-ci-tool-observ.md`
- `node .agents/skills/sdw-rules/scripts/sdw_rules.cjs audit-spec .sdw/specs/00011-large-pr-diff-packing-and-ci-tool-observ.md`
- `npm test`
- `npm run build`

## Memory Reconciliation

- Consulted: `sdw-memory query` returned no relevant traps (spec-memo 0 hints, memory-traps/files/constitution skipped; history covers spec 00001 only).
- Fixed by this spec: n/a because no consulted trap matches this area.
- Not fixed: n/a because no consulted trap matches this area.
