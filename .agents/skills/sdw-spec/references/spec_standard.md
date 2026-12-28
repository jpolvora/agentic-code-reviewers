# SDW Specification Standard & Formatting Reference

Canonical specification format and schema rules for Spec-Driven Workflow (SDW).

## 1. YAML Frontmatter

Every specification must begin with YAML frontmatter containing the standard required keys, plus the optional `type` and `priority` keys:

```yaml
---
id: null                  # Remote tracker issue/work item ID (string or null)
slug: 00001-feature-name  # Format: NNNNN-<kebab-case-name>
title: "Feature Title"    # Quoted human-readable title
source: local             # One of: 'local' | 'github' | 'azure-devops'
type: feature             # Optional: 'feature' (default) | 'bugfix' | 'task'
status: draft             # One of the 5 spec statuses (see section 5)
specDate: 2026-10-19      # ISO date (YYYY-MM-DD)
---
```

`status` is the authoring state, not an implementation order. A missing key or an unknown value fails validation.

`type` is an optional frontmatter key with allowed values `bugfix`, `feature`, and `task`, defaulting to `feature` when omitted for complete backward compatibility. Unrecognized type values fail validation.

`priority` is an optional key with a closed enum of `low`, `mid`, `high`, and `urgent`; an unknown value fails validation, and an absent key reads as `mid` so existing specifications stay valid. `sdw-spec list --order=priority` renders the resulting rank (urgent > high > mid > low).

## 2. Prefix Convention (Local Sequential, SCM Derived)

Every specification filename and frontmatter `slug` starts with a numeric prefix of **at least five digits** (`00001`, `00002`, ..., or a wider derived prefix). The prefix is presentation and ordering only; it is never identity by itself.

### Local (non-SCM) specifications

- `sdw-spec new` keeps sequential allocation: scan `{specsDir}` and `index.specs.md` for existing local specifications matching `/^(\d{5,})-/`, take the highest local integer plus one, defaulting to `00001`.
- Skip any candidate prefix already used by an on-disk specification or registry row, including derived SCM prefixes present in the same `{specsDir}`; derived SCM prefixes are never reused and never push the local counter.
- Both the file name (`{specsDir}/NNNNN-{slug}.md`) and frontmatter `slug` incorporate the prefix.

### SCM-backed (imported) specifications

- `sdw-spec import` derives the prefix deterministically from `(source, provider id)` instead of local max+1, so two clones importing different issues from the same base get different prefixes and never collide.
- Provider ids are numeric and zero-padded to at least five digits; when the id needs more digits the prefix widens with all digits retained (for example GitHub issue `123456` -> `123456`). Azure DevOps prefixes the zero-padded id with the source discriminator `9` (for example work item `90` -> `900090`, `123456` -> `9123456`) so equal numeric ids from different providers never share a prefix.
- Identity is `(source, sourceIssue)` for SCM specifications and the slug for local specifications. Dedupe and registry grouping use that identity; two different SCM identities (or two different local specs) sharing a prefix fail closed with the named `DuplicatePrefixCollisionError` naming the conflicting files, never merging registry rows. A local spec and one SCM spec may share a numeric prefix because their identities and filenames differ.
- Re-importing the same `(source, sourceIssue)` reuses or refuses the existing specification file instead of creating a second file or row. Already-delivered specification filenames and registry rows are never renamed or renumbered.

### Spec revisions

- The prefix and base slug are stable for the life of a specification.
- Revisions insert a `vNN` marker after the prefix: `00036-my-feature.md` (v00), then `00036-v01-my-feature.md`, `00036-v02-my-feature.md`.
- The original v00 file stays untouched when a revision is written.
- Older revisions stay on disk as history and remain valid spec files.
- `index.specs.md` points to the latest revision only (one row per prefix+slug group).
- `sdw-spec update` writes a new revision by default and only overwrites the latest file in place with an explicit overwrite flag (`--force`).

## 3. Canonical Specification Format

Every specification uses one title-led format with two implicit areas in one file:

```markdown
---
id: "42"
slug: 00042-feature-name
title: "Full human-readable feature title"
source: local
type: feature
status: draft
specDate: 2026-12-15
---

# Full human-readable feature title

Plain human prose covering goal, why, user-visible change, scope, out of scope, and human-owned decisions.

## Implementation Plan

The executor brief: ordered steps with `Done when:` gates, exact files and symbols, EARS acceptance criteria, invariants and edge cases, negative scenarios, and exact validation commands.
```

- **Title:** the full human-readable title is the first non-empty line after the frontmatter as `# <title>`. The frontmatter `title` and the H1 must match exactly after quote stripping, and SDW imposes no character limit or truncation (`title-missing`, `title-not-first`, `title-mismatch`).
- **Human area:** all content between the H1 title and `## Implementation Plan`. It is plain human prose and introduces no normative statement of its own.
- **Agent area (`## Implementation Plan`):** all content after the exact heading `## Implementation Plan`. It is the executor brief and is normative on conflict with the human area.
- **Area detection:** `validate_spec.cjs` uses one fence-aware canonical parser. Heading-like lines inside fenced code blocks are ignored for format detection. A canonical specification carries exactly one H1 first and exactly one `## Implementation Plan`; a missing title or plan (`title-missing`, `title-not-first`, `title-mismatch`, `plan-missing`), a retired heading (`area-legacy-heading`), or a near-miss plan heading such as `## Implementation plan` or `## Implementation Details` (`area-malformed`) fails closed with no single-layer or legacy fallback. Empty or incomplete areas fail with the per-area codes (`area1-empty`, `area1-content`, `area2-empty`, `area2-steps`, `area2-done-when`, `area2-files`, `area2-acceptance-criteria`, `area2-invariants`, `area2-negative`, `area2-validation`).
- **Single-source rule:** normative acceptance criteria live once, in the agent area. The human area must not duplicate the EARS list (`single-source` defect).
- **Precedence:** the agent area is normative on conflict. A conflict surfaces as a specification defect (`area-conflict`) in authoring validation rather than passing silently.
- **Closure sections:** ordered steps with `Done when:` gates, exact files and symbols, `### Prior Work Sweep` for tracker sources (`github` or `azure-devops`), EARS criteria, `## Invariants & Edge Cases` covering producers, consumers, ordering keys, legacy data, and multi-attempt sequences, `### Negative scenarios`, `### Validation commands`, and the final `## Memory Reconciliation` (Consulted / Fixed by this spec / Not fixed, each allowing `n/a because <reason>`) all live inside the agent area.
- **Risk traceability:** every testable bullet under `### Negative scenarios` and `## Invariants & Edge Cases` references at least one declared `AC<n>` or carries a `waived because <reason>` marker, otherwise authoring validation fails closed (`negative-unmapped` / `invariant-unmapped`); a bullet citing an `AC<n>` id not declared in the specification acceptance criteria fails closed (`negative-unknown-ac` / `invariant-unknown-ac`) naming the bullet and the unknown AC id, even when it also cites a declared AC id. Mapped bullets receive deterministic ids in document order (`NS1`..., `INV1`...) and become verification obligations: task prompts carry them by cited AC, `task finish` (full and turbo) requires a resolvable project-relative pointer in `riskEvidence` per mapped risk, the Step 5 judge prompt renders them beside the acceptance criteria with a per-risk verdict, and the Step 7 reviewer brief requires reporting any mismatch with the implementation or tests.
- **Scaffolding:** `sdw-spec new` / `import` scaffolds (`spec_creator.cjs` `synthesizeCanonicalSpec()`) emit the canonical shape, ready for refine authoring. On `sdw-spec import`, optional retro candidate `invariantsTouched` and `knownConsumers` hints from `--candidate`, the repeated hint flags, or the fetched item are lifted verbatim into the `## Invariants & Edge Cases` section; untouched scaffold prompts are flagged as `invariants-scaffold`.

### Test-suite classification in specifications

Every specification that declares tests classifies each one into one of the two suites before naming its path:

- **Classification rule:** if a test would still be valid after rewriting the implementation without changing the external contract, it belongs in the top-level product validation suite (`tests/`); otherwise it is a change-scoped spec conformance test under `tests/conformance/{specSlug}/`.
- **Declaration:** specs declare durable regression tests in top-level `tests/` and conformance-only validation tests under `tests/conformance/{specSlug}/`. No specification directs spec-scoped validation tests into the top-level product suite.
- **Execution:** the product validation suite is what the configured product test command (`npm test`, `node --test tests/*.test.cjs`), Step 4 product selection, the Step 8 ship gate, and CI execute; product discovery and affected-test selection exclude `tests/conformance/**`. The active spec's conformance files run only through the deterministic conformance command (`verification.conformanceTestCommand`, default `node --test {files}`), recorded at Step 4 as `gates.conformance` and at Step 8 beside the product `tests` gate.
- **Disposition:** the delivery/cleanup flow dispositions every conformance file before Step 8 passes: each is promoted into top-level `tests/` as a durable product regression test or retired (removed), and the delivery evidence names the promoted and retired files. The pre-PR `conformance-disposition` gate fails closed while undisposed files remain under `tests/conformance/{specSlug}/`.
- **Corpus audit and ceiling (spec 00434):** the top-level product suite is a capped, classified corpus, not an append-only archive. `node skills/sdw-run/scripts/conformance_tests.cjs audit` deterministically reports every top-level `tests/*.test.cjs` file and every identified `test()` case with a `keep`, `consolidate`, `replace-with-durable-contract-test`, or `retire` decision plus rationale and owning contract/spec; per-file overrides may be recorded in `tests/test-corpus-classification.json`. Specifications that add, move, or retire top-level tests shall cite the audit counts, disposition every legacy candidate (spec-numbered name or explicit spec reference predating the two-suite feature) with an explicit durable-contract keep rationale or a retire/replace disposition naming the surviving durable suite, and keep the suite at or below 100 files and 1,938 `test()` calls; `audit --check` exits 1 while any candidate is unexplained or the ceiling is breached. Removing a test with unique assertions requires an equivalent surviving product-contract assertion or a documented obsolete/duplicate rationale, so security, gate-record, schema, packaging, site, and conformance coverage is never dropped silently.

### Rewriting a pre-change specification

Pre-change specifications are invalid until rewritten; there is no automatic script migration and no legacy fallback. When the user orders `rewrite the spec using the dual-layer spec format`, `sdw-spec` dispatches a fresh authoring subagent using the `refine` role pointed at the entire existing specification and this standard. The author reads every section and rewrites the whole document in the canonical format while preserving intent, decisions, and acceptance criteria. The host writes the rewritten document through its normal file tools and runs `sdw-spec sync`; the validator is the pass/fail gate.

### Preparation and refine authoring (`new` / `import`)

Preparation (deterministic plumbing in `spec_creator.cjs`) and authoring (LLM work) are separate steps:

- `sdw-spec new` and `sdw-spec import` prepare the specification file and register it as `draft` with validation `FAIL`. Preparation preserves each source checklist item verbatim in the `## Acceptance sketch` section, in source order, and fabricates no acceptance criteria; an item without a checklist gets an empty sketch, never a default criterion. A prepared `new`/`import` scaffold carries only the named pending-authoring findings `area2-acceptance-criteria` and `acceptance-criteria`, plus the tracker `invariants-scaffold` warning; any other authoring finding is a generator defect refused before the file, registry row, or remote issue is written, and EARS authoring stays with the refine role.
- When a host agent executes the `sdw-spec` import or new skill step, it shall dispatch a fresh authoring subagent using the model and effort configured for the `refine` role in `llmConfig`. Point the authoring subagent at `references/spec_standard.md` (this file), the prepared specification file, and the fetched source. The author writes the title-led human prose and the `## Implementation Plan` agent area (ordered steps with `Done when:` gates, exact files and symbols, EARS acceptance criteria in checklist order, invariants, negative scenarios, validation commands), replacing the Acceptance sketch, and invents no scope beyond the source.
- The host then runs `validate_spec.cjs --mode=authoring`. Failures go back to the authoring step for correction; the registry records `PASS` only after authoring validation passes (for example through `sdw-spec sync`). Until refine authoring completes, the verbatim Acceptance sketch is the fallback content and no criterion is fabricated.

## 4. EARS Syntax Patterns

Acceptance criteria must strictly match one of the 5 Easy Approach to Requirements Syntax (EARS) patterns:

| Pattern | Template | Example |
|---|---|---|
| **Ubiquitous** | `The <system> shall <response>` | `The system shall maintain a centralized specification index at {specsDir}/index.specs.md.` |
| **Event-driven** | `When <trigger>, the <system> shall <response>` | `When the list subcommand is executed, the system shall display all specifications.` |
| **State-driven** | `While <state>, the <system> shall <response>` | `While a specification is marked archived, the system shall prevent execution.` |
| **Optional-feature** | `Where <feature>, the <system> shall <response>` | `Where a status filter is passed via --status, the system shall restrict output.` |
| **Unwanted-behavior** | `If <trigger>, then the <system> shall <response>` | `If the index file already exists, then the system shall preserve existing records.` |

## 5. Spec Status

The header `status:` records where the specification is in its authoring life. It never authorizes implementation.

| Status | Meaning | Registry row |
|---|---|---|
| `draft` | Needs refinement or grilling. | `pending` |
| `awaiting-approval` | Grilled and coherent; waiting for the maintainer's sign-off. | `pending` |
| `ready-to-implement` | Approved; implementation may be ordered explicitly. | `pending` |
| `implemented` | Delivered and verified. | `completed` |
| `abandoned` | Dropped but kept for the record. | `archived` |

Allowed transitions: `draft` -> `awaiting-approval` -> `ready-to-implement` -> `implemented`; `abandoned` is reachable from any state and may be revived to `draft`. `sdw-spec status` refuses undefined transitions unless `--force` is passed.

The registry `Status` column stays the lifecycle value (`pending`, `completed`, `archived`). `sync` reconciles the registry only; it never rewrites the header.

`priority` ranks authored work; it is not an implementation order. An explicit maintainer implementation order always overrides the computed priority order.

## 6. Focus, Splitting & Grilling

- Default unit: **one feature per spec**.
- If the draft spans multiple domains, areas, or groups of modifications, split it **by feature** before writing behaviour ACs. One spec per independently deliverable area.
- A spec that needs more than roughly 15 ACs is a split signal.
- Grilling is optional. When used, it follows the round-based frontier rule: ask the whole set of questions whose prerequisites are settled, never ahead of them, and stop when the frontier is empty.
- Grilling records answers in `## Assumptions & Open Questions` (`Confirmed: Yes`) and in the ACs; it writes no implementation files.
- After grilling, move the header to `awaiting-approval`. Only maintainer sign-off moves it to `ready-to-implement`.
- Full protocol: [`grilling.md`](grilling.md).
