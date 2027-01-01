'use strict';

const {
  SdwRunnerBase,
  normalizeDispatchContext,
  modelCompatibleForAgent,
  hostNativeContext,
  hostNativeResult,
  queryCatalog
} = require('./base_runner.cjs');

const AGY_ROLE_MODES = {
  judge: 'plan',
  reviewer: 'plan',
  implement: 'accept-edits',
  test: 'accept-edits',
  fixer: 'accept-edits'
};
const AGY_EFFORT_SUFFIX_RE = /-(?:none|low|medium|high|xhigh|max)$/;
const AGY_VALID_EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];

class AntigravityRunner extends SdwRunnerBase {
  static descriptor = {
    id: 'antigravity',
    aliases: ['agy'],
    configAgentIds: ['antigravity'],
    binary: 'agy',
    supportsCli: true,
    supportsHostSubagent: true,
    supportsEffort: true,
    supportsModelOverride: true,
    envPrefixes: ['ANTIGRAVITY_', 'AGY_'],
    envAllowlist: [],
    envExcludePrefixes: [],
    sessionEnvKeys: [
      'ANTIGRAVITY_CONVERSATION_ID',
      'ANTIGRAVITY_ROOT_CONVERSATION_ID',
      'ANTIGRAVITY_TRAJECTORY_ID',
      'ANTIGRAVITY_AGENT',
      'ANTIGRAVITY_APP'
    ],
    installMarkers: ['~/.gemini/antigravity'],
    roleModes: AGY_ROLE_MODES,
    confirmationModality: 'ask_question',
    profilePrefixes: ['gemini-']
  };

  static AGY_ROLE_MODES = AGY_ROLE_MODES;

  buildArgv(ctx = {}) {
    const { llmRole, model, effort, promptText, timeoutMs, nonInteractive } = normalizeDispatchContext(ctx);
    const rawEffort = typeof ctx.effort === 'string' ? ctx.effort.trim().toLowerCase() : '';
    const modelHasEffortSuffix = Boolean(model && AGY_EFFORT_SUFFIX_RE.test(model));
    const argv = ['-p', promptText, '--disable-slash-commands'];
    const mode = llmRole && AGY_ROLE_MODES[llmRole] ? AGY_ROLE_MODES[llmRole] : null;
    if (mode) argv.push('--mode', mode);
    if (model) argv.push('--model', model);
    if (rawEffort === 'none' && !modelHasEffortSuffix && !nonInteractive) argv.push('--effort', 'none');
    else if (effort && !modelHasEffortSuffix && effort !== 'default') argv.push('--effort', effort);
    if (timeoutMs > 0) argv.push('--print-timeout', `${Math.ceil(timeoutMs / 1000)}s`);
    return { binary: this.descriptor.binary, argv };
  }

  formatHostNative(ctx = {}, options = {}) {
    const hc = hostNativeContext(ctx, options);
    const instruction = `Delegate this task to a single Antigravity subagent via the Agent tool for role ${hc.role || 'implement'}:`
      + ` give it the prompt "${hc.promptText}", configure the subagent model as "${hc.model || 'current'}",`
      + ` and set its effort to "${hc.effort || 'default'}". Antigravity spawns the child in-process;`
      + ` do not start an external CLI process for this role.`;
    return hostNativeResult('antigravity', instruction, ctx, options);
  }

  isModelCompatible(model) {
    return modelCompatibleForAgent('antigravity', model);
  }

  resolveModelCatalog(env, runExec) {
    return queryCatalog([
      { command: 'agy models', filter: null },
      { command: 'opencode models', filter: (line) => /^[^\s/]+\/[^\s]+$/.test(line) }
    ], runExec);
  }
}

module.exports = { AntigravityRunner, AGY_ROLE_MODES };
