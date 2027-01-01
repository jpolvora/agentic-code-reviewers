'use strict';

const {
  SdwRunnerBase,
  normalizeDispatchContext,
  modelCompatibleForAgent,
  fallbackHostNative
} = require('./base_runner.cjs');

class CursorRunner extends SdwRunnerBase {
  static descriptor = {
    id: 'cursor',
    aliases: ['cursor-cli', 'grok'],
    configAgentIds: ['cursor'],
    binary: 'agent',
    supportsCli: true,
    supportsHostSubagent: false,
    supportsEffort: false,
    supportsModelOverride: true,
    envPrefixes: ['CURSOR_', 'GROK_'],
    envAllowlist: [],
    envExcludePrefixes: ['CURSOR_SDK_'],
    sessionEnvKeys: ['CURSOR_PROJECT_DIR', 'GROK_SESSION'],
    installMarkers: [],
    roleModes: {},
    confirmationModality: 'readline',
    profilePrefixes: []
  };

  buildArgv(ctx = {}) {
    const { model, promptText } = normalizeDispatchContext(ctx);
    const argv = ['-p', '--trust', '--force'];
    if (model) argv.push('--model', model);
    argv.push(promptText);
    return { binary: this.descriptor.binary, argv };
  }

  formatHostNative(ctx = {}, options = {}) {
    return fallbackHostNative('cursor', ctx, options);
  }

  isModelCompatible(model) {
    return modelCompatibleForAgent('cursor', model);
  }
}

module.exports = { CursorRunner };
