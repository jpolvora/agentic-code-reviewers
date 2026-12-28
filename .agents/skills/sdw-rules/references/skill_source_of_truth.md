# Skill Source-of-Truth Map and Audit Standard

Canonical map for spec 00399. The deterministic checker is
`node skills/sdw-rules/scripts/sdw_rules.cjs audit-skills [--json] [--root <dir>]`:
exit `0` when every skill is within budget, passes the explicit-step rubric,
and has no unallowlisted semantic duplicate; exit `1` otherwise. Output is
sorted (skills, then normalized duplicate text, then locations), so repeated
runs are byte-identical for the same tree.

## Budgets (Tier 1 context cost)

| Budget | Value | Applies to |
|---|---|---|
| `skillMdMaxLines` | 120 lines | every `SKILL.md` |
| `rulesSkillMdMaxLines` | 80 lines | `skills/sdw-rules/SKILL.md` |
| `skillMdMaxBytes` | 32768 bytes | every `SKILL.md` |
| `skillMdMaxWords` | 4000 words | every `SKILL.md` (verbosity proxy) |
| `duplicateMinChars` / `duplicateMinWords` | 80 chars / 8 words | a normalized instruction line is a duplication candidate only at or above both |

References, templates, and scripts are inventoried (files, lines, bytes,
words per group) but carry no line budget: deterministic scripts are code,
not model context. Line counts use the same convention as `doctor`
(`content.split(/\r?\n/).length`).

## Explicit-step rubric (per `SKILL.md`)

A skill fails `audit-skills` when any item is missing. This is the AC6 gate:
shrinking a skill by weakening one of these items fails the audit instead of
passing silently.

| Item | Check |
|---|---|
| Intent | frontmatter `description:` is non-empty |
| Ordered steps | numbered list, `Step N` headings, or a `## Steps` section |
| Done-when gates | at least one `Done when:` gate |
| Exact commands | a backticked `node`/`npm` command, a bare `node ....cjs` line, or a `scripts/*.cjs` reference; `sdw-verify` is exempt (below) |
| Prohibitions | `never` / `must not` / `do not` / `forbidden` / `prohibited` present |
| Negative scenarios | a failure cue (`fail`, `stop`, `halt`, `error`, `missing`, `invalid`, `timeout`, `blocked`, decline, unreadable) present |

Exemption: `sdw-verify` is LLM-driven by contract (its `SKILL.md` states no
mandatory deterministic probe scripts). Its exact commands are the ordered
approval/probe steps. The exemption is recorded in
`SKILL_AUDIT_COMMAND_EXEMPT` in `skills/sdw-rules/scripts/sdw_rules.cjs`, so
it is auditable rather than silent. Every other skill must name exact
commands at the point of use.

## Source-of-truth map (detected duplicates)

Detection: normalized (markdown markers and emphasis stripped, lowercased,
whitespace collapsed) instruction lines in `SKILL.md`, `references/*.md`,
and `templates/*.md` that meet the duplication thresholds and appear in at
least two skills. Each finding reports locations (`file:line`), a
canonical-owner candidate, and a required action.

| Duplicated content | Canonical owner | Required action | Reason |
|---|---|---|---|
| Version directive: read `version` from `package.json`, render `v<version>`, never hardcode | `skills/sdw-rules/SKILL.md` (Tier 1 authoring standard) | `keep-intentionally` (`tier1-version-directive`) | `scripts/verify_skills.cjs` requires the directive in every `SKILL.md`; weaker models need it at the point of use. Removing copies would break the packaging contract, not deduplicate drift. |
| Dispatch model sentence: honor the resolved model passed in the dispatch envelope, or default to `current` | `skills/sdw-rules/SKILL.md` | `keep-intentionally` (`dispatch-model-envelope`) | High-stakes checklist repeated identically at each dispatch point so weaker models do not skip model resolution. |
| Any other long line repeated across skills (none on the current tree) | First location in sorted order, or `sdw-rules` when it is one of the owners | `deduplicate` | Move the rule to the canonical owner, replace other copies with a reference to it, keep the explicit checklist item at the point of use, and re-run the audit. If deliberate repetition is required, add an allowlist entry with a reason instead of weakening the check. |

Allowlist entries live in `SKILL_AUDIT_ALLOWLIST` in
`skills/sdw-rules/scripts/sdw_rules.cjs` (`id`, normalized `match`,
`canonicalOwner`, `action`, `reason`). There is no silent allowlist file:
changing the policy is a code change reviewed like any other.

## Authoring standard for refactors

1. Run `audit-skills` first; record the baseline (per-skill lines/bytes/words
   and duplicate groups) before editing.
2. Shrink by removing repetition and filler, never by removing intent,
   ordered steps, Done-when gates, exact commands, prohibitions, or negative
   scenarios. Point-of-use checklists stay explicit for weaker models.
3. Duplicated policy text moves to its canonical owner (above) and is
   replaced by a reference; machine-enforced boilerplate (version directive)
   stays and is allowlisted with its reason.
4. Verify with `audit-skills`, `doctor`, `scripts/verify_skills.cjs verify`,
   the focused tests for the touched skill, and `node --test
   tests/sdw_skills_audit.test.cjs`. `sdw-verify` fidelity is proven by the
   existing `tests/sdw_verify.test.cjs` suite against implemented code.
