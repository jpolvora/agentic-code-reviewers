'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { SdwRunnerBase } = require('./base_runner.cjs');
const { AntigravityRunner } = require('./antigravity_runner.cjs');
const { DshRunner } = require('./dsh_runner.cjs');
const { ClaudeRunner } = require('./claude_runner.cjs');
const { GenericRunner, CursorSdkRunner } = require('./generic_runner.cjs');
const { CursorRunner } = require('./cursor_runner.cjs');
const { OpencodeRunner } = require('./opencode_runner.cjs');
const { MuseRunner } = require('./muse_runner.cjs');

// Explicit precedence-ordered registry (spec 00573): detection order is
// antigravity > dsh > claude-code > cursor-sdk > cursor > opencode > muse >
// generic. This leaf module requires only Node.js built-ins and sibling
// runner modules, keeping the module graph acyclic (INV1).
const RUNNER_REGISTRY = [
  AntigravityRunner,
  DshRunner,
  ClaudeRunner,
  CursorSdkRunner,
  CursorRunner,
  OpencodeRunner,
  MuseRunner,
  GenericRunner
];

function registeredIds() {
  return RUNNER_REGISTRY.map((RunnerClass) => RunnerClass.descriptor && RunnerClass.descriptor.id).filter(Boolean);
}

function unknownAgentError(agentId) {
  return new Error(
    `Unknown agent runner "${String(agentId)}". `
    + `Allowed agents: ${registeredIds().join(', ')}.`
  );
}

function findRunnerClass(agentId) {
  if (typeof agentId !== 'string' || !agentId.trim()) return null;
  const normalized = agentId.trim().toLowerCase();
  for (const RunnerClass of RUNNER_REGISTRY) {
    const descriptor = RunnerClass.descriptor || {};
    if (descriptor.id === normalized) return RunnerClass;
    if (Array.isArray(descriptor.aliases) && descriptor.aliases.includes(normalized)) return RunnerClass;
    if (Array.isArray(descriptor.configAgentIds) && descriptor.configAgentIds.includes(normalized)) return RunnerClass;
  }
  return null;
}

function createRunner(agentId, config = {}) {
  const RunnerClass = findRunnerClass(agentId);
  if (!RunnerClass) throw unknownAgentError(agentId);
  return new RunnerClass(config && typeof config === 'object' ? config : {});
}

function getRunnerClass(agentId) {
  const RunnerClass = findRunnerClass(agentId);
  if (!RunnerClass) throw unknownAgentError(agentId);
  return RunnerClass;
}

function listRunners() {
  return RUNNER_REGISTRY.map((RunnerClass) => new RunnerClass({}));
}

function resolveCanonicalAgent(name) {
  if (typeof name !== 'string') return null;
  const normalized = name.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === 'auto') return 'auto';
  for (const RunnerClass of RUNNER_REGISTRY) {
    const descriptor = RunnerClass.descriptor || {};
    if (descriptor.id === normalized) return descriptor.id;
    if (Array.isArray(descriptor.aliases) && descriptor.aliases.includes(normalized)) return descriptor.id;
  }
  return null;
}

function getCanonicalAgents() {
  return registeredIds();
}

function getAdapterAliases() {
  const aliases = {};
  for (const RunnerClass of RUNNER_REGISTRY) {
    const descriptor = RunnerClass.descriptor || {};
    for (const alias of descriptor.aliases || []) aliases[alias] = descriptor.id;
  }
  return aliases;
}

function getValidAdapters() {
  const aliases = [];
  for (const RunnerClass of RUNNER_REGISTRY) {
    aliases.push(...((RunnerClass.descriptor && RunnerClass.descriptor.aliases) || []));
  }
  return ['auto', ...registeredIds(), ...aliases];
}

function isSessionEvidence(marker) {
  if (typeof marker !== 'string') return false;
  if (/^[A-Z][A-Z0-9_]*SESSION_ID$/.test(marker)) return true;
  for (const RunnerClass of RUNNER_REGISTRY) {
    const keys = (RunnerClass.descriptor && RunnerClass.descriptor.sessionEnvKeys) || [];
    if (keys.includes(marker)) return true;
  }
  return false;
}

function hasSessionEvidenceForClass(RunnerClass, env) {
  const descriptor = RunnerClass.descriptor || {};
  if (descriptor.id === 'dsh') {
    return typeof env.DSH_USER_AGENT_SUFFIX === 'string' && env.DSH_USER_AGENT_SUFFIX.startsWith('dsh-profile/');
  }
  const keys = descriptor.sessionEnvKeys || [];
  for (const key of keys) {
    if (env[key]) return true;
  }
  const prefixes = descriptor.envPrefixes || [];
  const excludePrefixes = descriptor.envExcludePrefixes || [];
  for (const key of Object.keys(env)) {
    if (!env[key] || !/SESSION_ID$/.test(key)) continue;
    if (excludePrefixes.some((prefix) => key.startsWith(prefix))) continue;
    if (prefixes.some((prefix) => key.startsWith(prefix))) return true;
  }
  return false;
}

function detectSessionHarness(env, options = {}) {
  void options;
  const safeEnv = env && typeof env === 'object' && !Array.isArray(env) ? env : process.env;
  for (const RunnerClass of RUNNER_REGISTRY) {
    const descriptor = RunnerClass.descriptor || {};
    if (descriptor.id === 'generic') continue;
    if (hasSessionEvidenceForClass(RunnerClass, safeEnv)) return descriptor.id;
  }
  return 'generic';
}

function fsExists(targetPath) {
  try {
    return fs.existsSync(targetPath);
  } catch (_) {
    return false;
  }
}

function collectHarnessMatches(env, options = {}) {
  if (!env || typeof env !== 'object') return [];
  const opts = options && typeof options === 'object' ? options : {};
  const homedir = opts.homedir || (env === process.env ? os.homedir() : (env.HOME || env.USERPROFILE));
  const sessionMatches = [];
  const otherMatches = [];
  for (const RunnerClass of RUNNER_REGISTRY) {
    const entry = RunnerClass.descriptor || {};
    if (entry.id === 'generic') continue;
    const envPrefixes = entry.envPrefixes || [];
    const markers = [];
    if (entry.id === 'dsh') {
      if (typeof env.DSH_USER_AGENT_SUFFIX === 'string' && env.DSH_USER_AGENT_SUFFIX.startsWith('dsh-profile/')) {
        markers.push('DSH_USER_AGENT_SUFFIX');
      }
      if (typeof env.DSH_HOME === 'string' && env.DSH_HOME) {
        markers.push('DSH_HOME');
      }
    } else if (envPrefixes.length > 0) {
      for (const key of Object.keys(env)) {
        if (!env[key]) continue;
        if (entry.id === 'cursor' && key.startsWith('CURSOR_SDK_')) continue;
        if (envPrefixes.some((prefix) => key.startsWith(prefix))) {
          markers.push(key);
        }
      }
      if (entry.id === 'claude-code' && env.CLAUDECODE) {
        markers.push('CLAUDECODE');
      }
    }
    if (homedir) {
      if (entry.id === 'antigravity' && fsExists(path.join(homedir, '.gemini', 'antigravity'))) {
        markers.push('~/.gemini/antigravity');
      }
      if (entry.id === 'dsh' && fsExists(path.join(homedir, '.dsh', 'profiles'))) {
        markers.push('~/.dsh/profiles');
      }
      if (entry.id === 'muse' && fsExists(path.join(homedir, '.config', 'muse'))) {
        markers.push('~/.config/muse');
      }
    }
    if (entry.id === 'dsh' && typeof env.DSH_HOME === 'string' && env.DSH_HOME
      && fsExists(path.join(env.DSH_HOME, 'profiles'))) {
      markers.push('$DSH_HOME/profiles');
    }
    if (entry.id === 'muse' && typeof env.XDG_CONFIG_HOME === 'string' && env.XDG_CONFIG_HOME
      && fsExists(path.join(env.XDG_CONFIG_HOME, 'muse'))) {
      markers.push('$XDG_CONFIG_HOME/muse');
    }
    if (markers.length > 0) {
      const match = { adapter: entry.id, markers };
      (markers.some(isSessionEvidence) ? sessionMatches : otherMatches).push(match);
    }
  }
  return sessionMatches.concat(otherMatches);
}

function inspectedHarnessMarkers() {
  const markers = [];
  for (const RunnerClass of RUNNER_REGISTRY) {
    const entry = RunnerClass.descriptor || {};
    if (entry.id === 'generic') continue;
    if (entry.id !== 'dsh') {
      for (const prefix of entry.envPrefixes || []) markers.push(`${prefix}*`);
    }
    if (entry.id === 'antigravity') markers.push('~/.gemini/antigravity');
    if (entry.id === 'dsh') {
      markers.push('DSH_USER_AGENT_SUFFIX', 'DSH_HOME', '~/.dsh/profiles', '$DSH_HOME/profiles');
    }
    if (entry.id === 'claude-code') markers.push('CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT');
    if (entry.id === 'muse') markers.push('~/.config/muse', '$XDG_CONFIG_HOME/muse');
  }
  return markers;
}

function registerRunner(RunnerClass) {
  if (typeof RunnerClass !== 'function') {
    throw new Error('registerRunner: invalid descriptor: a runner class with a descriptor is required.');
  }
  const descriptor = RunnerClass.descriptor;
  if (!descriptor || typeof descriptor !== 'object'
    || typeof descriptor.id !== 'string' || !descriptor.id.trim()
    || (descriptor.aliases !== undefined && !Array.isArray(descriptor.aliases))) {
    throw new Error(
      `registerRunner: invalid descriptor for runner "${RunnerClass.name || 'anonymous'}": descriptor.id must be a non-empty string.`
    );
  }
  const id = descriptor.id;
  const aliases = descriptor.aliases || [];
  for (const ExistingClass of RUNNER_REGISTRY) {
    const existing = ExistingClass.descriptor || {};
    if (existing.id === id) {
      throw new Error(`registerRunner: duplicate runner id "${id}" is already registered.`);
    }
  }
  const knownTokens = new Set();
  for (const ExistingClass of RUNNER_REGISTRY) {
    const existing = ExistingClass.descriptor || {};
    if (existing.id) knownTokens.add(existing.id);
    for (const alias of existing.aliases || []) knownTokens.add(alias);
    for (const configId of existing.configAgentIds || []) knownTokens.add(configId);
  }
  if (knownTokens.has(id) && !registeredIds().includes(id)) {
    throw new Error(`registerRunner: duplicate runner id "${id}" is already registered.`);
  }
  for (const alias of aliases) {
    if (typeof alias !== 'string' || !alias.trim()) {
      throw new Error(`registerRunner: invalid descriptor for runner "${id}": descriptor aliases must be non-empty strings.`);
    }
    if (alias === id || knownTokens.has(alias)) {
      throw new Error(`registerRunner: duplicate runner alias "${alias}" for runner "${id}" is already registered.`);
    }
  }
  RUNNER_REGISTRY.push(RunnerClass);
  return RunnerClass;
}

function unregisterRunner(agentId) {
  if (typeof agentId !== 'string' || !agentId.trim()) return false;
  const normalized = agentId.trim();
  const index = RUNNER_REGISTRY.findIndex((RunnerClass) => {
    const descriptor = RunnerClass.descriptor || {};
    return descriptor.id === normalized
      || (Array.isArray(descriptor.aliases) && descriptor.aliases.includes(normalized));
  });
  if (index < 0) return false;
  RUNNER_REGISTRY.splice(index, 1);
  return true;
}

module.exports = {
  RUNNER_REGISTRY,
  SdwRunnerBase,
  createRunner,
  getRunnerClass,
  listRunners,
  resolveCanonicalAgent,
  getValidAdapters,
  getCanonicalAgents,
  getAdapterAliases,
  isSessionEvidence,
  detectSessionHarness,
  collectHarnessMatches,
  inspectedHarnessMarkers,
  registerRunner,
  unregisterRunner
};
