---
name: sdw-watch-verify
description: Watch an active sdw-batch/sdw-run session read-only in parallel, run isolated /tmp sdw-verify adversarial probes on each merged PR, and file follow-up GitHub issues (manual approval by default, or --auto).
invocation_names:
  - sdw-watch-verify
  - /sdw-watch-verify
---
# sdw-watch-verify

> When this skill is loaded, output "sdw-watch-verify loaded."
> Version: read `version` from `package.json` and render it as `v<version>`; never hardcode the version in this skill.

Read-only parallel watcher and verifier for an active `sdw-batch` / `sdw-run` session in a second agent session, without touching the active checkout or `.git/worktrees`. It is the companion feeding `sdw-batch --loop`: confirmed defects filed as issues are picked up by a parallel `sdw-batch --loop` session at its next iteration boundary.

> **Rules:** apply [`sdw-rules`](../sdw-rules/SKILL.md), [`sdw-monitor`](../sdw-monitor/SKILL.md), and [`sdw-verify`](../sdw-verify/SKILL.md). Never edit, stage, commit, checkout, stash, or mutate the repository working tree or `.git/worktrees` while watching.

## Invocation & Modes

- `/sdw-watch-verify [batchId]` — **Manual mode (default):** watch read-only, run isolated `/tmp` adversarial probes on each merged PR, present a numbered findings report, and **wait for explicit per-finding user approval** before opening any GitHub issue.
- `/sdw-watch-verify [batchId] --auto` — **Auto mode:** pre-authorizes isolated `/tmp` adversarial probes AND automatic GitHub issue creation for confirmed defects via `sdw-spec issue create --provider github` (using scratch files outside the repo, zero local repo writes).

## Steps

1. **Snapshot the active batch (read-only).**
   Run `node skills/sdw-monitor/scripts/sdw_monitor.cjs --once` (and optionally `node skills/sdw-batch/scripts/sdw_batch.cjs status <batchId>`) to identify the active batch, current spec, and open PRs.
   - Done when: active `batchId` and current item index are known.

2. **Watch for the next delivery event.**
   Start `node skills/sdw-monitor/scripts/sdw_monitor.cjs --until run_finished --ndjson --interval 15 --timeout-ms 1800000` in the background (or `--until batch_advanced` after each item, and `--until batch_finished` on the final item; `--until run_finished` for a single-spec run). Immediately restart the watcher after each advance so no transition is missed.
   - Done when: `run_finished`, `batch_advanced`, or `batch_finished` fires for a completed/merged item.

3. **Inspect the merged PR and spec (read-only).**
   Fetch the merged PR metadata and diff from GitHub (`gh pr view <n> --json number,state,mergedAt,mergeCommit,files`, `gh pr diff <n>`) and read the delivered specification under `.sdw/specs/` (or via `git show <mergeSha>:<specPath>`).
   - Done when: `mergeSha`, changed files, and all EARS ACs, invariants, and negative scenarios are mapped.

4. **Run isolated `/tmp` adversarial `sdw-verify` probes.**
   Extract the exact merged commit outside the repository worktree and clean up unconditionally on exit:
   ```bash
   VERIFY_DIR=$(mktemp -d /tmp/sdw-verify-<spec>-XXXXXX)
   trap 'rm -rf "$VERIFY_DIR"' EXIT
   git archive <mergeSha> | tar -x -C "$VERIFY_DIR"
   cd "$VERIFY_DIR"
   ```
   Execute targeted adversarial probes in `$VERIFY_DIR`: spec validation commands, cross-harness determinism (`ANTIGRAVITY_AGENT=1`, `OPENCODE=1`, `env -i`), boundary/negative inputs, and non-regression invariants.
   - Done when: all probes finish and `$VERIFY_DIR` is removed; repository working tree remains untouched.

5. **Report findings and route follow-up issues.**
   Emit a structured report per merged PR: Verdict, Probe Results, Confirmed Findings (numbered with file, symbol, severity, evidence, suggested fix), and Unverified Items.
   - **Manual mode (default):** Present the numbered findings list and ask the user which findings to convert into GitHub issues (or skip). Create nothing until the user explicitly approves.
   - **`--auto` mode:** Automatically file one GitHub issue per confirmed defect using `node skills/sdw-spec/scripts/sdw_spec.cjs issue create --body-file <scratch-file-outside-repo> --provider github --json` and report each created issue URL. Validate the scratch issue body (title, prose, evidence sections) before `issue create` and fail closed without filing when validation fails. Never file issues for advisory-only observations or unverified items.
   - Attach an optional `priority` to each filed issue when one is set: use one of `low`, `mid`, `high`, or `urgent` and emit `**Priority:** <level>` in the issue body (via `sdw-spec issue create` structured priority or the body marker), so a later import persists `priority: <level>`. Omitting `priority` is valid; never invent a marker when none is set.
   - Done when: report is delivered and approved/auto issues are filed (or zero defects confirmed).

6. **Loop until `batch_finished`.**
   Repeat Steps 2–5 for each delivered item until the batch completes or halts, then present a consolidated batch verification summary. Filed issues feed the parallel `sdw-batch --loop` companion at its next boundary.
   - Done when: the consolidated summary is delivered and no watcher transition is still pending.

## Forbidden Actions

- Never modify, stage, commit, checkout, reset, or stash files in the repository while another session is running.
- Never run `git worktree add` inside the watched repo for verification (always use `git archive <mergeSha>` into `/tmp`).
- Never create local `.sdw/specs/` files or edit `index.specs.md` during watch-verify; follow-up work goes only to remote GitHub issues via `sdw-spec issue create`.
- Never file an issue whose body failed validation, and never convert an unverified or advisory-only observation into an issue.

## References

- Read-only watcher workflow, event waiting, isolated `/tmp` verification with cleanup, and validated issue filing: [`references/watch_verify_protocol.md`](references/watch_verify_protocol.md)
- Read-only session monitor and its `--until` lifecycle events: [`sdw-monitor`](../sdw-monitor/SKILL.md)
- Manual adversarial verification method wrapped by the probes: [`sdw-verify`](../sdw-verify/SKILL.md)
