# sdw-verify Verification Protocol

This protocol drives the manual, ad-hoc `sdw-verify` skill. It is intentionally
LLM-driven and context-heavy: the agent reasons over the specification, the
current branch, the code, tests, and commands, while keeping a human in control
of the adversarial plan and every follow-up artifact. It introduces no
mandatory deterministic probe scripts, rigid report schema, CLI exit-code
contract, or network credential dependency. The one deterministic helper is
`scripts/verify_history.cjs`, which only reads and appends verification
history entries under the configured `verifyDir`.

## 1. Inputs and failure handling

The user invokes `sdw-verify` with a specification input (a path to a
specification file, typically under `.sdw/specs/`).

- Without a readable specification input, fail with a clear error message and
  execute no probes.
- If the specification is missing, unreadable, or has no usable acceptance
  criteria, stop before inspecting or probing, report the clear error message,
  and execute no probes.
- Do not substitute a guessed specification or infer one silently.
- Record the run start time for the run duration, resolve `verifyDir` from
  `.sdw/config.json` (absent defaults to `.sdw/verify`), compute the
  specification content hash, and read the branch and HEAD SHA with
  read-only git commands.

## 2. Read-only inspection

Inspect the current branch read-only. Read the specification, code, tests, and
commands without modifying the specification, branch, registry, or git history.
The inspected branch, specification, registry, and git history must remain
read-only and unchanged for the whole run. The single allowed write is the
history append under `verifyDir` in section 9.

Map every acceptance criterion, invariant, edge case, and out-of-scope boundary
to the implementation and working behavior:

- For each acceptance criterion, decide whether it is implemented and whether
  it actually works, not merely whether code exists.
- Check invariants, negative and edge cases, and out-of-scope boundaries named
  by the specification.
- Ground every finding in concrete evidence: cite the code, tests, or commands
  and their output that support it.
- Distinguish an absent implementation from an implemented behavior that fails
  when exercised.
- Preserve acceptance-criterion order in notes and report items for
  traceability.

## 3. History check and duplicate-verification stop

After resolving the specification and before generating or executing probes,
look up completed history entries under `verifyDir` with
`scripts/verify_history.cjs lookup` (or the exported `findCompleted`).

- A completed entry whose specification content hash and HEAD SHA both match
  the current workspace means the specification was already verified: report
  the prior timestamp, verdict, and report location, and stop without
  executing probes, unless the user explicitly requests fresh verification.
- When the hash or HEAD differs, or the user explicitly requests fresh
  verification, proceed normally; the new run appends a new entry and prior
  entries are never overwritten or deleted.
- Malformed or unreadable history entries are reported and ignored as
  non-matching; they never mark a specification verified.

## 3A. Merged pull request resolution and read-only gathering

When the configured `scmProvider` is enabled (`github` or `azure-devops`, resolved only through the SCM provider contract in [`scm_contract.md`](../../sdw-spec/references/scm_contract.md)) and authenticated, locate the merged pull request that delivered the specification before probes. Match by specification frontmatter `sourceIssue`/`sourceRepo` closing reference first; use the spec slug or path/filename as fallback only when no closing reference matches. A PR without a closing reference is matched by that fallback or recorded as an explicit no-match. Record the PR number/URL/merge SHA or an explicit not-found reason (`no merged PR found`, or a recorded skip/failure reason when SCM is disabled, unsupported, missing its CLI, or unauthenticated; never start a login flow) before probes; verification continues in every degraded case.

Where a matching merged PR is found, read read-only through the configured provider CLI (`gh` for `github`, `az` for `azure-devops`): the PR description/body, review threads, review comments, reviews, changed files, and commits. The SCM provider contract is the sole producer of this PR metadata, threads, and comments; record threads/comments in chronological order. PR lookups and comment reads are read-only; fetches live in memory, the report, and history only, and the only write remains the history append under `verifyDir` (section 9). A lookup or retrieval failure or timeout is recorded as an unverified context item and verification continues without blocking. Missing or errored PR context never converts into a pass or failure of acceptance criteria. Repeated or retried PR context fetches never overwrite an earlier recorded probe outcome or convert a previously verified `still-open` finding into `resolved-in-pr` after a transient fetch failure.

## 4. Fresh adversarial plan

Generate a fresh dynamic adversarial plan for each run from the specification and observed implementation. Do not reuse a previous run's plan.

The plan must name:

- hypotheses about where the implementation may diverge from the specification;
- probe areas tied to acceptance criteria, invariants, and edge cases;
- proposed checks or experiments, with concrete commands or inspection steps;
- expected failure signals for each probe;
- relevant attack angles, including boundary and negative inputs,
  failure/recovery paths, stateful or repeated sequences, compatibility,
  contract drift, and test adequacy.

## 5. Approval gate

Present the plan to the user and wait for explicit approval before executing any probe. The user may approve, adjust, trim, or decline the plan.

- Never run probes before approval.
- If the user adjusts or trims the plan, revise the plan and wait for explicit
  approval of the revised plan before probing.
- If the user declines the plan, ignores the approval prompt, gives an
  ambiguous reply, or does not explicitly approve it, execute no probes and
  report that verification did not run. Stop the run; do not continue on a
  presumed approval. A declined or unapproved run writes no completed
  history entry (section 9), so it cannot block or skip a future run.

## 6. Approved probes and isolation

Execute only approved probes. Approved probes must leave the inspected branch,
the specification, the registry, and git history unchanged.

- Read-only probes may run directly against the current branch.
- Run any mutating probe only in an isolated temporary copy or worktree.
- If a mutating probe is requested without an isolated temporary copy or
  worktree, refuse it or isolate it before execution; never run the mutating
  probe against the inspected branch.
- Never mutate the inspected branch. Discard the isolated temporary
  copy or worktree when probing ends; it is disposable and never part of the
  deliverable.
- A run with no executed probes writes no completed history entry
  (section 9).

## 7. Report

Produce a report after approved probes complete, clearly separating
evidence-backed findings from uncertainty. Include:

- **Confirmed findings**: evidence-backed findings grounded in code, test, or
  command evidence, with the exact evidence and affected acceptance criterion.
- **Unverified items**: claims that could not be confirmed because a probe was
  not approved, could not run, errored, failed, timed out, or yielded
  inconclusive output.
- **Quality or adversarial observations**: test adequacy gaps, contract drift,
  edge-case weaknesses, and other adversarial observations.
- **Merged PR context**: PR number/URL/merge SHA (or explicit not-found/skip/failure
  reason), reviewed thread/comment counts, and any fetch errors.
- **Suggested follow-up fixes or specifications**: concrete proposals tied to
  confirmed findings, unverified items, or adversarial observations.

Rules for the report:

- Confirmed findings are evidence-backed only; separate them from unverified
  items and uncertainty.
- When a probe errors, fails, times out, or yields inconclusive output, report
  it as an unverified item or as a confirmed evidence-backed finding; never
  silently convert it into a pass.
- Never convert an unverified item into a confirmed finding or pass without
  new evidence.
- Keep the report readable prose or Markdown; no rigid JSON report schema or
  exit-code contract is required.
- Capture for the saved history entry (section 9): the run duration from the
  recorded start time, the harness/LLM model identity, the findings, the
  optional `prContext` summary, and each finding disposition (section 7A).
  The final report text is saved in the entry and appears in the report
  location returned by later history lookups.

## 7A. Finding dispositions (cross-check against merged PR context)

Before follow-up routing, cross-check each candidate finding against the merged PR context (description, review threads, review comments, reviews, changed files, and commits) and classify it with a thread, comment, commit, or issue reference (URL where available):

- `still-open`: no PR evidence settles it, or a fresh probe still reproduces it;
- `resolved-in-pr`: PR evidence shows it was fixed before merge;
- `intentional-decision`: a maintainer reply in a PR thread/comment explicitly marks the change intentional (cite the thread comment URL);
- `duplicate`: the PR context links it to an existing issue;
- `inconclusive`: evidence is missing, ambiguous, or retrieval failed.

When a PR thread claims a finding was fixed but a fresh probe still reproduces it on the verified branch, keep it `still-open` and cite both the thread claim and the reproducing probe evidence.

Omit `resolved-in-pr`, `intentional-decision`, and `duplicate` findings from new follow-up suggestions (suppress them; only `still-open` findings are offered) and state the suppressing evidence in the report. An uncited or ambiguous decision does not suppress a finding: an intentional decision must be evidence-cited, otherwise classify the finding `inconclusive` or `still-open` as the evidence supports.

## 8. Interactive follow-up routing

After the report completes, interactively ask the user which findings to
convert. Require an explicit per-finding choice between an SCM issue and a
local specification authored through `sdw-spec`.

- Offer the SCM issue and local specification options for each finding; never
  choose for the user and never batch-convert silently.
- Create follow-up work only after the user chooses an option for each finding;
  nothing is created automatically, and no finding is converted without an
  explicit per-finding choice.
- When the user chooses an SCM issue option, hand the selected finding to the
  configured SCM workflow after the explicit choice.
- When the user chooses a local specification option, author it through
  `sdw-spec` only after the explicit choice.
- Set the optional follow-up `priority` (`low`, `mid`, `high`, or `urgent`)
  only when the user provides one: emit `**Priority:** <level>` in an SCM
  issue body, or persist frontmatter `priority: <level>` on a local
  specification authored through `sdw-spec` (for example
  `sdw-spec new --priority <level>`). Omitting `priority` remains valid;
  never invent a marker or frontmatter value when none is set.
- If the user selects no findings or chooses to create nothing, create no SCM
  issue, no local specification, no commit, no push, and no pull request.
- Never create SCM issues, local specifications, commits, pushes, or pull requests automatically.
- If a follow-up handoff fails, report the failure; do not retry or create
  partial follow-up work automatically.
- Record each resulting issue link/number or local specification id for the
  saved history entry (section 9); when the user authorizes no follow-ups,
  record explicit none. Recording a reference never creates follow-up work
  by itself.

## 9. Persisting verification history

After the report and interactive routing, append one history entry with
`scripts/verify_history.cjs append` (or `appendCompletedEntry`). This append
under `verifyDir` is the single allowed write of the run; the inspected
specification, registry, branch code, and git index/history remain
unchanged, and nothing is staged or committed.

Each entry contains: specification path and slug, specification content
hash, branch, HEAD SHA, timestamp, run duration, harness/LLM model
identity, verdict/status, the approved plan, probe execution results,
findings, optional `prContext` and `findingDispositions`, follow-up
references (each user-authorized issue link/number or local specification id
created in section 8, or explicit none when none were authorized), and the
final report. `prContext` and `findingDispositions` are optional: legacy
entries without them remain valid and readable. When present,
`findingDispositions` items carry a disposition (`still-open`,
`resolved-in-pr`, `intentional-decision`, `duplicate`, or `inconclusive`)
and an evidence reference; suppressing dispositions
(`resolved-in-pr`, `intentional-decision`, `duplicate`) without a cited
evidence reference fail validation.

- Append only when the plan was explicitly approved, probes executed, and a
  final report exists. Declined plans and runs with no executed probes
  write no completed entry.
- Entries are append-only: a rerun after changed content or HEAD, or an
  explicit fresh-verification request, appends a new entry without
  overwriting or deleting prior entries.
- A missing duration, harness/LLM model, findings field, or follow-up
  reference record fails entry validation; do not present such a run as
  persisted.
- If writing history fails, report the save error and do not present the
  run as persisted/verified.
- Issue or specification creation happens only through the explicit
  per-finding choices in section 8, never automatically. A later user
  prompt may create follow-ups manually from the saved findings and
  report without rerunning verification.
