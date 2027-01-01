'use strict';

const {
  SdwRunnerBase,
  EFFORT_RANK,
  normalizeDispatchContext,
  modelCompatibleForAgent,
  hostNativeContext,
  hostNativeResult
} = require('./base_runner.cjs');

const CLAUDE_ROLE_MODES = {
  judge: 'plan',
  reviewer: 'plan',
  retro: 'plan',
  implement: 'acceptEdits',
  test: 'acceptEdits',
  fixer: 'acceptEdits',
  ship: 'acceptEdits',
  refine: 'acceptEdits'
};
const CLAUDE_HOST_ALIASES = ['opus', 'sonnet', 'haiku', 'fable'];
const CLAUDE_ANTHROPIC_ALLOWLIST = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_CUSTOM_HEADERS',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_FABLE_MODEL'
];
const CLAUDE_CATALOG_MODEL_ENV_KEYS = [
  'ANTHROPIC_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_FABLE_MODEL'
];

function mapClaudeHostModel(model, role) {
  const roleLabel = role || 'implement';
  if (typeof model !== 'string' || !model.trim() || model.trim() === 'current') return null;
  const trimmed = model.trim();
  const lower = trimmed.toLowerCase();
  if (CLAUDE_HOST_ALIASES.includes(lower)) return lower;
  for (const alias of CLAUDE_HOST_ALIASES) {
    if (lower === `claude-${alias}` || lower.startsWith(`claude-${alias}-`)) return alias;
  }
  throw new Error(
    `Claude host-subagent dispatch fail-closed for role "${roleLabel}": model "${trimmed}" is not mappable to a Claude Agent alias. `
    + `Allowed aliases: ${CLAUDE_HOST_ALIASES.join(', ')}.`
  );
}

function resolveExplicitEffortImpl(contextLike, options, effectiveEffort) {
  const ctx = contextLike && typeof contextLike === 'object' ? contextLike : {};
  const opts = options && typeof options === 'object' ? options : {};
  const raw = [ctx.effort, ctx.requestedEffort, opts.effort].find((value) => value !== undefined);
  const effective = typeof effectiveEffort === 'string' ? effectiveEffort.trim().toLowerCase() : '';
  if (raw === undefined) return null;
  if (typeof raw !== 'string') return null;
  const lower = raw.trim().toLowerCase();
  if (!EFFORT_RANK.includes(lower)) return null;
  return EFFORT_RANK.includes(effective) ? effective : lower;
}

class ClaudeRunner extends SdwRunnerBase {
  static descriptor = {
    id: 'claude-code',
    aliases: ['claude'],
    configAgentIds: ['claude', 'claude-code'],
    binary: 'claude',
    supportsCli: true,
    supportsHostSubagent: true,
    supportsEffort: true,
    supportsModelOverride: true,
    envPrefixes: ['CLAUDE_'],
    envAllowlist: CLAUDE_ANTHROPIC_ALLOWLIST,
    envExcludePrefixes: [],
    sessionEnvKeys: ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE', 'CLAUDE_PROJECT_DIR'],
    installMarkers: [],
    roleModes: CLAUDE_ROLE_MODES,
    confirmationModality: 'readline',
    profilePrefixes: ['claude-']
  };

  static CLAUDE_ROLE_MODES = CLAUDE_ROLE_MODES;
  static CLAUDE_HOST_ALIASES = CLAUDE_HOST_ALIASES;

  static mapClaudeHostModel(model, role) {
    return mapClaudeHostModel(model, role);
  }

  static resolveExplicitEffort(contextLike, options, effectiveEffort) {
    return resolveExplicitEffortImpl(contextLike, options, effectiveEffort);
  }

  mapClaudeHostModel(model, role) {
    return mapClaudeHostModel(model, role);
  }

  resolveExplicitEffort(contextLike, options, effectiveEffort) {
    return resolveExplicitEffortImpl(contextLike, options, effectiveEffort);
  }

  buildArgv(ctx = {}) {
    const { llmRole, model, effort, promptText } = normalizeDispatchContext(ctx);
    const argv = ['-p', promptText];
    if (model) argv.push('--model', model);
    if (effort && effort !== 'default') argv.push('--effort', effort);
    const mode = llmRole && CLAUDE_ROLE_MODES[llmRole] ? CLAUDE_ROLE_MODES[llmRole] : null;
    if (mode) argv.push('--permission-mode', mode);
    argv.push('--permission-prompts', 'none');
    return { binary: this.descriptor.binary, argv };
  }

  formatHostNative(ctx = {}, options = {}) {
    const hc = hostNativeContext(ctx, options);
    const roleLabel = hc.role || 'implement';
    const model = hc.model || 'current';
    const alias = mapClaudeHostModel(model, roleLabel);
    const hostEffort = resolveExplicitEffortImpl(ctx, options, hc.effort);
    const modelClause = alias
      ? ` with Agent model alias "${alias}"`
      : ' with no explicit model override (inherit the host model)';
    const effortClause = hostEffort
      ? ` and effort "${hostEffort}"`
      : ' and no explicit effort override';
    const instruction = `Delegate this task to a single Claude Code subagent via the Agent tool for role ${roleLabel}:`
      + ` give it the prompt "${hc.promptText}"${modelClause}${effortClause}.`
      + ` Claude Code spawns the child in-process; do not start an external CLI process for this role.`;
    return hostNativeResult('claude-code', instruction, ctx, options, { model, effort: hc.effort || 'default' });
  }

  isModelCompatible(model) {
    return modelCompatibleForAgent('claude-code', model);
  }

  resolveModelCatalog(env) {
    const source = env && typeof env === 'object' ? env : {};
    const models = [...CLAUDE_HOST_ALIASES];
    for (const key of CLAUDE_CATALOG_MODEL_ENV_KEYS) {
      const value = source[key];
      if (typeof value === 'string' && value.trim() && !models.includes(value.trim())) {
        models.push(value.trim());
      }
    }
    return { source: 'claude-aliases', models };
  }

  matchesCatalogModel(model, catalog) {
    if (!catalog) return true;
    if (typeof model !== 'string' || !model.trim()) return false;
    if (Array.isArray(catalog.models) && catalog.models.includes(model)) return true;
    if (catalog.source === 'claude-aliases') {
      return /^claude-(opus|sonnet|haiku|fable)-[^\s]+$/i.test(model);
    }
    return false;
  }
}

module.exports = {
  ClaudeRunner,
  CLAUDE_ROLE_MODES,
  CLAUDE_HOST_ALIASES,
  CLAUDE_ANTHROPIC_ALLOWLIST,
  mapClaudeHostModel
};
