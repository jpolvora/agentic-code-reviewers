---
name: sdw-cleanup
description: Working-tree hygiene scan with confirmed, reversible cleanup of disposable artifacts, named stashes, merged branches, and worktree subtrees.
invocation_names:
  - sdw-cleanup
  - sdw-cleanup scan
  - sdw-cleanup clean
  - sdw-cleanup stash
  - sdw-cleanup restore
  - sdw-cleanup branches
  - sdw-cleanup worktrees
---
# sdw-cleanup

> When this skill is loaded, output "sdw-cleanup loaded."
> Version: read `version` from `package.json` and render it as `v<version>`; never hardcode the version in this skill.

Centralized working-tree hygiene authority: one read-only scan classifies every dirty path, worktree, and sandbox subtree; every destructive action writes a plan first and mutates only after confirmation bound to that plan. No work is lost silently.

> **Rules:** apply [`sdw-rules`](../sdw-rules/SKILL.md) before running. Full contract: [`references/cleanup_protocol.md`](references/cleanup_protocol.md).

## Subcommands

- `scan [--root <path>] [--json]`: Read-only classification; writes no file.
- `clean [--root <path>] [--plan <id>] [--yes] [--path <rel>] [--json]`: Bare runs print the disposable plan and delete nothing. `--plan <id>` writes the plan artifact under `stateDir/cleanup-plans/`. `--plan <id> --yes` re-scans and deletes only entries still classified `disposable` inside the project root.
- `stash --path <rel> [--include-untracked]`: One `sdw-cleanup` named stash containing only the listed tracked paths. Untracked-only lists refuse unless `--include-untracked` is passed (a warning prints).
- `restore --stash <ref> [--drop]`: Applies the named stash; the entry stays unless `--drop` follows a successful apply. A conflicting restore names the ref, leaves the stash and tree intact, and never drops.
- `branches [--apply --branch <name>] [--json]`: Lists local branches fully merged into the resolved work or integration branch. `--apply` deletes only explicitly named, merged, unprotected branches.
- `worktrees [--apply --plan <id> --yes [--path <rel>]] [--json]`: Inventories worktree subtrees by state. Removal happens only through plan-bound apply; dirty and actively leased worktrees refuse.

## Steps

1. **Scan First (Read-Only)**
   Run `node skills/sdw-cleanup/scripts/sdw_cleanup.cjs scan --root . --json`. Every entry lands in exactly one category (`needs-commit`, `disposable`, `keep`, `warn`) with path, reason, evidence, and proposed action.
   - Done when: `git status --porcelain` and `git stash list` are unchanged after the scan.

2. **Write the Plan Before Mutating**
   Run `clean --plan <id>` to persist the disposable plan artifact (plan id, entry hash, scope, confirmation state) under the resolved `stateDir/cleanup-plans/`.
   - Done when: the plan artifact exists and nothing was deleted.

3. **Confirm and Revalidate**
   Run `clean --plan <id> --yes`. Apply re-scans, refuses stale plans (hash differs, planned path reclassified, or new entries appeared), reports vanished paths as skipped on replay, and refuses tracked, protected, or outside-root paths byte-identically.
   - Done when: only revalidated disposable paths inside the project root are gone.

4. **Stash and Restore Named Work**
   Stash only listed tracked paths by name; restore applies the named stash and drops it only with `--drop` after a successful apply.
   - Done when: a stash/restore round-trip reproduces the edits and a conflict leaves the stash intact.

5. **Prune Merged Branches and Disposable Worktrees**
   List merged branches and worktree states, then apply only named, merged, unprotected branches and plan-bound disposable worktrees.
   - Done when: protected branches (current, work, integration, `develop`, `main`, `master`, `release/*`, `hotfix/*`), unmerged branches, and dirty or leased worktrees survive.

## Guardrails

- The single removal implementation is `applyPlan` in `scripts/cleanup_core.cjs`; consuming scripts never delete paths directly.
- Plan artifacts are evidence records: a plan never lists its own artifact or a sibling plan as disposable.
- All paths resolve through the existing config tokens (`stateDir`, `specsDir`, `sandboxDir`, derived worktrees root); candidates resolving outside the project root refuse.
- Classification evidence comes only from git status and worktree porcelain output, the specification registry, run state files, the stash list, and branch merge state; filesystem timestamps never produce a `disposable` verdict.
- Negative scenarios fail closed: stale plans, stash conflicts, escaping symlinks, and protected targets stop the apply with an error and the tree byte-identical.

## References

- Cleanup protocol, categories, evidence rules, and plan/report schemas: [`references/cleanup_protocol.md`](references/cleanup_protocol.md)
