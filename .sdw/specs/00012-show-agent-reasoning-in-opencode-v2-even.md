---
id: "63"
slug: 00012-show-agent-reasoning-in-opencode-v2-even
title: "Show agent reasoning in OpenCode v2 event stream when verbose=true"
source: github
sourceIssue: 63
sourceUrl: https://github.com/jpolvora/agentic-code-reviewers/issues/63
type: bugfix
status: implemented
specDate: 2027-01-02
priority: mid
---
# Show agent reasoning in OpenCode v2 event stream when verbose=true

Goal: surface OpenCode v2 model reasoning in the runner event-stream log whenever the provider emits a reasoning part, instead of showing only `[assistant]` text and `[tool]` lines.
Why: on `agentic-code-reviewers v0.9.1` with `AGENTIC_CODE_REVIEWERS_VERBOSE=true`, a live consumer run showed `[assistant]` and `[tool]` lines but no reasoning at all, leaving reviewers blind to the agent's thinking despite verbose streaming being on.
User-visible change: CI and local logs gain `[reasoning]` output for reasoning parts whose streamed deltas never arrive, with no duplication when deltas were already printed.
Scope: `session.reasoning.ended` handling and per-part delta accumulation in `src/engine/opencode-v2/event-stream.ts`, consume-level tests in `test/opencode-v2.test.ts`, and documentation sync.
Out of scope: changing the existing stream gates, the OpenCode v1 adapter, and re-emitting full text from `session.text.ended`.
Human-owned decisions: keep the existing gate semantics (reasoning defaults ON via `AGENTIC_CODE_REVIEWERS_OPENCODE_STREAM_REASONING`, assistant text gated by `verbose`) and fix surfacing rather than re-gating reasoning on `verbose`.

Tracker: [GitHub issue #63](https://github.com/jpolvora/agentic-code-reviewers/issues/63). The frontmatter `id: "63"`, `sourceIssue: 63`, and `source: github` make `sdw-ship-pr` append `Closes #63` to the delivery pull request body, so GitHub closes this issue automatically when the delivery PR merges.

### Design Intent

Analysis of the current code and the installed OpenCode v2 schema narrowed the defect:

1. The delta path already exists and is not the gap: `mapOpencodeV2Event` maps `session.reasoning.delta` to `[reasoning]` (present since spec 00001), `consumeOpencodeV2EventStream` prints it behind `resolveStreamReasoning` (env `AGENTIC_CODE_REVIEWERS_OPENCODE_STREAM_REASONING`, default ON), and a unit test covers the mapper. In the observed run the same session/directory filters passed `[assistant]` and `[tool]` events, so a filter or gate-default explanation does not hold for reasoning events carrying the schema fields `sessionID`, `assistantMessageID`, `ordinal`, and `delta`.
2. The durable completion event is ignored: in `@opencode/schema` (`session-event`), `session.reasoning.delta` is ephemeral while `session.reasoning.ended` is durable and carries the part's full `data.text` keyed by `assistantMessageID` + `ordinal`. The current consumer handles neither `session.reasoning.ended` nor `session.reasoning.started`, so any reasoning part whose deltas are not delivered to this subscriber (ephemeral loss, late subscribe, reconnect) or that a provider emits only as a completed part is silently dropped — exactly the observed symptom.
3. Discarded alternatives: gating reasoning on `verbose` would hide reasoning in runs that show it today and contradict the documented default ON; printing final-context reasoning parts after the fact would not be a live stream and would duplicate the turn text; re-emitting `session.text.ended` full text risks duplicating the assistant JSON block that delta streaming already prints in the field.

## Implementation Plan

### Prior Work Sweep

- Reviewed existing workspace implementations and tracker references prior to specification formulation: `src/engine/opencode-v2/event-stream.ts` (`mapOpencodeV2Event`, `consumeOpencodeV2EventStream`, `writeStreamDelta`, `finishStreamLine`, `resolveStreamReasoning`), `src/engine/opencode/event-stream.ts` (v1 full-part diff via `extractPartStreamChunk`, the existing in-repo precedent for suffix-only emission), `test/opencode-v2.test.ts` (mapper-only reasoning coverage), the `@opencode/schema` session-event definitions for `session.reasoning.delta` / `session.reasoning.ended`, and GitHub issue #63 evidence from `jpolvora/spec-driven-workflow` PR #585.

### Steps

1. Extend the OpenCode v2 event-stream consumer in `src/engine/opencode-v2/event-stream.ts`:
   - Handle `session.reasoning.ended` (`data.text` string) in addition to `session.reasoning.delta`: accumulate streamed delta text per reasoning part keyed by `assistantMessageID` + `ordinal` (falling back to `sessionID` + `ordinal` when `assistantMessageID` is absent), and on `ended` emit only the suffix beyond the accumulated text when the ended text starts with that accumulated prefix; emit the full ended text when nothing was accumulated for the part; emit nothing extra when accumulated and ended text diverge (the deltas already surfaced that part).
   - Apply the existing gates and filters unchanged to ended events: session and directory matching, the `streamReasoning` gate for `[reasoning]`, and `finishStreamLine` termination on `session.reasoning.ended` and `session.text.ended` so an open streamed line is closed before the next log line; never log the ended event's `native` or `metadata` fields; emit no `[reasoning]` header for empty ended text.
   - Keep `mapOpencodeV2Event` delta behavior byte-compatible for existing callers, or extend it consistently if the ended handling lives there; remove a part's accumulation entry once its ended event is processed.
   Done when: consume-level tests in `test/opencode-v2.test.ts` prove reasoning surfaces from an ended-only part, deltas-plus-ended does not duplicate printed reasoning, the stream-reasoning gate suppresses ended reasoning, other-session ended events are ignored, and an ended event closes the open stream line.
2. Add the consume-level regression tests in `test/opencode-v2.test.ts`, capturing `process.stdout.write` output through a temporary stub restored in `finally` (the stream writers write directly to stdout): ended-only reasoning, delta+ended suffix-only, divergent ended text, empty ended text, `streamReasoning: false` suppression, other-session filtering, line termination before a following `[tool]` log, and delta-only streams unchanged.
   Done when: `npx tsx --test test/opencode-v2.test.ts` passes with the new cases and all pre-existing cases unchanged.
3. Sync documentation in `AGENTS.md`, `README.md`, and `docs/workflows.md` to state that the OpenCode v2 stream surfaces reasoning from `session.reasoning.ended` when deltas are absent (suffix-only, no duplication), keeping the documented gate defaults unchanged; adjust `test/opencode-v2-docs.test.ts` only if it pins the exact sentences being updated.
   Done when: `npm test` and `npm run build` pass and the three documents describe the ended-event fallback in English.

### Exact files and symbols

- `src/engine/opencode-v2/event-stream.ts` — `mapOpencodeV2Event` / `consumeOpencodeV2EventStream` / `writeStreamDelta` / `finishStreamLine`
- `test/opencode-v2.test.ts`
- `test/opencode-v2-docs.test.ts` (only if pinned sentences change)
- `AGENTS.md`
- `README.md`
- `docs/workflows.md`

## Acceptance Criteria

- AC1: When OpenCode v2 emits `session.reasoning.ended` for the run session with non-empty `data.text` and no prior `session.reasoning.delta` was streamed for that part, the event-stream consumer shall emit the full reasoning text under the `[reasoning]` tag subject to the existing stream-reasoning gate.
- AC2: When `session.reasoning.delta` events already streamed a reasoning part and `session.reasoning.ended` carries the same part's full text, the event-stream consumer shall emit only the unprinted suffix, and shall emit no additional reasoning text when the ended text does not start with the accumulated delta text.
- AC3: When reasoning streaming is disabled (`streamReasoning: false` or `AGENTIC_CODE_REVIEWERS_OPENCODE_STREAM_REASONING` set to a false value), the event-stream consumer shall emit no `[reasoning]` output from either delta or ended events.
- AC4: When a `session.reasoning.ended` or `session.text.ended` event is processed for the run session, the event-stream consumer shall terminate any open streamed line so the next log line starts on its own line.
- AC5: When reasoning delta or ended events belong to another session or directory, the event-stream consumer shall not emit them.
- AC6: When OpenCode v2 emits only `session.reasoning.delta` events for a part (no ended event), the event-stream consumer shall stream the reasoning exactly as before this change.
- AC7: When the ended-event reasoning fallback is delivered, the documentation (`AGENTS.md`, `README.md`, `docs/workflows.md`) shall describe it in English while keeping the documented gate defaults unchanged.

## Invariants & Edge Cases

- Producers: the embedded OpenCode v2 server via `client.event.subscribe` in `consumeOpencodeV2EventStream`; v1 and Cursor SDK adapters are not producers here (AC1, AC2).
- Consumers: runner stdout in local runs and CI logs; `README.md`, `AGENTS.md`, and `docs/workflows.md` document the observable stream (AC6, AC7).
- Ordering keys: per-part accumulation is keyed by `assistantMessageID` + `ordinal` (fallback `sessionID` + `ordinal`); an ended event is processed after its part's deltas within one subscribe lifecycle, and the entry is dropped after the ended event (AC2).
- Legacy data: gate defaults are unchanged — reasoning defaults ON via env, assistant text remains `verbose`-gated, and delta-only streams keep current output (AC3, AC6).
- Multi-attempt sequences: accumulation state lives only for one `consumeOpencodeV2EventStream` invocation, so a reconnected or restarted stream re-accumulates from its own deltas; divergent ended text emits nothing extra because the deltas already surfaced the part (AC2).
- Empty or absent text: an ended event with empty `data.text` emits no reasoning header and only closes any open line (AC1, AC4).
- Log hygiene: ended events may carry `native`/`metadata` records; only `data.text` is ever written to the log, matching the existing delta-only exposure (AC1).

## Out of Scope

| Feature | Reason |
|---------|--------|
| Tying `[reasoning]` output to `verbose` | Reasoning already defaults ON independently; re-gating would hide it in current runs and contradict documented defaults |
| Modifying the OpenCode v1 event stream | v1 already diffs full part text via `extractPartStreamChunk`, so ended-equivalent text is not lost there |
| Printing reasoning parts from final `session.context` | Post-hoc printing is not a live stream and would duplicate turn content |
| Re-emitting full text on `session.text.ended` | Assistant deltas demonstrably arrive in the field; full re-emission risks duplicating the final JSON block |
| Provider-side reasoning emission (model/variant producing no reasoning at all) | Nothing to surface when the provider emits neither delta nor ended reasoning events; ACs are conditioned on emitted events |

## Assumptions & Open Questions

| Assumption | Chosen default | Rationale | Confirmed |
|------------|----------------|-----------|-----------|
| Root cause is delta-less reasoning parts | Handle the durable `session.reasoning.ended` event with suffix-only emission | Schema proves `delta` is ephemeral and `ended` is durable with full text; the consumer currently ignores `ended` | Yes |
| Existing gate semantics stay | Reasoning env-gated default ON, assistant `verbose`-gated | Documented contract in `README.md` / `docs/workflows.md`; the issue's `verbose=true` case is already gate-satisfied | Yes |
| Divergent ended text emits nothing extra | Suffix only on prefix match, otherwise no re-emission | Deltas already surfaced the part; re-emitting divergent full text would duplicate or garble the stream | Yes |

## Definition of Ready (DoR)

| Readiness Item | Requirement | Verification Method |
|----------------|-------------|---------------------|
| Delta mapper exists but ended ignored | Confirmed `session.reasoning.delta` mapping and absence of any `reasoning.ended` handling in `src/engine/opencode-v2/event-stream.ts` | Code inspection |
| Schema durability split verified | Confirmed ephemeral delta vs durable ended with full `data.text` and `assistantMessageID`/`ordinal` keys in `@opencode/schema` session-event types | Inspection of installed `@opencode/schema` definitions |
| Gate defaults verified | Confirmed reasoning defaults ON (`resolveStreamReasoning`) and assistant is `verbose`-gated in both v2 and v1 adapters | Code inspection of `event-stream.ts` files and `src/env.ts` |

## Validation & Observation Notes

### Telemetry & Observable Signals

- `[reasoning]` lines appear in verbose and default runs for parts previously invisible when only the ended event arrived.
- No duplicated reasoning blocks when deltas and ended both arrive for the same part.

### Negative & Failing Test Scenarios

- Ended-only reasoning part: full text emitted once under `[reasoning]` (AC1).
- Deltas `abc` + ended `abcdef`: only `def` emitted after the deltas (AC2).
- Deltas `abc` + ended `xyz` (divergent): nothing extra emitted (AC2).
- `streamReasoning: false` with ended-only reasoning: no `[reasoning]` output (AC3).
- Ended event for another `sessionID`: ignored (AC5).
- Ended with empty text: no `[reasoning]` header emitted (AC1).
- Text ended mid-stream followed by a `[tool]` entry: the tool log starts on a new line (AC4).
- Delta-only reasoning stream: output identical to pre-change behavior (AC6).

### Validation commands

- `node .agents/skills/sdw-spec/scripts/validate_spec.cjs --mode=authoring .sdw/specs/00012-show-agent-reasoning-in-opencode-v2-even.md`
- `node .agents/skills/sdw-rules/scripts/sdw_rules.cjs audit-spec .sdw/specs/00012-show-agent-reasoning-in-opencode-v2-even.md`
- `npx tsx --test test/opencode-v2.test.ts`
- `npm test`
- `npm run build`

## Memory Reconciliation

- Consulted: `sdw-memory query "opencode-v2 verbose reasoning event stream"` returned no traps (spec-memo 0 hints; memory traps/files/constitution skipped) and history hints limited to spec 00001 artifacts, confirming the delta mapping origin.
- Fixed by this spec: n/a because no consulted trap matches this area.
- Not fixed: n/a because no consulted trap matches this area.
