# SDW Security Checks Integration Contract

Technical contract between `sdw-security-checks` scanner and the `sdw-run` orchestrator lifecycle.

## CLI Invocation Signature

```bash
node skills/sdw-security-checks/scripts/sdw_security_checks.cjs scan [options]
```

### Supported Options

- `--staged`: Restrict detection to added content in git index (`git diff --cached`).
- `--base <ref> --head <ref>`: Branch-range mode over `<base>..<head>` (head defaults to `HEAD`).
- `--range <base..head>`: Branch-range mode; scans added lines across every commit in the range (including paths added then deleted inside the range) plus sensitive files touched in the range.
- `--metadata`: Also scan commit messages and author/committer names and emails (always included in branch-range mode). Structured author/committer identity fields are reported at their default severity even on public repositories (every commit carries an author email); commit subject/body and all content/PR findings still public-upgrade.
- `--branch-name <name>`: Scan a branch name as an input line.
- `--pr-title <text>`, `--pr-body <text>`: Scan pull-request title/body inputs before they are sent.
- `--files <a,b,...>`: Scan only these project-relative files (explicit list mode for callers that scope a scan to a known change set).
- Worktree scans skip untracked runtime artifacts under the resolved state dir (`stateDir`, default `.sdw/state`): generated prompt/state files of the current run are excluded from delivery while `includeStateArtifacts` is false and must not block checkpoint commits with pre-normalization absolute paths. Tracked legacy state artifacts remain in scope by default and keep being reported (AC7), as do all branch-range, commit-metadata, push, and PR gates.
- `--exclude-state-dir` (programmatic `excludeStateDir: true`, default `false`): opt-in worktree-scan exclusion of tracked files under the resolved `stateDir` without changing the standalone scanner contract. `sdw-run` whole-worktree gates and `sdw-ship-pr` worktree-fallback/review-fix gates pass this flag so committed historical state prompts cannot block checkpoint or delivery commits; staged, branch-range, commit-metadata, and PR metadata gates stay unchanged.
- `--visibility <public|private>`, `--public-repo`: Repository visibility policy. `public` upgrades MEDIUM machine/PII findings (home paths are already HIGH, emails, phones, CPF/CNPJ, private IPs, MACs, hostnames, usernames, git identities) to HIGH without separate consumer configuration.
- `--json`: Emit machine-readable JSON structure on stdout.
- `--root <path>`: Project root directory (defaults to auto-detected git or `.sdw` root).
- `--fail-on <high|medium>`: Severity threshold triggering exit code 1 (default: `high`).

Programmatic use mirrors the flags: `scan({ root, base, head, range, metadata, branchName, prTitle, prBody, visibility, publicRepo, excludeStateDir })`, plus `scanText(text, source, options)` and the shared `redactText(text)` helper. Findings contain only `file`, `line`, `type`, and `severity`; raw values never appear in reports, logs, state artifacts, or generated PR bodies. The result `root` is reported as the portable `{projectRoot}` token. Unresolvable ranges fail closed with exit code 2.

## Exit Codes

- `0` (Success): No findings exceeding threshold; only advisory warnings or clean. Commit permitted.
- `1` (Blocked): One or more findings match or exceed the failure threshold (e.g., HIGH severity finding). Commit must be aborted before `git add` or `git commit`.
- `2` (Scanner Execution Failure / Fail-Closed): Scanner failed to execute due to filesystem, git, or process error. Commit must be aborted to avoid false clean status.

## Orchestrator State Integration

When `securityChecksEnabled` is `true` in `.sdw/config.json`, the orchestrator records the gate execution within the run state:

```json
{
  "securityGate": {
    "bypassed": false,
    "exitCode": 0,
    "severityCounts": {
      "high": 0,
      "medium": 0,
      "advisory": 0
    },
    "findings": []
  }
}
```

`sdw-ship-pr` resolves repository visibility through the configured SCM provider (`gh repo view --json visibility,isPrivate` for GitHub) and runs the same gate over the branch range, commit metadata, branch name, and PR title/body before push and before PR creation or update; the board `security` row records the mode and visibility. While `securityChecksEnabled` is `false` (the schema default), every gate skips exactly as before.

Run-state artifacts written by `state_manager` store `projectRoot` as `{projectRoot}` and project-relative paths (for example `specPath`, `artifactsDir`), and persisted strings pass through the shared redaction helper, so state files carry no absolute developer-machine paths. Existing committed absolute-path artifacts are detected by project scans and reported, never rewritten automatically.

When bypassed via `--skip-security`:

```json
{
  "securityGate": {
    "bypassed": true,
    "reason": "--skip-security"
  }
}
```
