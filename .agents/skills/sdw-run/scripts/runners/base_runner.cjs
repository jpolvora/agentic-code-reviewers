'use strict';

/**
 * Leaf runner contract (spec 00573): one pluggable base class behind every
 * per-agent CLI implementation. This module requires only Node.js built-ins
 * (in fact, nothing at all) so the runner layer stays acyclic.
 *
 * @typedef {Object} RunnerDescriptor
 * @property {string} id Canonical agent id.
 * @property {string[]} [aliases] Alias spellings resolving to this runner.
 * @property {string[]} [configAgentIds] Agent spellings accepted in config.
 * @property {string|null} [binary] CLI binary on PATH (null when instruction-only).
 * @property {boolean} [supportsCli]
 * @property {boolean} [supportsHostSubagent]
 * @property {boolean} [supportsEffort]
 * @property {boolean} [supportsModelOverride]
 * @property {string[]} [envPrefixes] Env prefixes a child of this runner may inherit.
 * @property {string[]} [envAllowlist] Exact env key names a child may inherit.
 * @property {string[]} [envExcludePrefixes] Env prefixes never inherited.
 * @property {string[]} [sessionEnvKeys] Direct session-evidence env keys.
 * @property {string[]} [installMarkers] Filesystem install marker labels.
 * @property {Object<string,string>} [roleModes] llmRole -> permission mode.
 * @property {string} [confirmationModality] 'ask_question' or 'readline'.
 * @property {string[]} [profilePrefixes] Compatible model-family prefixes.
 *
 * @typedef {Object} DispatchContext
 * @property {string} [role]
 * @property {string} [agent]
 * @property {string} [model]
 * @property {string} [effort]
 * @property {string} [requestedEffort]
 * @property {string} [promptText]
 * @property {string} [promptContent]
 * @property {string} [promptFile]
 * @property {string} [patchFile]
 * @property {string} [patchPath]
 * @property {number} [timeoutMs]
 * @property {boolean} [nonInteractive]
 *
 * @typedef {{binary: string|null, argv: string[]}} ArgvResult
 * @typedef {{patchFile: string|null, cleanup: function}} PrepareResult
 * @typedef {Object} HostNativeResult
 */

const VALID_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'default'];
const EFFORT_RANK = ['low', 'medium', 'high', 'xhigh', 'max'];
const BASE_ENV_ALLOWLIST = ['PATH', 'HOME', 'USERPROFILE', 'TEMP', 'TMP', 'LANG', 'LC_ALL', 'SystemRoot', 'COMSPEC', 'PATHEXT', 'NODE_OPTIONS'];

function escapeDoubleQuotedShell(value) {
  return String(value)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\$/g, '\\$')
    .replace(/`/g, '\\`');
}

// Spec 00080 AC3: map dispatch task roles to llmConfig roles (mirrors the
// harness_adapters mapping so runner argv/host blocks match byte-for-byte).
function taskRoleToLlmRole(role) {
  if (!role || typeof role !== 'string') return null;
  const normalized = role.trim().toLowerCase();
  if (normalized === 'implementation' || normalized === 'implement' || normalized === 'implementation worker' || normalized === 'implementation_worker') return 'implement';
  if (normalized === 'test_author' || normalized === 'test' || normalized === 'test author') return 'test';
  if (normalized === 'conformance_judge' || normalized === 'judge' || normalized === 'conformance judge') return 'judge';
  if (normalized === 'code_reviewer' || normalized === 'reviewer' || normalized === 'code reviewer') return 'reviewer';
  if (normalized === 'review_fixer' || normalized === 'fixer' || normalized === 'fix' || normalized === 'review fixer') return 'fixer';
  const known = ['implement', 'test', 'judge', 'reviewer', 'fixer', 'ship', 'retro', 'refine'];
  if (known.includes(normalized)) return normalized;
  return null;
}

function normalizeDispatchContext(ctx = {}, options = {}) {
  const c = ctx && typeof ctx === 'object' ? ctx : {};
  const o = options && typeof options === 'object' ? options : {};
  const promptFile = c.promptFile || o.promptFile || '';
  let promptText;
  if (typeof c.promptText === 'string' && c.promptText) {
    promptText = c.promptText;
  } else if (promptFile) {
    promptText = `Read ${promptFile} and execute it exactly as written, then report back per its report contract.`;
  } else {
    promptText = c.promptContent || c.promptText || c.instruction || '';
  }
  const model = typeof c.model === 'string' && c.model.trim() && c.model.trim() !== 'current'
    ? c.model.trim()
    : null;
  const rawEffort = c.effort !== undefined && c.effort !== null ? c.effort : c.requestedEffort;
  const effort = typeof rawEffort === 'string' && VALID_EFFORTS.includes(rawEffort.trim().toLowerCase())
    ? rawEffort.trim().toLowerCase()
    : null;
  const timeoutRaw = Number(c.timeoutMs);
  return {
    role: c.role || null,
    llmRole: taskRoleToLlmRole(c.role) || c.role || null,
    model,
    effort,
    promptText,
    promptFile,
    patchFile: c.patchFile || c.patchPath || null,
    timeoutMs: timeoutRaw > 0 ? Math.ceil(timeoutRaw) : 0,
    nonInteractive: c.nonInteractive === true
  };
}

function modelCompatibleForAgent(agentId, model) {
  if (typeof model !== 'string' || !model.trim() || model.trim() === 'current') return true;
  const lower = model.trim().toLowerCase();
  if (agentId === 'opencode' || agentId === 'dsh') return !lower.startsWith('gemini-');
  if (agentId === 'antigravity') return !lower.startsWith('opencode-go/');
  return !lower.startsWith('opencode-go/') && !lower.startsWith('gemini-');
}

function sanitizeEnvForDescriptor(env, descriptor) {
  const source = env && typeof env === 'object' ? env : process.env;
  const d = descriptor && typeof descriptor === 'object' ? descriptor : {};
  const out = {};
  for (const key of BASE_ENV_ALLOWLIST) {
    if (source[key] !== undefined) out[key] = source[key];
  }
  const prefixes = Array.isArray(d.envPrefixes) ? d.envPrefixes : [];
  const excludePrefixes = Array.isArray(d.envExcludePrefixes) ? d.envExcludePrefixes : [];
  const exactAllowlist = Array.isArray(d.envAllowlist) ? d.envAllowlist : [];
  for (const key of Object.keys(source)) {
    if (excludePrefixes.some((prefix) => key.startsWith(prefix))) continue;
    if (
      (prefixes.some((prefix) => key.startsWith(prefix)) || exactAllowlist.includes(key))
      && source[key] !== undefined
    ) {
      out[key] = source[key];
    }
  }
  delete out.NODE_TEST_CONTEXT;
  return out;
}

function hostNativeContext(ctx = {}, options = {}) {
  const c = ctx && typeof ctx === 'object' ? ctx : {};
  const o = options && typeof options === 'object' ? options : {};
  const promptFile = c.promptFile || o.promptFile || '';
  const promptText = promptFile
    ? `Read ${promptFile} and execute it exactly as written, then report back per its report contract.`
    : (c.promptContent || c.promptText || c.instruction || o.promptContent || '');
  return {
    role: c.role || o.role || null,
    model: c.model || o.model || null,
    effort: c.effort || c.requestedEffort || o.effort || null,
    promptFile,
    promptText
  };
}

function hostNativeResult(harness, instruction, ctx = {}, options = {}, overrides = {}) {
  const hc = hostNativeContext(ctx, options);
  const model = overrides.model !== undefined ? overrides.model : (hc.model || 'current');
  const effort = overrides.effort !== undefined ? overrides.effort : (hc.effort || 'default');
  return {
    harness,
    dispatchChannel: 'host-subagent',
    mode: 'host-subagent',
    instruction,
    block: instruction,
    text: instruction,
    promptFile: hc.promptFile,
    model,
    effort,
    requestedEffort: effort,
    effectiveEffort: effort
  };
}

function fallbackHostNative(harness, ctx = {}, options = {}) {
  const hc = hostNativeContext(ctx, options);
  const model = hc.model || 'current';
  const effort = hc.effort || 'default';
  const instruction = `Dispatch this task through the native subagent mechanism of host harness "${harness}".`
    + ` Use model "${model}" with effort "${effort}" for role ${hc.role || 'implement'} where the host supports subagent model/effort selection.`
    + ` No CLI runner command is used for this role. Hand the worker this prompt: ${hc.promptText}`;
  return hostNativeResult(harness, instruction, ctx, options);
}

function queryCatalog(candidates, runExec) {
  if (typeof runExec !== 'function' || !Array.isArray(candidates)) return null;
  for (const candidate of candidates) {
    try {
      const out = runExec(candidate.command, { encoding: 'utf8', timeout: 15000, windowsHide: true });
      const text = Buffer.isBuffer(out) ? out.toString('utf8') : String(out || '');
      let lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      if (candidate.filter) lines = lines.filter(candidate.filter);
      if (lines.length > 0) return { source: candidate.command, models: lines };
    } catch (_) {
      // No host catalog: try the next candidate or return null (AC6).
    }
  }
  return null;
}

class SdwRunnerBase {
  static get id() {
    return this.descriptor && this.descriptor.id;
  }

  constructor(config = {}) {
    const descriptor = this.constructor.descriptor;
    if (!descriptor || typeof descriptor !== 'object' || typeof descriptor.id !== 'string' || !descriptor.id.trim()) {
      throw new Error(
        `${this.constructor.name} must define a valid descriptor with a non-empty string id (descriptor.id).`
      );
    }
    this.config = config && typeof config === 'object' ? config : {};
    this.descriptor = descriptor;
  }

  unimplementedHook(method) {
    return new Error(
      `${this.constructor.name}.${method}() is not implemented: runner class "${this.constructor.name}" must implement ${method} to dispatch.`
    );
  }

  buildArgv(ctx) {
    throw this.unimplementedHook('buildArgv');
  }

  formatHostNative(ctx, options) {
    throw this.unimplementedHook('formatHostNative');
  }

  isModelCompatible(model) {
    throw this.unimplementedHook('isModelCompatible');
  }

  prepare(ctx) {
    return { patchFile: null, cleanup() {} };
  }

  resolveModelCatalog(env, runExec) {
    return null;
  }

  matchesCatalogModel(model, catalog) {
    if (!catalog) return true;
    if (Array.isArray(catalog.models)) return catalog.models.includes(model);
    return true;
  }

  sanitizeEnv(env) {
    return sanitizeEnvForDescriptor(env, this.descriptor);
  }

  static sanitizeEnv(env, descriptor) {
    return sanitizeEnvForDescriptor(env, descriptor);
  }

  formatConfirmation(promptContext = {}) {
    const ctx = promptContext && typeof promptContext === 'object' ? promptContext : {};
    if (this.descriptor.confirmationModality === 'ask_question') {
      return {
        harness: this.descriptor.id,
        modality: 'ask_question',
        question: ctx.question,
        options: ctx.options
      };
    }
    return {
      harness: this.descriptor.id,
      modality: 'readline',
      prompt: ctx.question
    };
  }

  formatShellCommand(ctx = {}, options = {}) {
    const c = ctx && typeof ctx === 'object' ? { ...ctx } : {};
    const o = options && typeof options === 'object' ? options : {};
    for (const key of ['model', 'effort', 'requestedEffort', 'promptText', 'promptContent', 'promptFile', 'patchPath', 'patchFile', 'timeoutMs', 'nonInteractive']) {
      if (c[key] === undefined && o[key] !== undefined) c[key] = o[key];
    }
    const resolved = this.buildArgv(c);
    if (!resolved || !resolved.binary) return '';
    const norm = normalizeDispatchContext(c);
    const alwaysQuoted = new Set();
    if (norm.promptText) alwaysQuoted.add(String(norm.promptText));
    if (norm.patchFile) alwaysQuoted.add(String(norm.patchFile));
    const parts = [resolved.binary];
    for (const arg of resolved.argv || []) {
      const text = String(arg);
      const needsQuotes = alwaysQuoted.has(text) || text === '' || /[\s"$`\\]/.test(text);
      parts.push(needsQuotes ? `"${escapeDoubleQuotedShell(text)}"` : text);
    }
    return parts.join(' ');
  }
}

module.exports = {
  SdwRunnerBase,
  VALID_EFFORTS,
  EFFORT_RANK,
  BASE_ENV_ALLOWLIST,
  ENV_ALLOWLIST: BASE_ENV_ALLOWLIST,
  escapeDoubleQuotedShell,
  taskRoleToLlmRole,
  normalizeDispatchContext,
  modelCompatibleForAgent,
  sanitizeEnvForDescriptor,
  hostNativeContext,
  hostNativeResult,
  fallbackHostNative,
  queryCatalog
};
