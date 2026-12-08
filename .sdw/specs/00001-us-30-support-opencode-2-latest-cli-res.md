---
id: "30"
slug: 00001-us-30-support-opencode-2-latest-cli-res
title: "Add OpenCode 2 engine adapter alongside OpenCode 1"
source: github
type: feature
priority: high
status: ready-to-implement
specDate: 2026-12-08
---
# Specification — Add OpenCode 2 engine adapter alongside OpenCode 1

## Description

Add a dedicated `opencode-v2` execution engine that drives the OpenCode 2.x product line while preserving the existing `opencode` engine for OpenCode 1.x. The registry becomes a three-engine matrix: `cursor-sdk`, `opencode` (v1), and `opencode-v2`. The new adapter is cloned from the v1 adapter shape (session, embedded server, event stream, read-only harness) and adapted to the v2 CLI/server/client contract instead of mutating the v1 adapter.

Tracker: [GitHub issue #30](https://github.com/jpolvora/agentic-code-reviewers/issues/30). The frontmatter `id: "30"` and `source: github` make `sdw-ship-pr` append `Closes #30` to the delivery pull request body, so GitHub closes the issue automatically when the PR merges.

### Design Intent

Keep both OpenCode generations first-class and independently selectable. The v1 adapter stays stable for consumers pinned to `opencode-ai` 1.19.x; the new adapter absorbs the v2 contract changes (lowercase log levels, password-protected v2 server, location-scoped sessions, new event taxonomy, inbox/generate semantics). The shared runner prompt, gate, publication contract, and `ExecutionEngine` abstraction remain unchanged.

### Prior Work Sweep

- `src/engine/opencode/` (v1 adapter): `stream.ts`, `server.ts`, `server-config.ts`, `event-stream.ts`, `model.ts`, `fetch.ts`, `harness-instructions.ts`.
- `src/engine/index.ts` registry and `src/engine/types.ts` engine contract.
- `src/config.ts` engine/model resolution and `src/env.ts` OpenCode env readers.
- `run.sh` OpenCode installation block and `.github/workflows/code-review.yml` engine matrix.
- Existing tests: `test/opencode-*.test.ts`, `test/engine-parity.test.ts`, `test/run-sh.test.ts`.
- Issue #30 reproduction notes (v2.4.5 reject of `--log-level=DEBUG`, `session_v2` storage, 30s watchdog abort).

## Acceptance Criteria

- AC1: The engine registry shall expose the engines `cursor-sdk`, `opencode`, and `opencode-v2` together with the input aliases `opencode2` and `opencode-2`.
- AC2: When the user selects the `opencode-v2` engine, the runner shall instantiate the new v2 adapter without changing the behavior of the existing `opencode` v1 adapter.
- AC3: The `opencode-v2` adapter shall spawn the OpenCode 2 `serve` command and parse the listening URL from the server output.
- AC4: The `opencode-v2` adapter shall parse the v2 server password from the server output.
- AC5: The `opencode-v2` adapter shall authenticate every HTTP request with HTTP Basic credentials composed of the user `opencode` and the parsed server password.
- AC6: Where the `AGENTIC_CODE_REVIEWERS_OPENCODE_LOG_LEVEL` value differs in case, the `opencode-v2` adapter shall normalize it to one of `all`, `trace`, `debug`, `info`, `warn`, `warning`, `error`, `fatal`, or `none`.
- AC7: If the configured log level is not a legal OpenCode 2 value, then the `opencode-v2` adapter shall fall back to the default level and emit a warning.
- AC8: The `opencode-v2` adapter shall create a session scoped to the repository directory with the selected provider, model, and optional variant.
- AC9: The `opencode-v2` adapter shall send the review prompt through the v2 session prompt API and resolve the final assistant text and token metrics from the v2 session context.
- AC10: When v2 events arrive, the `opencode-v2` adapter shall emit the `[status]`, `[tool]`, `[reasoning]`, and `[assistant]` log tags used by the v1 adapter.
- AC11: When a v2 permission request arrives, the `opencode-v2` adapter shall reject it automatically.
- AC12: The watchdog shall read the inactivity window from `AGENTIC_CODE_REVIEWERS_OPENCODE_STREAM_INACTIVITY_MS` and the probe timeout from `AGENTIC_CODE_REVIEWERS_OPENCODE_STREAM_PROBE_MS`.
- AC13: The watchdog default inactivity window shall be 600000 milliseconds and the default probe timeout shall be 300000 milliseconds.
- AC14: While the health probe succeeds without stream events, the watchdog shall keep waiting and log that the server is busy.
- AC15: If the health probe fails after the inactivity window, then the watchdog shall abort with an error that identifies the server as gone.
- AC16: The `run.sh` script shall select an OpenCode CLI that matches the requested engine and log the resolved binary path and version.
- AC17: The documentation shall describe the three-engine matrix, the v1 and v2 installation and pinning options, and the watchdog environment variables.
- AC18: The CI workflow shall execute the automated tests against OpenCode 1.19.x and OpenCode 2.4.x.
- AC19: The automated test suite shall cover v2 log-level normalization, model parsing, server output parsing, event mapping, watchdog overrides, and engine registry exposure.

## Notes

- Engine contract: `ReviewerEngineName` gains `'opencode-v2'`; `createEngine`/`getEngine` resolve it through the registry. The `ExecutionEngine` interface is unchanged.
- New dependency: `@opencode/client@^2.4.6` for the v2 HTTP client; keep `@opencode-ai/sdk@^1.17.x` for the v1 adapter. No other runtime dependency changes.
- v2 server bootstrap: `opencode serve --hostname=<host> --port=<port> --log-level=<level>` prints `server listening on <url>` and `server password <token>`. v1 prints `opencode server listening on <url>` and no password. Both formats must be parsed by the new adapter, and the v1 parser stays untouched.
- v2 client: `OpenCode.make({ baseUrl, headers })`; `headers.Authorization = 'Basic ' + base64('opencode:' + password)`. Session APIs take `location: { directory }`; `session.prompt({ sessionID, text })` enqueues; the terminal assistant message is read from `session.context({ sessionID })`. Events use `client.event.subscribe()` with `sessionID` scoping and `location.directory`.
- v2 `SessionCreateInput.model` is `{ providerID, id, variant? }`; the composite `provider/model#variant` input maps onto it.
- v2 event mapping: `session.status`/`session.idle` → `[status]`; `session.tool.called`/`session.tool.success`/`session.tool.failed` → `[tool]`; `session.reasoning.delta` → `[reasoning]`; `session.text.delta` → `[assistant]`; `permission.asked` → auto-reply `reject` via `client.permission.reply`.
- Server config for v2: inject `OPENCODE_CONFIG_CONTENT` with the read-only permission ruleset and harness instructions; validate that the v2 server accepts the current object shape.
- Watchdog env readers live in `src/env.ts`; both adapters consume them. The v1 adapter currently hardcodes `30_000`/`5_000` and must be updated to the shared resolvers.
- Default v2 model when `AGENTIC_CODE_REVIEWERS_MODEL` is omitted: `anthropic/claude-sonnet-4-6`, matching the v1 default.
- Files expected to change: `src/engine/types.ts`, `src/engine/index.ts`, `src/config.ts`, `src/env.ts`, `src/engine/opencode/event-stream.ts`, `src/engine/opencode/server.ts`, `src/engine/opencode/server-config.ts`, new `src/engine/opencode-v2/*`, `run.sh`, `.github/workflows/code-review.yml`, `.env.example`, `README.md`, `AGENTS.md`, `docs/`, and new/updated `test/*.test.ts`.
- Keep the review prompt, `--stack Custom`, `--custom-prompt`, `--score-min`, and safe-output JSON contract unchanged.

## Out of Scope

| Feature | Reason |
|---------|--------|
| Migrating or deleting the v1 `opencode` adapter | The requirement is a parallel v2 adapter; v1 must keep working. |
| Replacing `@opencode-ai/sdk` with `@opencode/sdk` in the v1 path | v1 SDK stays for the legacy engine fallback. |
| In-process `@opencode/sdk` host | The existing architecture spawns an embedded server; the v2 adapter mirrors it with `@opencode/client`. |
| Changing review prompts, scoring, or publication policy | Unrelated to engine selection. |
| Auto-migrating `opencode-go` credentials into v2 storage | Live credential provisioning is operator/CI responsibility; the adapter documents and honors the configured auth. |

## Assumptions & Open Questions

| Assumption | Chosen default | Rationale | Confirmed |
|------------|----------------|-----------|-----------|
| v2 transport | Spawn `opencode serve` + `@opencode/client` HTTP | Mirrors the v1 embedded-server architecture and preserves read-only config injection. | y |
| v2 auth | HTTP Basic `opencode:<server password>` parsed from stdout | Verified against `opencode` 2.4.5 local server. | y |
| v2 final text source | `session.context` after the prompt settles | `session.prompt` returns an inbox record, not the assistant message. | y |
| Watchdog env names | `AGENTIC_CODE_REVIEWERS_OPENCODE_STREAM_INACTIVITY_MS` / `_PROBE_MS` | Matches the issue proposal and the `AGENTIC_CODE_REVIEWERS_` prefix. | y |
| v2 default model | `anthropic/claude-sonnet-4-6` | Keeps the existing v1 default rather than introducing a new provider requirement. | y |
| v2 binary | `AGENTIC_CODE_REVIEWERS_OPENCODE_V2_BIN`, then `opencode2`, then `opencode` | Allows v1 and v2 binaries to coexist in CI and local setups. | y |

## Definition of Ready (DoR)

| Readiness Item | Requirement | Verification Method |
|----------------|-------------|---------------------|
| Specification schema | YAML frontmatter and EARS acceptance criteria valid | `sdw_spec.cjs validate <spec> --mode=authoring` |
| Engine contract | `ExecutionEngine` and registry extension points understood | Code inspection of `src/engine/` |
| v2 CLI contract | `opencode serve` flags and output format verified | Local `opencode --version` and `opencode serve --help` |
| v2 client surface | Session/event/permission APIs available in `@opencode/client` 2.4.6 | Inspect extracted package type declarations |

## Validation & Observation Notes

### Telemetry & Observable Signals

- Engine selection log names the resolved engine and adapter.
- v2 server log line reports the binary path, version, listen URL, and log level.
- Event stream logs carry `[status]`, `[tool]`, `[reasoning]`, and `[assistant]` tags.
- Watchdog logs distinguish `server busy` from `server gone`.
- `npm test` typechecks and runs the full unit suite; `npm run build` emits `dist/`.

### Negative & Failing Test Scenarios

- `resolveOpencodeV2LogLevel('BOGUS')` returns the default level and records a warning path.
- Malformed server output without a listening URL rejects bootstrap instead of hanging.
- Malformed server output without a password rejects bootstrap in v2 mode.
- Health probe failure after the inactivity window raises a `server gone` error, not a silent stream end.
- Unknown engine name still throws the registry error listing the three valid engines.
