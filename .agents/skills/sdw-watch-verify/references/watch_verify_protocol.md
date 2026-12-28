# sdw-watch-verify Protocol

`sdw-watch-verify` is a read-only watcher that runs in a second agent session while another session executes `sdw-batch` / `sdw-run`. It never touches the active checkout or `.git/worktrees`. It is the companion feeding `sdw-batch --loop`: issues filed for confirmed defects are imported and queued by a parallel `sdw-batch --loop` session at its next iteration boundary, so a defect found after a merged PR does not wait for a manual re-import.

## Modes

- **Manual mode (default):** `/sdw-watch-verify [batchId]` — watch read-only, probe each merged PR in isolation, present a numbered findings report, and wait for explicit per-finding user approval before opening any GitHub issue.
- **Auto mode:** `/sdw-watch-verify [batchId] --auto` — pre-authorizes isolated `/tmp` adversarial probes and automatic GitHub issue creation for confirmed defects via `sdw-spec issue create --provider github`, using scratch files outside the repo and zero local repo writes.

## Event Waiting

Identify the active batch read-only, then block on delivery events with `sdw-monitor`:

```bash
node skills/sdw-monitor/scripts/sdw_monitor.cjs --once
node skills/sdw-batch/scripts/sdw_batch.cjs status <batchId>
node skills/sdw-monitor/scripts/sdw_monitor.cjs --until run_finished --ndjson --interval 15 --timeout-ms 1800000
node skills/sdw-monitor/scripts/sdw_monitor.cjs --until batch_advanced --ndjson --interval 15 --timeout-ms 1800000
node skills/sdw-monitor/scripts/sdw_monitor.cjs --until batch_finished --ndjson --interval 15 --timeout-ms 1800000
```

Restart the watcher immediately after each advance so no transition is missed. Repeat until `batch_finished` (or `run_finished` for a single-spec run), then present a consolidated batch verification summary.

## Isolated `/tmp` Verification With Cleanup

For each merged PR, fetch its metadata and diff read-only (`gh pr view <n> --json number,state,mergedAt,mergeCommit,files`, `gh pr diff <n>`), map every EARS acceptance criterion, invariant, and negative scenario from the delivered specification, and extract the exact merged commit outside the repository worktree:

```bash
VERIFY_DIR=$(mktemp -d /tmp/sdw-verify-<spec>-XXXXXX)
trap 'rm -rf "$VERIFY_DIR"' EXIT
git archive <mergeSha> | tar -x -C "$VERIFY_DIR"
cd "$VERIFY_DIR"
```

Run targeted adversarial probes in `$VERIFY_DIR`: the specification's validation commands, cross-harness determinism checks (`ANTIGRAVITY_AGENT=1`, `OPENCODE=1`, `env -i`), boundary and negative inputs, and non-regression invariants. The `trap` cleanup removes `$VERIFY_DIR` unconditionally on exit, including probe failure and interruption; the watched repository working tree remains untouched. Never use `git worktree add` inside the watched repo for verification; always use `git archive <mergeSha>` into `/tmp`.

## Report

Emit one structured report per merged PR:

- **Verdict** for the delivered specification.
- **Probe Results**: each probe, its command, and its observed outcome.
- **Confirmed Findings**: numbered, with file, symbol, severity, evidence, and a suggested fix.
- **Unverified Items**: anything the probes could not settle, kept separate from confirmed findings.

## Validated Issue Filing

Convert only confirmed defects into follow-up GitHub issues, never advisory-only observations or unverified items.

- **Manual mode:** present the numbered findings list and create nothing until the user explicitly approves a finding.
- **Auto mode:** file one issue per confirmed defect with `node skills/sdw-spec/scripts/sdw_spec.cjs issue create --body-file <scratch-file-outside-repo> --provider github --json`, keeping the scratch body file outside the repo, and report each created issue URL.

Before filing, validate the scratch issue body (title, human prose, evidence sections) and fail closed without filing when validation fails. Attach an optional `priority` only when one is set: use one of `low`, `mid`, `high`, or `urgent` and emit `**Priority:** <level>` in the issue body (via `sdw-spec issue create` structured priority or the body marker), so a later import persists `priority: <level>`. Omitting `priority` is valid; never invent a marker when none is set.

Filed issues are the feed for the companion `sdw-batch --loop` session: at its next iteration boundary it discovers the open issues, imports them as specifications, and queues them without a manual re-import step.

## Prohibitions

- Never modify, stage, commit, checkout, reset, or stash files in the repository, and never mutate `.git/worktrees`, while another session is running.
- Never create local `.sdw/specs/` files or edit `index.specs.md` during watch-verify; follow-up work goes only to remote GitHub issues via `sdw-spec issue create`.
- Never file an issue whose body failed validation, and never invent a `**Priority:**` marker when no priority is set.
