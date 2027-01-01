---
name: sdw-verify
description: Manual ad-hoc adversarial verification of a specification against the current branch with explicit plan approval and optional follow-up routing.
invocation_names:
  - sdw-verify
---
# sdw-verify

> When this skill is loaded, output "sdw-verify loaded."
> Version: read `version` from `package.json` and render it as `v<version>`; never hardcode the version in this skill.

Manually invoked, LLM-driven adversarial verification skill. It relies on LLM reasoning and context management in a normal agent session, with no mandatory deterministic probe scripts, rigid report schema, CLI exit-code contract, or network credential dependency. It never modifies the inspected branch, specification, registry, or git history; its only write is the verification-history entry appended under the configured `verifyDir` (default `.sdw/verify`). It is never wired into `sdw-run` or `sdw-batch`.

> **Rules:** apply [`sdw-rules`](../sdw-rules/SKILL.md) before any verification action. Check history before probing, stop for explicit plan approval before probing, and never create follow-up work automatically.

## Steps

1. **Accept the Specification Input**
   Resolve the specification path passed with `sdw-verify`. Record the run start time (for duration), resolve `verifyDir` from `.sdw/config.json` (absent defaults to `.sdw/verify`), compute the specification content hash, and read the branch and HEAD SHA with read-only git commands (`git rev-parse --abbrev-ref HEAD`, `git rev-parse HEAD`).
   - If the specification input is missing or unreadable, fail with a clear error message and execute no probes.
   - Done when: a readable specification with acceptance criteria is loaded and its hash, branch, and HEAD SHA are known.

2. **Check History for Duplicate Verification**
   Before generating or executing probes, look up completed history entries under `verifyDir` with `node skills/sdw-verify/scripts/verify_history.cjs lookup --root . --slug <slug> --spec-hash <hash> --head-sha <sha>`. A completed entry matching the current specification content hash and HEAD SHA means the specification was already verified: report the prior timestamp, verdict, and report location and stop without executing probes, unless the user explicitly requests fresh verification. Changed content or HEAD proceeds normally and later appends a new entry; malformed entries are reported and ignored as non-matching.
   - Done when: the duplicate decision is made before any probe runs.

2a. **Locate the Merged Pull Request (Read-Only)**
   Before probes, when the configured `scmProvider` is enabled (`github` or `azure-devops` per `skills/sdw-spec/references/scm_contract.md`) and authenticated, locate the merged pull request that delivered the specification: match by specification frontmatter `sourceIssue`/`sourceRepo` closing reference first, then use the spec slug or path/filename as fallback. Record the PR number/URL, or an explicit not-found reason: `no merged PR found` (a PR without a closing reference matching neither route is an explicit no-match). Where a matching merged PR is found, read read-only, through the configured provider CLI only, its description/body, review threads, review comments, reviews, changed files, and commits, recording threads/comments in chronological order. PR lookups and comment reads are read-only; the only write remains the history append under `verifyDir`. When `scmProvider` is `none`, unsupported, missing its CLI, or unauthenticated, skip PR context lookup with a recorded skip reason and continue verification without starting a login flow. If PR lookup or thread retrieval fails or times out, record the failure as an unverified context item and continue verification without blocking. Missing or errored PR context never converts into a pass or failure of acceptance criteria. Repeated or retried PR context fetches never overwrite an earlier recorded probe outcome or convert a previously verified `still-open` finding into `resolved-in-pr` after a transient fetch failure.
   - Done when: the matched PR number/URL or an explicit not-found/unavailable reason is recorded before probes.

3. **Inspect the Current Branch Read-Only**
   Read the specification, current branch code, tests, and commands without modifying the specification, branch, registry, or git history. Map every acceptance criterion, invariant, edge case, and out-of-scope boundary to implementation and working behavior, grounding every finding in code, test, or command evidence.
   - Done when: every acceptance criterion is mapped and confirmed findings are separated from unverified items.

4. **Generate a Fresh Adversarial Plan**
   Build a fresh dynamic adversarial verification plan for each run from the specification and observed implementation, naming hypotheses, probe areas, proposed checks or experiments, expected failure signals, and attack angles such as boundary and negative inputs, failure recovery, repeated stateful sequences, compatibility, contract drift, and test adequacy.
   - Done when: the plan is ready to present.

5. **Wait for Explicit Approval**
   Present the plan to the user and wait for explicit approval before executing any probe; allow the user to approve, adjust, trim, or decline it. If the user declines, ignores, or ambiguously replies to the approval prompt, execute no probes, report that verification did not run, and the run writes no completed history entry.
   - Done when: the user explicitly approves the plan or the run stops without probes.

6. **Execute Only Approved Probes**
   Run only approved probes. Keep the inspected branch, specification, registry, and git history unchanged; run any mutating probe only in an isolated temporary copy or worktree and never mutate the inspected branch.
   - Done when: all approved probes complete and any disposable isolation is discarded.

7. **Report Evidence and Uncertainty**
   Produce a report containing the matched merged PR context (or explicit not-found reason), confirmed findings, unverified items, quality or adversarial observations, and suggested follow-up fixes or specifications. Separate evidence-backed confirmed findings from unverified items and never convert a failed, timed-out, errored, or inconclusive probe into a pass. Capture the run duration (start to report), harness/LLM model identity, findings, and per-finding dispositions for the saved entry.
   - Done when: the report is complete and readable by the user.

7a. **Cross-Check Findings Against Merged PR Context**
   Before follow-up routing, cross-check each candidate finding against the merged PR context and classify it `still-open`, `resolved-in-pr`, `intentional-decision`, `duplicate`, or `inconclusive`, citing a thread, comment, commit, or issue reference (URL where available). Omit `resolved-in-pr`, `intentional-decision`, and `duplicate` findings from follow-up suggestions (suppress them; only `still-open` findings are offered), citing the suppressing evidence, for example the thread comment URL for an intentional-decision. An uncited or ambiguous decision does not suppress a finding. When a PR thread claims a finding was fixed but a fresh probe still reproduces it on the verified branch, keep it `still-open` and cite both the thread claim and the reproducing probe evidence.
   - Done when: every candidate finding has a disposition with an evidence reference, or is classified `inconclusive`.

8. **Offer Interactive Follow-Up Routing**
   After reporting completes, interactively ask the user which findings to convert and require an explicit per-finding choice between an SCM issue and a local specification authored through `sdw-spec`. If the user selects no findings or chooses to create nothing, create no SCM issue, local specification, commit, push, or pull request. Never create SCM issues, local specifications, commits, pushes, or pull requests automatically; create follow-up work only after the explicit choice. Record each resulting issue link/number or local specification id, or explicit none when none were authorized.
   - Assign an optional `priority` (`low`, `mid`, `high`, or `urgent`) per follow-up when the user sets one: emit `**Priority:** <level>` in the SCM issue body, and persist frontmatter `priority: <level>` on a local specification through `sdw-spec` (for example `sdw-spec new --priority <level>`). Omitting `priority` is valid; never invent a marker or frontmatter value when none is set.
   - Done when: the user chooses per finding or selects none, with no automatic follow-up artifacts.

9. **Persist Verification History**
   Append one history entry under `verifyDir` with `verify_history.cjs append`, only when the plan was approved, probes executed, and a final report exists. The entry contains specification path/slug, specification content hash, branch, HEAD SHA, timestamp, run duration, harness/LLM model identity, verdict/status, the approved plan, probe execution results, findings, optional `prContext` and `findingDispositions`, follow-up references or explicit none, and the final report. Entries are append-only; saving history leaves the specification, registry, branch code, and git index/history unchanged. If writing fails, report the save error and do not present the run as persisted/verified.
   - Done when: the entry is appended, or a declined/no-probe run appends nothing, or the save error is reported.

## References

- Full verification protocol, history check and persistence, approval gate, probe isolation, evidence rules, report sections, and interactive follow-up routing: [`references/verify_protocol.md`](references/verify_protocol.md)
