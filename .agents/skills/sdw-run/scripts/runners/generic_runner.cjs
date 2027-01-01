'use strict';

const {
  SdwRunnerBase,
  modelCompatibleForAgent,
  fallbackHostNative
} = require('./base_runner.cjs');

class GenericRunner extends SdwRunnerBase {
  static descriptor = {
    id: 'generic',
    aliases: ['unknown'],
    configAgentIds: ['generic'],
    binary: null,
    supportsCli: false,
    supportsHostSubagent: true,
    supportsEffort: true,
    supportsModelOverride: true,
    envPrefixes: [],
    envAllowlist: [],
    envExcludePrefixes: [],
    sessionEnvKeys: [],
    installMarkers: [],
    roleModes: {},
    confirmationModality: 'readline',
    profilePrefixes: []
  };

  buildArgv(ctx = {}) {
    return { binary: null, argv: [] };
  }

  formatHostNative(ctx = {}, options = {}) {
    return fallbackHostNative('generic', ctx, options);
  }

  isModelCompatible(model) {
    return modelCompatibleForAgent('generic', model);
  }
}

class CursorSdkRunner extends SdwRunnerBase {
  static descriptor = {
    id: 'cursor-sdk',
    aliases: ['cursor-sdk-engine'],
    configAgentIds: ['cursor-sdk'],
    binary: null,
    supportsCli: false,
    supportsHostSubagent: false,
    supportsEffort: false,
    supportsModelOverride: false,
    envPrefixes: ['CURSOR_SDK_'],
    envAllowlist: [],
    envExcludePrefixes: [],
    sessionEnvKeys: ['CURSOR_SDK_TOKEN', 'CURSOR_SDK_AGENT_ID'],
    installMarkers: [],
    roleModes: {},
    confirmationModality: 'readline',
    profilePrefixes: []
  };

  buildArgv(ctx = {}) {
    return { binary: null, argv: [] };
  }

  formatHostNative(ctx = {}, options = {}) {
    return fallbackHostNative('cursor-sdk', ctx, options);
  }

  isModelCompatible(model) {
    return modelCompatibleForAgent('cursor-sdk', model);
  }
}

module.exports = { GenericRunner, CursorSdkRunner };
