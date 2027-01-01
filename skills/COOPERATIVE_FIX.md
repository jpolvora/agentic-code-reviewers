# Cooperative Fix Contract (Auto-Fix ↔ solve-pr)

**Normative shared document** between:

| Runtime | Where it lives | Mode |
|---------|-----------|------|
| **Auto-Fix CI** | `skills/AUTO_FIX.md` + `src/orchestrator/autofix-runner.ts` | `--auto-fix` / `auto-fix.yml` |
| **solve-pr IDE** | `.agents/skills/solve-pr/SKILL.md` | Manual invocation `/solve-pr` |

These runtimes are **independent** (no code import or coupling). This contract aligns **gates**, **response format**, and **order of operations** for cross-reading PR threads.

---

## Principles (Karpathy + AGENTS.md)

1. **Think before coding** — understand root cause before editing.
2. **Simplicity first** — minimal code that resolves the issue; no adjacent refactoring.
3. **Surgical changes** — only lines traceable to the thread's issue.
4. **Tests when material** — run `npm test` (or stack equivalent) before committing when the fix touches executable logic.

---

## Thread Scope

| Runtime | Scope |
|---------|--------|
| **Auto-Fix CI** | **All** open review threads with file+line. Analyzes the full description of each. |
| **solve-pr IDE** | **All** open review threads in the PR |

Do not close a thread without a corresponding fix listed explicitly (`resolvedThreads` in Auto-Fix).

---

## Order of Operations (Auto-Fix CI)

```
1. Fetch open threads (file+line)
2. Deeply analyze each description
3. Apply surgical fixes
4. git add + local commit (`fix(#N): auto-fix issues from review threads [threadId, ...]`)
5. Execute validation build (`npm test` / `npm run build` or `AGENTIC_CODE_REVIEWERS_AUTO_FIX_BUILD_COMMAND`; failure = exit ≠ 0)
6. git push — only if the build succeeds
7. Close each resolved thread with a detailed comment (root cause + what changed) — only after the push succeeds
8. Post drafted `reply-only` replies (mixed runs only, after push and resolution succeed)
9. Post detailed summary comment on PR (changed files, resolved threads with links, `<!-- auto-fix-summary -->`)
```

If step 5 (build) or 6 (push) fails: **do not resolve any threads and do not post reply-only replies**. Local commit preserved for manual inspection. If step 7 resolution is incomplete after a successful push, the fix is already on the remote — threads stay open for manual resolution, and no reply-only replies or summary are posted.

**Sequential Dual-Engine (CI):** if a previous engine using the legacy resolve-before-push order resolved threads but the push failed, the next engine attempts a **recovery push** of the pending local commit.

---

## Thread Response

All resolutions include the canonical marker:

```
<!-- resolution-reply -->
```

Body: **detailed explanation** from the agent (problem, root cause, change, why it resolves). Auto-Fix prefixes with `botTag` in the API.

---

## Structured Format (Auto-Fix Subagent)

JSON (`AUTO_FIX.md`):

- `replacements[]` — modified intervals in the file.
- `resolvedThreads[]` — `{ threadId, explanation }` per closed thread.
- `outcomes[]` — one per evaluated thread: `outcome` (`fixed`, `reply-only`, or `skipped`) plus a `reasonCode` (reason code). Valid reason codes: `design-level`, `cause-outside-diff`, `pre-existing`, `minor`, `unsafe-fix`, `already-replied`. A `reply-only` outcome carries drafted English `replyBody` text and changes no code; a `skipped` outcome records only its reason code. Unknown outcome or reason code values are rejected by the runner.

The runner records one outcome and reason code for every active thread evaluated. Deterministic pre-filters run before any engine call: `pre-existing` and `minor` threads (spec 00006 markers), `already-replied` threads (open thread already carrying a reply-only reply, unless a newer non-bot comment arrived), and threads whose file is outside `diffStats.allChangedFiles` (`cause-outside-diff`) are recorded as `skipped` with zero engine invocations. Legacy threads without origin/kind markers stay eligible as introduced/important. Reply-only replies are tagged with `<!-- auto-fix-reply-only -->` and leave the thread open; posting order relative to commit/build/push/resolution is governed by the auto-fix flow sections below.

---

## Intra-Review Context

| Field | Usage |
|-------|-----|
| `threadId` | API resolution |
| `filePath` | Anchored file |
| `lineNumber` | Review line |
| `description` | Full comment text (deep analysis) |
| `summary` | Short summary for reviewer tables |

---

## GitHub Token

`AGENTIC_CODE_REVIEWERS_GITHUB_TOKEN` → `GITHUB_TOKEN` → `GH_TOKEN`

PAT recommended for `resolveReviewThread`.
