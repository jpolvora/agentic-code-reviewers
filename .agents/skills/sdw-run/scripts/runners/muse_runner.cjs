'use strict';

const {
  SdwRunnerBase,
  normalizeDispatchContext,
  modelCompatibleForAgent,
  fallbackHostNative
} = require('./base_runner.cjs');

class MuseRunner extends SdwRunnerBase {
  static descriptor = {
    id: 'muse',
    aliases: ['meta-muse'],
    configAgentIds: ['muse'],
    binary: 'muse',
    supportsCli: true,
    supportsHostSubagent: false,
    supportsEffort: true,
    supportsModelOverride: true,
    envPrefixes: ['MUSE_'],
    envAllowlist: [],
    envExcludePrefixes: [],
    sessionEnvKeys: [],
    installMarkers: ['~/.config/muse', '$XDG_CONFIG_HOME/muse'],
    roleModes: {},
    confirmationModality: 'readline',
    profilePrefixes: []
  };

  buildArgv(ctx = {}) {
    const { model, effort, promptText, nonInteractive } = normalizeDispatchContext(ctx);
    const argv = ['exec'];
    if (model) argv.push('--model', model);
    if (effort && (!nonInteractive || effort !== 'default')) argv.push('--reasoning-effort', effort);
    argv.push(promptText);
    return { binary: this.descriptor.binary, argv };
  }

  formatHostNative(ctx = {}, options = {}) {
    return fallbackHostNative('muse', ctx, options);
  }

  isModelCompatible(model) {
    return modelCompatibleForAgent('muse', model);
  }
}

module.exports = { MuseRunner };
