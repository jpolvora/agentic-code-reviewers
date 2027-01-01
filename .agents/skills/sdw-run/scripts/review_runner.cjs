'use strict';

// Legacy entrypoint retained for backward compatibility.
// Step 7 review authority is `sdw-code-review`; this module delegates to it.
// See skills/sdw-code-review/scripts/sdw_code_review.cjs (sole review authority).

const path = require('path');

let codeReview = null;
try {
  codeReview = require('../../sdw-code-review/scripts/sdw_code_review.cjs');
} catch (e) {
  codeReview = null;
}

function getFilesToReview(baseCommit, projectRoot) {
  const root = projectRoot || process.cwd();
  if (codeReview && typeof codeReview.getChangedFiles === 'function') {
    try {
      return codeReview.getChangedFiles({ projectRoot: root, base: baseCommit || null });
    } catch (e) {}
  }
  return [];
}

function runAutomatedReview(options) {
  const projectRoot = (options && options.projectRoot) || process.cwd();
  const baseOpt = (options && (options.base || options.baseCommit)) || null;
  if (codeReview) {
    try {
      const resolved = baseOpt
        ? { base: baseOpt, source: 'explicit' }
        : codeReview.resolveBaseRef({ projectRoot });
      const files = codeReview.getChangedFiles({ projectRoot, base: resolved.base });
      const detailed = codeReview.analyzeChangedFiles(projectRoot, resolved.base, files);
      const errorCount = detailed.filter(f => f.severity === 'critical').length;
      const warningCount = detailed.filter(f => f.severity === 'warning').length;
      const passed = errorCount === 0 && warningCount === 0;
      return {
        passed,
        errorCount,
        warningCount,
        totalFindings: detailed.length,
        findings: detailed.map(d => ({
          file: d.file,
          severity: d.severity === 'critical' ? 'error' : d.severity,
          rule: d.rule,
          message: d.message,
          fixable: d.fixable
        })),
        summary: passed
          ? (warningCount === 0 ? 'Code review passed with zero findings.' : `Code review passed with ${warningCount} advisory warnings.`)
          : `Code review failed with ${errorCount} blocking errors.`
      };
    } catch (e) {
      return {
        passed: false,
        errorCount: 1,
        warningCount: 0,
        totalFindings: 0,
        findings: [],
        summary: e && e.message ? e.message : 'Code review failed.',
        error: e && e.message ? e.message : String(e)
      };
    }
  }
  return {
    passed: false,
    errorCount: 1,
    warningCount: 0,
    totalFindings: 0,
    findings: [],
    summary: 'sdw-code-review module unavailable.',
    error: 'sdw-code-review module unavailable.'
  };
}

function applyAutoFixes(findings, projectRoot) {
  if (codeReview && typeof codeReview.applyAutoFixes === 'function') {
    return codeReview.applyAutoFixes(findings, projectRoot || process.cwd());
  }
  return [];
}

// Spec 00411 AC4: build the sdw_runner.cjs dispatch command for the
// reviewer role when enableMultiAgent is true; null (host-native) otherwise.
function buildReviewerRunnerCommand(options = {}) {
  const config = options.config || {};
  if (config.enableMultiAgent !== true) return null;
  try {
    const runner = require('./sdw_runner.cjs');
    const llmMod = require('../../sdw-config/scripts/llm_config.cjs');
    const resolvedRole = llmMod && typeof llmMod.resolveRoleConfig === 'function'
      ? llmMod.resolveRoleConfig(config, 'reviewer', { env: options.env || process.env }) : null;
    // Spec 00515 AC1/AC4: host-subagent reviewers are spawned natively by
    // the host (no CLI command); an incompatible host/model pair fails
    // closed instead of silently returning a command or null.
    if (resolvedRole && resolvedRole.dispatchChannel === 'host-subagent') return null;
    if (resolvedRole && resolvedRole.dispatchChannel === null && llmMod && typeof llmMod.resolveDispatchChannel === 'function') {
      llmMod.resolveDispatchChannel(config, 'reviewer', { env: options.env || process.env });
    }
    const root = options.projectRoot ? path.resolve(options.projectRoot) : process.cwd();
    const resolveProjectPath = (raw) => {
      if (!raw) return null;
      const expanded = String(raw).replace(/\{projectRoot\}/g, root);
      return path.isAbsolute(expanded) ? expanded : path.resolve(root, expanded);
    };
    const runnerConfig = typeof runner.resolveRunnerConfig === 'function'
      ? runner.resolveRunnerConfig(options.runner && typeof options.runner === 'object' ? { runner: options.runner } : {}, config, root) : {};
    return runner.buildDispatchCommand({
      role: 'reviewer',
      agent: runner.normalizeAgent(options.agent || (resolvedRole && resolvedRole.agent) || null),
      model: options.model || (resolvedRole && resolvedRole.model),
      effort: options.effort || (resolvedRole && resolvedRole.effort),
      promptFile: options.promptFile,
      cwd: options.cwd || options.projectRoot || process.cwd(),
      timeoutMs: options.timeoutMs || (config.implementation && config.implementation.timeoutMs),
      stateDir: resolveProjectPath(options.stateDir || config.stateDir),
      evidenceFile: resolveProjectPath(options.evidenceFile || options.evidence || options.artifactFile || options.artifact),
      pollIntervalMs: runnerConfig.pollIntervalMs,
      idleTimeoutMs: runnerConfig.idleTimeoutMs,
      completionGraceMs: runnerConfig.completionGraceMs,
      killGraceMs: runnerConfig.killGraceMs,
      maxRetries: runnerConfig.maxRetries
    });
  } catch (e) {
    if (e && /incompatible with host/.test(e.message || '')) throw e;
    return null;
  }
}

module.exports = {
  getFilesToReview,
  runAutomatedReview,
  applyAutoFixes,
  buildReviewerRunnerCommand
};
