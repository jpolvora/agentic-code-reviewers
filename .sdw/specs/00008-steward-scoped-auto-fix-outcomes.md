---
id: null
slug: 00008-steward-scoped-auto-fix-outcomes
title: "Steward-scoped auto-fix outcomes"
source: local
type: feature
status: draft
specDate: 2027-01-01
priority: mid
---

# Steward-scoped auto-fix outcomes

Goal: give every auto-fix thread a legible outcome — fixed, reply-only, or skipped with a reason — scoped to what this runner can safely do.
Why: today skipped threads are silent, design-level requests get no response, and pre-existing or minor threads can consume fix effort meant for introduced defects.
User-visible change: auto-fix summaries list fixed, replied, and skipped threads with reason codes, and large/design threads receive an explanatory reply instead of silence.
Scope: a per-thread outcome taxonomy in the fix contract, deterministic pre-filtering by origin/kind and diff membership, a provider reply capability, and summary reporting.
Out of scope: a Claude-Steward-style watch loop, fixing failing CI checks or merge conflicts, and merging the base branch into the PR.
Human-owned decisions: which reason codes exist, and whether minor threads are skipped by default.

### Design Intent

Claude Steward's transferable lesson (issue #35) is scoping discipline, not its hosted watch loop: act only when the cause sits inside the PR, answer instead of pushing for large/design requests, and make progress legible. This runner has no check-fixing or base-merging surface, and building one would change its trust profile, so those parts are deliberately rejected here. What remains is a policy layer over the existing cooperative fix loop: the subagent contract (`skills/AUTO_FIX.md`) gains a per-thread outcome (`fixed | reply-only | skipped` with a reason code), deterministic pre-filters spend no agent calls on out-of-scope threads, and reply-only outcomes post a thread reply without touching files or resolving anything. All existing protections — deterministic line-modified verification, build gate before resolution or push — stay untouched.

## Implementation Plan

### Steps

1. Extend the auto-fix contract in `skills/AUTO_FIX.md` and `skills/COOPERATIVE_FIX.md`: each thread returns an outcome of `fixed`, `reply-only`, or `skipped` plus a reason code (`design-level`, `cause-outside-diff`, `pre-existing`, `minor`, `unsafe-fix`); reply-only outcomes carry drafted reply text.
   Done when: prompt contract tests in `test/autofix.test.ts` assert the outcome fields parse and unknown codes are rejected.
2. Add deterministic pre-filtering in `runAutoFixFlow` (`src/orchestrator/autofix-runner.ts`): threads classified `pre-existing` or `minor` by spec 00006 markers, and threads whose file is outside the current PR diff, become `skipped` outcomes before any subagent call.
   Done when: tests prove zero engine calls for pre-filtered threads and normal flow for introduced important threads.
3. Generalise the existing GitHub resolution-reply mechanism (`src/provider/github.ts`) into a provider capability `replyToThread` in `src/provider/types.ts`, implemented for GitHub and Azure DevOps; the runner posts reply-only texts only after the cooperative build gate and push succeed.
   Done when: provider tests cover reply success/failure and the no-push-before-reply ordering on the failure path.
4. Report outcomes in `buildAutoFixSummary`: separate Fixed, Replied, and Skipped sections with reason codes, replacing today's resolved-only accounting.
   Done when: summary snapshot tests cover a mixed-outcome run in dry-run and pipeline modes.

Exact files and symbols: `src/orchestrator/autofix-runner.ts` `runAutoFixFlow` and `buildAutoFixSummary`, `skills/AUTO_FIX.md`, `skills/COOPERATIVE_FIX.md`, `src/provider/types.ts` `PlatformProvider`, `src/provider/github.ts` resolution reply, `src/provider/azuredevops.ts`, `src/ado/types.ts` `ActiveThreadInfo`.

## Acceptance Criteria

- AC1: The auto-fix contract shall return a per-thread outcome with a reason code for every active thread considered.
- AC2: If a thread is classified pre-existing or minor, then the system shall skip it without an engine call and record the reason.
- AC3: If a thread's file is outside the current PR diff, then the system shall skip it and record a cause-outside-diff reason.
- AC4: When a thread outcome is reply-only, the system shall post the drafted reply and shall not modify files or resolve that thread.
- AC5: The auto-fix summary shall list fixed, replied, and skipped threads with their reason codes.

## Invariants & Edge Cases

- Producers: deterministic pre-filters and per-file subagents both produce outcomes; `runAutoFixFlow` is the single aggregation point (AC1, AC2).
- Consumers: providers receive replies only through the new capability; thread resolution still flows through `resolvePullRequestReviewThreads` unchanged (AC4).
- Ordering keys: replies post only after commit, build, resolution, and push all succeed, so a failed build produces no partial-fix claims on the PR (AC4).
- Legacy data: threads posted before spec 00006 parse as introduced/important and keep today's behaviour (AC2).
- Multi-attempt sequences: mixed files apply replacements only for `fixed` threads, with the existing line-modified verification deciding resolution per thread (AC4).
- A reply-only thread left unresolved must not block the push of fixed threads in the same run; the summary makes its open state explicit (AC5).

## Out of Scope

| Feature | Reason |
|---------|--------|
| Watch loop, check fixing, conflict merging | Hosted-steward surface this runner deliberately lacks |
| Base-branch merge option | Changes push trust profile without evidenced consumer demand |
| Flaky-check rerun | No CI-check ingestion in the runner; build-gate failure stays a hard stop |
| Disable-marker / label control surface | Workflow layer owns enablement today; revisit with demand |
| Replying to non-file human threads | Needs provider thread enumeration beyond bot file threads |

## Assumptions & Open Questions

| Assumption | Chosen default | Rationale | Confirmed |
|------------|---------------|----------------|-----------|
| Minor threads in auto-fix | Skipped by default | Fix spend belongs on introduced important defects first | n |
| Reply posture on build failure | No replies posted | Claims on the PR must match what actually shipped | y |
| Design-level classification | Subagent judgement with reason code | No deterministic size/design classifier exists | n |

## Definition of Ready (DoR)

| Readiness Item | Requirement | Verification Method |
|----------------|-------------|---------------------|
| Cooperative gate understood | Commit, build, resolve, push ordering and abort paths reviewed | Inspection of `runAutoFixFlow` |
| Reply mechanism precedent found | GitHub resolution reply can be generalised | Inspection of `src/provider/github.ts` |
| Classification dependency clear | Spec 00006 markers supply origin/kind to threads | Spec 00006 acceptance criteria |

## Validation & Observation Notes

### Telemetry & Observable Signals

- Summary sections for fixed, replied, and skipped threads with reason codes.
- Logs count pre-filtered threads and engine calls avoided.
- Reply failures surface as warnings without failing a successful push.

### Negative & Failing Test Scenarios

- Pre-existing thread receives no engine call and no file change (AC2).
- Reply-only thread: reply posted, file untouched, thread still open (AC4).
- Build failure after fixes: no replies, no resolutions, no push (AC4).

### Validation commands

- `node .agents/skills/sdw-spec/scripts/validate_spec.cjs --mode=authoring .sdw/specs/00008-steward-scoped-auto-fix-outcomes.md`
- `npm test`
- `npm run build`

## Memory Reconciliation

- Consulted: `sdw-memory query` for this batch returned no relevant traps (spec-memo 0 hints, file/constitution backends skipped); history hits only cover spec 00001.
- Fixed by this spec: n/a because no consulted trap matches this area.
- Not fixed: n/a because no consulted trap matches this area.
