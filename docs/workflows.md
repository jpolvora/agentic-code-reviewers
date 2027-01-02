# Execution Paths — Agentic Code Reviewers

> Every way the runner can be invoked: local dry-runs, CI pipelines on Azure DevOps and GitHub (self and consumer repos), the auto-fix loop, the IDE skills, and the three-engine choice (`cursor-sdk`, `opencode` v1, `opencode-v2`).
>
> Read [`index.md`](index.md) first for a topic overview. See [`flow-analysis.md`](flow-analysis.md) for the in-process flow.

---

## Path selector

```mermaid
flowchart TD
    Q[Where are you running?] --> A[Local CLI dry-run]
    Q --> B[Azure Pipelines]
    Q --> C[GitHub Actions — this repo]
    Q --> D[GitHub Actions — consumer repo]
    Q --> E[IDE / Cursor]
    A --> A1[npm run review -- --dry-run<br/>or run.sh --local]
    B --> B1[azure-pipelines template<br/>+ run.sh curl]
    C --> C1[code-review.yml matrix<br/>run.sh --local]
    C --> C2[auto-fix.yml workflow_run<br/>--auto-fix]
    D --> D1[reusable review-remote.yml]
    D --> D2[curl run.sh @release]
    D --> D3[two-workflow loop<br/>code-review + auto-fix]
    E --> E1[/sdw-run<br/>delivery pipeline]
    E --> E2[/sdw-code-review<br/>review + fixes]
    E --> E3[/sdw-ship-pr<br/>PR convergence]
```

---

## 1. Local CLI (dry-run)

**Where:** developer machine, currently checked-out branch.

```bash
# cursor-sdk
npm run review -- --dry-run --engine cursor-sdk --model composer-2.5

# opencode (embedded server)
npm run review -- --dry-run --engine opencode --model opencode-go/deepseek-v4-flash

# custom target + uncommitted changes
npm run review -- --dry-run --target-branch refs/heads/develop --include-uncommitted

# run.sh shortcut (local mode)
bash run.sh --local --dry-run --gh --pr-id 42 --source-branch feat/x --target-branch main
```

**Behavior:** uses the current branch as source; diff is `target...HEAD` (plus uncommitted if `--include-uncommitted`). No HTTP calls unless you pass `--pr-id` + provider context. Exit `0` unless fatal.

**Requirements:** `CURSOR_API_KEY` (`cursor-sdk`) or `OPENCODE_API_KEY`/`auth.json` (`opencode`/`opencode-v2`). Optional `AGENTIC_CODE_REVIEWERS_AZURE_DEVOPS_PAT` for ADO context tests.

**Seed E2E:** `npm run test:seed` — installs defect fixtures, runs dry-run, validates detection against [`SEED-ISSUES.md`](../SEED-ISSUES.md), uninstalls. See [`index.md`](index.md) § 11.

### Base-ref review policy (`REVIEW.md`)

A consumer repo can calibrate reviews with a root `REVIEW.md` (max 20,000 characters, truncated with a visible note). By default (`--review-policy-ref base`, env `AGENTIC_CODE_REVIEWERS_REVIEW_POLICY_REF`) the policy — and any repo-local `--custom-prompt` file — is read from `gitContext.targetRef` via `git show`, **never** from the PR-head working tree; `head` is an explicit opt-in with a prominent warning, and `none` skips loading. If the base ref cannot be resolved, the run proceeds without policy (no PR-head fallback) and warns. The run log reports the policy source ref and short SHA-256 hash (`Review policy: REVIEW.md from <ref> (sha256:<12 hex>)`, likewise for a loaded custom prompt), and edits to `REVIEW.md`, the configured repo-local `--custom-prompt`, `AGENTS.md`, or `.cursor/rules/**` in the pre-filter diff trigger a warning while the review still runs under the base policy.

Fixed prompt precedence: (1) runner system contract (read-only mode, JSON contract, safe-outputs gates) > (2) operator CLI/env flags > (3) base-ref `REVIEW.md`/`--custom-prompt` > (4) built-in stack prompt > (5) PR-head project harness as advisory only. Repository policy cannot override read-only mode, the JSON contract, safe-outputs gates, or operator CLI/env flags, and it never changes deterministic `excludePatterns`/`protectedPatterns` — calibration prose only.

Stack decoupling: `--stack none` selects a generic stack (`**/*` includes, no built-in stack prompt), and `--stack Custom` without `--custom-prompt` is accepted when a base-ref `REVIEW.md` exists — neither triggers the `ABP/Angular` fallback.

Ready-to-copy `REVIEW.md` template:

```markdown
# Review policy

Calibration only: this file cannot override read-only mode, the JSON
contract, safe-outputs gates, or operator CLI/env flags.

- Focus on: <business invariants, auth patterns, data-loss risks>
- Known false positives to suppress with evidence: <patterns + why safe>
- Severity calibration: <what counts as critical vs warning here>
```

---

## 2. Azure Pipelines (Azure DevOps)

**Template:** [`azure-pipelines-cursor-code-review.yml`](../azure-pipelines-cursor-code-review.yml). Copy to the target repo root.

### Consumer via cURL + `run.sh`

```yaml
- script: |
    curl -fsSL https://raw.githubusercontent.com/jpolvora/agentic-code-reviewers/release/run.sh | bash -s -- \
      --engine cursor-sdk --model composer-2.5 \
      --ado --org "MyOrg" --project "MyProject" --repo "MyRepo" \
      --pr-id $(System.PullRequest.PullRequestId)
  env:
    CURSOR_API_KEY: $(CURSOR_API_KEY)
    SYSTEM_ACCESSTOKEN: $(System.AccessToken)
  displayName: 'Agentic Review (Cursor SDK)'
```

(For `opencode`, replace `CURSOR_API_KEY` with `OPENCODE_API_KEY` and `--engine opencode --model opencode-go/deepseek-v4-flash`.)

### Auto-detected pipeline variables

| Variable | Source |
|----------|--------|
| `SYSTEM_PULLREQUEST_SOURCEBRANCH` / `..._TARGETBRANCH` | PR trigger |
| `SYSTEM_PULLREQUEST_PULLREQUESTID` | PR trigger |
| `SYSTEM_COLLECTIONURI` / `SYSTEM_TEAMPROJECT` / `BUILD_REPOSITORY_NAME` | Build context |
| `SYSTEM_ACCESSTOKEN` | OAuth (must enable **Allow scripts to access the OAuth token**) |

### Prerequisites

1. Variable group `vg-agentic-code-reviewers` with `CURSOR_API_KEY` (and/or `OPENCODE_API_KEY`).
2. Build Service has **Contribute to pull requests**.
3. OAuth token enabled on the job.
4. Branch policy: Build Validation pointing at the pipeline.
5. Agent pool `ubuntu-latest` + Node 22.13+; `fetchDepth: 0` + `persistCredentials: true`.

### Pipeline visibility

With `TF_BUILD=true` the runner emits `##vso[task.logissue]` per finding and `##vso[task.uploadsummary]` with a markdown summary attached to the build. Exit `0` regardless of findings.

---

## 3. GitHub Actions — this repository (`code-review.yml`)

[`code-review.yml`](../.github/workflows/code-review.yml) triggers on `pull_request` to `main` and on `workflow_dispatch`. It runs one **matrix** job per engine via `bash run.sh --local --gh …`.

| Check on PR | Engine | Model | Comment tag |
|-------------|--------|-------|-------------|
| Review (cursor-sdk) | `@cursor/sdk` | `composer-2.5` | `agentic-code-reviewers v{version} (cursor-sdk)` |
| Review (opencode) | `@opencode-ai/sdk` | `opencode-go/deepseek-v4-flash` | `agentic-code-reviewers v{version} (opencode)` |

**Execution mode:** `parallel` by default; `sequential` via `workflow_dispatch` input or repo variable `AGENTIC_CODE_REVIEWERS_EXECUTION_MODE` (`max-parallel: 1`). Each job has its own `concurrency` group (`review-<engine>-#N`) so re-runs of one engine don't cancel the other. All jobs use `continue-on-error: true` — agent failures don't block the merge.

This repo sets `AGENTIC_CODE_REVIEWERS_SCORE_MIN: '1'` and `AGENTIC_CODE_REVIEWERS_REVIEW_SELF: 'true'` so the runner reviews itself with the lowest threshold. Consumer repos keep the default **6**. An unknown review level (`--review-level` / `AGENTIC_CODE_REVIEWERS_REVIEW_LEVEL`) fails fast naming the valid levels (`quick`, `standard`, `deep`) before workspace preparation. When `AGENTIC_CODE_REVIEWERS_MAX_TOKENS_PER_RUN` (`--max-tokens-per-run`) is positive, parallel chunks execute sequentially and stop launching further chunks once cumulative tokens exceed the budget (marking the run `partial`); single-session runs cannot abort mid-engine and rely on a preflight warning plus post-run reporting.

**Review-level presets** (`scoreMin` / `timeoutMs` — also `--timeout-ms`, `maxRounds` — also `--max-rounds`, `diffMaxBytes`): `quick` = `7 / 300000 / 5 / 50000`; `standard` = `6 / 600000 / 10 / 100000` (current defaults, and the level reported in summaries when none is configured); `deep` = `6 / 1200000 / 10 / 200000`. An explicitly configured knob (CLI or env) wins over the preset for that knob only; `--max-tokens-per-run` is preset-independent.

### Merge ruleset (`main`)

[`.github/rulesets/agentic-main.json`](../.github/rulesets/agentic-main.json):

- Changes to `main` only via PR (no direct push, no force-push, no deletion)
- All review threads resolved before merge (`required_review_thread_resolution`)

The runner's `continue-on-error: true` check **does not** block merge by itself — only open bot threads on the PR block it. Apply after editing with `bash scripts/apply-rulesets.sh`.

### Release (`release.yml`)

On merge to `main`: `npm test` → build all engines (`cursor-sdk`, `opencode`, `opencode-v2`) → validate `dist/engine/` → publish runtime artifacts to the `release` branch (consumed by `run.sh`).

The workflow **does not bump the version** — it deploys whatever `package.json` declares. Bump it explicitly in a reviewed PR to `main`:

```bash
npm version <x.y.z> --no-git-tag-version
git add package.json package-lock.json
git commit -m "chore: bump version to <x.y.z>"
```

| Branch | Role |
|--------|------|
| `main` | Protected source (PR + resolved threads); merges trigger the release |
| `develop` | Integration mirror, fast-forwarded to `main`; never publishes |
| `release` | Generated artifacts, force-pushed by CI; pinned by consumers (`run.sh`, `review-remote.yml@release`); never edited |

`run.sh` reads the version from the cloned `release` branch and logs `agentic-code-reviewers v{version} ({engine})`. A `[skip ci]` head commit suppresses the deploy; a merge without a bump redeploys the same version. `npm run build:release` is the manual local alternative.

Required secrets: `CURSOR_API_KEY`, `OPENCODE_API_KEY`. Optional `AGENTIC_CODE_REVIEWERS_GITHUB_TOKEN` (PAT) for thread resolution.

### Required secrets

| Secret | Job |
|--------|-----|
| `CURSOR_API_KEY` | `cursor-sdk` review, `cursor-sdk` auto-fix |
| `OPENCODE_API_KEY` | `opencode` review, `opencode` auto-fix |
| `AGENTIC_CODE_REVIEWERS_GITHUB_TOKEN` | PAT — required to call `resolveReviewThread`; falls back to `github.token` |

---

## Machine-readable review report (schema v1)

With `--report-path <FILE>` or `AGENTIC_CODE_REVIEWERS_REPORT_PATH` set (CLI wins over env; unset = disabled, no file written), a completed run writes a metadata-only `review-report.json`: parent directories are created, the write is atomic (temp file + rename), and it is also emitted on the zero-diff/no-context early exit. A write failure logs a warning and leaves the run outcome and exit code unchanged — blocking is a consumer workflow decision, never the runner's. The payload carries zero comment/analysis/suggestedFix prose, so it is safe to retain as a CI artifact.

Top-level keys (stable order): `schemaVersion` (always `1`), `generatedAt`, `dryRun`, `provider`, `engine`, `model`, `variant`, `botTag`, `pullRequestId`, `reviewLevel`, `policyHash`, `policyRef`, `funnel`, `newFindings`, `openBotThreads`, `counts`, `round`, `metrics`, `verdict`.

- `newFindings[]`: `{ file, line, severity, score, origin, kind, action }` for findings posted in this run, sorted by `file` then `line`. `origin` is `introduced` (default) or `pre-existing`; `kind` is `important`, or `minor` when explicit or when `severity` is `suggestion` (`critical`/`warning` default to `important`).
- `openBotThreads[]`: `{ threadId, file, line, severity, origin, kind, status }` for every runner thread still open after posting/resolution, sorted by `file`, `line`, `threadId`. Origin/kind/severity are parsed from the hidden `<!-- acr-meta: origin=… kind=… severity=… -->` marker on the thread; legacy markerless threads default to `introduced`/`important`/`warning`.
- `counts`: `{ newTotal, newByOrigin, newByKind, newBySeverity, openBotTotal, openByOrigin, openByKind, openIntroducedImportant, resolvedCount, suppressedMinorCount }`. `openIntroducedImportant` counts open threads with `origin: introduced` and `kind: important`.
- `verdict`: `clean` when `counts.openBotTotal === 0` and `counts.newTotal === 0`, else `issues`.

**Pattern 1 — observe first (upload the artifact only):**

```yaml
- name: Run code reviewer
  env:
    AGENTIC_CODE_REVIEWERS_REPORT_PATH: ${{ runner.temp }}/review-report.json
  run: |
    bash run.sh --local --gh --pr-id "${{ github.event.pull_request.number }}" \
      --source-branch "refs/heads/${{ github.head_ref }}" \
      --target-branch "refs/heads/${{ github.event.pull_request.base.ref }}"
- name: Upload review report
  if: always()
  uses: actions/upload-artifact@v4
  with:
    name: review-report-pr-${{ github.event.pull_request.number }}
    path: ${{ runner.temp }}/review-report.json
```

**Pattern 2 — gate on the counts with `jq` (replaces raw GraphQL thread counting):**

```yaml
- name: Gate on introduced important findings
  run: jq -e '.counts.openIntroducedImportant == 0' "${{ runner.temp }}/review-report.json"
```

This blocks only on introduced, important open threads: pre-existing and minor open threads stay visible in `openBotThreads` without failing the gate, and a Round 2 run with zero new findings but one still-open Round 1 issue still reports `openIntroducedImportant: 1`.

---

## 4. GitHub Actions — consumer repos

### Consumer trigger guidance

Filtering belongs at the workflow layer — the runner has no draft/fork/bot flags:

- **Open-only vs every-push:** `types: [opened, reopened]` reviews once per PR (cheapest, but later pushes go unreviewed). Add `synchronize` for every-push coverage so fixes pushed after review are re-reviewed (required for the auto-fix loop in §4.1).
- **Skip drafts:** guard the job with `if: ${{ !github.event.pull_request.draft }}` so work-in-progress PRs don't burn tokens.
- **Skip forks:** guard with `if: ${{ github.event.pull_request.head.repo.full_name == github.repository }}` — fork PRs receive no secrets, so the reviewer cannot authenticate there anyway.
- **Skip bots:** exclude bot actors that would re-trigger the reviewer in a loop (e.g. `if: ${{ github.actor != 'dependabot[bot]' }}`), except the intended auto-fix `synchronize` push from §4.1.

### Option A — reusable workflow (recommended)

[`review-remote.yml`](../.github/workflows/review-remote.yml) is the conventional reusable. Copy only the Option A block from [`examples/consumer-github-workflow.yml`](../examples/consumer-github-workflow.yml) (uncomment it) into `.github/workflows/code-review.yml` — the remainder of that file is the standalone two-workflow loop in §4.1:

```yaml
name: Agentic Code Review
on:
  pull_request:
    branches: [main]
permissions:
  pull-requests: write
  contents: read
jobs:
  review:
    uses: jpolvora/agentic-code-reviewers/.github/workflows/review-remote.yml@release
    with:
      engine: opencode-v2          # cursor-sdk | opencode | opencode-v2 (aliases: cursor=cursor-sdk, opencode2/opencode-2=opencode-v2; opencode=v1; case-insensitive)
      model: ''                     # empty = engine default
      score_min: '6'                # optional; omit = default 6
      report_path: review-report.json   # optional; workspace-relative or absolute
      upload_report_artifact: true      # optional; requires report_path
      skip_on_missing_secrets: true     # optional fork-friendly mode
    secrets:
      OPENCODE_API_KEY: ${{ secrets.OPENCODE_API_KEY }}   # for opencode / opencode-v2
      # CURSOR_API_KEY: ${{ secrets.CURSOR_API_KEY }}     # for cursor-sdk instead
      AGENTIC_CODE_REVIEWERS_GITHUB_TOKEN: ${{ secrets.AGENTIC_CODE_REVIEWERS_GITHUB_TOKEN }}
```

The reusable workflow downloads `run.sh` from the configured `release` branch, clones artifacts and invokes `--gh` against the runner checkout.

Optional inputs beyond `engine`/`model`/`score_min`: `variant`, `stack`, `custom_prompt`, `include_patterns`, `extra_exclude_patterns`, `max_rounds`, `timeout_ms`, `parallel_chunks`, `verbose`, `runner_sha256`, `verify_findings`, `review_policy_ref`, `review_level`, `max_minor`, `max_tokens_per_run`, `report_path`, `upload_report_artifact`, `report_artifact_name`, `skip_on_missing_secrets` (empty = runner default; see `review-remote.yml` for every declaration). `custom_prompt` requires `stack: Custom`; the root `REVIEW.md` is loaded from the base ref automatically, so omit `custom_prompt` for it.

Outputs are consumed as `needs.<job>.outputs.*` in a downstream gate job: `skipped` is `true` only when the engine secret is missing and `skip_on_missing_secrets` is `true`; `verdict`, `open_bot_threads`, `open_introduced_important`, and `report_path` are parsed from the report file and stay empty when no report was produced. A relative `report_path` is resolved against the consumer workspace (`github.workspace`) — never the temporary runner clone that `run.sh` removes on exit. Gate example: fail the downstream job when `needs.review.outputs.open_introduced_important` is not `'0'`.

### Option B — cURL + `run.sh`

```yaml
- uses: actions/checkout@v5
  with: { fetch-depth: 0 }
- uses: actions/setup-node@v6
  with: { node-version: 22 }
- name: Run remote reviewer (Cursor SDK)
  env:
    CURSOR_API_KEY: ${{ secrets.CURSOR_API_KEY }}
    AGENTIC_CODE_REVIEWERS_GITHUB_TOKEN: ${{ secrets.AGENTIC_CODE_REVIEWERS_GITHUB_TOKEN || github.token }}
  run: |
    curl -fsSL https://raw.githubusercontent.com/jpolvora/agentic-code-reviewers/release/run.sh | bash -s -- \
      --engine cursor-sdk --model composer-2.5 \
      --gh --pr-id "${{ github.event.pull_request.number }}" \
      --source-branch "${{ github.head_ref }}" \
      --target-branch "${{ github.event.pull_request.base.ref }}"
```

For OpenCode replace the credential env and `--engine`/`--model` accordingly (see [`../README.md`](../README.md) § GitHub Actions consumer).

> Use the **`release`** branch in the `run.sh` URL — it carries compiled artifacts aligned with the script. The `main` branch contains TypeScript source.

### 4.1 Setting up review + auto-fix (two-workflow loop)

For a complete convergence loop (review → fix → re-review until clean), the consumer repo needs **two workflow files** chained via `workflow_run` + `pull_request synchronize`:

```mermaid
flowchart LR
    PUSH[Developer push<br/>or PR opened] --> RW1[code-review.yml<br/>pull_request]
    RW1 -->|workflow_run completed| AFW[auto-fix.yml]
    AFW -->|--auto-fix<br/>commit + push| PUSH
    AFW -.->|no fix made| STOP[Loop stops<br/>— no pull_request re-fire]
```

**Why two files?** The auto-fix engine (`opencode`) differs from the review engine (`cursor-sdk`), so each runs in a separate workflow with its own credentials and timeout. The `workflow_run` event bridges them.

#### File 1: `.github/workflows/code-review.yml`

```yaml
name: Agentic Code Review

on:
  pull_request:
    types: [opened, synchronize, reopened]

permissions:
  contents: read
  pull-requests: write

jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
        with: { fetch-depth: 0 }
      - uses: actions/setup-node@v6
        with: { node-version: 22 }

      - name: Run code reviewer
        env:
          CURSOR_API_KEY: ${{ secrets.CURSOR_API_KEY }}
          AGENTIC_CODE_REVIEWERS_GITHUB_TOKEN: ${{ secrets.AGENTIC_CODE_REVIEWERS_GITHUB_TOKEN }}
          AGENTIC_CODE_REVIEWERS_ENGINE: cursor-sdk
          AGENTIC_CODE_REVIEWERS_MODEL: composer-2.5
        run: |
          git checkout -B "${{ github.head_ref }}"
          curl -fsSL https://raw.githubusercontent.com/jpolvora/agentic-code-reviewers/release/run.sh | bash -s -- \
            --gh \
            --source-branch "refs/heads/${{ github.head_ref }}" \
            --target-branch "refs/heads/${{ github.event.pull_request.base.ref }}"

      - name: Check for active threads
        env:
          GH_TOKEN: ${{ secrets.AGENTIC_CODE_REVIEWERS_GITHUB_TOKEN }}
        run: |
          ACTIVE_THREADS=$(gh api graphql \
            -f query='query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){reviewThreads(first:100){nodes{isResolved}}}}}' \
            -F owner="${{ github.repository_owner }}" -F repo="${{ github.event.repository.name }}" -F number=${{ github.event.pull_request.number }} \
            --jq '[.data.repository.pullRequest.reviewThreads.nodes[] | select(.isResolved == false)] | length')
          echo "Active threads: $ACTIVE_THREADS"
          if [ "$ACTIVE_THREADS" -gt 0 ]; then
            echo "Unresolved threads found."
            exit 1
          fi
```

The final step exits 1 when threads remain — this makes the workflow conclusion `failure`, which is intentional: auto-fix must fire on *both* `success` and `failure` conclusions to converge.

#### File 2: `.github/workflows/auto-fix.yml`

```yaml
name: Agentic Auto Fix

on:
  workflow_run:
    workflows: ["Agentic Code Review"]
    types:
      - completed
  workflow_dispatch:
    inputs:
      pr_number:
        description: "PR number"
        required: true
        type: string

permissions:
  contents: write
  pull-requests: write

jobs:
  auto-fix:
    concurrency:
      group: auto-fix-${{ github.event.workflow_run.pull_requests[0].number || github.event.inputs.pr_number }}
      cancel-in-progress: false
    runs-on: ubuntu-latest
    if: ${{ github.event.workflow_run.conclusion == 'success' || github.event.workflow_run.conclusion == 'failure' }}
    steps:
      - name: Extract PR info
        id: pr-info
        env:
          GH_TOKEN: ${{ secrets.AGENTIC_CODE_REVIEWERS_GITHUB_TOKEN }}
        run: |
          PR_NUMBER="${{ github.event.workflow_run.pull_requests[0].number }}"
          HEAD_BRANCH="${{ github.event.workflow_run.pull_requests[0].head.ref }}"
          if [ -z "$PR_NUMBER" ] || [ "$PR_NUMBER" = "null" ]; then
            HEAD_SHA="${{ github.event.workflow_run.head_sha }}"
            PR_DATA=$(gh api "repos/${{ github.repository }}/commits/$HEAD_SHA/pulls" --jq '.[0]')
            PR_NUMBER=$(echo "$PR_DATA" | jq -r '.number')
            HEAD_BRANCH=$(echo "$PR_DATA" | jq -r '.head.ref')
          fi
          echo "pr_number=$PR_NUMBER" >> "$GITHUB_OUTPUT"
          echo "source_branch=$HEAD_BRANCH" >> "$GITHUB_OUTPUT"

      - uses: actions/checkout@v5
        with:
          fetch-depth: 0
          ref: ${{ steps.pr-info.outputs.source_branch }}
      - uses: actions/setup-node@v6
        with: { node-version: 22 }

      - name: Check for active threads
        id: check-threads
        env:
          GH_TOKEN: ${{ secrets.AGENTIC_CODE_REVIEWERS_GITHUB_TOKEN }}
        run: |
          ACTIVE_THREADS=$(gh api graphql \
            -f query='query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){reviewThreads(first:100){nodes{isResolved}}}}}' \
            -F owner="${{ github.repository_owner }}" -F repo="${{ github.event.repository.name }}" -F number=${{ steps.pr-info.outputs.pr_number }} \
            --jq '[.data.repository.pullRequest.reviewThreads.nodes[] | select(.isResolved == false)] | length')
          echo "active_threads_count=$ACTIVE_THREADS" >> "$GITHUB_OUTPUT"
          echo "Active threads: $ACTIVE_THREADS"

      - name: Run auto-fix
        if: ${{ steps.check-threads.outputs.active_threads_count != '0' }}
        env:
          AGENTIC_CODE_REVIEWERS_GITHUB_TOKEN: ${{ secrets.AGENTIC_CODE_REVIEWERS_GITHUB_TOKEN }}
          AGENTIC_CODE_REVIEWERS_ENGINE: opencode
          AGENTIC_CODE_REVIEWERS_MODEL: opencode-go/deepseek-v4-flash
          OPENCODE_API_KEY: ${{ secrets.OPENCODE_API_KEY }}
        run: |
          curl -fsSL https://raw.githubusercontent.com/jpolvora/agentic-code-reviewers/release/run.sh | bash -s -- \
            --gh \
            --pr-id "${{ steps.pr-info.outputs.pr_number }}" \
            --source-branch "refs/heads/${{ steps.pr-info.outputs.source_branch }}" \
            --target-branch "refs/heads/${{ github.event.workflow_run.pull_requests[0].base.ref }}" \
            --auto-fix
```

#### How the loop converges

| Step | Event | What happens |
|------|-------|-------------|
| 1 | `pull_request` push | `code-review.yml` runs the reviewer, posts threads, exits 1 |
| 2 | `workflow_run` completed | `auto-fix.yml` fires (accepts both success and failure) |
| 3 | `--auto-fix` | Runner applies fixes, commits (`fix(#N): auto-fix…`), pushes |
| 4 | `pull_request` synchronize | Push re-fires `code-review.yml` — threads from fixed issues are gone, new ones may appear |
| 5 | Loop | Step 2 → 4 repeats until `check-threads` reports 0 (auto-fix skipped, loop ends) or no progress between iterations |

**Loop stops when:** all threads resolved (clean), auto-fix makes no change (no push → no synchronize → no re-fire), or `AGENTIC_CODE_REVIEWERS_MAX_ROUNDS` (default 10) escalates to human handoff.

#### Critical requirements

| Requirement | Why |
|-------------|-----|
| **PAT token** as `AGENTIC_CODE_REVIEWERS_GITHUB_TOKEN` | `github.token` cannot call `resolveReviewThread` and its push won't re-trigger `pull_request` workflows. Use a classic `repo` or fine-grained PAT. |
| **Both conclusion gates** (`success || failure`) | Code review workflow exits 1 when threads exist (conclusion = failure). Auto-fix must fire regardless. |
| **`concurrency.cancel-in-progress: false`** (auto-fix) | If a developer pushes during an auto-fix run, both should complete without cancellation. |
| **Node 22+** with `fetch-depth: 0` | Required by the runner (git diff + runtime). |
| **`curl \| bash` uses `release` branch** | `main` has TypeScript source; `release` carries compiled artifacts (`dist/`). |

#### Tuning

| Parameter | File | Effect |
|-----------|------|--------|
| `AGENTIC_CODE_REVIEWERS_SCORE_MIN` | env on review step | Lower = more threads posted (try `4` for verbose) |
| `AGENTIC_CODE_REVIEWERS_ENGINE` + `_MODEL` | per workflow | Swap `cursor-sdk` ↔ `opencode`; each can have a different model |
| `AGENTIC_CODE_REVIEWERS_AUTO_FIX_BUILD_COMMAND` | env on auto-fix step | Build command before push (default: `npm test` or `npm run build`). Set empty to skip build gate |
| `--max-rounds N` | CLI on review | Cap escalation rounds. Stale threads after N rounds stay open for human review |

#### Initial setup checklist

1. Add `code-review.yml` and `auto-fix.yml` to `.github/workflows/`.
2. Set repository secrets:
   - `CURSOR_API_KEY` (review engine)
   - `OPENCODE_API_KEY` (auto-fix engine)
   - `AGENTIC_CODE_REVIEWERS_GITHUB_TOKEN` (PAT with `repo` or `pull-requests: read/write`)
3. On the PR branch, run `node -e "require('child_process').execSync('npm init -y')"` to create a minimal `package.json` if none exists (required for `setup-node` caching).
4. Verify: open a PR → code review posts threads → auto-fix fires → pushes fix → code review re-runs → converges or stops.

---

## 5. Auto-fix loop (this repo — `auto-fix.yml`)

[`auto-fix.yml`](../.github/workflows/auto-fix.yml) triggers on `workflow_run` after **Agentic Code Review** succeeds (also accept `workflow_dispatch`). A single job runs `cursor-sdk` then `opencode` sequentially (`--auto-fix`), `git fetch + reset` between engines, `concurrency` per PR, and a final step that fails the job if **every** configured engine failed.

```mermaid
flowchart LR
    PR[PR push] --> CR[code-review.yml]
    CR -->|publishes threads| AFX[auto-fix.yml<br/>workflow_run success]
    AFX --> AF1[--auto-fix cursor-sdk]
    AF1 --> SYNC[git fetch + reset]
    SYNC --> AF2[--auto-fix opencode]
    AF2 --> PUSH[commit + build + push + resolve]
    PUSH -->|re-triggers| CR
```

**Cycle:**

1. Reviewer posts threads.
2. `workflow_run` triggers the auto-fix job.
3. Sub-agents per file apply surgical replacements (`skills/AUTO_FIX.md`).
4. Local commit (`fix(#N): auto-fix issues from review threads [threadId, ...]`) → build gate (`AGENTIC_CODE_REVIEWERS_AUTO_FIX_BUILD_COMMAND`; defaults to `npm test` if `scripts.test` exists, else `npm run build`) → push → resolve modified threads → **post detailed summary comment** (changed files, resolved threads with links, `<!-- auto-fix-summary -->` marker).
5. The push re-triggers `code-review.yml` (requires PAT; `github.token` won't re-trigger `pull_request` workflows). If the thread was fixed the reviewer marks it resolved.

**Protections:** build-before-push, partial resolution (only threads whose anchor line content changed), `MAX_ROUNDS` escalation, per-PR concurrency, no-op on clean working tree, explicit failure if all configured engines fail.

**Local auto-fix:** with PR context + write token:

```bash
npm run review -- --gh --pr-id 42 --source-branch feat/x --target-branch main --auto-fix
```

`--dry-run` is respected (simulates commit/resolution without POST).

Full cycle and failure modes: [`auto-fix.md`](auto-fix.md).

---

## 6. Spec-Driven Workflow skills

The [Spec-Driven Workflow](https://github.com/jpolvora/spec-driven-workflow) skills in [`.agents/skills/`](../.agents/skills/) drive spec authoring and delivery. Autoload contract and update commands: [`../AGENTS.md`](../AGENTS.md) § SDW Autoload.

| Skill | Use |
|-------|-----|
| `sdw-run` | End-to-end delivery pipeline: spec → DAG → implement → review → PR |
| `sdw-batch` | Queue multiple specs; each runs as its own `sdw-run` pipeline |
| `sdw-spec` | Author, validate (EARS), and index specifications in `.sdw/specs/` |
| `sdw-code-review` / `sdw-fixer` | Deep working-tree review and surgical remediation |
| `sdw-ship-pr` | Pre-PR checks, PR creation/reuse, review-thread convergence |
| `sdw-security-checks` | Pre-commit secrets and credential leak gate |
| `sdw-memory` / `sdw-retro` / `sdw-changelog` | Traps, retrospectives, delivery records |

The local fix cycle can also be run manually with `sdw-ship-pr` and `sdw-fixer` against open GitHub threads (same cooperative gate as the CI auto-fix, `skills/COOPERATIVE_FIX.md`). Requires a GitHub token with `pull_requests: write`.

---

## 7. Eval corpus and calibration (`npm run test:eval`)

**Where:** maintainer machine or scheduled/manual runs only — never per-PR CI merge gating (live runs spend tokens per scenario).

```bash
# Offline (default, credential-free): score captured output through the real
# deterministic publication gate (parseCodeReviewResponse + safeOutputs)
npm run test:eval -- --output fixtures/seed/sample-evaluate-output.txt
npm run test:eval -- --output <capture-file-or-directory> --manifest fixtures/eval/manifest.json --report eval-report.json

# Live: each scenario runs as a normal --dry-run review in an isolated
# temporary git repository (base + PR-head commits, no --seed-test, no
# answer-key files), then is scored and the temp dir is deleted
npm run test:eval -- --live --engine opencode-v2 --model <provider/model> --review-level quick
```

**Behavior:**

- **Manifest first:** `fixtures/eval/manifest.json` is validated against `fixtures/eval/schema.json` before anything runs — every `baseFiles`/`headFiles` entry must declare a safe relative `path` (no `..`, no absolute paths, no answer-key basenames) and string `content`, `reviewPolicy` must be a string when present, every expectation must be an object whose `line`/`lineNumber`, when present, is a positive integer and whose `mustPost`/`mustNotPost`, when present, are booleans, and mandatory expectations are enforced. A malformed manifest fails closed before any live agent invocation.
- **Offline diff-line parity:** captured outputs are scored against a unified diff reconstructed from each scenario's `baseFiles`/`headFiles` (common prefix/suffix anchored, then LCS/Myers for the changed middle; Myers has no edit-distance cap and never falls back to positional comparison, and trailing-newline presence is preserved via `\ No newline at end of file`), so `requireDiffLine` applies exactly as in live mode (which uses `git diff HEAD~1 HEAD`). Captures may also be objects carrying their own `output` + `diffText`, which then take precedence. Multi-configuration captures are keyed by `evalConfigurationCaptureKey` (`<engine>|<model>|<variant>|<reviewLevel>|<scoreMin>|<promptHash>|<policyHash>::<scenarioId>`), so configurations differing only by `scoreMin`, `promptHash` or `policyHash` cannot share captures.
- **Preset-aware threshold:** the effective `scoreMin` per configuration is explicit `--score-min` > review-level preset (`quick` = 7, `standard`/`deep` = 6) > default 6; an explicit `--score-min` that is not a finite integer in 0..10 fails fast before any scoring or live run. Live argv forwards `--score-min` explicitly, and the subprocess environment is sanitized by prefix: every host `AGENTIC_CODE_REVIEWERS_*` behavior knob, every `GIT_*` scoping variable (for the child and for the temp-repo `git` calls), and every non-prefixed CI variable that selects provider/PR context (`SYSTEM_*`, every `GITHUB_*` except `GITHUB_TOKEN`, `BUILD_REPOSITORY_NAME`, `TF_BUILD`) is stripped so nothing alters the live review without appearing in the recorded configuration; credentials still pass through.
- **Include/exclude:** scenario `includePatterns`/`excludePatterns` are forwarded as `--include-patterns`/`--exclude-patterns` (the same flags available on the runner CLI, merged with `AGENTIC_CODE_REVIEWERS_EXTRA_EXCLUDE_PATTERNS`).
- **Calibration report:** JSON goes to stdout (and `--report <path>` when given) with per-configuration `engine`/`model`/`variant`/`reviewLevel`/`scoreMin`, `promptHash`, per-class precision/recall, aggregated `tokens` (`inputTokens`/`outputTokens`/`cacheReadTokens`/`cacheWriteTokens`/`totalTokens`, 0 offline), `metrics`, `wallTimeMs`, per-scenario `scenarios`/`results` token and wall-time entries, and a human-readable `summaryTable` (also printed to stderr). Live mode logs one line per scenario to stderr with scenario id, engine/model/variant/level, token counts, and wall time; the default subprocess runner harvests engine metrics from the schema-v1 report it writes inside the temp repo.

---

## 9. Engines

### `cursor-sdk` (default)

Local agent via [`@cursor/sdk`](https://cursor.com/docs/sdk/typescript) with read-only sandbox, streaming and SDK token usage. Required: `CURSOR_API_KEY`. Models listed in `src/engine/cursor-sdk/model.ts`.

### `opencode`

Client for an [OpenCode](https://opencode.ai/docs/sdk/) server via `@opencode-ai/sdk`. The runner spawns an **embedded** `opencode serve` (`createEmbeddedOpencodeServer`) with read-only harness injected (`OPENCODE_CONFIG_CONTENT`; permissions `deny`, instructions from `AGENTS.md`, `.cursor/rules/*`, `.agents/skills/code-review`). Required: `OPENCODE_API_KEY` or `auth.json`; CLI `opencode` in `PATH`.

To reuse an existing `opencode serve` / TUI, point at it with `AGENTIC_CODE_REVIEWERS_OPENCODE_URL=http://127.0.0.1:43147` — this skips the embedded config injection.

SSE stream surfaces `[status]`, `[tool]`, `[reasoning]` (when the model emits reasoning parts; `AGENTIC_CODE_REVIEWERS_OPENCODE_STREAM_REASONING`, default ON) and `[assistant]` (`--verbose`, default ON). HTTP timeout aligned to `AGENTIC_CODE_REVIEWERS_TIMEOUT_MS` via `undici.fetch` + `AbortSignal` (`src/engine/opencode/fetch.ts`); timed-out sessions are cleaned up with `cleanupClient` without inheriting the aborted signal. If the first turn returns no usable `text` part (reasoning-only / output length / abort), the runner sends **one** JSON-only follow-up in the same session before failing (see [`faq.md`](faq.md) § OpenCode empty textPart).

### `opencode-v2`

Adapter for the [OpenCode](https://opencode.ai/) 2.x product line via `@opencode/client`, alongside the v1 `opencode` engine. It spawns an **embedded** `opencode serve` (parsed `server listening on <url>` + `server password <token>`, HTTP Basic `opencode:<password>`), creates sessions scoped to `location: { directory }`, reads the final assistant text from `session.context` (keeping the final message's text, id and status, while token metrics are summed across all assistant messages in the context), and maps `session.*` events to `[status]`, `[tool]`, `[reasoning]`, `[assistant]`. Permission requests (`permission.asked`) are auto-rejected. The v2 stream also surfaces reasoning from `session.reasoning.ended` when deltas are absent for a part (full ended text under `[reasoning]`, subject to `AGENTIC_CODE_REVIEWERS_OPENCODE_STREAM_REASONING`, default ON), emits only the suffix-only remainder beyond already-streamed deltas so reasoning is not duplicated, emits nothing extra for divergent ended text, and leaves delta-only streams unchanged. Default model: `anthropic/claude-sonnet-4-6`; input accepts `provider/model#variant`.

CLI resolution order: `AGENTIC_CODE_REVIEWERS_OPENCODE_V2_BIN` → `opencode2` → `opencode` no PATH → `~/.opencode/bin`, requiring `--version` major ≥ 2. Install with `npm i -g @opencode/cli@2.4.6` (provides `opencode2`); `run.sh` installs `@opencode/cli@latest` only when no matching CLI exists. v1 remains selected by `--engine opencode` with `AGENTIC_CODE_REVIEWERS_OPENCODE_BIN` (default `opencode`, major 1).

Both OpenCode adapters share the stream watchdog: `AGENTIC_CODE_REVIEWERS_OPENCODE_STREAM_INACTIVITY_MS` (default `600000`) is the event-less window before a health probe, and `AGENTIC_CODE_REVIEWERS_OPENCODE_STREAM_PROBE_MS` (default `300000`) bounds that probe. A successful probe logs `busy` and keeps waiting; a failed probe aborts with a `server gone` error. `.github/workflows/engine-matrix.yml` exercises the suite against OpenCode `1.19.6` and `2.4.6`.

All three engines feed the same `config.scoreMin` into the prompt, gate and Safe Outputs.

---

## 10. `run.sh` modes

[`run.sh`](../run.sh) is a portable script that runs the reviewer in the current directory.

| Mode | When | What it does |
|------|------|--------------|
| **Remote** (default) | Other repos / `curl \| bash` | Clones the `release` branch, `npm ci --omit=dev`, `node dist/index.js --repo-root $PWD` |
| **Local** (`--local`) | CI of this repo / dev at repo root | Uses current checkout, `npx tsx src/index.ts` (no clone) |

`run.sh`-only env variables (not read by `src/env.ts`):

| Variable | Default | Purpose |
|----------|---------|---------|
| `AGENTIC_CODE_REVIEWERS_REPO_URL` | `jpolvora/agentic-code-reviewers` | Git URL of the runner |
| `AGENTIC_CODE_REVIEWERS_RELEASE_BRANCH` | `release` | Branch holding compiled artifacts |
| `AGENTIC_CODE_REVIEWERS_LOCAL` | unset | Switches to local mode |
| `AGENTIC_CODE_REVIEWERS_USE_TSX` | unset | Forces `tsx` in local mode |
| `AGENTIC_CODE_REVIEWERS_OPENCODE_BIN` | `opencode` (major 1) | Pins the v1 CLI for `--engine opencode` |
| `AGENTIC_CODE_REVIEWERS_OPENCODE_V2_BIN` | `opencode2` / `opencode` (major ≥ 2) | Pins the v2 CLI for `--engine opencode-v2` |
| `AGENTIC_CODE_REVIEWERS_OPENCODE_STREAM_INACTIVITY_MS` | `600000` | Event-less window before the health probe (v1/v2) |
| `AGENTIC_CODE_REVIEWERS_OPENCODE_STREAM_PROBE_MS` | `300000` | Health probe timeout (v1/v2) |
| `OPENCODE_API_KEY` | — | In CI, `run.sh` installs the CLI, writes `auth.json`, exports PATH |

All other arguments (`--dry-run`, `--stack`, `--gh`, `--pr-id`, …) are forwarded to the runner.

---

## 11. Provider resolution

The runner auto-detects the platform provider from environment variables, or you force one:

| Provider | Auto-detected from | Force |
|----------|--------------------|----|
| ADO | `SYSTEM_ACCESSTOKEN` + `SYSTEM_*`/`BUILD_*` pipeline vars | `--ado` |
| GitHub | `GITHUB_*` / Actions context | `--gh` |

You must pass `--org`, `--project`, `--repo`, `--pr-id` to use ADO outside a pipeline, or `--gh --pr-id` for GitHub outside Actions. Without a provider context the runner still performs a dry-run review.

---

## 12. Quick troubleshooting by path

| Symptom | Path | Check |
|---------|------|-------|
| `CURSOR_API_KEY is required` | local / CI | `.env` present, secret set on GitHub, variable group on ADO |
| `ADO context incomplete` | ADO | pass `--org --project --repo --pr-id` or use pipeline vars |
| No eligible files | any | diff has no files matching the stack includes; not all excluded |
| Threads missing on the PR | ADO | `SYSTEM_ACCESSTOKEN` enabled; Build Service has **Contribute to pull requests** |
| Threads not auto-resolved on GitHub | GitHub | Use PAT `AGENTIC_CODE_REVIEWERS_GITHUB_TOKEN`; `github.token` can't call `resolveReviewThread` |
| Auto-fix stops after first correction | GitHub | `github.token` doesn't re-trigger workflows; use PAT |
| OpenCode hangs after `Session created` | opencode | CLI in PATH, `auth.json`/`OPENCODE_API_KEY` set, free port (or `_PORT=0`) |
| `HeadersTimeoutError` (opencode) | opencode | bump `AGENTIC_CODE_REVIEWERS_TIMEOUT_MS` |
| `resposta vazia (nenhum textPart…)` (opencode) | opencode | runner already retries once; check diagnostics / model / diff size — [`faq.md`](faq.md) |

More: [`faq.md`](faq.md) § Troubleshooting.