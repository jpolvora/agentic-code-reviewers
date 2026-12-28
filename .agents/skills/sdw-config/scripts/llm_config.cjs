'use strict';

const LLM_ROLES = ['implement', 'test', 'judge', 'reviewer', 'fixer', 'ship', 'retro', 'refine'];
const VALID_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'default'];
// Canonical per-role agent enum (spec 00410): the harness adapter ids a role
// may target when enableMultiAgent is true. 'claude' is kept alongside the
// registry id 'claude-code' as the spec-listed spelling.
const CANONICAL_AGENTS = ['opencode', 'antigravity', 'dsh', 'claude', 'claude-code', 'cursor', 'cursor-sdk', 'muse', 'generic'];

function normalizeAgentName(agent) {
  if (typeof agent !== 'string') return null;
  const trimmed = agent.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed === 'agy') return 'antigravity';
  if (trimmed === 'opencode2') return 'opencode';
  if (trimmed === 'deepseek-harness') return 'dsh';
  if (trimmed === 'cursor-cli' || trimmed === 'grok') return 'cursor';
  if (trimmed === 'cursor-sdk-engine') return 'cursor-sdk';
  if (trimmed === 'meta-muse') return 'muse';
  if (trimmed === 'unknown') return 'generic';
  return trimmed;
}

// Current host harness for a config: an explicit non-auto harness.adapter
// wins, then session env evidence, else 'generic' (undetected).
function detectHostHarness(config, env) {
  const safeEnv = env && typeof env === 'object' ? env : process.env;
  const configured = config && config.harness && typeof config.harness.adapter === 'string'
    ? normalizeAgentName(config.harness.adapter)
    : null;
  if (configured && configured !== 'auto') return configured;
  if (safeEnv.ANTIGRAVITY_CONVERSATION_ID || safeEnv.ANTIGRAVITY_ROOT_CONVERSATION_ID
    || safeEnv.ANTIGRAVITY_TRAJECTORY_ID || safeEnv.ANTIGRAVITY_AGENT) return 'antigravity';
  if (safeEnv.OPENCODE_SESSION_ID || safeEnv.OPENCODE_CONFIG || safeEnv.OPENCODE_CONFIG_DIR) return 'opencode';
  if (safeEnv.CURSOR_SDK_SESSION_ID || safeEnv.CURSOR_SDK_AGENT_ID) return 'cursor-sdk';
  if (Object.keys(safeEnv).some((k) => k.startsWith('CURSOR_') && safeEnv[k])) return 'cursor';
  if (Object.keys(safeEnv).some((k) => k.startsWith('CLAUDE_') && safeEnv[k])) return 'claude-code';
  if (Object.keys(safeEnv).some((k) => k.startsWith('MUSE_') && safeEnv[k])) return 'muse';
  if (safeEnv.DSH_HOME || (typeof safeEnv.DSH_USER_AGENT_SUFFIX === 'string' && safeEnv.DSH_USER_AGENT_SUFFIX.startsWith('dsh-profile/'))) return 'dsh';
  return 'generic';
}

const BUILTIN_PROFILES = {
  default: {
    implement: 'current',
    test: 'current',
    judge: 'current',
    reviewer: 'current',
    fixer: 'current',
    ship: 'current',
    retro: 'current',
    refine: 'current'
  },
  'opencode-cheaper': {
    implement: { model: 'opencode-go/beam-contributor', effort: 'high' },
    test: { model: 'opencode-go/beam-contributor', effort: 'high' },
    judge: { model: 'opencode-go/subq-savant-1.5', effort: 'high' },
    reviewer: { model: 'opencode-go/beam-contributor', effort: 'high' },
    fixer: { model: 'opencode-go/beam-contributor', effort: 'high' },
    ship: { model: 'opencode-go/beam-contributor', effort: 'high' },
    retro: { model: 'opencode-go/beam-contributor', effort: 'high' },
    refine: { model: 'opencode-go/subq-savant-1.5', effort: 'default' }
  },
  'opencode-max': {
    implement: { model: 'opencode-go/muse-ember-1.1', effort: 'max' },
    test: { model: 'opencode-go/deepseek-v4.1-flash', effort: 'max' },
    judge: { model: 'opencode-go/deepseek-v4.1-flash', effort: 'high' },
    reviewer: { model: 'opencode-go/muse-ember-1.1', effort: 'high' },
    fixer: { model: 'opencode-go/deepseek-v4.1-flash', effort: 'high' },
    ship: { model: 'opencode-go/hy4-flash', effort: 'high' },
    retro: { model: 'opencode-go/beam-contributor', effort: 'high' },
    refine: { model: 'opencode-go/muse-ember-1.1', effort: 'high' }
  },
  antigravity: {
    implement: { model: 'gemini-helium-medium', effort: 'medium' },
    test: { model: 'gemini-helium-low', effort: 'low' },
    judge: { model: 'gemini-helium-high', effort: 'high' },
    reviewer: { model: 'gemini-helium-high', effort: 'high' },
    fixer: { model: 'gemini-helium-medium', effort: 'medium' },
    ship: { model: 'gemini-4-hydrogen-low', effort: 'low' },
    retro: { model: 'gemini-4-hydrogen-low', effort: 'low' },
    refine: { model: 'gemini-helium-medium', effort: 'medium' }
  }
};

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normStr(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function resolveActiveProfileName(config) {
  if (isPlainObject(config)) {
    const name = normStr(config.activeProfile);
    if (name) return name;
  }
  return 'default';
}

function isExplicitOverride(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 && trimmed !== 'current';
  }
  if (isPlainObject(value)) {
    const model = normStr(value.model);
    if (model && model !== 'current') return true;
    if (typeof value.agent === 'string' && value.agent.trim().length > 0) return true;
    if (model === 'current' && typeof value.effort === 'string' && VALID_EFFORTS.includes(value.effort)) {
      return true;
    }
  }
  return false;
}

function isUsableRoleValue(value) {
  if (typeof value === 'string') {
    return value.trim().length > 0;
  }
  if (isPlainObject(value)) {
    return normStr(value.model) !== null;
  }
  return false;
}

// Merges profiles[activeProfile] with explicit llmConfig overrides so
// scaffolded "current" entries in llmConfig never mask a selected profile.
function buildEffectiveLlmConfig(config) {
  const effective = {};
  if (!isPlainObject(config)) return effective;

  const llmSection = isPlainObject(config.llmConfig) ? config.llmConfig : {};
  const profilesSection = isPlainObject(config.profiles) ? config.profiles : null;
  const activeName = resolveActiveProfileName(config);
  const activeProfile = (profilesSection && Object.prototype.hasOwnProperty.call(profilesSection, activeName) && isPlainObject(profilesSection[activeName]))
    ? profilesSection[activeName]
    : null;

  for (const role of LLM_ROLES) {
    const hasExplicit = Object.prototype.hasOwnProperty.call(llmSection, role);
    const explicit = hasExplicit ? llmSection[role] : undefined;
    const hasProfile = activeProfile && Object.prototype.hasOwnProperty.call(activeProfile, role);
    const profileValue = hasProfile ? activeProfile[role] : undefined;

    if (hasExplicit && isExplicitOverride(explicit)) {
      effective[role] = explicit;
    } else if (hasProfile && isUsableRoleValue(profileValue)) {
      effective[role] = profileValue;
    } else if (hasExplicit) {
      effective[role] = explicit;
    }
  }

  return effective;
}

function getLegacyModel(config, role) {
  if (!config || typeof config !== 'object') return null;
  if (role === 'judge') {
    return normStr(config.scoring && config.scoring.judgeModel);
  }
  if (role === 'reviewer') {
    return normStr(config.codeReview && config.codeReview.model);
  }
  if (role === 'implement' || role === 'test') {
    return normStr(config.harness && config.harness.subagent && config.harness.subagent.defaultModel);
  }
  return null;
}

function getLegacyEffort(config, role) {
  if (!config || typeof config !== 'object') return null;
  if (role === 'judge') {
    return normStr(config.scoring && config.scoring.judgeEffort);
  }
  if (role === 'reviewer') {
    return normStr(config.codeReview && config.codeReview.effort);
  }
  if (role === 'implement' || role === 'test') {
    return normStr(config.harness && config.harness.subagent && config.harness.subagent.defaultEffort);
  }
  return null;
}

// Supports both (config, role) and (role, config) argument orders.
// Spec 00410: returns { agent, model, effort, source }. An explicit per-role
// agent (llmConfig.<role>.agent over profiles[activeProfile].<role>.agent)
// wins; an omitted agent resolves to the host harness passed via options
// (string or { harness, host, env }) or detected from config/env.
function resolveRoleConfig(a, b, options) {
  let config;
  let role;
  if (typeof a === 'string' && b && typeof b === 'object' && !Array.isArray(b)) {
    role = a;
    config = b;
  } else if (a && typeof a === 'object' && !Array.isArray(a) && typeof b === 'string') {
    config = a;
    role = b;
  } else if (typeof a === 'string' && (b === undefined || b === null)) {
    role = a;
    config = {};
  } else if (a && typeof a === 'object' && (b === undefined || b === null)) {
    throw new Error('resolveRoleConfig requires a role string (config, role) or (role, config).');
  } else {
    throw new Error('resolveRoleConfig requires (config, role) or (role, config).');
  }

  const normalizedRole = String(role).trim();
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    config = {};
  }
  const hostHarness = typeof options === 'string'
    ? normalizeAgentName(options)
    : normalizeAgentName((options && (options.harness || options.host || options.agent)) || null);
  const defaultAgent = hostHarness && hostHarness !== 'auto'
    ? hostHarness
    : detectHostHarness(config, options && typeof options === 'object' ? options.env : undefined);

  if (!LLM_ROLES.includes(normalizedRole)) {
    // Unknown roles fall back to current rather than throwing, so envelopes stay observable.
    return { agent: defaultAgent, model: 'current', effort: null, source: 'current' };
  }

  const effectiveSection = buildEffectiveLlmConfig(config);
  const hasEffective = Object.prototype.hasOwnProperty.call(effectiveSection, normalizedRole);
  const effectiveValue = hasEffective ? effectiveSection[normalizedRole] : undefined;

  // Explicit agent precedence: llmConfig.<role>.agent, then the effective
  // (profile) value's agent. Unknown values are returned (normalized) so
  // validation can name the offending role and field.
  const llmSection = isPlainObject(config.llmConfig) ? config.llmConfig : {};
  const explicitAgent = normalizeAgentName(
    (isPlainObject(llmSection[normalizedRole]) && normStr(llmSection[normalizedRole].agent))
    || (isPlainObject(effectiveValue) && normStr(effectiveValue.agent))
    || null);
  const agent = explicitAgent || defaultAgent;

  const legacyModel = getLegacyModel(config, normalizedRole);
  const legacyEffort = getLegacyEffort(config, normalizedRole);

  if (typeof effectiveValue === 'string') {
    const trimmed = effectiveValue.trim();
    if (trimmed.length > 0) {
      return { agent, model: trimmed, effort: legacyEffort || null, source: 'llmConfig' };
    }
    // Empty string is invalid; fall through to legacy for observability (validation fails elsewhere).
  } else if (effectiveValue && typeof effectiveValue === 'object' && !Array.isArray(effectiveValue)) {
    const model = normStr(effectiveValue.model);
    if (model) {
      const rawEffort = effectiveValue.effort;
      const effort = (typeof rawEffort === 'string' && VALID_EFFORTS.includes(rawEffort))
        ? rawEffort
        : (legacyEffort || null);
      return { agent, model, effort, source: 'llmConfig' };
    }
    // Object without a usable model falls through (validation fails elsewhere).
  } else if (effectiveValue !== undefined && effectiveValue !== null) {
    // Non-string, non-object, non-null explicit values are invalid; fall through (validation fails elsewhere).
  }

  // No usable explicit value: legacy knob wins when present.
  if (legacyModel) {
    return { agent, model: legacyModel, effort: legacyEffort || null, source: 'legacy' };
  }

  return { agent, model: 'current', effort: legacyEffort || null, source: 'current' };
}

function resolveLlmConfig(a, b, options) {
  const resolved = resolveRoleConfig(a, b, options);
  const cfg = (a && typeof a === 'object' && !Array.isArray(a)) ? a : b;
  const role = typeof a === 'string' ? a : b;
  const normalizedRole = typeof role === 'string' ? role.trim() : '';
  const llmSection = cfg && isPlainObject(cfg.llmConfig) ? cfg.llmConfig : {};
  const effective = cfg ? buildEffectiveLlmConfig(cfg)[normalizedRole] : undefined;
  const hasExplicitAgent = (isPlainObject(llmSection[normalizedRole]) && normStr(llmSection[normalizedRole].agent))
    || (isPlainObject(effective) && normStr(effective.agent));
  // AC5: single-harness consumers keep the legacy { model, effort, source }
  // shape; agent is surfaced only in multi-agent mode or when explicit.
  if ((cfg && cfg.enableMultiAgent === true) || hasExplicitAgent) return resolved;
  return { model: resolved.model, effort: resolved.effort, source: resolved.source };
}

// Spec 00080 AC8: fall back to "current" when the resolved model is unavailable
// in the active harness. Logs role, requested model, and fallback source;
// never throws and never fails the run.
function applyModelFallback(role, resolved, availableModels) {
  if (!resolved || typeof resolved.model !== 'string') return resolved;
  if (!Array.isArray(availableModels) || availableModels.length === 0) {
    return { ...resolved, requestedModel: resolved.model, fallback: false };
  }
  const requested = resolved.model;
  if (!requested || requested === 'current') {
    return { ...resolved, requestedModel: requested || resolved.model, fallback: false };
  }
  if (availableModels.includes(requested)) {
    return { ...resolved, requestedModel: requested, fallback: false };
  }
  const label = typeof role === 'string' && role.trim() ? role.trim() : 'unknown';
  console.warn(
    `[sdw-llm] Fallback: role "${label}" requested model "${requested}" unavailable in active harness; using fallback source "current".`
  );
  const fallback = {
    model: 'current',
    effort: resolved.effort || null,
    source: 'fallback',
    requestedModel: requested,
    fallback: true
  };
  if ('agent' in resolved) fallback.agent = resolved.agent || null;
  return fallback;
}

function normalizeHarnessName(harness) {
  if (typeof harness !== 'string') return null;
  const trimmed = harness.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed === 'agy') return 'antigravity';
  if (trimmed === 'opencode2') return 'opencode';
  if (trimmed === 'unknown') return 'generic';
  return trimmed;
}

function expectedHarnessForProfile(profile) {
  if (profile === 'antigravity') return 'antigravity';
  if (profile === 'opencode' || profile.startsWith('opencode-')) return 'opencode';
  return null;
}

// Spec 00221: read-only profile/harness compatibility validation. Resolves the
// effective per-role model (explicit llmConfig overrides win) and reports a
// mismatch for every role whose model cannot run on the given harness.
// Skips current/empty models and generic or undetected harnesses; unknown
// custom profiles are judged by model family only.
function validateProfileHarnessCompatibility(config, harness, options = {}) {
  const normalizedHarness = normalizeHarnessName(harness);
  const safeConfig = isPlainObject(config) ? config : {};
  const profileForMulti = resolveActiveProfileName(safeConfig);
  let multiRoles = LLM_ROLES;
  if (options && Array.isArray(options.roles) && options.roles.length > 0) {
    multiRoles = options.roles.filter((role) => LLM_ROLES.includes(role));
  }
  // Spec 00410 AC3/AC4: with enableMultiAgent true, each role's model is
  // validated against that role's resolved agent (explicit agent, else the
  // host harness) rather than the host harness for every role. Unknown
  // agents and model/agent family incompatibilities fail naming role+field.
  if (safeConfig.enableMultiAgent === true) {
    const mismatches = [];
    for (const role of multiRoles) {
      let resolved = null;
      try {
        resolved = resolveRoleConfig(safeConfig, role, normalizedHarness);
      } catch (_) {
        continue;
      }
      const model = resolved && typeof resolved.model === 'string' ? resolved.model.trim() : null;
      const agent = resolved && typeof resolved.agent === 'string' ? resolved.agent : null;
      const llmSection = isPlainObject(safeConfig.llmConfig) ? safeConfig.llmConfig : {};
      const rawExplicit = (isPlainObject(llmSection[role]) && normStr(llmSection[role].agent))
        || null;
      // Explicit agent may also come from the active profile; resolveRoleConfig
      // already consulted it, so flag unknown when the resolved agent came
      // from an explicit value and is not canonical. Detect explicitness via
      // the effective value as well as llmConfig.
      const effective = buildEffectiveLlmConfig(safeConfig)[role];
      const rawAgent = rawExplicit
        || (isPlainObject(effective) && normStr(effective.agent))
        || null;
      if (rawAgent && !CANONICAL_AGENTS.includes(normalizeAgentName(rawAgent))) {
        mismatches.push({
          profile: profileForMulti,
          role,
          model,
          harness: agent,
          agent,
          field: `${role}.agent`,
          reason: `unknown agent "${rawAgent}"`,
          message: `Profile "${profileForMulti}" role "${role}" field "${role}.agent" (llmConfig.${role}.agent) specifies unknown agent "${rawAgent}". Set ${role}.agent to one of: ${CANONICAL_AGENTS.join(', ')}.`
        });
        continue;
      }
      if (!model || model === 'current') continue;
      if (!agent || agent === 'generic' || agent === 'auto') continue;
      const modelLower = model.toLowerCase();
      const reasons = [];
      if (agent !== 'opencode' && modelLower.startsWith('opencode-go/')) {
        reasons.push(`model "${model}" uses the opencode-go provider, which the ${agent} agent cannot run`);
      }
      if (agent !== 'antigravity' && modelLower.startsWith('gemini-')) {
        reasons.push(`model "${model}" is a slashless gemini model, which the ${agent} agent cannot run`);
      }
      if (reasons.length === 0) continue;
      const reason = reasons.join('; ');
      mismatches.push({
        profile: profileForMulti,
        role,
        model,
        harness: agent,
        agent,
        field: `${role}.model`,
        reason,
        message: `Profile "${profileForMulti}" role "${role}" fields "${role}.model" and "${role}.agent" model "${model}" is incompatible with agent "${agent}": ${reason}. Set ${role}.agent to the matching harness or override llmConfig.${role} with a compatible model.`
      });
    }
    return mismatches;
  }
  if (!normalizedHarness || normalizedHarness === 'generic' || normalizedHarness === 'auto') {
    return [];
  }
  const profile = resolveActiveProfileName(safeConfig);
  const expectedHarness = expectedHarnessForProfile(profile);
  // Only known harness-specific profiles are judged; the default profile and
  // unknown/custom profiles are never guessed at (spec 00221 design intent).
  if (!expectedHarness) return [];
  let roles = LLM_ROLES;
  if (options && Array.isArray(options.roles) && options.roles.length > 0) {
    roles = options.roles.filter((role) => LLM_ROLES.includes(role));
  }
  const mismatches = [];
  for (const role of roles) {
    let resolved = null;
    try {
      resolved = resolveLlmConfig(safeConfig, role);
    } catch (_) {
      continue;
    }
    const model = resolved && typeof resolved.model === 'string' ? resolved.model.trim() : null;
    if (!model || model === 'current') continue;
    const reasons = [];
    const modelLower = model.toLowerCase();
    if (normalizedHarness === 'antigravity' && modelLower.startsWith('opencode-go/')) {
      reasons.push(`model "${model}" uses the opencode-go provider, which the antigravity harness cannot run`);
    }
    if (normalizedHarness === 'opencode' && modelLower.startsWith('gemini-')) {
      reasons.push(`model "${model}" is a slashless gemini model, which the opencode harness cannot run`);
    }
    // Explicit llmConfig overrides win over the profile-name rule (model
    // family rules above still apply to the overridden model).
    const llmSection = isPlainObject(safeConfig.llmConfig) ? safeConfig.llmConfig : {};
    const hasExplicitOverride = Object.prototype.hasOwnProperty.call(llmSection, role)
      && isExplicitOverride(llmSection[role]);
    if (expectedHarness && normalizedHarness !== expectedHarness && !hasExplicitOverride) {
      reasons.push(`profile "${profile}" requires the ${expectedHarness} harness`);
    }
    if (reasons.length === 0) continue;
    const reason = reasons.join('; ');
    mismatches.push({
      profile,
      role,
      model,
      harness: normalizedHarness,
      reason,
      message: `Profile "${profile}" role "${role}" model "${model}" is incompatible with harness "${normalizedHarness}": ${reason}. Set activeProfile to the matching harness profile or override llmConfig.${role} with a compatible model.`
    });
  }
  return mismatches;
}

module.exports = {
  LLM_ROLES,
  VALID_EFFORTS,
  CANONICAL_AGENTS,
  BUILTIN_PROFILES,
  resolveActiveProfileName,
  buildEffectiveLlmConfig,
  resolveLlmConfig,
  resolveRoleConfig,
  normalizeAgentName,
  detectHostHarness,
  applyModelFallback,
  validateProfileHarnessCompatibility
};
