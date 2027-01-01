'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  SdwRunnerBase,
  normalizeDispatchContext,
  modelCompatibleForAgent,
  fallbackHostNative
} = require('./base_runner.cjs');

const DSH_ROLE_MODES = {
  judge: 'read-only',
  reviewer: 'read-only',
  implement: 'workspace-write',
  test: 'workspace-write',
  fixer: 'workspace-write'
};
const DSH_RANKED_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

function parseDshModelRef(model) {
  if (typeof model !== 'string') return { provider: null, model: null, suffixEffort: null };
  const trimmed = model.trim();
  if (!trimmed || trimmed === 'current') return { provider: null, model: null, suffixEffort: null };
  const hashIdx = trimmed.indexOf('#');
  const stripped = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const suffixRaw = hashIdx >= 0 ? trimmed.slice(hashIdx + 1).trim().toLowerCase() : '';
  const suffixEffort = DSH_RANKED_EFFORTS.includes(suffixRaw) ? suffixRaw : null;
  if (!stripped || stripped === 'current') return { provider: null, model: null, suffixEffort: null };
  const slash = stripped.indexOf('/');
  if (slash > 0) {
    const effectiveSlash = /\s/.test(stripped.slice(0, slash))
      ? stripped.lastIndexOf('/')
      : slash;
    return {
      provider: stripped.slice(0, effectiveSlash) || null,
      model: stripped.slice(effectiveSlash + 1) || null,
      suffixEffort
    };
  }
  if (slash === 0) {
    return { provider: null, model: stripped.slice(1) || null, suffixEffort };
  }
  return { provider: null, model: stripped || null, suffixEffort };
}

function dshYamlScalar(value) {
  return JSON.stringify(String(value));
}

function buildDshPatchYaml(input, maybeEffort) {
  let model = null;
  let effort = maybeEffort;
  if (typeof input === 'string') {
    model = input;
    if (effort && typeof effort === 'object') effort = effort.effort;
  } else if (input && typeof input === 'object') {
    model = input.model;
    if (effort === undefined) effort = input.effort;
  }
  const parsed = parseDshModelRef(model);
  if (!parsed.model) return '';
  const lines = [
    '- id: agent-default-model',
    '  name: "@deepseek-ai/dsh-agent-default-model"',
    '  config:'
  ];
  if (parsed.provider) lines.push(`    provider: ${dshYamlScalar(parsed.provider)}`);
  lines.push(`    model: ${dshYamlScalar(parsed.model)}`);
  let normalizedEffort = typeof effort === 'string' ? effort.trim().toLowerCase() : null;
  if (!normalizedEffort || normalizedEffort === 'default') {
    normalizedEffort = parsed.suffixEffort || null;
  }
  if (normalizedEffort && DSH_RANKED_EFFORTS.includes(normalizedEffort)) {
    lines.push(`    reasoningEffort: ${dshYamlScalar(normalizedEffort)}`);
  }
  if (parsed.provider) {
    const isNativeDeepSeek = parsed.provider === 'deepseek-official' || parsed.provider === 'deepseek-account';
    if (!isNativeDeepSeek) {
      lines.push(
        '- id: llm-pi-ai',
        '  name: "@deepseek-ai/dsh-llm-pi-ai"',
        '  config:',
        '    providers:',
        `      ${dshYamlScalar(parsed.provider)}: {}`
      );
    }
    if (parsed.provider === 'deepseek-account') {
      lines.push(
        '- id: authorization',
        '  disabled: false',
        '- id: deepseek-account',
        '  disabled: false'
      );
    }
    lines.push('- id: credentials', '  disabled: false');
  }
  return `${lines.join('\n')}\n`;
}

class DshRunner extends SdwRunnerBase {
  static descriptor = {
    id: 'dsh',
    aliases: ['deepseek-harness'],
    configAgentIds: ['dsh'],
    binary: 'dsh',
    supportsCli: true,
    supportsHostSubagent: false,
    supportsEffort: true,
    supportsModelOverride: true,
    envPrefixes: ['DSH_'],
    envAllowlist: ['OPENCODE_API_KEY', 'OPENCODE_GO_API_KEY', 'DEEPSEEK_API_KEY'],
    envExcludePrefixes: [],
    sessionEnvKeys: ['DSH_USER_AGENT_SUFFIX'],
    installMarkers: ['~/.dsh/profiles', '$DSH_HOME/profiles'],
    roleModes: DSH_ROLE_MODES,
    confirmationModality: 'readline',
    profilePrefixes: []
  };

  static DSH_ROLE_MODES = DSH_ROLE_MODES;

  static parseModelRef(model) {
    return parseDshModelRef(model);
  }

  static buildPatchYaml(input, maybeEffort) {
    return buildDshPatchYaml(input, maybeEffort);
  }

  parseModelRef(model) {
    return parseDshModelRef(model);
  }

  buildPatchYaml(input, maybeEffort) {
    return buildDshPatchYaml(input, maybeEffort);
  }

  normalizeDispatchInputs(ctx = {}) {
    const out = { ...(ctx && typeof ctx === 'object' ? ctx : {}) };
    const parsed = parseDshModelRef(out.model);
    const effortUnset = !out.effort || String(out.effort).trim().toLowerCase() === 'default';
    if (effortUnset && parsed.suffixEffort) out.effort = parsed.suffixEffort;
    return out;
  }

  prepare(ctx = {}) {
    const c = ctx && typeof ctx === 'object' ? ctx : {};
    if (!c.model) return { patchFile: null, cleanup() {} };
    const patchYaml = buildDshPatchYaml({ model: c.model, effort: c.effort });
    if (!patchYaml) return { patchFile: null, cleanup() {} };
    const dispatchId = c.dispatchId
      ? String(c.dispatchId).replace(/[^A-Za-z0-9._-]/g, '-')
      : 'dispatch';
    const dirs = [];
    if (c.stateDir) dirs.push(path.resolve(String(c.stateDir), 'runner'));
    dirs.push(c.tmpDir ? path.resolve(String(c.tmpDir)) : os.tmpdir());
    let patchFile = null;
    let lastError = null;
    for (const dir of dirs) {
      try {
        fs.mkdirSync(dir, { recursive: true });
        const candidate = path.join(dir, `${dispatchId}.dsh-patch.yml`);
        fs.writeFileSync(candidate, patchYaml, 'utf8');
        patchFile = candidate;
        break;
      } catch (err) {
        lastError = err;
        if (patchFile) {
          try { fs.unlinkSync(patchFile); } catch (_) {}
          patchFile = null;
        }
      }
    }
    const result = {
      patchFile,
      cleanup() {
        if (!patchFile) return;
        try { fs.unlinkSync(patchFile); } catch (_) {}
      }
    };
    if (!patchFile && lastError) result.error = lastError;
    return result;
  }

  buildArgv(ctx = {}) {
    const { llmRole, promptText, patchFile } = normalizeDispatchContext(ctx);
    const argv = ['headless'];
    if (patchFile) argv.push('--patch', String(patchFile));
    const mode = llmRole && DSH_ROLE_MODES[llmRole] ? DSH_ROLE_MODES[llmRole] : null;
    if (mode) argv.push('--permission-mode', mode);
    argv.push('--approval-policy', 'never', promptText);
    return { binary: this.descriptor.binary, argv };
  }

  formatHostNative(ctx = {}, options = {}) {
    return fallbackHostNative('dsh', ctx, options);
  }

  isModelCompatible(model) {
    return modelCompatibleForAgent('dsh', model);
  }
}

module.exports = { DshRunner, DSH_ROLE_MODES, parseDshModelRef, buildDshPatchYaml };
