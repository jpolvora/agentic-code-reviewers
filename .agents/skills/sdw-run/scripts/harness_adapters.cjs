'use strict';

const path = require('path');
const sandbox = require('./sandbox.cjs');
const runnerRegistry = require('./runners/registry.cjs');
const {
  VALID_EFFORTS,
  EFFORT_RANK,
  escapeDoubleQuotedShell,
  taskRoleToLlmRole
} = require('./runners/base_runner.cjs');

function parseDshModelRef(model) {
  return runnerRegistry.createRunner('dsh', {}).parseModelRef(model);
}

function buildDshPatchYaml(input, maybeEffort) {
  return runnerRegistry.createRunner('dsh', {}).buildPatchYaml(input, maybeEffort);
}

// Facade snapshot derived from the leaf runner registry (spec 00573).
// Live resolution below reads the registry on every call so test-registered
// runners resolve without editing this facade.
const ADAPTER_REGISTRY = runnerRegistry.RUNNER_REGISTRY.map((RunnerClass) => {
  const descriptor = RunnerClass.descriptor || {};
  return {
    id: descriptor.id,
    aliases: [...(descriptor.aliases || [])],
    envPrefixes: [...(descriptor.envPrefixes || [])]
  };
});
const CANONICAL_ADAPTERS = ADAPTER_REGISTRY.map((entry) => entry.id);
const ADAPTER_ALIASES = runnerRegistry.getAdapterAliases();
const VALID_ADAPTERS = runnerRegistry.getValidAdapters();

function resolveCanonicalAdapter(name) {
  if (typeof name !== 'string') return null;
  if (name === 'auto') return 'auto';
  const resolved = runnerRegistry.resolveCanonicalAgent(name);
  if (resolved) return resolved;
  try {
    return runnerRegistry.getRunnerClass(name).descriptor.id;
  } catch (_) {
    return null;
  }
}

// Single sandbox-root flag shared by every follow-up command emitter
// (sdw_run, score_evaluator, review_evaluator). Emits --root only when
// root is a sandbox clone (CR-002: one copy, no drift).
function followUpRootFlag(root) {
  try {
    return root && sandbox.readMarker(root)
      ? ` --root "${escapeDoubleQuotedShell(sandbox.normalizePath(path.resolve(root)))}"`
      : '';
  } catch (_) {
    return '';
  }
}

function isSessionEvidence(marker) {
  return runnerRegistry.isSessionEvidence(marker);
}

function collectHarnessMatches(env, options = {}) {
  return runnerRegistry.collectHarnessMatches(env, options);
}

function inspectedHarnessMarkers() {
  return runnerRegistry.inspectedHarnessMarkers();
}

/**
 * Diagnoses harness detection (spec 00133 AC3/AC4/AC5): the resolved adapter,
 * every matching adapter with its matched markers in precedence order, every
 * marker detection inspected, the winner's first matched marker (null when
 * generic), and, when options.taskContext is given, the dispatch envelope
 * formatDispatch emits for that adapter and task context. Reads the same
 * registry/matches as detectHarness, so the winner can never diverge from
 * detection.
 *
 * @param {object} [env=process.env]
 * @param {object} [options={}]
 * @param {object} [options.taskContext] - Task context to emit dispatch for (AC5)
 * @returns {{adapter: string, matches: Array<{adapter: string, markers: string[]}>, inspectedMarkers: string[], marker: string|null, dispatch?: object}}
 */
function diagnoseHarness(env = process.env, options = {}) {
  const matches = collectHarnessMatches(env, options);
  // Spec 00515 AC3: only direct session evidence selects a host; ambient
  // and filesystem install matches stay listed for diagnostics but never win.
  const sessionMatches = matches.filter((match) => match.markers.some(isSessionEvidence));
  const adapter = sessionMatches.length > 0 ? sessionMatches[0].adapter : 'generic';
  const diagnostics = {
    adapter,
    matches,
    inspectedMarkers: inspectedHarnessMarkers(),
    marker: sessionMatches.length > 0 ? sessionMatches[0].markers.find(isSessionEvidence) || null : null
  };
  if (options.taskContext) {
    const { taskContext, ...dispatchOptions } = options;
    diagnostics.dispatch = formatDispatch(adapter, taskContext, { ...dispatchOptions, env });
  }
  return diagnostics;
}

/** Detects the active runtime agent harness from session evidence. */
function detectHarness(env = process.env, options = {}) {
  void options;
  return runnerRegistry.detectSessionHarness(env);
}

function effortVariantList(model, config) {
  const variantsMap = config && config.harness && config.harness.effortVariants;
  if (!variantsMap || typeof variantsMap !== 'object' || Array.isArray(variantsMap)) return [];
  const modelKey = typeof model === 'string' ? model.trim() : '';
  if (!modelKey || !Object.prototype.hasOwnProperty.call(variantsMap, modelKey)) return [];
  const rawList = variantsMap[modelKey];
  if (!Array.isArray(rawList) || rawList.length === 0) return [];
  const list = [];
  for (const raw of rawList) {
    if (typeof raw !== 'string') continue;
    const value = raw.trim().toLowerCase();
    if (!VALID_EFFORTS.includes(value) || list.includes(value)) continue;
    list.push(value);
  }
  return list;
}

/**
 * Resolves the effective dispatch effort for a model against
 * harness.effortVariants. Requested efforts absent from the model's supported
 * list clamp to the highest supported effort ranked below them
 * (low < medium < high < xhigh < max), or the lowest supported effort when
 * none is below. `default` is the provider-default sentinel and is never
 * clamped; unknown models, absent maps, and empty lists leave the effort
 * unchanged. Never throws.
 */
function resolveEffectiveEffort(requestedEffort, model, config) {
  const rawRequested = requestedEffort === null || requestedEffort === undefined
    ? null
    : String(requestedEffort).trim();
  const requested = rawRequested || null;
  const unchanged = () => ({
    requestedEffort: requested,
    effectiveEffort: requested,
    deviated: false
  });
  if (!requested) return unchanged();
  const requestedLower = requested.toLowerCase();
  if (requestedLower === 'default' || !EFFORT_RANK.includes(requestedLower)) return unchanged();
  const variants = effortVariantList(model, config);
  if (variants.length === 0) return unchanged();
  if (variants.includes(requestedLower)) return unchanged();
  const requestedRank = EFFORT_RANK.indexOf(requestedLower);
  const ranked = variants.filter((value) => EFFORT_RANK.includes(value));
  const below = ranked.filter((value) => EFFORT_RANK.indexOf(value) < requestedRank);
  let effective;
  if (below.length > 0) {
    effective = below.reduce((best, value) => (
      EFFORT_RANK.indexOf(value) > EFFORT_RANK.indexOf(best) ? value : best
    ));
  } else if (ranked.length > 0) {
    effective = ranked.reduce((lowest, value) => (
      EFFORT_RANK.indexOf(value) < EFFORT_RANK.indexOf(lowest) ? value : lowest
    ));
  } else {
    effective = variants[0];
  }
  return {
    requestedEffort: requested,
    effectiveEffort: effective,
    deviated: effective.toLowerCase() !== requestedLower
  };
}

/**
 * Encodes a resolved effective effort into the spawn model reference as
 * `provider/model#variant` (spec 00398). Only real ranked efforts suffix;
 * absent, `default`, invalid, and `current` models keep the plain reference
 * so the host default applies and no effort is invented. An existing
 * `#variant` suffix is replaced by the effective effort. Never throws.
 */
function encodeModelReference(model, effort) {
  if (typeof model !== 'string') return model === undefined ? null : model;
  const trimmed = model.trim();
  if (!trimmed) return trimmed;
  const base = trimmed.split('#')[0];
  if (!base || base === 'current') return base || trimmed;
  const eff = typeof effort === 'string' ? effort.trim().toLowerCase() : '';
  if (!EFFORT_RANK.includes(eff)) return base;
  return `${base}#${eff}`;
}

function resolveDispatchModel(taskContext = {}, options = {}) {
  const subagentDefaults = (options.config && options.config.harness && options.config.harness.subagent) || {};
  const llmRole = taskRoleToLlmRole(taskContext.role);
  let resolvedModel = null;
  let resolvedEffort = null;
  if (llmRole) {
    try {
      const llmMod = require('../../sdw-config/scripts/llm_config.cjs');
      if (llmMod && typeof llmMod.resolveLlmConfig === 'function') {
        const res = llmMod.resolveLlmConfig(options.config || {}, llmRole);
        if (res) {
          resolvedModel = res.model;
          resolvedEffort = res.effort;
          // Spec 00080 AC8: unavailable configured model falls back to "current".
          const available = options.availableModels
            || (options.config && options.config.availableModels);
          if (llmMod && typeof llmMod.applyModelFallback === 'function' && Array.isArray(available) && available.length > 0) {
            const fb = llmMod.applyModelFallback(llmRole, { model: resolvedModel, effort: resolvedEffort, source: res.source }, available);
            if (fb) {
              resolvedModel = fb.model;
              resolvedEffort = fb.effort;
            }
          }
        }
      }
    } catch (_) {
      // fall through to defaults
    }
  }
  // Precedence: explicit taskContext value > resolved llmConfig/legacy/current > harness defaults > built-in.
  // Legacy knobs remain supported overrides below an explicit llmConfig value.
  const model = taskContext.model || resolvedModel || subagentDefaults.defaultModel || 'flash';
  const requestedEffort = taskContext.requestedEffort
    || taskContext.effort
    || options.requestedEffort
    || options.effort
    || resolvedEffort
    || subagentDefaults.defaultEffort
    || 'low';
  const resolved = resolveEffectiveEffort(requestedEffort, model, options.config || {});
  return {
    model,
    modelRef: encodeModelReference(model, resolved.effectiveEffort),
    effort: resolved.effectiveEffort,
    requestedEffort: resolved.requestedEffort,
    effectiveEffort: resolved.effectiveEffort,
    llmRole
  };
}

function mapClaudeHostModel(model, role) {
  return runnerRegistry.createRunner('claude-code', {}).mapClaudeHostModel(model, role);
}

// Claude effort is forwarded only when explicitly provided (context/options)
// or configured via llmConfig/harness defaults; the resolveDispatchModel
// built-in 'low' fallback is not explicit configuration and emits no flag.
function configuredClaudeEffort(options, llmRole) {
  const config = options && options.config;
  if (!config || !llmRole) return null;
  let configured = null;
  try {
    const llmMod = require('../../sdw-config/scripts/llm_config.cjs');
    if (llmMod && typeof llmMod.resolveLlmConfig === 'function') {
      const res = llmMod.resolveLlmConfig(config, llmRole);
      if (res && typeof res.effort === 'string') configured = res.effort.trim().toLowerCase();
    }
  } catch (_) {
    // fall through to harness defaults
  }
  if (!configured && config.harness && config.harness.subagent
    && typeof config.harness.subagent.defaultEffort === 'string') {
    configured = config.harness.subagent.defaultEffort.trim().toLowerCase();
  }
  return configured && EFFORT_RANK.includes(configured) ? configured : null;
}

function claudeEffortFlag(contextLike, options, llmRole, effectiveEffort) {
  const ctx = contextLike && typeof contextLike === 'object' ? contextLike : {};
  const opts = options && typeof options === 'object' ? options : {};
  const raw = [ctx.effort, ctx.requestedEffort, opts.effort].find((value) => value !== undefined);
  const effective = typeof effectiveEffort === 'string' ? effectiveEffort.trim().toLowerCase() : '';
  if (raw !== undefined) {
    if (typeof raw !== 'string') return null;
    const lower = raw.trim().toLowerCase();
    if (!EFFORT_RANK.includes(lower)) return null;
    return EFFORT_RANK.includes(effective) ? effective : lower;
  }
  const configured = configuredClaudeEffort(opts, llmRole);
  if (!configured) return null;
  return EFFORT_RANK.includes(effective) ? effective : configured;
}

/**
 * Formats a task dispatch envelope tailored to the targeted harness adapter.
 * Delegates argv/shell rendering to the registered runner (spec 00573);
 * model/effort resolution stays here because it reads llmConfig.
 */
function formatDispatch(adapterName, taskContext = {}, options = {}) {
  const context = taskContext && typeof taskContext === 'object' ? taskContext : {};
  const opts = options && typeof options === 'object' ? options : {};
  let target = adapterName;
  if (!target || target === 'auto') {
    target = detectHarness(opts.env || process.env, opts);
  }
  const canonical = resolveCanonicalAdapter(target);
  if (!canonical || canonical === 'auto') {
    console.warn(`[sdw-harness] Warning: Unrecognized harness adapter "${target}". Falling back to generic.`);
    target = 'generic';
  } else {
    target = canonical;
  }
  const promptFile = context.promptFile || '';
  const promptText = promptFile
    ? `Read ${promptFile} and execute it exactly as written, then report back per its report contract.`
    : (context.promptContent || '');
  const { model, modelRef, effort, requestedEffort, effectiveEffort, llmRole } = resolveDispatchModel(context, opts);
  const modelFlagValue = model && model !== 'current' ? model : null;
  const effortFlagValue = VALID_EFFORTS.includes(effort) ? effort : null;
  let runner = null;
  try {
    runner = runnerRegistry.createRunner(target, {});
  } catch (_) {
    runner = null;
  }
  if (runner && runner.descriptor && runner.descriptor.binary) {
    const runnerEffort = typeof runner.resolveExplicitEffort === 'function'
      ? claudeEffortFlag(context, opts, llmRole, effectiveEffort)
      : effort;
    const patchPath = (opts.patchPath || opts.patchFile) || context.patchPath || context.patchFile || null;
    const timeoutMs = typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : undefined;
    const finalCommand = runner.formatShellCommand({
      role: context.role,
      model: modelFlagValue,
      effort: runnerEffort,
      promptText,
      promptFile,
      patchFile: patchPath,
      patchPath,
      timeoutMs,
      nonInteractive: false
    });
    return {
      harness: target,
      mode: 'cli',
      command: finalCommand,
      model,
      modelRef,
      effort,
      requestedEffort,
      effectiveEffort
    };
  }
  const instruction = promptFile
    ? `Read ${promptFile} and execute it exactly as written, then report back per its report contract.`
    : (promptText || `Execute task: ${context.taskId || 'unspecified'}`);
  return {
    harness: target,
    mode: 'instruction',
    instruction,
    promptFile,
    model,
    modelRef,
    effort,
    requestedEffort,
    effectiveEffort
  };
}

/**
 * Formats a host-native subagent dispatch block via the registered runner.
 * Model/effort resolution (including the Claude explicit-effort rule)
 * stays here because it reads llmConfig; instruction text comes from the runner.
 */
function formatHostNativeDispatch(adapterName, taskContext = {}, options = {}) {
  const context = taskContext && typeof taskContext === 'object' ? taskContext : {};
  const opts = options && typeof options === 'object' ? options : {};
  let target = adapterName;
  if (!target || target === 'auto') {
    target = detectHarness(opts.env || process.env, opts);
  }
  const canonical = resolveCanonicalAdapter(target);
  const harness = canonical || (typeof target === 'string' && target.trim() ? target.trim() : 'generic');
  const role = context.role || opts.role || null;
  let model = context.model || opts.model || null;
  let effort = context.effort || context.requestedEffort || opts.effort || null;
  if (!model || !effort) {
    const resolved = resolveDispatchModel(context, opts);
    model = model || resolved.model || 'current';
    effort = effort || resolved.effort || 'default';
  }
  const promptFile = context.promptFile || opts.promptFile || '';
  const promptText = promptFile
    ? `Read ${promptFile} and execute it exactly as written, then report back per its report contract.`
    : (context.promptContent || context.instruction || opts.promptContent || '');
  let runner = null;
  if (canonical) {
    try {
      runner = runnerRegistry.createRunner(canonical, {});
    } catch (_) {
      runner = null;
    }
  }
  if (runner) {
    const roleLabel = role || 'implement';
    const hasExplicitEffortHook = typeof runner.resolveExplicitEffort === 'function';
    const runnerEffort = hasExplicitEffortHook
      ? claudeEffortFlag(context, opts, taskRoleToLlmRole(roleLabel) || roleLabel, effort)
      : effort;
    const result = runner.formatHostNative(
      {
        role,
        model,
        effort: runnerEffort,
        requestedEffort: hasExplicitEffortHook ? undefined : effort,
        promptFile,
        promptText,
        promptContent: promptText
      },
      hasExplicitEffortHook ? { effort: runnerEffort, requestedEffort: runnerEffort } : {}
    );
    const resultObject = result && typeof result === 'object' ? result : { instruction: String(result || '') };
    return {
      ...resultObject,
      harness,
      promptFile,
      model,
      effort,
      requestedEffort: effort,
      effectiveEffort: effort
    };
  }
  const instruction = `Dispatch this task through the native subagent mechanism of host harness "${harness}".`
    + ` Use model "${model}" with effort "${effort}" for role ${role || 'implement'} where the host supports subagent model/effort selection.`
    + ` No CLI runner command is used for this role. Hand the worker this prompt: ${promptText}`;
  return {
    harness,
    dispatchChannel: 'host-subagent',
    mode: 'host-subagent',
    instruction,
    block: instruction,
    text: instruction,
    promptFile,
    model,
    effort,
    requestedEffort: effort,
    effectiveEffort: effort
  };
}

/** Returns user confirmation modality via the registered runner. */
function formatConfirmation(adapterName, promptContext = {}, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const ctx = promptContext && typeof promptContext === 'object' ? promptContext : {};
  let target = adapterName;
  if (!target || target === 'auto') {
    target = detectHarness(opts.env || process.env, opts);
  } else {
    const canonical = resolveCanonicalAdapter(target);
    if (!canonical || canonical === 'auto') {
      return {
        harness: 'generic',
        modality: 'default'
      };
    }
    target = canonical;
  }
  try {
    return runnerRegistry.createRunner(target, {}).formatConfirmation(ctx);
  } catch (_) {
    return {
      harness: target,
      modality: 'readline',
      prompt: ctx.question
    };
  }
}

module.exports = {
  VALID_ADAPTERS,
  VALID_EFFORTS,
  ADAPTER_REGISTRY,
  CANONICAL_ADAPTERS,
  ADAPTER_ALIASES,
  resolveCanonicalAdapter,
  resolveEffectiveEffort,
  encodeModelReference,
  resolveDispatchModel,
  isSessionEvidence,
  detectHarness,
  diagnoseHarness,
  formatDispatch,
  parseDshModelRef,
  buildDshPatchYaml,
  formatHostNativeDispatch,
  mapClaudeHostModel,
  CLAUDE_ROLE_MODES: runnerRegistry.getRunnerClass('claude-code').descriptor.roleModes,
  formatConfirmation,
  followUpRootFlag
};
