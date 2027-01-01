---
id: "45"
slug: 00008-steward-scoped-auto-fix-outcomes
title: "Steward-scoped auto-fix outcomes"
source: github
sourceIssue: 45
sourceUrl: https://github.com/jpolvora/agentic-code-reviewers/issues/45
type: feature
status: implemented
specDate: 2027-01-01
priority: mid
---
# Steward-scoped auto-fix outcomes

Goal: give every auto-fix thread a legible outcome — `fixed`, `reply-only`, or `skipped` with a reason code — scoped strictly to what a stateless CLI runner can safely do.
Why: today skipped threads are silent, design-level requests receive no response, pre-existing or minor threads can waste fix effort meant for introduced defects, and there is no reply-only idempotency guard.
User-visible change: auto-fix summaries list Fixed, Replied, and Skipped threads with reason codes, design-level threads receive a single explanatory reply instead of silence, and docs state explicit unattended trust boundaries.
Scope: per-thread outcome taxonomy in the auto-fix prompt contract, deterministic pre-filtering by origin/kind/diff-membership/prior-reply, a `replyToThread` provider capability on GitHub and Azure DevOps, both mixed and reply-only-without-fixes execution paths, summary reporting, and unattended-mode safety docs.
Out of scope: a hosted Steward watch loop, fixing failing CI checks or merge conflicts, base-branch merging, and label/comment control surfaces.
Human-owned decisions: whether minor threads remain skipped by default and the exact subagent classification heuristics for `design-level`.

Tracker: [GitHub issue #45](https://github.com/jpolvora/agentic-code-reviewers/issues/45). The frontmatter `id: "45"`, `sourceIssue: 45`, and `source: github` make `sdw-ship-pr` append `Closes #45` to the delivery pull request body, so GitHub closes this issue automatically when the delivery PR merges.

### Design Intent

Claude Steward's transferable lesson (issue #35) is scoping discipline rather than its hosted watch loop: act only when the cause sits inside PR-touched files, reply instead of pushing for large/design requests, and make outcomes legible. Check-fixing and base-merging would change this runner's trust profile and stay rejected. Code inspection of `src/orchestrator/autofix-runner.ts` and `src/index.ts` surfaced three required adjustments: (1) `runAutoFixFlow` receives `diffStats.allChangedFiles` from `src/index.ts` to perform deterministic `cause-outside-diff` pre-filtering; (2) when a run has zero `fixed` threads and one or more `reply-only` threads, `autofix-runner.ts` posts replies and the summary directly instead of returning early (while mixed runs still gate replies behind commit, build, push, and resolve); and (3) because `reply-only` threads stay open, replies carry a hidden `<!-- auto-fix-reply-only -->` marker parsed into `ActiveThreadInfo` on both providers so subsequent runs skip already-replied threads (`already-replied`) unless a newer non-bot comment arrived.

## Implementation Plan

### Prior Work Sweep

- Reviewed existing workspace implementations and tracker references prior to specification formulation: `src/orchestrator/autofix-runner.ts` (`runAutoFixFlow`), `src/index.ts` (`diffStats.allChangedFiles` wiring), and the provider thread-reply capabilities.

### Steps

1. Extend the auto-fix contract in `skills/AUTO_FIX.md` and `skills/COOPERATIVE_FIX.md`: each evaluated thread returns an outcome of `fixed`, `reply-only`, or `skipped` plus a reason code (`design-level`, `cause-outside-diff`, `pre-existing`, `minor`, `unsafe-fix`, `already-replied`); `reply-only` outcomes carry drafted English reply text.
   Done when: contract tests in `test/autofix.test.ts` assert outcome parsing and reject unknown outcome or reason codes.
2. Add a hidden marker `AUTO_FIX_REPLY_ONLY_MARKER` (`<!-- auto-fix-reply-only -->`) in `src/git/markers.ts` and track `hasAutoFixReplyOnly` (false when a newer non-bot comment follows the bot reply) on `ActiveThreadInfo` across `src/ado/review-context.ts` and `src/provider/github.ts`. Pass `diffStats.allChangedFiles` from `src/index.ts` into `runAutoFixFlow` (`src/orchestrator/autofix-runner.ts`) and deterministically pre-filter threads before any engine call: `pre-existing` or `minor` (from spec 00006 markers), files outside `allChangedFiles` (`cause-outside-diff`), and open `hasAutoFixReplyOnly` threads (`already-replied`) become `skipped` outcomes with zero engine invocations.
   Done when: tests prove zero engine calls for pre-filtered threads (including already-replied threads), re-evaluation when a human replies after a bot reply-only comment, and normal fixing for introduced important threads inside the diff.
3. Add `replyToThread(botTag, thread, replyBody, log)` to `PlatformProvider` (`src/provider/types.ts`) implemented in `src/provider/github.ts` and `src/provider/azuredevops.ts` (embedding `AUTO_FIX_REPLY_ONLY_MARKER` without resolving the thread). In `runAutoFixFlow`:
   - When ≥1 thread is `fixed`: keep commit → build gate → push → resolve fixed threads, and post `reply-only` replies only after push succeeds (a build or push failure posts zero replies).
   - When 0 threads are `fixed` and ≥1 thread is `reply-only`: skip git commit, build, resolution, and push; post `reply-only` replies and the auto-fix summary directly.
   Done when: provider and runner tests cover mixed-run ordering (zero replies on build failure), reply-only-without-fixes posting, and reply failure warning without failing a completed push.
4. Update `buildAutoFixSummary` to render separate **Fixed**, **Replied**, and **Skipped** sections with reason codes, and add an explicit unattended-mode trust warning and blocked-actions list (auto-fix never merges, approves, enables auto-merge, or force-pushes; issue #35 caution) to `docs/auto-fix.md` and `README.md`.
   Done when: summary snapshot tests cover mixed and reply-only runs in dry-run and pipeline modes, and docs state the blocked-actions boundary.

Exact files and symbols: `src/index.ts` `main`, `src/orchestrator/autofix-runner.ts` `runAutoFixFlow` / `buildAutoFixSummary`, `src/git/markers.ts`, `src/ado/types.ts` `ActiveThreadInfo`, `src/ado/review-context.ts`, `src/provider/types.ts` `PlatformProvider`, `src/provider/github.ts`, `src/provider/azuredevops.ts`, `skills/AUTO_FIX.md`, `skills/COOPERATIVE_FIX.md`, `docs/auto-fix.md`.

## Acceptance Criteria

- AC1: The auto-fix contract shall record a per-thread outcome (`fixed`, `reply-only`, or `skipped`) and reason code for every active thread evaluated.
- AC2: If a thread is classified `pre-existing`, `minor`, or `already-replied`, then the system shall skip it without an engine call and record its reason code.
- AC3: If a thread's file is outside `diffStats.allChangedFiles`, then the system shall skip it without an engine call and record a `cause-outside-diff` reason code.
- AC4: When a thread outcome is `reply-only`, the system shall post the drafted reply tagged with `AUTO_FIX_REPLY_ONLY_MARKER` without modifying repository files.
- AC5: When a thread outcome is `reply-only`, the system shall leave that thread unresolved.
- AC6: If a run contains both `fixed` and `reply-only` threads and the build gate or push fails, then the system shall post no replies and resolve no threads.
- AC7: When a run contains `reply-only` threads and zero `fixed` threads, the system shall post the drafted replies and auto-fix summary without creating a commit or running a push.
- AC8: The auto-fix summary shall list fixed, replied, and skipped threads with their reason codes.

## Invariants & Edge Cases

- Producers: deterministic pre-filters and per-file subagents both produce typed thread outcomes; `runAutoFixFlow` is the single aggregation point (AC1, AC2, AC3).
- Consumers: providers receive reply-only comments exclusively through `replyToThread`; thread resolution continues flowing through `resolvePullRequestReviewThreads` (AC4, AC5).
- Ordering keys: on mixed runs, replies post strictly after commit, build, push, and resolution succeed so failed builds leave zero misleading PR claims (AC6); on reply-only runs, no git mutation occurs (AC7).
- Legacy data: threads posted before spec 00006 lack origin/kind markers and parse as `introduced`/`important`, keeping existing fix eligibility (AC2).
- Multi-attempt sequences: a `reply-only` thread stays open and carries `AUTO_FIX_REPLY_ONLY_MARKER`; subsequent runs skip it as `already-replied` with zero engine calls unless a newer non-bot comment appears after the bot reply (AC2, AC4, AC5). When re-evaluation is re-enabled, the thread's follow-up comments reach the auto-fix prompt with the root finding. The reply-only root is the first visible text comment, so leading system/deleted comments and trailing non-text comments never flip the already-replied state.
- Skipped-only runs still post the auto-fix summary (AC8), and summaries for runs that pushed no fix (reply-only, skipped-only) omit the automatic review-round trigger note. A failed local commit records no `fixed` outcome (AC1).
- Mixed files apply replacements strictly for `fixed` threads, with existing line-modified verification gating thread resolution (AC4, AC5).
- An unresolved `reply-only` thread in the same run never blocks pushing verified `fixed` threads; the summary makes its open state explicit (AC5, AC8).

## Out of Scope

| Feature | Reason |
|---------|--------|
| Watch loop, CI check fixing, conflict merging | Hosted-steward surface outside a stateless CLI runner |
| Base-branch merge option | Changes push trust profile without consumer demand |
| Flaky-check rerun | No CI check ingestion in the runner; build-gate failure stays a hard stop |
| Disable-marker / label control surface | Consumer workflow layer owns enablement today |
| Replying to non-file human threads | Requires provider enumeration beyond bot file threads |

## Assumptions & Open Questions

| Assumption | Chosen default | Rationale | Confirmed |
|------------|----------------|-----------|-----------|
| Reply posture on build failure | Post zero replies on mixed-run build/push failure | PR claims must match code actually shipped | Yes |
| Reply-only runs without fixes & dedup marker | Post replies without git commit/push; deduplicate via `<!-- auto-fix-reply-only -->` | Prevents silent deadlock on design-only PRs and prevents infinite reply spam across rounds | Yes |
| Minor threads in auto-fix | Skipped by default | Fix spend belongs on introduced important defects first | Yes |
| Design-level classification | Subagent judgement with `design-level` reason code | No deterministic size/design classifier exists | Yes |

## Definition of Ready (DoR)

| Readiness Item | Requirement | Verification Method |
|----------------|-------------|---------------------|
| Cooperative gate and early-return path verified | Commit, build, push, resolve ordering and `resolvedItems.length === 0` exit inspected | Inspection of `src/orchestrator/autofix-runner.ts` |
| Diff file list availability verified | `diffStats.allChangedFiles` already computed before `config.autoFix` branch | Inspection of `src/index.ts` |
| Classification dependency clear | Spec 00006 markers supply `origin`/`kind` on `ActiveThreadInfo` across both providers | Spec 00006 acceptance criteria |

## Validation & Observation Notes

### Telemetry & Observable Signals

- Auto-fix summary sections for Fixed, Replied, and Skipped threads with reason codes.
- Logs count pre-filtered threads (`pre-existing`, `minor`, `cause-outside-diff`, `already-replied`) and engine calls avoided.
- Reply API failures surface as warnings without failing a completed push.

### Negative & Failing Test Scenarios

- Pre-existing, minor, or out-of-diff thread triggers zero engine calls and zero file edits (AC2, AC3).
- Reply-only thread in a zero-fix run: reply posted with marker, repo untouched, thread remains open, summary posted (AC4, AC5, AC7, AC8).
- Second auto-fix run on an already-replied open thread: skipped as `already-replied` with zero engine calls (AC2).
- Mixed run with build failure after fixes: zero replies posted, zero threads resolved, zero pushes (AC6).

### Validation commands

- `node .agents/skills/sdw-spec/scripts/validate_spec.cjs --mode=authoring .sdw/specs/00008-steward-scoped-auto-fix-outcomes.md`
- `npm test`
- `npm run build`

## Memory Reconciliation

- Consulted: `sdw-memory query` returned no relevant traps (spec-memo 0 hints, memory-traps/files/constitution skipped; history covers spec 00001 only).
- Fixed by this spec: n/a because no consulted trap matches this area.
- Not fixed: n/a because no consulted trap matches this area.
