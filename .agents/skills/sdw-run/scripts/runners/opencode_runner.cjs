'use strict';

const {
  SdwRunnerBase,
  normalizeDispatchContext,
  modelCompatibleForAgent,
  hostNativeContext,
  hostNativeResult,
  queryCatalog
} = require('./base_runner.cjs');

class OpencodeRunner extends SdwRunnerBase {
  static descriptor = {
    id: 'opencode',
    aliases: ['opencode2'],
    configAgentIds: ['opencode'],
    binary: 'opencode',
    supportsCli: true,
    supportsHostSubagent: true,
    supportsEffort: true,
    supportsModelOverride: true,
    envPrefixes: ['OPENCODE_'],
    envAllowlist: [],
    envExcludePrefixes: [],
    sessionEnvKeys: ['OPENCODE_RUN'],
    installMarkers: [],
    roleModes: {},
    confirmationModality: 'readline',
    profilePrefixes: ['opencode-go/']
  };

  buildArgv(ctx = {}) {
    const { model, effort, promptText, nonInteractive } = normalizeDispatchContext(ctx);
    const argv = ['run'];
    if (nonInteractive) argv.push('--auto');
    if (model) {
      const encodedModel = effort && effort !== 'default' && !model.includes('#')
        ? `${model}#${effort}`
        : model;
      argv.push('-m', encodedModel);
    }
    argv.push(promptText);
    return { binary: this.descriptor.binary, argv };
  }

  formatHostNative(ctx = {}, options = {}) {
    const hc = hostNativeContext(ctx, options);
    const instruction = `Spawn one subagent through the opencode task tool for role ${hc.role || 'implement'}:`
      + ` hand it the prompt "${hc.promptText}" with model "${hc.model || 'current'}" and effort "${hc.effort || 'default'}" (opencode variant).`
      + ` The opencode host runs the child subagent natively; no CLI subprocess is started for this role.`
      + ` Give the subagent exactly that prompt and the resolved model/effort selection above.`;
    return hostNativeResult('opencode', instruction, ctx, options);
  }

  isModelCompatible(model) {
    return modelCompatibleForAgent('opencode', model);
  }

  resolveModelCatalog(env, runExec) {
    return queryCatalog([
      { command: 'opencode models', filter: (line) => /^[^\s/]+\/[^\s]+$/.test(line) },
      { command: 'agy models', filter: null }
    ], runExec);
  }
}

module.exports = { OpencodeRunner };
