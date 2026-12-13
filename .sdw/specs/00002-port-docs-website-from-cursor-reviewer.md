---
id: null
slug: 00002-port-docs-website-from-cursor-reviewer
title: "Port documentation website from cursor-reviewer"
source: local
type: feature
priority: medium
status: implemented
specDate: 2026-12-13
---
# Specification — Port documentation website from cursor-reviewer

## Description

Port the single-page documentation website that `jpolvora/cursor-reviewer` publishes via GitHub Pages (`jpolvora.github.io/cursor-reviewer`) into this repository as `jpolvora.github.io/agentic-code-reviewers`, rebranded for the multi-engine runner. The source implementation is four files: `docs/index.html` (513 lines: About, How It Works, Installation & CI, Skill Catalog sections plus a skill-preview modal), `docs/assets/css/style.css` (685 lines), `scripts/build-site.js` (194 lines: regenerates the catalog markup in `docs/index.html` from `.agents/skills/*/SKILL.md` frontmatter), and `.github/workflows/deploy-site.yml` (42 lines: on push to `main`, regenerates the catalog and commits `docs/` back with `[skip ci]`). This repository currently has the engineering docs in `docs/*.md` but no published site — the gap identified when comparing the two repositories.

The port is an adaptation, not a copy: the source site describes only the `cursor-sdk` engine and catalogs the old homegrown skills (`spec-to-pr`, `megabrain`, `solve-pr`, …) under Portuguese category titles, with hardcoded slug lists in `build-site.js`. This repository's catalog source is the pinned SDW skill set under `.agents/skills/` (`sdw-*`, `ws-memo`), its content must describe all three engines (`cursor-sdk`, `opencode`, `opencode-v2`), and its text must be English-only per the repository policy in `AGENTS.md`.

### Design Intent

Restore the discoverability that was lost in the fork from `cursor-reviewer` to `agentic-code-reviewers`, without adding a site framework or runtime dependency: keep the static single template plus a Node.js standard-library generator script, so the catalog is regenerated from the installed skills and cannot silently drift from `.agents/skills/`. The Markdown docs under `docs/` remain the source of truth for engineering detail; the site is a landing page that links into them.

### Prior Work Sweep

- Source site in `jpolvora/cursor-reviewer`: `docs/index.html`, `docs/assets/css/style.css`, `docs/.nojekyll`, `scripts/build-site.js`, `.github/workflows/deploy-site.yml`.
- This repository: `docs/index.md` (lean doc index with sections 1–12), `docs/workflows.md`, `docs/flow-analysis.md`, `docs/auto-fix.md`, `docs/faq.md`, `docs/score_calc.md`, `docs/two-phase-execution-model.md` — no `docs/index.html`, no `docs/assets/`, no site workflow.
- `.agents/skills/` installed set: `sdw-batch`, `sdw-changelog`, `sdw-code-review`, `sdw-config`, `sdw-doctor`, `sdw-fixer`, `sdw-memory`, `sdw-retro`, `sdw-router`, `sdw-rules`, `sdw-run`, `sdw-security-checks`, `sdw-ship-pr`, `sdw-spec`, `ws-memo` (pinned via `skills-lock.json`).
- `AGENTS.md` documentation-sync rule: user-visible changes must update `README.md`, `AGENTS.md`, and `docs/` in the same change set.

## Acceptance Criteria

- AC1: The system shall publish a single-page site from `docs/index.html` with About, How It Works, Installation & CI, and Skill Catalog sections.
- AC2: The site shall load its presentation from `docs/assets/css/style.css`.
- AC3: The `docs/` directory shall contain a `.nojekyll` file so GitHub Pages serves the site without Jekyll processing.
- AC4: When `scripts/build-site.js` is executed, the system shall regenerate the Skill Catalog section of `docs/index.html` from the frontmatter of `.agents/skills/*/SKILL.md`.
- AC5: The generated catalog shall contain one card per installed skill directory that contains a `SKILL.md` file.
- AC6: The generated catalog shall display each skill's name, description, and version read from its `SKILL.md` frontmatter.
- AC7: The total-skills badge in `docs/index.html` shall equal the number of generated catalog cards.
- AC8: The site content shall describe the three engines `cursor-sdk`, `opencode`, and `opencode-v2`.
- AC9: The generated site shall contain no legacy `CURSOR_REVIEWER_` environment variable names.
- AC10: When a push to `main` occurs, the deploy workflow shall run `scripts/build-site.js` under Node.js 22.
- AC11: If catalog regeneration changes `docs/`, then the deploy workflow shall commit the regenerated files with a `[skip ci]` message.
- AC12: If the `.agents/skills/` directory is missing, then the build script shall exit with a non-zero status and an error message.
- AC13: The automated test suite shall cover catalog regeneration, the badge count, and the absence of legacy identifiers in the generated site.

## Notes

- Source files to port and adapt: `docs/index.html`, `docs/assets/css/style.css`, `docs/.nojekyll`, `scripts/build-site.js`, `.github/workflows/deploy-site.yml` (from `jpolvora/cursor-reviewer`).
- `scripts/build-site.js` must use only the Node.js standard library (`node:fs`, `node:path`, `node:url`), matching the repository's zero-runtime-dependency guarantee; it is build tooling, not a runtime dependency.
- Catalog categories must be rewritten for this repository's skill set (the source script hardcodes old slugs such as `spec-to-pr`, `megabrain`, `solve-pr` and Portuguese titles). Suggested grouping: Workflow & Delivery (`sdw-spec`, `sdw-run`, `sdw-batch`, `sdw-code-review`, `sdw-fixer`, `sdw-ship-pr`), Governance & Quality (`sdw-rules`, `sdw-router`, `sdw-config`, `sdw-doctor`, `sdw-security-checks`, `sdw-changelog`, `sdw-retro`), Memory (`sdw-memory`, `ws-memo`). Skills not in any list fall into a general group, preserving the source script's fallback behavior.
- The source deploy workflow pins `actions/checkout@v4` and Node 20; this repository requires Node `>=22.13`, so the ported workflow must use Node 22 and current action majors consistent with the existing workflows in `.github/workflows/`.
- Site copy must be English-only and must link to the existing Markdown docs (`docs/workflows.md`, `docs/auto-fix.md`, `docs/flow-analysis.md`, `docs/faq.md`) instead of duplicating them; links to the repository must use `jpolvora/agentic-code-reviewers`.
- Files expected to change: new `docs/index.html`, `docs/assets/css/style.css`, `docs/.nojekyll`, `scripts/build-site.js`, `.github/workflows/deploy-site.yml`, new `test/docs-site.test.ts`; plus a site link in `README.md` and `docs/index.md`.
- GitHub Pages must be enabled for the repository with source = deploy from branch `main`, folder `/docs` (repository setting, maintainer action — not expressible in code). The workflow's commit-back behavior mirrors the source: Pages serves the committed `docs/` tree.
- Keep the runner, prompts, gates, and workflows for code review unchanged; this spec touches documentation publishing only.

## Out of Scope

| Feature | Reason |
|---------|--------|
| Porting the old homegrown skill catalog entries (`megabrain`, `solve-pr`, `spec-to-pr`, …) | Those skills were replaced by the pinned SDW skill set; the catalog must list only skills actually installed under `.agents/skills/`. |
| Publishing via a Pages build artifact (`actions/deploy-pages`) | The source site publishes from the committed `docs/` folder; changing the publishing model would diverge from parity without user benefit. |
| Migrating or rewriting the Markdown docs under `docs/` | They are the site's linked source of truth and already satisfy the documentation-sync rule. |
| Enabling GitHub Pages in repository settings | A maintainer-only repository setting; the spec delivers the workflow and files that make the site publishable. |
| Reviving `megabrain` / `code-review-self` as IDE skills | Separate feature (own spec if wanted); this spec covers the website only. |
| Translating the site to Portuguese | Repository policy is English-only for all documentation and LLM-facing content. |

## Assumptions & Open Questions

| Assumption | Chosen default | Rationale | Confirmed |
|------------|----------------|-----------|-----------|
| Publishing model | GitHub Pages from branch `main`, folder `/docs`, with the workflow committing regenerated `docs/` back (`[skip ci]`) | Exact parity with the source site; no artifact pipeline to maintain. | n |
| Generator scope | Port `build-site.js` and rewrite its hardcoded categories/slugs for the SDW skill set | The source script's slug lists and Portuguese titles do not exist in this repository. | n |
| Client-side Markdown rendering | Keep the source template's CDN `marked` script for the skill-preview modal | Minimal port; removing it would require redesigning the modal. Revisit only if the maintainer objects. | n |
| Site language and links | English-only copy linking to `docs/*.md` and `jpolvora/agentic-code-reviewers` | Enforced by the English-only policy and documentation-sync rule in `AGENTS.md`. | y |
| Node version in the deploy workflow | Node 22 | Repository engines field requires `>=22.13`; the source workflow's Node 20 pin must not be copied. | y |

## Definition of Ready (DoR)

| Readiness Item | Requirement | Verification Method |
|----------------|-------------|---------------------|
| Specification schema | YAML frontmatter and EARS acceptance criteria valid | `node .agents/skills/sdw-spec/scripts/sdw_spec.cjs validate <spec> --mode=authoring` |
| Source site inventory | Source files, sections, and workflow behavior identified | Read `cursor-reviewer` `docs/index.html`, `scripts/build-site.js`, `.github/workflows/deploy-site.yml` |
| Installed skill set | Catalog source directories enumerated | `ls .agents/skills/` and read one `SKILL.md` frontmatter per skill |
| Target gaps | Absence of `docs/index.html`, `docs/assets/`, and site workflow confirmed | File-system check of `docs/` and `.github/workflows/` |

## Validation & Observation Notes

### Telemetry & Observable Signals

- `node scripts/build-site.js` prints the number of registered skills and exits `0` on success.
- The regenerated `docs/index.html` catalog card count equals the badge number and the number of `.agents/skills/*/SKILL.md` files.
- `npm test` runs the new docs-site tests; `npm run build` still succeeds (site files are not part of the TypeScript build).
- After merge, the deploy workflow run on `main` is visible in GitHub Actions and the site responds at `https://jpolvora.github.io/agentic-code-reviewers/`.

### Negative & Failing Test Scenarios

- Running `scripts/build-site.js` against a tree without `.agents/skills/` exits non-zero with a descriptive error (AC12).
- A skill directory without `SKILL.md` produces no catalog card and does not break regeneration.
- A `SKILL.md` with missing `name`/`description`/`version` frontmatter falls back to slug, `No description provided.`, and `1.0` instead of crashing.
- The generated HTML contains no `CURSOR_REVIEWER_` strings (AC9); the docs-site test fails if a legacy identifier is reintroduced.
