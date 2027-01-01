'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { followUpRootFlag, resolveEffectiveEffort } = require('./harness_adapters.cjs');
const { DEFAULT_TEST_PATTERNS, isTestFile } = require('./evidence_validator.cjs');
const { WORKER_ENVIRONMENT_BLOCK } = require('./worker_environment.cjs');
const { renderTemplate, resolveDispatchIdentity, prependRoleBrief } = require('./prompt_templates.cjs');

// Spec 00102 (#132): regression test files added by the fixer for a finding
// fix are omitted from the fixer envelope targetFiles (derived from finding
// locations only), so the review fix scope fence must permit test files
// matching the configured test patterns, plus test/** additions, while
// still rejecting non-test files outside the envelope.
function resolveFixerTestPatterns(input) {
  let patterns = null;
  if (Array.isArray(input)) {
    patterns = input;
  } else if (input && typeof input === 'object' && Array.isArray(input.testPatterns)) {
    patterns = input.testPatterns;
  }
  const effective = [...((patterns && patterns.length > 0) ? patterns : DEFAULT_TEST_PATTERNS)];
  if (!effective.includes('test/**')) effective.push('test/**');
  return effective;
}

const DEFAULT_MODE = 'subagent';
const DEFAULT_MAX_ITERATIONS = 5;
const ALLOWED_MODES = ['subagent', 'cli', 'command'];
const SEVERITIES = ['critical', 'warning', 'info'];
const SEVERITY_ALIASES = { nitpick: 'info' };
// Spec 00504 AC1-AC3: adversarial runtime probe outcomes and the executable
// code extensions that require probe evidence on a passed review.
const PROBE_OUTCOMES = ['pass', 'fail', 'inconclusive'];
const EXECUTABLE_CODE_FILE = /\.(cjs|js|mjs|ts|sh)(?::\d+)?$/i;

function codeProbesRequired(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) return false;
  if (options.requireProbes === true) return true;
  const touchedFiles = Array.isArray(options.touchedFiles) ? options.touchedFiles : [];
  // Unquote before testing: a git C-quoted token ("src/caf\303\251-tool.cjs")
  // ends in '"' and would evade the $-anchored extension test even though
  // the decoded path is executable code. Producers now emit '-z' raw paths;
  // this guard covers any legacy quoted caller.
  return touchedFiles.some((file) => EXECUTABLE_CODE_FILE.test(normalizePath(unquoteGitPath(String(file || '').trim()))));
}

function normalizeSeverity(value) {
  const key = value === undefined || value === null ? '' : String(value).trim().toLowerCase();
  return SEVERITY_ALIASES[key] || key;
}

function normalizePath(p) {
  return p ? p.replace(/\\/g, '/') : '';
}

// Git C-quotes paths with non-ASCII or control bytes (core.quotePath):
// "src/caf\303\251-tool.cjs". Decode a fully-quoted token back to its raw
// UTF-8 path (octal escapes are UTF-8 bytes); anything else is verbatim.
function unquoteGitPath(value) {
  const raw = String(value === undefined || value === null ? '' : value);
  if (raw.length < 2 || raw[0] !== '"' || raw[raw.length - 1] !== '"') return raw;
  const inner = raw.slice(1, -1);
  if (!inner.includes('\\')) return inner;
  const escapes = { n: 10, t: 9, r: 13, b: 8, f: 12, v: 11, a: 7, '"': 34, '\\': 92 };
  const bytes = [];
  for (let i = 0; i < inner.length; i += 1) {
    if (inner[i] !== '\\' || i + 1 >= inner.length) {
      const ch = String.fromCodePoint(inner.codePointAt(i));
      for (const b of Buffer.from(ch, 'utf8')) bytes.push(b);
      i += ch.length - 1;
      continue;
    }
    const next = inner[i + 1];
    if (next >= '0' && next <= '7') {
      let oct = next;
      let j = i + 2;
      while (j < inner.length && oct.length < 3 && inner[j] >= '0' && inner[j] <= '7') { oct += inner[j]; j += 1; }
      bytes.push(parseInt(oct, 8) & 0xff);
      i = j - 1;
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(escapes, next)) bytes.push(escapes[next]);
    else for (const b of Buffer.from(next, 'utf8')) bytes.push(b);
    i += 1;
  }
  return Buffer.from(bytes).toString('utf8');
}

function normOpt(val) {
  if (val === undefined || val === null) return null;
  const s = String(val).trim();
  return s.length > 0 ? s : null;
}

function sandboxFenceFor(options = {}) {
  const cloneRaw = options.fenceRoot || options.cloneRoot || options.sandboxRoot || null;
  if (!cloneRaw) return null;
  try {
    const sandboxMod = require('./sandbox.cjs');
    return sandboxMod.sandboxFenceOptions({
      fenceRoot: cloneRaw,
      sourceRoot: options.sourceRoot || null
    });
  } catch (e) {
    return null;
  }
}

function pushRepositoryInstructions(lines, instructions) {
  if (instructions && instructions.trim()) {
    lines.push('## Repository Instructions (Project Authority)');
    lines.push(instructions.trim());
    lines.push('');
  }
}

// Mapped spec risks (spec 00420 AC6): negative scenarios and testable
// invariants produced by dag_planner.parseRiskObligations. Entries are
// normalized to {id, text}; anything unusable drops out.
function normalizeRiskEntries(risks) {
  if (!Array.isArray(risks)) return [];
  const normalized = [];
  for (const risk of risks) {
    if (typeof risk === 'string' && risk.trim()) {
      normalized.push({ id: risk.trim(), text: '' });
    } else if (risk && typeof risk === 'object' && typeof risk.id === 'string' && risk.id.trim()) {
      normalized.push({
        id: risk.id.trim(),
        text: String(risk.text || risk.bullet || '').trim().replace(/^(?:NS|INV)\d+\s*(?:\([^)]*\))?\s*:\s*/, '')
      });
    }
  }
  return normalized;
}

// Spec 00420 AC9: a specification that removes or renames a config role,
// key, or CLI token must trigger the retired-token sweep in the reviewer
// brief. Detection scans the rendered AC and risk text for a removal verb
// together with a token noun; riskless, removal-free briefs are unchanged.
function mentionsRemovedToken(values) {
  const corpus = (Array.isArray(values) ? values : [])
    .map((value) => String(value || ''))
    .join('\n')
    .toLowerCase();
  if (!corpus) return false;
  const removalVerb = /\b(remove|removes|removed|removing|rename|renames|renamed|renaming|retire|retires|retired|retiring|deprecate|deprecates|deprecated|deprecating)\b/;
  const tokenNoun = /\b(config|configuration|role|key|token|cli|command|flag)\b/;
  return removalVerb.test(corpus) && tokenNoun.test(corpus);
}

function pushTraps(lines, traps, heading) {
  if (Array.isArray(traps) && traps.length > 0) {
    lines.push(heading);
    traps.forEach(trap => {
      lines.push(`- **[${trap.slug || 'trap'}]:** ${trap.scenario || ''} -> ${trap.recommendation || trap.rule || ''}`);
    });
    lines.push('');
  }
}

/**
 * Resolves codeReview configuration settings (Spec 00076 AC1, AC2, AC16, Spec 00080 AC2/AC4).
 * Explicit llmConfig.reviewer wins over the legacy codeReview knobs, then "current".
 * Legacy knobs remain supported overrides. Command mode records the key without
 * changing dispatch behaviour.
 */
function resolveReviewConfig(config = {}, cliOverrides = {}) {
  const codeReview = (cliOverrides && typeof cliOverrides.codeReview === 'object' && cliOverrides.codeReview)
    ? cliOverrides.codeReview
    : ((config && typeof config.codeReview === 'object' && config.codeReview) ? config.codeReview : {});
  const rawMode = typeof codeReview.mode === 'string' ? codeReview.mode.trim().toLowerCase() : null;
  const mode = ALLOWED_MODES.includes(rawMode) ? rawMode : DEFAULT_MODE;

  let maxIterations = DEFAULT_MAX_ITERATIONS;
  if (cliOverrides && cliOverrides.reviewMaxIterations !== undefined) {
    const parsed = Number(cliOverrides.reviewMaxIterations);
    if (!isNaN(parsed) && parsed >= 1) maxIterations = Math.floor(parsed);
  } else if (codeReview.maxIterations !== undefined) {
    const parsed = Number(codeReview.maxIterations);
    if (!isNaN(parsed) && parsed >= 1) maxIterations = Math.floor(parsed);
  }

  let llmModel = null;
  let llmEffort = null;
  let llmSource = null;
  try {
    const effective = { ...(config || {}) };
    if (cliOverrides && cliOverrides.llmConfig && !effective.llmConfig) {
      effective.llmConfig = cliOverrides.llmConfig;
    }
    const llmMod = require('../../sdw-config/scripts/llm_config.cjs');
    if (llmMod && typeof llmMod.resolveLlmConfig === 'function') {
      const resolved = llmMod.resolveLlmConfig(effective, 'reviewer');
      if (resolved && typeof resolved === 'object') {
        llmModel = resolved.model;
        llmEffort = resolved.effort;
        llmSource = resolved.source;
      }
    }
  } catch (_) {
    // fall through to legacy
  }

  const model = llmModel || normOpt(codeReview.model);
  const requestedEffort = llmEffort || normOpt(codeReview.effort);
  const effortResolution = resolveEffectiveEffort(requestedEffort, model, config || {});

  return {
    mode,
    maxIterations,
    command: normOpt(codeReview.command),
    model,
    effort: effortResolution.effectiveEffort,
    requestedEffort: effortResolution.requestedEffort,
    effectiveEffort: effortResolution.effectiveEffort,
    llmSource: llmSource || null
  };
}

/**
 * Resolves directory and file paths for Step 7 code review and local fix loops.
 */
function normalizeReviewAttempt(attempt) {
  const parsed = Number(attempt);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : 1;
}

function resolveReviewPaths(options = {}) {
  const { slug, runId, targetRoot, stateDir, iteration = 1 } = options;
  const attempt = normalizeReviewAttempt(options.attempt);
  const baseDir = stateDir ? path.resolve(targetRoot, stateDir) : path.resolve(targetRoot, '.sdw', 'state');
  const reviewDir = slug && runId
    ? path.join(baseDir, slug, runId)
    : baseDir;

  const suffix = attempt > 1 ? `-attempt-${attempt}` : '';
  const promptFile = path.join(reviewDir, `step-7-review-round-${iteration}${suffix}.prompt.md`);
  const reportFile = path.join(reviewDir, `step-7-review-round-${iteration}${suffix}.report.json`);
  const fixPromptFile = path.join(reviewDir, `step-7-fix-round-${iteration}${suffix}.prompt.md`);
  const fixEvidenceFile = path.join(reviewDir, `step-7-fix-round-${iteration}${suffix}.evidence.json`);

  return {
    dir: reviewDir,
    attempt,
    promptFileAbs: promptFile,
    reportFileAbs: reportFile,
    promptFileRel: normalizePath(path.relative(targetRoot, promptFile)),
    reportFileRel: normalizePath(path.relative(targetRoot, reportFile)),
    fixPromptFileAbs: fixPromptFile,
    fixEvidenceFileAbs: fixEvidenceFile,
    fixPromptFileRel: normalizePath(path.relative(targetRoot, fixPromptFile)),
    fixEvidenceFileRel: normalizePath(path.relative(targetRoot, fixEvidenceFile))
  };
}

/**
 * Builds the dispatch envelope for the fresh-context reviewer subagent (Spec 00076 AC3-AC5, Spec 00080 AC3).
 * Carries the resolved llmConfig.reviewer model and effort.
 *
 * Spec 00184: callers pass llmConfig/config/availableModels from the config as
 * it read at this round's dispatch start; the loop re-resolves per round rather
 * than reusing an entry-time object, and a built envelope is never mutated.
 */
function buildReviewerEnvelope(options = {}) {
  const { slug, runId, targetRoot, stateDir, skillsRoot, reviewConfig = {}, iteration = 1 } = options;
  const attempt = normalizeReviewAttempt(options.attempt);
  const paths = resolveReviewPaths({ slug, runId, targetRoot, stateDir, iteration, attempt });
  const resolvedSkillsRoot = skillsRoot || 'skills';

  let llmRes = null;
  const effective = (options.config && typeof options.config === 'object') ? options.config : {};
  const merged = { ...effective };
  try {
    if (options.llmConfig && typeof options.llmConfig === 'object') {
      merged.llmConfig = options.llmConfig;
    }
    if (merged.llmConfig || merged.codeReview || merged.harness) {
      const llmMod = require('../../sdw-config/scripts/llm_config.cjs');
      if (llmMod && typeof llmMod.resolveLlmConfig === 'function') {
        llmRes = llmMod.resolveLlmConfig(merged, 'reviewer');
      }
    }
  } catch (_) {
    llmRes = null;
  }
  const hasExplicit = Boolean(
    (options.llmConfig && options.llmConfig.reviewer !== undefined) ||
    (options.config && options.config.llmConfig && options.config.llmConfig.reviewer !== undefined)
  );
  const model = hasExplicit && llmRes ? llmRes.model : (reviewConfig.model || (llmRes && llmRes.model) || null);
  const effort = hasExplicit && llmRes ? (llmRes.effort || reviewConfig.effort || null) : (reviewConfig.effort || (llmRes && llmRes.effort) || null);
  const requestedEffort = reviewConfig.requestedEffort || effort;

  // Spec 00080 AC8: unavailable configured model falls back to "current".
  let finalModel = model;
  try {
    const available = (options && Array.isArray(options.availableModels) && options.availableModels)
      || (options && options.config && Array.isArray(options.config.availableModels) && options.config.availableModels)
      || null;
    if (available && available.length > 0 && finalModel && finalModel !== 'current' && !available.includes(finalModel)) {
      const llmMod = require('../../sdw-config/scripts/llm_config.cjs');
      if (llmMod && typeof llmMod.applyModelFallback === 'function') {
        const fb = llmMod.applyModelFallback('reviewer', { model: finalModel, effort, source: null }, available);
        finalModel = fb.model;
      } else {
        console.warn(
          `[sdw-llm] Fallback: role "reviewer" requested model "${finalModel}" unavailable in active harness; using fallback source "current".`
        );
        finalModel = 'current';
      }
    }
  } catch (_) {
    // fallback must never fail the run
  }
  const explicitEffective = (options && options.effectiveEffort !== undefined)
    ? normOpt(options.effectiveEffort)
    : ((reviewConfig && reviewConfig.effectiveEffort !== undefined) ? normOpt(reviewConfig.effectiveEffort) : undefined);
  const effortResolution = resolveEffectiveEffort(requestedEffort, finalModel, merged);
  const finalEffort = explicitEffective !== undefined
    ? explicitEffective
    : effortResolution.effectiveEffort;

  const envelope = {
    type: 'review',
    role: 'code_reviewer',
    permissions: 'read_only',
    slug,
    runId,
    iteration,
    attempt,
    model: finalModel,
    effort: finalEffort,
    requestedEffort: requestedEffort || effortResolution.requestedEffort,
    effectiveEffort: finalEffort,
    skillsRoot: resolvedSkillsRoot,
    promptFile: paths.promptFileRel,
    reportFile: paths.reportFileRel,
    submitCommand: `node "${resolvedSkillsRoot}/sdw-run/scripts/sdw_run.cjs" review submit --run-id ${runId} --report ${paths.reportFileRel}${followUpRootFlag(targetRoot)}`
  };
  const fenceOpts = sandboxFenceFor(options);
  if (fenceOpts) {
    envelope.fenceRoot = fenceOpts.fenceRoot;
    envelope.sandboxRoot = fenceOpts.sandboxRoot;
    envelope.cwd = fenceOpts.fenceRoot;
    envelope.workingDir = fenceOpts.fenceRoot;
    envelope.sandboxFence = fenceOpts.fenceText;
  }
  return envelope;
}

/**
 * Synthesizes the reviewer prompt with read-only fencing, repository instructions,
 * memory traps, sdw-rules, and defect-class aggregation guidance (Spec 00076 AC4-AC7).
 */
function buildReviewerPrompt(options = {}) {
  const {
    slug,
    runId,
    skillsRoot = 'skills',
    diff = {},
    touchedFiles = [],
    acs = [],
    instructions = '',
    traps = [],
    iteration = 1
  } = options;

  const lines = [];
  lines.push(`# Code Review Brief: ${slug} (Round ${iteration})`);
  lines.push('');
  lines.push(`- **Run ID:** ${runId || 'unknown'}`);
  lines.push('- **Review Mode:** fresh_context_subagent');
  lines.push('- **Access Level:** strictly read-only (zero file mutations permitted)');
  lines.push('');
  const fenceOpts = sandboxFenceFor(options);
  if (fenceOpts) {
    lines.push(fenceOpts.fenceText);
  }
  lines.push(WORKER_ENVIRONMENT_BLOCK);
  lines.push('');
  lines.push(renderTemplate('reviewer-guardrails'));
  lines.push('');

  pushRepositoryInstructions(lines, instructions);

  lines.push(renderTemplate('reviewer-quality-standards', { SKILLS_ROOT: skillsRoot }));
  lines.push('');

  pushTraps(lines, traps, '## Active Project Traps & Invariants (sdw-memory)');

  if (Array.isArray(acs) && acs.length > 0) {
    lines.push('## Specification Acceptance Criteria');
    acs.forEach(ac => lines.push(`- ${ac.id}: ${ac.text}`));
    lines.push('');
  }

  const risks = normalizeRiskEntries(options.risks);
  if (risks.length > 0) {
    lines.push('## Specification Invariants & Negative Scenarios (mapped risks)');
    risks.forEach(risk => lines.push(risk.text ? `- ${risk.id}: ${risk.text}` : `- ${risk.id}`));
    lines.push('');
    lines.push('Inspect each mapped risk above against the implementation and the tests, and report any mismatch between a risk and the implementation or tests as a finding.');
    lines.push('Report one `riskChecks` entry per mapped risk in your report JSON, with the risk id, an outcome of "verified" or "mismatch", and its evidence (for example `{"id": "NS1", "outcome": "verified", "evidence": "..."}`). A passed report without a verified `riskChecks` entry for every mapped risk fails validation, so an unhandled risk cannot be recorded as a clean review.');
    lines.push('');
  }

  // Spec 00420 AC9: token-removal specifications require the reviewer to
  // run and report the repository-wide retired-token sweep.
  if (mentionsRemovedToken([
    ...(Array.isArray(acs) ? acs.map(ac => `${ac.id || ''}: ${ac.text || ''}`) : []),
    ...risks.map(risk => `${risk.id}: ${risk.text || ''}`)
  ])) {
    lines.push('This specification removes or renames a config role, key, or CLI token: run a repository-wide retired-token search for every removed or renamed token across `skills/`, `docs/`, and `tests/`, and report the sweep result in your review evidence (name the sweep and its result in the report summary or findings evidence).');
    lines.push('');
  }

  lines.push(`## Code Diff (${(diff.files || []).length} file(s), ${diff.bytes || 0} bytes)`);
  if (touchedFiles.length > 0) {
    lines.push('### Touched Files');
    touchedFiles.forEach(f => lines.push(`- ${f}`));
    lines.push('');
  }
  lines.push('```diff');
  lines.push(diff.text || '(empty diff)');
  lines.push('```');
  lines.push('');

  lines.push(renderTemplate('reviewer-defect-policy'));
  lines.push('');
  lines.push(renderTemplate('reviewer-output-contract'));
  // Spec 00515 AC11: emit concrete host-native subagent instruction block for reviewer prompts when host-subagent.
  const revMulti = options.multiAgent && typeof options.multiAgent === 'object' ? options.multiAgent : null;
  if (revMulti && revMulti.dispatchChannel === 'host-subagent') {
    let nativeBlock = '';
    try {
      const harnessAdapters = require('./harness_adapters.cjs');
      if (harnessAdapters && typeof harnessAdapters.formatHostNativeDispatch === 'function') {
        const formatted = harnessAdapters.formatHostNativeDispatch(revMulti.agent, {
          role: 'reviewer',
          model: revMulti.model || options.model || 'current',
          effort: revMulti.effort || options.effort || 'default',
          promptFile: revMulti.promptFile || ''
        }, { config: options.config, env: options.env });
        nativeBlock = (formatted && (formatted.instruction || formatted.block || formatted.text)) || '';
      }
    } catch (e) {
      if (e && /fail-closed/i.test(String(e.message || ''))) throw e;
    }
    if (!nativeBlock) {
      nativeBlock = `Dispatch this task through the native subagent mechanism of host harness "${revMulti.agent}" (model: ${revMulti.model || options.model || 'current'}, effort: ${revMulti.effort || options.effort || 'default'}). No CLI runner command is used for this role.`;
    }
    lines.push('');
    lines.push('## Multi-Agent Dispatch');
    lines.push(`- ${nativeBlock}`);
  }

  const reviewConfig = (options.reviewConfig && typeof options.reviewConfig === 'object')
    ? options.reviewConfig
    : null;
  const identity = resolveDispatchIdentity('code_reviewer', {
    config: options.config,
    llmConfig: options.llmConfig,
    reviewConfig,
    model: options.model,
    effort: options.effort,
    requestedEffort: options.requestedEffort !== undefined
      ? options.requestedEffort
      : (reviewConfig ? reviewConfig.requestedEffort : undefined),
    effectiveEffort: options.effectiveEffort !== undefined
      ? options.effectiveEffort
      : (reviewConfig ? reviewConfig.effectiveEffort : undefined),
    provider: options.provider,
    harness: options.harness || options.harnessAdapter,
    env: options.env
  });
  return prependRoleBrief(lines.join('\n'), identity);
}

/**
 * Validates the reviewer report JSON (Spec 00076 AC6, AC7).
 * Spec 00420 AC7: when mapped risks are supplied, a passed report must
 * carry a verified `riskChecks` entry (with evidence) for every mapped
 * risk; an omitted or mismatched risk fails closed naming the risk id
 * instead of recording a clean review. Reports without mapped risks (or
 * failing reports, whose mismatches drive the fixer loop) keep the
 * pre-00420 contract unchanged.
 * Spec 00504 AC1-AC3: whenever supplied, `probes[]` entries must be
 * well-formed {hypothesis, command, outcome: pass|fail|inconclusive};
 * a passed report carrying a failed probe is always rejected, and a
 * passed report for executable-code changes (touchedFiles or
 * requireProbes) must carry at least one passing probe. Docs-only
 * reports without probes keep the legacy contract.
 */
function validateReviewReport(raw, options = {}) {
  const risks = normalizeRiskEntries(Array.isArray(options) ? options : (options && options.risks));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, errors: ['Review report must be a non-null object.'], data: null };
  }

  const errors = [];
  if (typeof raw.passed !== 'boolean') {
    errors.push('Report "passed" must be a boolean.');
  }

  const blockingCount = Number(raw.blockingCount);
  if (!Number.isInteger(blockingCount) || blockingCount < 0) {
    errors.push('Report "blockingCount" must be a non-negative integer.');
  }

  if (typeof raw.passed === 'boolean' && Number.isInteger(blockingCount) && blockingCount >= 0) {
    if (raw.passed && blockingCount > 0) {
      errors.push(`Contradictory report: "passed" is true but "blockingCount" is ${blockingCount} (> 0).`);
    } else if (!raw.passed && blockingCount === 0) {
      errors.push('Contradictory report: "passed" is false but "blockingCount" is 0.');
    }
  }

  if (!Array.isArray(raw.findings)) {
    errors.push('Report "findings" must be an array.');
  } else {
    if (raw.findings.length > 6) {
      errors.push(`Report exceeds the maximum allowed 6 findings per round (got ${raw.findings.length}).`);
    }

    raw.findings.forEach((finding, idx) => {
      if (!finding || typeof finding !== 'object' || Array.isArray(finding)) {
        errors.push(`Finding at index ${idx} must be an object.`);
        return;
      }
      if (!finding.id || typeof finding.id !== 'string') {
        errors.push(`Finding at index ${idx} must contain a string "id".`);
      }
      if (!finding.defectClass || typeof finding.defectClass !== 'string' || !finding.defectClass.trim()) {
        errors.push(`Finding at index ${idx} must contain a non-empty string "defectClass".`);
      }
      if (!finding.file || typeof finding.file !== 'string' || !finding.file.trim()) {
        errors.push(`Finding at index ${idx} must contain a non-empty string "file".`);
      }
      if (typeof finding.line !== 'number' || isNaN(finding.line)) {
        errors.push(`Finding at index ${idx} must contain a numeric "line".`);
      }
      if (!finding.evidence || typeof finding.evidence !== 'string' || !finding.evidence.trim()) {
        errors.push(`Finding at index ${idx} must contain a non-empty string "evidence".`);
      }
      if (!Array.isArray(finding.otherLocations)) {
        errors.push(`Finding at index ${idx} must contain an "otherLocations" array.`);
      }
      if (!finding.severity || !SEVERITIES.includes(normalizeSeverity(finding.severity))) {
        errors.push(`Finding at index ${idx} severity must be one of: ${SEVERITIES.join(', ')}.`);
      }
    });
  }

  // Spec 00420 AC7: per-risk review evidence. Entries are normalized to
  // {id, outcome, evidence}; shape errors fail the report outright.
  const riskChecks = [];
  if (raw.riskChecks !== undefined && raw.riskChecks !== null) {
    if (!Array.isArray(raw.riskChecks)) {
      errors.push('Report "riskChecks" must be an array.');
    } else {
      raw.riskChecks.forEach((entry, idx) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          errors.push(`riskChecks[${idx}] must be an object.`);
          return;
        }
        const id = typeof entry.id === 'string' ? entry.id.trim() : '';
        const outcome = typeof entry.outcome === 'string' ? entry.outcome.trim().toLowerCase() : '';
        const evidence = typeof entry.evidence === 'string' ? entry.evidence.trim() : '';
        if (!id) {
          errors.push(`riskChecks[${idx}] must contain a non-empty string "id".`);
        }
        if (!['verified', 'mismatch'].includes(outcome)) {
          errors.push(`riskChecks[${idx}] outcome must be one of: verified, mismatch.`);
        }
        if (!evidence) {
          errors.push(`riskChecks[${idx}] must contain a non-empty string "evidence".`);
        }
        if (id && ['verified', 'mismatch'].includes(outcome)) {
          riskChecks.push({ id, outcome, evidence });
        }
      });
    }
  }

  // Spec 00504 AC1-AC3: adversarial runtime probe evidence. Shape errors
  // fail outright whenever probes are supplied; a failed probe on a
  // passed report always fails (a failing report keeps the probe so it
  // can route to the fixer); executable-code changes require a pass.
  const probes = [];
  const probesSupplied = raw.probes !== undefined;
  if (probesSupplied) {
    if (!Array.isArray(raw.probes)) {
      errors.push('Report "probes" must be an array of probe objects with "hypothesis", "command", and "outcome".');
    } else {
      raw.probes.forEach((probe, idx) => {
        if (!probe || typeof probe !== 'object' || Array.isArray(probe)) {
          errors.push(`probes[${idx}] must be an object with "hypothesis", "command", and "outcome".`);
          return;
        }
        const hypothesis = typeof probe.hypothesis === 'string' ? probe.hypothesis.trim() : '';
        const command = typeof probe.command === 'string' ? probe.command.trim() : '';
        const outcome = typeof probe.outcome === 'string' ? probe.outcome.trim().toLowerCase() : '';
        if (!hypothesis) {
          errors.push(`probes[${idx}] must contain a non-empty string "hypothesis".`);
        }
        if (!command) {
          errors.push(`probes[${idx}] must contain a non-empty string "command".`);
        }
        if (!PROBE_OUTCOMES.includes(outcome)) {
          errors.push(`probes[${idx}] outcome must be one of: ${PROBE_OUTCOMES.join(', ')}.`);
        }
        if (hypothesis && command && PROBE_OUTCOMES.includes(outcome)) {
          probes.push({ hypothesis, command, outcome });
        }
      });
    }
  }

  if (raw.passed === true) {
    if (probes.some((probe) => probe.outcome === 'fail')) {
      errors.push('Report "probes" contains a probe with outcome "fail"; a passed review cannot clear a failed probe.');
    }
    if (codeProbesRequired(options)) {
      if (!probesSupplied || (Array.isArray(raw.probes) && raw.probes.length === 0)) {
        errors.push('Report "probes" must contain at least one executed probe with outcome "pass" when executable code files changed.');
      } else if (Array.isArray(raw.probes) && probes.length > 0
        && !probes.some((probe) => probe.outcome === 'pass')
        && !probes.some((probe) => probe.outcome === 'fail')) {
        errors.push('Report "probes" must contain at least one probe with outcome "pass" when executable code files changed.');
      }
    }
  }

  if (risks.length > 0 && raw.passed === true) {
    const verifiedIds = new Set(riskChecks.filter(entry => entry.outcome === 'verified').map(entry => entry.id));
    const mismatchedIds = new Set(riskChecks.filter(entry => entry.outcome === 'mismatch').map(entry => entry.id));
    for (const risk of risks) {
      if (mismatchedIds.has(risk.id)) {
        errors.push(`Mapped risk ${risk.id} reported as mismatch; a passed review cannot clear an unverified risk.`);
      } else if (!verifiedIds.has(risk.id)) {
        errors.push(`Missing risk check for mapped risk ${risk.id}.`);
      }
    }
  }

  const valid = errors.length === 0;
  if (!valid) {
    return { valid, errors, data: null };
  }
  const data = {
    passed: raw.passed,
    blockingCount,
    findings: raw.findings.map(f => ({
      id: String(f.id).trim(),
      defectClass: String(f.defectClass).trim(),
      file: normalizePath(String(f.file).trim()),
      line: Number(f.line),
      evidence: String(f.evidence).trim(),
      suggestedFix: f.suggestedFix ? String(f.suggestedFix) : null,
      otherLocations: (f.otherLocations || []).map(loc => normalizePath(String(loc).trim())),
      severity: normalizeSeverity(f.severity)
    })),
    summary: raw.summary ? String(raw.summary).trim() : null
  };
  if (Array.isArray(raw.riskChecks)) {
    data.riskChecks = riskChecks;
  }
  if (Array.isArray(raw.probes)) {
    data.probes = probes;
  }
  return { valid, errors, data };
}

/**
 * Builds the dispatch envelope for the fresh-context fixer subagent (Spec 00076 AC10, AC11, Spec 00080 AC3).
 * Carries the resolved llmConfig.fixer model and effort.
 *
 * Spec 00184: the caller supplies llmConfig/availableModels from the config as
 * it read at this dispatch start, so a mid-session fixer change takes effect at
 * the next fixer dispatch and the AC4 fallback uses the fresh availableModels.
 */
function buildFixerEnvelope(options = {}) {
  const { slug, runId, targetRoot, stateDir, iteration = 1, findings = [], skillsRoot } = options;
  const attempt = normalizeReviewAttempt(options.attempt);
  const paths = resolveReviewPaths({ slug, runId, targetRoot, stateDir, iteration, attempt });
  const resolvedSkillsRoot = skillsRoot || 'skills';

  let model = null;
  let requestedEffort = null;
  const effectiveConfig = (options.config && typeof options.config === 'object') ? options.config : {};
  const merged = { ...effectiveConfig };
  try {
    if (options.llmConfig && typeof options.llmConfig === 'object') {
      merged.llmConfig = options.llmConfig;
    }
    if (merged.llmConfig || merged.harness) {
      const llmMod = require('../../sdw-config/scripts/llm_config.cjs');
      if (llmMod && typeof llmMod.resolveLlmConfig === 'function') {
        const res = llmMod.resolveLlmConfig(merged, 'fixer');
        if (res) {
          model = res.model;
          requestedEffort = res.effort;
        }
      }
    }
  } catch (_) {
    // keep nulls
  }

  // Spec 00080 AC8: unavailable configured model falls back to "current".
  try {
    const available = (options && Array.isArray(options.availableModels) && options.availableModels)
      || (options && options.config && Array.isArray(options.config.availableModels) && options.config.availableModels)
      || null;
    if (available && available.length > 0 && model && model !== 'current' && !available.includes(model)) {
      const llmMod = require('../../sdw-config/scripts/llm_config.cjs');
      if (llmMod && typeof llmMod.applyModelFallback === 'function') {
        const fb = llmMod.applyModelFallback('fixer', { model, effort: requestedEffort, source: null }, available);
        model = fb.model;
        requestedEffort = fb.effort;
      } else {
        console.warn(
          `[sdw-llm] Fallback: role "fixer" requested model "${model}" unavailable in active harness; using fallback source "current".`
        );
        model = 'current';
      }
    }
  } catch (_) {
    // fallback must never fail the run
  }
  const effortResolution = resolveEffectiveEffort(requestedEffort, model, merged);
  const effort = effortResolution.effectiveEffort;

  // Derive target files from findings primary files and otherLocations
  const targetFilesSet = new Set();
  findings.forEach(f => {
    if (f.file) targetFilesSet.add(normalizePath(f.file));
    if (Array.isArray(f.otherLocations)) {
      f.otherLocations.forEach(loc => {
        const filePart = loc.split(':')[0].trim();
        if (filePart) targetFilesSet.add(normalizePath(filePart));
      });
    }
  });
  const targetFiles = Array.from(targetFilesSet);

  const envelope = {
    type: 'fix',
    role: 'review_fixer',
    slug,
    runId,
    iteration,
    attempt,
    targetFiles,
    model,
    effort,
    requestedEffort: effortResolution.requestedEffort,
    effectiveEffort: effortResolution.effectiveEffort,
    skillsRoot: resolvedSkillsRoot,
    promptFile: paths.fixPromptFileRel,
    evidenceFile: paths.fixEvidenceFileRel,
    finishCommand: `node "${resolvedSkillsRoot}/sdw-run/scripts/sdw_run.cjs" review fix-finish --run-id ${runId} --evidence ${paths.fixEvidenceFileRel}${followUpRootFlag(targetRoot)}`
  };
  const fenceOpts = sandboxFenceFor(options);
  if (fenceOpts) {
    envelope.fenceRoot = fenceOpts.fenceRoot;
    envelope.sandboxRoot = fenceOpts.sandboxRoot;
    envelope.cwd = fenceOpts.fenceRoot;
    envelope.workingDir = fenceOpts.fenceRoot;
    envelope.sandboxFence = fenceOpts.fenceText;
  }
  return envelope;
}

/**
 * Synthesizes the fixer subagent prompt with surgical target file scope fencing (Spec 00076 AC11, AC12).
 */
function buildFixerPrompt(options = {}) {
  const {
    slug,
    runId,
    iteration = 1,
    findings = [],
    targetFiles = [],
    skillsRoot = 'skills',
    instructions = '',
    traps = []
  } = options;

  const lines = [];
  lines.push(`# Code Review Remediation Brief: ${slug} (Round ${iteration})`);
  lines.push('');
  lines.push(`- **Run ID:** ${runId || 'unknown'}`);
  lines.push('- **Role:** review_fixer (surgical remediation subagent)');
  lines.push('');
  const fixerFenceOpts = sandboxFenceFor(options);
  if (fixerFenceOpts) {
    lines.push(fixerFenceOpts.fenceText);
  }
  lines.push(WORKER_ENVIRONMENT_BLOCK);
  lines.push('');
  const fixerTestPatterns = resolveFixerTestPatterns(options);
  lines.push(renderTemplate('fixer-scope-fence', {
    TARGET_FILES: targetFiles.length > 0 ? targetFiles.map(f => `  - \`${f}\``).join('\n') + '\n' : '',
    TEST_PATTERNS: fixerTestPatterns.map(p => `\`${p}\``).join(', ')
  }));
  lines.push('');

  pushRepositoryInstructions(lines, instructions);

  lines.push(renderTemplate('fixer-quality-standards', { SKILLS_ROOT: skillsRoot }));
  lines.push('');

  pushTraps(lines, traps, '## Project Memory Traps (sdw-memory)');

  if (options.projectContext) {
    lines.push(String(options.projectContext).trim());
    lines.push('');
  }

  lines.push('## Findings to Remediate');
  findings.forEach(f => {
    lines.push(`### [${f.id}] ${f.defectClass} (Severity: ${f.severity})`);
    lines.push(`- **Location:** \`${f.file}:${f.line}\``);
    if (f.otherLocations && f.otherLocations.length > 0) {
      lines.push(`- **Other locations:** ${f.otherLocations.map(l => `\`${l}\``).join(', ')}`);
    }
    lines.push(`- **Evidence:** ${f.evidence}`);
    if (f.suggestedFix) {
      lines.push('- **Suggested Fix:**');
      lines.push('```diff');
      lines.push(f.suggestedFix);
      lines.push('```');
    }
    lines.push('');
  });

  lines.push(renderTemplate('fixer-reaudit'));
  lines.push('');

  lines.push(renderTemplate('fixer-instructions'));
  lines.push('');
  const exampleFindingIds = findings.map(f => f.id).filter(Boolean);
  const evidenceExample = {
    runId,
    iteration,
    modifiedFiles: ['path/to/modified-file.js'],
    findingsFixed: exampleFindingIds.length > 0 ? exampleFindingIds : ['CR-001'],
    verification: {
      passed: true,
      commands: ['<exact verification command you ran>']
    },
    summary: '<one-sentence remediation summary>'
  };
  lines.push(renderTemplate('fixer-evidence-schema', { EVIDENCE_JSON: JSON.stringify(evidenceExample, null, 2) }));
  // Spec 00515 AC11: emit concrete host-native subagent instruction block for fixer prompts when host-subagent.
  const fixMulti = options.multiAgent && typeof options.multiAgent === 'object' ? options.multiAgent : null;
  if (fixMulti && fixMulti.dispatchChannel === 'host-subagent') {
    let nativeBlock = '';
    try {
      const harnessAdapters = require('./harness_adapters.cjs');
      if (harnessAdapters && typeof harnessAdapters.formatHostNativeDispatch === 'function') {
        const formatted = harnessAdapters.formatHostNativeDispatch(fixMulti.agent, {
          role: 'fixer',
          model: fixMulti.model || options.model || 'current',
          effort: fixMulti.effort || options.effort || 'default',
          promptFile: fixMulti.promptFile || ''
        }, { config: options.config, env: options.env });
        nativeBlock = (formatted && (formatted.instruction || formatted.block || formatted.text)) || '';
      }
    } catch (e) {
      if (e && /fail-closed/i.test(String(e.message || ''))) throw e;
    }
    if (!nativeBlock) {
      nativeBlock = `Dispatch this task through the native subagent mechanism of host harness "${fixMulti.agent}" (model: ${fixMulti.model || options.model || 'current'}, effort: ${fixMulti.effort || options.effort || 'default'}). No CLI runner command is used for this role.`;
    }
    lines.push('');
    lines.push('## Multi-Agent Dispatch');
    lines.push(`- ${nativeBlock}`);
  }

  const identity = resolveDispatchIdentity('review_fixer', {
    config: options.config,
    llmConfig: options.llmConfig,
    model: options.model,
    effort: options.effort,
    requestedEffort: options.requestedEffort !== undefined ? options.requestedEffort : undefined,
    effectiveEffort: options.effectiveEffort !== undefined ? options.effectiveEffort : undefined,
    provider: options.provider,
    harness: options.harness || options.harnessAdapter,
    env: options.env
  });
  return prependRoleBrief(lines.join('\n'), identity);
}

/**
 * Validates that all modified files stay within the target finding scope fence (Spec 00076 AC11, AC12).
 * Regression test files omitted from the fixer envelope are permitted
 * (Spec 00102 AC1): files matching the configured test patterns (or
 * test/**) do not count as violations; non-test files outside the
 * envelope remain violations.
 */
function validateFixScope(modifiedFiles = [], targetFiles = [], testPatternsOrOptions) {
  const allowedSet = new Set(targetFiles.map(normalizePath));
  const testPatterns = resolveFixerTestPatterns(testPatternsOrOptions);
  const violations = [];
  modifiedFiles.forEach(file => {
    const normalized = normalizePath(file);
    if (!allowedSet.has(normalized) && !isTestFile(normalized, testPatterns)) {
      violations.push(normalized);
    }
  });
  return {
    allowed: violations.length === 0,
    violations
  };
}

/**
 * Formats the conventional commit message for a review remediation round (Spec 00076 AC13).
 */
function formatFixCommitMessage(slug, iteration = 1) {
  return `fix(${slug}): address code review findings (round ${iteration})`;
}

/**
 * Checks if the review-and-fix loop has reached its iteration ceiling (Spec 00076 AC15).
 */
function isMaxIterationsReached(iteration, maxIterations = DEFAULT_MAX_ITERATIONS) {
  return Number(iteration) >= Number(maxIterations);
}

/**
 * Spec 00177 AC4/AC5: must-fix findings are open `critical` or `warning`.
 * Severity aliases (e.g. nitpick -> info) normalize via normalizeSeverity, so
 * advisory severities never trigger the fix-and-re-review path.
 */
function hasMustFixFindings(findings) {
  if (!Array.isArray(findings)) return false;
  return findings.some(f => {
    if (!f || typeof f !== 'object') return false;
    const status = f.status === undefined || f.status === null ? 'open' : String(f.status).trim().toLowerCase();
    if (status !== 'open') return false;
    const severity = normalizeSeverity(f.severity);
    return severity === 'critical' || severity === 'warning';
  });
}

module.exports = {
  DEFAULT_MODE,
  DEFAULT_MAX_ITERATIONS,
  ALLOWED_MODES,
  resolveReviewConfig,
  resolveReviewPaths,
  normalizeReviewAttempt,
  buildReviewerEnvelope,
  buildReviewerPrompt,
  validateReviewReport,
  buildFixerEnvelope,
  buildFixerPrompt,
  validateFixScope,
  formatFixCommitMessage,
  isMaxIterationsReached,
  hasMustFixFindings
};
