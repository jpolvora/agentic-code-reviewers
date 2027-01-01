import { resolve, relative, isAbsolute } from 'node:path';
import { existsSync, readFileSync, realpathSync, readdirSync } from 'node:fs';
import {
  DEFAULT_CURSOR_REVIEWER_MODEL,
  resolveCursorModelShape,
} from './engine/cursor-sdk/model.js';
import { assertOpencodeModel, DEFAULT_OPENCODE_MODEL } from './engine/opencode/model.js';
import {
  assertOpencodeV2Model,
  DEFAULT_OPENCODE_V2_MODEL,
} from './engine/opencode-v2/model.js';
import { parseEngineName } from './engine/index.js';
import type { ReviewerEngineName } from './engine/types.js';
import { buildBotTag } from './bot-tag.js';
import { detectSourceBranchRef, runGit, tryResolveTargetRef } from './git/diff.js';
import { resolveAutoFixBuildCommand } from './git/autofix-build.js';
import { MAX_DIFF_PROMPT_BYTES } from './git/diff-prompt.js';
import { ENV, ENV_PREFIX, env } from './env.js';
import {
  buildDefaultProtectedPatterns,
  DEFAULT_MAX_COMMENT_CHARS,
} from './ado/safe-outputs.js';
import { ProjectValidationError, resolveProject } from './project.js';
import {
  REVIEW_POLICY_REF_MODES,
  resolveContainedRealPath,
  type ReviewPolicyRefMode,
} from './project/review-policy.js';

export interface StackConfig {
  name: string;
  includePatterns: string[];
  promptFileName: string;
}

export const STACKS: Record<string, StackConfig> = {
  'abp/angular': {
    name: 'ABP/Angular',
    includePatterns: ['**/*.cs', '**/*.ts', '**/*.html', '*.cs', '*.ts', '*.html'],
    promptFileName: 'abp-angular.md',
  },
  'php/laravel': {
    name: 'PHP/Laravel',
    includePatterns: [
      '**/*.php',
      '**/*.js',
      '**/*.ts',
      '**/*.vue',
      '**/*.html',
      '**/*.css',
      '**/*.json',
      '*.php',
      '*.js',
      '*.ts',
      '*.vue',
      '*.html',
      '*.css',
      '*.json',
    ],
    promptFileName: 'php-laravel.md',
  },
  'nextjs/react': {
    name: 'Next.js/React',
    includePatterns: [
      '**/*.ts',
      '**/*.tsx',
      '**/*.js',
      '**/*.jsx',
      '**/*.html',
      '**/*.css',
      '**/*.json',
      '*.ts',
      '*.tsx',
      '*.js',
      '*.jsx',
      '*.html',
      '*.css',
      '*.json',
    ],
    promptFileName: 'nextjs-react.md',
  },
  'typescript': {
    name: 'TypeScript',
    includePatterns: ['**/*.ts', '**/*.tsx', '**/*.json', '*.ts', '*.tsx', '*.json'],
    promptFileName: 'typescript.md',
  },
};

export function getStackConfig(stackName: string): StackConfig | undefined {
  const normalized = stackName.trim().toLowerCase();
  if (normalized === 'abp/angular' || normalized === 'abp-angular' || normalized === 'abpangular') {
    return STACKS['abp/angular'];
  }
  if (normalized === 'php/laravel' || normalized === 'php-laravel' || normalized === 'phplaravel') {
    return STACKS['php/laravel'];
  }
  if (normalized === 'nextjs/react' || normalized === 'nextjs-react' || normalized === 'nextjs' || normalized === 'react' || normalized === 'next.js/react' || normalized === 'next.js-react') {
    return STACKS['nextjs/react'];
  }
  if (normalized === 'typescript' || normalized === 'ts') {
    return STACKS['typescript'];
  }
  if (normalized === 'custom') {
    return {
      name: 'Custom',
      includePatterns: DEFAULT_INCLUDE,
      promptFileName: '',
    };
  }
  if (normalized === 'none') {
    return {
      name: 'None',
      includePatterns: ['**/*'],
      promptFileName: '',
    };
  }
  return undefined;
}

export function detectStack(repoRoot: string): string | undefined {
  try {
    // 1. Check Laravel/PHP
    if (existsSync(resolve(repoRoot, 'artisan')) || existsSync(resolve(repoRoot, 'composer.json'))) {
      return 'PHP/Laravel';
    }

    // Read package.json if exists to inspect dependencies
    const pkgPath = resolve(repoRoot, 'package.json');
    let isAngular = false;
    let isNext = false;
    let isTs = false;

    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
          dependencies?: Record<string, string>;
          devDependencies?: Record<string, string>;
        };
        const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };

        isAngular = '@angular/core' in deps;
        isNext = 'next' in deps;
        isTs = 'typescript' in deps || 'tsx' in deps;
      } catch {
        // ignore
      }
    }

    // 2. Check Next.js/React
    if (
      isNext ||
      existsSync(resolve(repoRoot, 'next.config.js')) ||
      existsSync(resolve(repoRoot, 'next.config.mjs')) ||
      existsSync(resolve(repoRoot, 'next.config.ts'))
    ) {
      return 'Next.js/React';
    }

    // 3. Check ABP/Angular
    if (
      isAngular ||
      existsSync(resolve(repoRoot, 'angular.json')) ||
      existsSync(resolve(repoRoot, 'angular')) ||
      existsSync(resolve(repoRoot, 'src', 'frontend'))
    ) {
      return 'ABP/Angular';
    }

    // 4. Check C# / Solution files (check before generic tsconfig.json)
    const files = readdirSync(repoRoot);
    if (files.some((f) => f.endsWith('.sln') || f.endsWith('.csproj'))) {
      return 'ABP/Angular';
    }

    // 5. Check TypeScript
    if (isTs || existsSync(resolve(repoRoot, 'tsconfig.json'))) {
      return 'TypeScript';
    }
  } catch {
    // ignore filesystem errors
  }

  return undefined;
}

export interface ReviewerConfig {
  repoRoot: string;
  runnerRoot: string;
  cursorApiKey: string;
  /** Engine de execução LLM (default: cursor-sdk). */
  engine: ReviewerEngineName;
  model: string;
  /** Variante do modelo / reasoning effort (ex.: low, medium, high, max — opencode). */
  variant?: string;
  /** Tag nos comentários — derivada da engine (`buildBotTag`). */
  botTag: string;
  verbose: boolean;
  dryRun: boolean;
  includeUncommitted: boolean;
  seedTest: boolean;

  sourceBranch: string;
  targetBranch: string;

  provider: 'azuredevops' | 'github';

  organization: string;
  project: string;
  repositoryName: string;
  pullRequestId: number;
  /** Origem do ID da PR: `--pr-id`, `SYSTEM_PULLREQUEST_PULLREQUESTID`, etc. */
  pullRequestIdSource: string;

  adoAccessToken: string;

  includePatterns: string[];
  excludePatterns: string[];

  skillPath: string;
  systemPromptPath: string;
  projectName: string;
  version: string;

  /** Orçamento de rodadas fix→review antes de escalar para revisão humana (0 desabilita). */
  maxRounds: number;
  /** Score mínimo (inclusive) para publicar issue como thread na PR. */
  scoreMin: number;
  stack: string;
  stackPromptPath: string | null;
  stackSource: 'cli' | 'env' | 'detected' | 'fallback';
  customPromptContent?: string;
  /** Repo-relative POSIX path when `--custom-prompt` names a repo-local file (undefined for inline strings). */
  customPromptPath?: string;
  /** Ref mode for `REVIEW.md` / repo-local `--custom-prompt` loading (`base` default when unset). */
  reviewPolicyRef?: ReviewPolicyRefMode;

  /** Safe Outputs gate — deterministic post-LLM validation. */
  safeOutputs: boolean;
  requireDiffLine: boolean;
  maxCommentChars: number;
  protectedPatterns: string[];

  /** Task-specific prompt modules (auto or forced via env). */
  promptModules: string[];

  /** MCP review tools (read-only context gathering). */
  mcpEnabled: boolean;
  mcpTools: string[];
  mcpLintCmd: string;
  mcpTestCmd: string;

  /** In-process parallel chunk count (1 = single agent). */
  parallelChunks: number;
  /** Opt-in verification pass over net-new findings before posting (default false). */
  verifyFindings: boolean;

  /** Artifact generation modes (stdout only). */
  generateCommitMessage: boolean;
  generatePrDescription: boolean;
  artifactsOnly: boolean;
  autoFix: boolean;
  /** Comando de build pós-commit no auto-fix; null = ignorar (sem script ou env vazio). */
  autoFixBuildCommand: string | null;
  /** Limite máximo em bytes do diff embutido no prompt do reviewer. */
  diffMaxBytes: number;
  /** Preset de intensidade resolvido (`quick`/`standard`/`deep`); ausente = defaults legados. */
  reviewLevel?: ReviewLevel;
  /** Timeout dos engines em ms — resolvido por `loadConfig` (preset ou override explícito). */
  timeoutMs?: number;
  /** Orçamento de tokens por run (0 = desligado); consumido pelas tarefas de guardrail. */
  maxTokensPerRun?: number;
  /** Cap on net-new minor findings per run (0 = unlimited, default). */
  maxMinor?: number;
  /** Caminho do relatório JSON do run (opcional; `""` = desligado). */
  reportPath: string;
}

export const REVIEW_LEVELS = ['quick', 'standard', 'deep'] as const;
export type ReviewLevel = (typeof REVIEW_LEVELS)[number];

/** Valores de preset por knob; `standard` reproduz os defaults atuais. */
const REVIEW_LEVEL_PRESETS: Record<
  ReviewLevel,
  { scoreMin: number; timeoutMs: number; maxRounds: number; diffMaxBytes: number }
> = {
  quick: { scoreMin: 7, timeoutMs: 300_000, maxRounds: 5, diffMaxBytes: 50_000 },
  standard: { scoreMin: 6, timeoutMs: 600_000, maxRounds: 10, diffMaxBytes: 100_000 },
  deep: { scoreMin: 6, timeoutMs: 1_200_000, maxRounds: 10, diffMaxBytes: 200_000 },
};

/** Resolved preset for a review level (undefined when no level is configured); unknown levels throw. */
export function getReviewLevelPreset(
  level: string | undefined,
): { scoreMin: number; timeoutMs: number; maxRounds: number; diffMaxBytes: number } | undefined {
  const resolved = resolveReviewLevel(level);
  return resolved ? { ...REVIEW_LEVEL_PRESETS[resolved] } : undefined;
}

/** Effective scoreMin for a level: explicit scoreMin wins, then the level preset, then the default (6). */
export function resolveScoreMinForReviewLevel(
  level: string | undefined,
  explicitScoreMin?: number,
): number {
  if (explicitScoreMin !== undefined) {
    if (!Number.isInteger(explicitScoreMin) || explicitScoreMin < 0 || explicitScoreMin > MAX_SCORE_MIN) {
      throw new Error(
        `Invalid --score-min (scoreMin) value "${explicitScoreMin}": expected a finite integer between 0 and 10.`,
      );
    }
    return explicitScoreMin;
  }
  return getReviewLevelPreset(level)?.scoreMin ?? DEFAULT_SCORE_MIN;
}

export interface CliArgs {
  dryRun?: boolean;
  verbose?: boolean;
  sourceBranch?: string;
  targetBranch?: string;
  organization?: string;
  project?: string;
  repository?: string;
  pullRequestId?: number;
  model?: string;
  repoRoot?: string;
  includeUncommitted?: boolean;
  seedTest?: boolean;
  help?: boolean;
  ado?: boolean;
  gh?: boolean;
  stack?: string;
  customPrompt?: string;
  reviewPolicyRef?: string;
  includePatterns?: string;
  excludePatterns?: string;
  scoreMin?: number;
  diffMaxBytes?: number;
  reviewLevel?: string;
  timeoutMs?: number;
  maxRounds?: number;
  maxTokensPerRun?: number;
  maxMinor?: number;
  engine?: string;
  variant?: string;
  generateCommitMessage?: boolean;
  generatePrDescription?: boolean;
  artifactsOnly?: boolean;
  autoFix?: boolean;
  verifyFindings?: boolean;
  reportPath?: string;
}

const DEFAULT_INCLUDE = ['**/*.cs', '**/*.ts', '**/*.html', '*.cs', '*.ts', '*.html'];

/** Globs extras no diff quando REVIEW_SELF=true (CI, scripts) — mesclados à stack se INCLUDE_PATTERNS não for explícito. */
export const SELF_REVIEW_INCLUDE_EXTRA = ['**/*.yml', '**/*.yaml', '**/*.sh'] as const;

const DEFAULT_MODEL = DEFAULT_CURSOR_REVIEWER_MODEL;

const BASE_EXCLUDE = ['*/proxy/*', '*/bin/*', '*/obj/*', '*.md', '*.csproj', 'secret.txt'];

const DEFAULT_MAX_ROUNDS = 10;
const DEFAULT_ENGINE: ReviewerEngineName = 'cursor-sdk';
const DEFAULT_SCORE_MIN = 6;
const DEFAULT_TIMEOUT_MS = 600_000;
const DEFAULT_MAX_TOKENS_PER_RUN = 0;
const MAX_SCORE_MIN = 10;
export const DEFAULT_DIFF_MAX_BYTES = MAX_DIFF_PROMPT_BYTES;

function parseEngine(value: string | undefined): ReviewerEngineName {
  return parseEngineName(value);
}

function resolveReviewerModel(engine: ReviewerEngineName, cliModel?: string): string {
  const fallback =
    engine === 'opencode-v2'
      ? DEFAULT_OPENCODE_V2_MODEL
      : engine === 'opencode'
        ? DEFAULT_OPENCODE_MODEL
        : DEFAULT_MODEL;
  const raw = resolveOptionalEnv(cliModel ?? env.model(), fallback);
  // Shape-only at parse time. Cursor catalog validation (`Cursor.models.list()`)
  // is async and runs at engine execution time via the engine model capability.
  if (engine === 'opencode-v2') return assertOpencodeV2Model(raw);
  return engine === 'opencode' ? assertOpencodeModel(raw) : resolveCursorModelShape(raw);
}

/** Lê um inteiro 0–10 de env/CLI; usa fallback se ausente, inválido ou macro ADO. */
export function parseScoreMin(value: string | number | undefined, fallback: number = DEFAULT_SCORE_MIN): number {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 0 && value <= MAX_SCORE_MIN ? value : fallback;
  }
  const trimmed = value?.trim() ?? '';
  if (!trimmed || isUnexpandedPipelineMacro(trimmed)) {
    return fallback;
  }
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= MAX_SCORE_MIN ? parsed : fallback;
}

/** Lê limite de bytes do diff de env/CLI; usa fallback se ausente, inválido ou macro ADO. */
export function parseDiffMaxBytes(
  value: string | number | undefined,
  fallback: number = DEFAULT_DIFF_MAX_BYTES,
): number {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 0 ? value : fallback;
  }
  const trimmed = value?.trim() ?? '';
  if (!trimmed || isUnexpandedPipelineMacro(trimmed)) {
    return fallback;
  }
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

/** Lê um inteiro >= 0 de env; usa fallback se ausente, inválido ou macro ADO. */
function parseNonNegativeInt(value: string | undefined, fallback: number): number {
  const trimmed = value?.trim() ?? '';
  if (!trimmed || isUnexpandedPipelineMacro(trimmed)) {
    return fallback;
  }
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

/**
 * Valor explícito válido de um knob (CLI ou env); `undefined` quando ausente,
 * inválido ou macro ADO não expandida — nesse caso o preset/default prevalece.
 */
function parseExplicitInt(
  value: string | number | undefined,
  min: number,
  max: number = Number.POSITIVE_INFINITY,
): number | undefined {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= min && value <= max ? value : undefined;
  }
  const trimmed = value?.trim() ?? '';
  if (!trimmed || isUnexpandedPipelineMacro(trimmed)) {
    return undefined;
  }
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : undefined;
}

/** Resolve e valida o preset; nível desconhecido falha rápido nomeando os válidos. */
function resolveReviewLevel(raw: string | undefined): ReviewLevel | undefined {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed || isUnexpandedPipelineMacro(trimmed)) {
    return undefined;
  }
  const normalized = trimmed.toLowerCase() as ReviewLevel;
  if (!(REVIEW_LEVELS as readonly string[]).includes(normalized)) {
    throw new Error(
      `Invalid review level "${trimmed}": expected one of quick, standard, deep.`,
    );
  }
  return normalized;
}

/** Resolve e valida o modo de ref da policy; default `base`, CLI sobre env. */
function resolveReviewPolicyRef(cli: CliArgs): ReviewPolicyRefMode {
  const raw = cli.reviewPolicyRef ?? env.reviewPolicyRef();
  const trimmed = raw?.trim() ?? '';
  if (!trimmed || isUnexpandedPipelineMacro(trimmed)) {
    return 'base';
  }
  const normalized = trimmed.toLowerCase() as ReviewPolicyRefMode;
  if (!(REVIEW_POLICY_REF_MODES as readonly string[]).includes(normalized)) {
    throw new Error(
      `Invalid review policy ref "${trimmed}": expected one of base, head, none.`,
    );
  }
  return normalized;
}

/**
 * Presence probe only (no content enters the prompt here): tells loadConfig
 * whether a policy file will be loaded later by src/index.ts, so
 * `--stack Custom` without `--custom-prompt` is allowed without forcing a
 * stack fallback. In `head` mode the probe reads only a realpath-contained
 * working-tree file. In `base` mode it resolves/fetches the exact target ref
 * first (same resolution as `prepareLocalReviewWorkspace`) and reads that
 * ref only — never an ad hoc candidate that may not have been fetched yet.
 */
function hasReviewPolicyFile(
  repoRoot: string,
  targetBranch: string,
  refMode: ReviewPolicyRefMode,
  relativePath: string = 'REVIEW.md',
): boolean {
  if (refMode === 'none') {
    return false;
  }
  if (refMode === 'head') {
    try {
      const canonicalPath = resolveContainedRealPath(repoRoot, relativePath);
      return canonicalPath !== undefined && readFileSync(canonicalPath, 'utf8').trim().length > 0;
    } catch {
      return false;
    }
  }
  const ref = tryResolveTargetRef(repoRoot, targetBranch);
  if (!ref) {
    return false;
  }
  try {
    return runGit(repoRoot, ['show', `${ref}:${relativePath}`]).trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * Normalized repo-relative POSIX path for any `--custom-prompt` value that
 * resolves inside `repoRoot` — relative, absolute, `./`-prefixed, or with
 * non-normalized segments (`.`/`..` that stay inside). Containment is
 * lexical first (so a deleted-on-head file still classifies), with a
 * realpath-root fallback for a symlinked repo root given by its real path.
 * Returns `undefined` for inline values and for paths escaping the root.
 */
function normalizedRepoRelativePath(customPromptVal: string, repoRoot: string): string | undefined {
  const trimmed = customPromptVal.trim();
  if (!trimmed || trimmed.includes('\n') || trimmed.includes('\r')) {
    return undefined;
  }
  const slashNormalized = trimmed.replace(/\\/g, '/');
  const rootAbs = resolve(repoRoot);
  const candidateAbs = isAbsolute(slashNormalized)
    ? resolve(slashNormalized)
    : resolve(rootAbs, slashNormalized);

  const roots = [rootAbs];
  try {
    const realRoot = realpathSync(rootAbs);
    if (realRoot !== rootAbs) roots.push(realRoot);
  } catch {
    // Root may not exist (temp dirs in tests); lexical containment still applies.
  }
  const candidates = [candidateAbs];
  try {
    if (existsSync(candidateAbs)) {
      const realCandidate = realpathSync(candidateAbs);
      if (realCandidate !== candidateAbs) candidates.push(realCandidate);
    }
  } catch {
    // Unreadable candidate: lexical containment still applies.
  }

  for (const candidate of candidates) {
    for (const root of roots) {
      const rel = relative(root, candidate).replace(/\\/g, '/');
      if (rel && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel)) {
        return rel;
      }
    }
  }
  return undefined;
}

function parseCsvPatterns(value: string | undefined): string[] {
  if (!value?.trim()) return [];
  return value
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/** Mescla padrões da stack com CI/scripts quando o runner revisa a si mesmo. */
export function mergeIncludePatternsForSelfReview(
  base: string[],
  reviewSelf: boolean,
): string[] {
  if (!reviewSelf) return base;
  const merged = [...base];
  for (const pattern of SELF_REVIEW_INCLUDE_EXTRA) {
    if (!merged.includes(pattern)) {
      merged.push(pattern);
    }
  }
  return merged;
}

function resolveExcludePatterns(repoRoot: string, runnerRoot: string, cliExcludePatterns?: string): string[] {
  const patterns = [...BASE_EXCLUDE];

  const reviewSelf = parseBool(env.reviewSelf(), false);
  if (!reviewSelf) {
    const relPath = relative(repoRoot, runnerRoot);
    if (relPath && !relPath.startsWith('..') && !isAbsolute(relPath)) {
      const normalized = relPath.replace(/\\/g, '/');
      patterns.push(`${normalized}/**`);
    } else {
      patterns.push('scripts/cursor-reviewer/**');
    }
  }

  patterns.push(...parseCsvPatterns(env.extraExcludePatterns()));
  patterns.push(...parseCsvPatterns(cliExcludePatterns));

  return patterns;
}

function parseBool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());
}

/** Macro ADO literal quando a variável não existe no variable group / pipeline. */
export function isUnexpandedPipelineMacro(value: string): boolean {
  return /^\$\([A-Za-z0-9_.]+\)$/.test(value.trim());
}

function resolveOptionalEnv(value: string | undefined, fallback: string): string {
  const trimmed = value?.trim() ?? '';
  if (!trimmed || isUnexpandedPipelineMacro(trimmed)) {
    return fallback;
  }
  return trimmed;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];

    if (arg.startsWith('--stack=')) {
      args.stack = arg.slice(8);
      continue;
    }
    if (arg.startsWith('--custom-prompt=')) {
      args.customPrompt = arg.slice(16);
      continue;
    }
    if (arg.startsWith('--include-patterns=')) {
      args.includePatterns = arg.slice(19);
      continue;
    }
    if (arg.startsWith('--exclude-patterns=')) {
      args.excludePatterns = arg.slice(19);
      continue;
    }
    if (arg.startsWith('--score-min=')) {
      args.scoreMin = Number(arg.slice(12));
      continue;
    }
    if (arg.startsWith('--diff-max-bytes=')) {
      args.diffMaxBytes = Number(arg.slice(17));
      continue;
    }
    if (arg.startsWith('--review-level=')) {
      args.reviewLevel = arg.slice(15);
      continue;
    }
    if (arg.startsWith('--review-policy-ref=')) {
      args.reviewPolicyRef = arg.slice(20);
      continue;
    }
    if (arg.startsWith('--timeout-ms=')) {
      args.timeoutMs = Number(arg.slice(13));
      continue;
    }
    if (arg.startsWith('--max-rounds=')) {
      args.maxRounds = Number(arg.slice(13));
      continue;
    }
    if (arg.startsWith('--max-tokens-per-run=')) {
      args.maxTokensPerRun = Number(arg.slice(21));
      continue;
    }
    if (arg.startsWith('--max-minor=')) {
      args.maxMinor = Number(arg.slice(12));
      continue;
    }
    if (arg.startsWith('--engine=')) {
      args.engine = arg.slice(9);
      continue;
    }
    if (arg.startsWith('--variant=')) {
      args.variant = arg.slice(10);
      continue;
    }
    if (arg.startsWith('--report-path=')) {
      args.reportPath = arg.slice(14);
      continue;
    }
    if (arg.startsWith('--verify-findings=')) {
      args.verifyFindings = ['1', 'true', 'yes', 'on'].includes(
        arg.slice(18).trim().toLowerCase(),
      );
      continue;
    }
    if (arg === '--generate-commit-message') {
      args.generateCommitMessage = true;
      continue;
    }
    if (arg === '--generate-pr-description') {
      args.generatePrDescription = true;
      continue;
    }
    if (arg === '--artifacts-only') {
      args.artifactsOnly = true;
      continue;
    }
    if (arg === '--auto-fix') {
      args.autoFix = true;
      continue;
    }
    if (arg === '--verify-findings') {
      args.verifyFindings = true;
      continue;
    }

    switch (arg) {
      case '--help':
      case '-h':
        args.help = true;
        break;
      case '--dry-run':
        args.dryRun = true;
        break;
      case '--verbose':
        args.verbose = true;
        break;
      case '--quiet':
        args.verbose = false;
        break;
      case '--source-branch':
        args.sourceBranch = next;
        i++;
        break;
      case '--target-branch':
        args.targetBranch = next;
        i++;
        break;
      case '--org':
        args.organization = next;
        i++;
        break;
      case '--project':
        args.project = next;
        i++;
        break;
      case '--repo':
        args.repository = next;
        i++;
        break;
      case '--pr-id':
        args.pullRequestId = Number(next);
        i++;
        break;
      case '--model':
        args.model = next;
        i++;
        break;
      case '--repo-root':
        args.repoRoot = next;
        i++;
        break;
      case '--include-uncommitted':
        args.includeUncommitted = true;
        break;
      case '--seed-test':
        args.seedTest = true;
        break;
      case '--ado':
        args.ado = true;
        break;
      case '--gh':
        args.gh = true;
        break;
      case '--stack':
        args.stack = next;
        i++;
        break;
      case '--custom-prompt':
        args.customPrompt = next;
        i++;
        break;
      case '--include-patterns':
        args.includePatterns = next;
        i++;
        break;
      case '--exclude-patterns':
        args.excludePatterns = next;
        i++;
        break;
      case '--score-min':
        args.scoreMin = Number(next);
        i++;
        break;
      case '--diff-max-bytes':
        args.diffMaxBytes = Number(next);
        i++;
        break;
      case '--review-level':
        args.reviewLevel = next;
        i++;
        break;
      case '--review-policy-ref':
        args.reviewPolicyRef = next;
        i++;
        break;
      case '--timeout-ms':
        args.timeoutMs = Number(next);
        i++;
        break;
      case '--max-rounds':
        args.maxRounds = Number(next);
        i++;
        break;
      case '--max-tokens-per-run':
        args.maxTokensPerRun = Number(next);
        i++;
        break;
      case '--max-minor':
        args.maxMinor = Number(next);
        i++;
        break;
      case '--engine':
        args.engine = next;
        i++;
        break;
      case '--variant':
        args.variant = next;
        i++;
        break;
      case '--report-path':
        args.reportPath = next;
        i++;
        break;
      default:
        break;
    }
  }

  return args;
}

function extractOrgFromCollectionUri(uri: string): string {
  const trimmed = uri.replace(/\/$/, '');
  if (!trimmed) {
    return '';
  }

  // URL legada: https://{org}.visualstudio.com
  const legacyMatch = trimmed.match(/^https?:\/\/([^.]+)\.visualstudio\.com/i);
  if (legacyMatch) {
    return legacyMatch[1];
  }

  // URL moderna: https://dev.azure.com/{org}
  const parts = trimmed.split('/');
  return parts[3] ?? '';
}

/** Indica de onde veio o ID da PR (pipeline ADO, CLI ou env local). */
export function resolvePullRequestIdSource(cli: CliArgs, pullRequestId: number): string {
  if (pullRequestId <= 0) {
    return '';
  }
  if (cli.pullRequestId != null && cli.pullRequestId > 0) {
    return '--pr-id';
  }
  if (process.env.SYSTEM_PULLREQUEST_PULLREQUESTID?.trim()) {
    return 'SYSTEM_PULLREQUEST_PULLREQUESTID';
  }
  if (env.prId()) {
    return ENV.PR_ID;
  }
  if (process.env.GITHUB_REF?.includes('refs/pull/')) {
    return 'GITHUB_REF';
  }
  return 'desconhecida';
}

function resolveProvider(cli: CliArgs): 'azuredevops' | 'github' {
  if (cli.ado) return 'azuredevops';
  if (cli.gh) return 'github';

  if (
    process.env.GITHUB_ACTIONS === 'true' ||
    env.githubToken() ||
    process.env.GITHUB_REPOSITORY
  ) {
    return 'github';
  }

  if (
    process.env.TF_BUILD === 'true' ||
    process.env.SYSTEM_COLLECTIONURI ||
    env.adoOrg()
  ) {
    return 'azuredevops';
  }

  return 'azuredevops';
}

/** Normaliza ref git: `master` → `refs/heads/master`. */
export function normalizeBranchRef(ref: string): string {
  const trimmed = ref.trim();
  if (!trimmed) {
    return trimmed;
  }
  if (trimmed.startsWith('refs/heads/') || trimmed.startsWith('refs/remotes/')) {
    return trimmed;
  }
  return `refs/heads/${trimmed.replace(/^refs\/heads\//, '')}`;
}

function resolveSourceBranch(cli: CliArgs, repoRoot: string): string {
  const prSource = process.env.SYSTEM_PULLREQUEST_SOURCEBRANCH?.trim();
  if (prSource) {
    return normalizeBranchRef(prSource);
  }

  if (cli.sourceBranch) {
    return normalizeBranchRef(cli.sourceBranch);
  }

  const current = detectSourceBranchRef(repoRoot);
  if (current) {
    return normalizeBranchRef(current);
  }

  return '';
}

function resolveTargetBranch(cli: CliArgs): string {
  const configured =
    cli.targetBranch?.trim() ||
    process.env.SYSTEM_PULLREQUEST_TARGETBRANCH?.trim() ||
    resolveOptionalEnv(env.targetBranch(), 'refs/heads/master');

  return normalizeBranchRef(configured);
}

export function loadConfig(argv: string[] = process.argv.slice(2)): ReviewerConfig {
  const cli = parseArgs(argv);

  if (cli.help) {
    printHelp();
    process.exit(0);
  }

  // Fail fast on an unknown level before any workspace preparation.
  const reviewLevel = resolveReviewLevel(cli.reviewLevel) ?? resolveReviewLevel(env.reviewLevel());
  const reviewPolicyRef = resolveReviewPolicyRef(cli);
  const preset = reviewLevel ? REVIEW_LEVEL_PRESETS[reviewLevel] : undefined;

  const moduleUrl = import.meta.url;
  const repoRootOverride = cli.repoRoot ?? env.repoRoot();
  const resolvedProject = resolveProject(moduleUrl, repoRootOverride);
  const repoRoot = resolvedProject.repoRoot;

  const engine = parseEngine(cli.engine ?? env.engine());
  const cursorApiKey = env.cursorApiKey() ?? '';
  if (engine === 'cursor-sdk' && !cursorApiKey) {
    throw new Error(
      `${ENV.CURSOR_API_KEY} é obrigatório com engine cursor-sdk. Veja .env.example`,
    );
  }

  const sourceBranch = resolveSourceBranch(cli, repoRoot);
  const targetBranch = resolveTargetBranch(cli);

  if (!sourceBranch) {
    throw new Error(
      'Branch de origem não definida. Na pipeline use a branch da PR (SYSTEM_PULLREQUEST_SOURCEBRANCH); localmente esteja em uma branch git ou use --source-branch.',
    );
  }

  const provider = resolveProvider(cli);
  const isAdo = provider === 'azuredevops';

  const organization = isAdo
    ? (cli.organization ??
       env.adoOrg() ??
       extractOrgFromCollectionUri(process.env.SYSTEM_COLLECTIONURI ?? ''))
    : (cli.organization ??
       process.env.GITHUB_REPOSITORY_OWNER ??
       (process.env.GITHUB_REPOSITORY ? process.env.GITHUB_REPOSITORY.split('/')[0] : '') ??
       '');

  const adoProject = isAdo
    ? (cli.project ?? process.env.SYSTEM_TEAMPROJECT ?? env.adoProject() ?? '')
    : '';

  const repositoryName = isAdo
    ? (cli.repository ?? process.env.BUILD_REPOSITORY_NAME ?? env.adoRepo() ?? '')
    : (cli.repository ??
       (process.env.GITHUB_REPOSITORY ? process.env.GITHUB_REPOSITORY.split('/')[1] : '') ??
       '');

  let rawPullRequestId = cli.pullRequestId;
  if (rawPullRequestId == null) {
    if (isAdo) {
      rawPullRequestId = Number(process.env.SYSTEM_PULLREQUEST_PULLREQUESTID ?? env.prId() ?? 0);
    } else {
      rawPullRequestId = Number(env.prId() ?? 0);
      if (rawPullRequestId <= 0 && process.env.GITHUB_REF) {
        const match = process.env.GITHUB_REF.match(/refs\/pull\/(\d+)\//);
        if (match) {
          rawPullRequestId = Number(match[1]);
        }
      }
    }
  }

  const pullRequestId =
    Number.isInteger(rawPullRequestId) && rawPullRequestId > 0 ? rawPullRequestId : 0;
  const pullRequestIdSource = resolvePullRequestIdSource(cli, pullRequestId);

  const adoAccessToken = isAdo
    ? (process.env.SYSTEM_ACCESSTOKEN?.trim() ?? env.azureDevOpsPat() ?? '')
    : (env.githubToken() ?? process.env.SYSTEM_ACCESSTOKEN?.trim() ?? '');

  const dryRun = cli.dryRun ?? parseBool(env.dryRun(), false);
  const seedTest = cli.seedTest ?? parseBool(env.seedTest(), false);
  const includeUncommitted =
    cli.includeUncommitted ??
    (parseBool(env.includeUncommitted(), false) || seedTest);

  const hasContext = isAdo
    ? Boolean(organization && adoProject && repositoryName && pullRequestId > 0)
    : Boolean(organization && repositoryName && pullRequestId > 0);

  if (hasContext && !adoAccessToken) {
    throw new Error(
      isAdo
        ? `Token ADO ausente. Na pipeline use SYSTEM_ACCESSTOKEN; localmente use ${ENV.AZURE_DEVOPS_PAT}. Para dry-run sem consultar threads da PR, omita org/project/repo/pr-id.`
        : `Token GitHub ausente. Use ${ENV.GITHUB_TOKEN}, GITHUB_TOKEN ou GH_TOKEN.`
    );
  }

  let stackName: string;
  let stackSource: 'cli' | 'env' | 'detected' | 'fallback';

  if (cli.stack) {
    stackName = cli.stack;
    stackSource = 'cli';
  } else if (seedTest) {
    stackName = 'ABP/Angular';
    stackSource = 'fallback';
  } else {
    const rawEnv = env.stack()?.trim() ?? '';
    const isEnvSet = rawEnv && !isUnexpandedPipelineMacro(rawEnv);
    if (isEnvSet) {
      stackName = resolveOptionalEnv(env.stack(), 'ABP/Angular');
      stackSource = 'env';
    } else {
      const detected = detectStack(repoRoot);
      if (detected) {
        stackName = detected;
        stackSource = 'detected';
      } else {
        stackName = 'ABP/Angular';
        stackSource = 'fallback';
      }
    }
  }

  let stackConfig = getStackConfig(stackName);
  let customPromptContent: string | undefined;
  let customPromptPath: string | undefined;
  const rawCustomPrompt = cli.customPrompt ?? env.customPrompt()?.trim() ?? '';
  const customPromptVal = rawCustomPrompt && !isUnexpandedPipelineMacro(rawCustomPrompt) ? rawCustomPrompt : '';

  const rawIncludePatterns = cli.includePatterns ?? env.includePatterns()?.trim() ?? '';
  const includePatternsVal = rawIncludePatterns && !isUnexpandedPipelineMacro(rawIncludePatterns) ? rawIncludePatterns : '';

  let customStackError: Error | null = null;

  if (!stackConfig) {
    customStackError = new Error(`Stack "${stackName}" não é suportada.`);
  } else if (stackConfig.name === 'Custom' || customPromptVal) {
    try {
      if (stackConfig.name === 'Custom' && !customPromptVal) {
        if (!hasReviewPolicyFile(repoRoot, targetBranch, reviewPolicyRef)) {
          throw new Error(
            `A stack "Custom" requer a definição do parâmetro --custom-prompt ou da variável de ambiente ${ENV.CUSTOM_PROMPT}.`,
          );
        }
      }

      if (customPromptVal) {
        if (stackConfig.name !== 'Custom') {
          throw new Error(
            `--custom-prompt / ${ENV.CUSTOM_PROMPT} só é permitido com --stack=Custom.`,
          );
        }
        const isInlinePrompt = customPromptVal.includes('\n') || customPromptVal.includes('\r');
        const repoLocalRelPath = isInlinePrompt
          ? undefined
          : normalizedRepoRelativePath(customPromptVal, repoRoot);
        const isRepoLocalFilePath =
          repoLocalRelPath !== undefined &&
          looksLikeCustomPromptFilePath(customPromptVal, repoRoot);
        if (
          reviewPolicyRef === 'none' &&
          !isInlinePrompt &&
          looksLikeCustomPromptFilePath(customPromptVal, repoRoot)
        ) {
          // `none` loads no repo-local policy file: skip file reading entirely
          // (inline operator-supplied strings below still apply).
          customPromptContent = undefined;
          customPromptPath = undefined;
        } else if (reviewPolicyRef === 'base' && isRepoLocalFilePath) {
          if (hasReviewPolicyFile(repoRoot, targetBranch, reviewPolicyRef, repoLocalRelPath)) {
            // Defer repo-local custom-prompt loading to targetRef via git show in src/index.ts
            // so PR-head edits or deletions cannot clear customPromptPath or leak into base mode.
            customPromptPath = repoLocalRelPath;
          } else {
            // Never read the PR-head copy in base mode: the working tree is a
            // policy producer only in explicit head mode.
            throw new Error(
              `Arquivo de prompt customizado "${repoLocalRelPath}" não encontrado na ref base "${targetBranch}"; ` +
                `recusando ler a cópia do PR head em modo base (use --review-policy-ref=head para opt-in explícito).`,
            );
          }
        } else {
          const resolvedCustomPrompt = resolveCustomPromptContent(customPromptVal, repoRoot);
          customPromptContent = resolvedCustomPrompt.content;
          customPromptPath = resolvedCustomPrompt.relativePath;
          if (!customPromptContent?.trim()) {
            throw new Error(
              'A stack "Custom" requer prompt customizado com conteúdo não vazio.',
            );
          }
        }
      }
    } catch (err: any) {
      customStackError = err;
    }
  }

  let includePatternsResetByFallback = false;

  if (customStackError) {
    // Falha na stack customizada ou stack desconhecida. Ativamos fallback automático.
    const originalStack = stackName;
    const detected = detectStack(repoRoot);
    const fallbackStackName = detected ?? 'ABP/Angular';
    stackConfig = getStackConfig(fallbackStackName)!;
    stackName = stackConfig.name;
    stackSource = detected ? 'detected' : 'fallback';
    customPromptContent = undefined; // descarta o prompt customizado com problema
    customPromptPath = undefined;
    includePatternsResetByFallback = Boolean(includePatternsVal);

    console.warn('\x1b[33m%s\x1b[0m', `\n⚠️  [agentic-code-reviewers] AVISO DE CONFIGURAÇÃO DE STACK/PROMPT:`);
    console.warn('\x1b[33m%s\x1b[0m', `   ${customStackError.message}`);
    console.warn('\x1b[33m%s\x1b[0m', `   Fallback ativado: utilizando stack "${stackName}" (${detected ? 'auto-detectada' : 'fallback padrão'}).\n`);
  }

  // Garantimos que stackConfig não é undefined (se for, usamos ABP/Angular como último recurso)
  if (!stackConfig) {
    stackConfig = getStackConfig('ABP/Angular')!;
    stackName = stackConfig.name;
    stackSource = 'fallback';
  }

  let includePatterns: string[];

  if (includePatternsVal && !includePatternsResetByFallback) {
    const parsed = parseCsvPatterns(includePatternsVal);
    if (parsed.length === 0) {
      console.warn('\x1b[33m%s\x1b[0m', `\n⚠️  [agentic-code-reviewers] AVISO: --include-patterns parseou para lista vazia. Usando os padrões padrão da stack: "${stackConfig.name}".\n`);
      includePatterns = stackConfig.name === 'Custom' ? ['**/*'] : stackConfig.includePatterns;
    } else {
      includePatterns = parsed;
    }
  } else {
    includePatterns = stackConfig.name === 'Custom' ? ['**/*'] : stackConfig.includePatterns;
  }

  const reviewSelf = parseBool(env.reviewSelf(), false);
  const explicitIncludePatterns = Boolean(includePatternsVal && !includePatternsResetByFallback);
  if (reviewSelf && !explicitIncludePatterns) {
    includePatterns = mergeIncludePatternsForSelfReview(includePatterns, true);
  }

  const autoFix = cli.autoFix ?? parseBool(env.autoFix(), false);
  if (autoFix && pullRequestId <= 0) {
    throw new Error(
      'O modo auto-fix requer o ID de uma Pull Request (--pr-id ou AGENTIC_CODE_REVIEWERS_PR_ID).',
    );
  }

  const stackPromptPath = stackConfig.promptFileName
    ? resolve(
        resolvedProject.runnerRoot,
        'skills',
        'stacks',
        stackConfig.promptFileName,
      )
    : null;

  // Per-knob precedence: explicit CLI > explicit env > preset > default.
  const resolvedScoreMin =
    parseExplicitInt(cli.scoreMin, 0, MAX_SCORE_MIN) ??
    parseExplicitInt(env.scoreMin(), 0, MAX_SCORE_MIN) ??
    preset?.scoreMin ??
    DEFAULT_SCORE_MIN;
  const resolvedTimeoutMs =
    parseExplicitInt(cli.timeoutMs, 1) ??
    parseExplicitInt(env.timeoutMs(), 1) ??
    preset?.timeoutMs ??
    DEFAULT_TIMEOUT_MS;
  const resolvedMaxRounds =
    parseExplicitInt(cli.maxRounds, 0) ??
    parseExplicitInt(env.maxRounds(), 0) ??
    preset?.maxRounds ??
    DEFAULT_MAX_ROUNDS;
  const resolvedDiffMaxBytes =
    parseExplicitInt(cli.diffMaxBytes, 0) ??
    parseExplicitInt(env.diffMaxBytes(), 0) ??
    preset?.diffMaxBytes ??
    DEFAULT_DIFF_MAX_BYTES;
  const resolvedMaxTokensPerRun =
    parseExplicitInt(cli.maxTokensPerRun, 0) ??
    parseExplicitInt(env.maxTokensPerRun(), 0) ??
    DEFAULT_MAX_TOKENS_PER_RUN;
  const resolvedMaxMinor =
    parseExplicitInt(cli.maxMinor, 0) ??
    parseExplicitInt(env.maxMinor(), 0) ??
    0;

  return {
    repoRoot,
    runnerRoot: resolvedProject.runnerRoot,
    cursorApiKey,
    engine,
    model: resolveReviewerModel(engine, cli.model),
    variant: (() => {
      const raw = cli.variant ?? env.variant();
      return raw && !isUnexpandedPipelineMacro(raw) ? raw.trim() : undefined;
    })(),
    botTag: buildBotTag(engine, resolvedProject.version),
    verbose: cli.verbose ?? parseBool(env.verbose(), true),
    dryRun,
    includeUncommitted,
    seedTest,
    sourceBranch,
    targetBranch,
    provider,
    organization,
    project: adoProject,
    repositoryName,
    pullRequestId,
    pullRequestIdSource,
    adoAccessToken,
    includePatterns,
    excludePatterns: resolveExcludePatterns(repoRoot, resolvedProject.runnerRoot, cli.excludePatterns),
    skillPath: resolvedProject.codeReviewSkillPath,
    systemPromptPath: resolvedProject.systemPromptPath,
    projectName: resolvedProject.projectName,
    version: resolvedProject.version,
    maxRounds: resolvedMaxRounds,
    scoreMin: resolvedScoreMin,
    diffMaxBytes: resolvedDiffMaxBytes,
    reviewLevel,
    timeoutMs: resolvedTimeoutMs,
    maxTokensPerRun: resolvedMaxTokensPerRun,
    maxMinor: resolvedMaxMinor,
    reportPath: (() => {
      const raw = cli.reportPath ?? env.reportPath() ?? '';
      const trimmed = raw.trim();
      if (!trimmed || isUnexpandedPipelineMacro(trimmed)) return '';
      // Relative paths resolve against the repo root, never process.cwd():
      // run.sh executes the reviewer from the temporary release clone, so a
      // cwd-relative report would be written there and deleted on cleanup.
      return isAbsolute(trimmed) ? trimmed : resolve(repoRoot, trimmed);
    })(),
    stack: stackConfig.name,
    stackPromptPath,
    stackSource,
    customPromptContent,
    customPromptPath,
    reviewPolicyRef,
    safeOutputs: parseBool(env.safeOutputs(), true),
    requireDiffLine: parseBool(env.requireDiffLine(), true),
    maxCommentChars: parseNonNegativeInt(env.maxCommentChars(), DEFAULT_MAX_COMMENT_CHARS) || DEFAULT_MAX_COMMENT_CHARS,
    protectedPatterns: buildDefaultProtectedPatterns(env.protectedPatterns()),
    promptModules: parseCsvPatterns(env.promptModules()),
    mcpEnabled: parseBool(env.mcpEnabled(), false),
    mcpTools: parseCsvPatterns(env.mcpTools()),
    mcpLintCmd: resolveOptionalEnv(env.mcpLintCmd(), ''),
    mcpTestCmd: resolveOptionalEnv(env.mcpTestCmd(), ''),
    parallelChunks: Math.max(1, parseNonNegativeInt(env.parallelChunks(), 1) || 1),
    verifyFindings: cli.verifyFindings ?? parseBool(env.verify(), false),
    generateCommitMessage: cli.generateCommitMessage ?? false,
    generatePrDescription: cli.generatePrDescription ?? false,
    artifactsOnly: cli.artifactsOnly ?? false,
    autoFix,
    autoFixBuildCommand: resolveAutoFixBuildCommand(
      repoRoot,
      env.autoFixBuildCommand(),
    ),
  };
}

export { ProjectValidationError };

function printHelp(): void {
  console.log(`
agentic-code-reviewers — portable agentic code review

Uso:
  npm run review -- [opções]

Opções:
  --dry-run              Executa sem publicar threads; exit 0 salvo erro de execução
  --include-uncommitted  Inclui staged/unstaged/untracked vs HEAD além do diff de branch
  --seed-test            Modo validação seed (ativa include-uncommitted + prompt de teste)
  --verbose / --quiet    Controle de logs
  --source-branch REF    Override local da branch da PR (pipeline usa SYSTEM_PULLREQUEST_SOURCEBRANCH)
  --target-branch REF    Branch de comparação do diff (default: refs/heads/master)
  --org, --project, --repo, --pr-id   Contexto Azure DevOps/GitHub
  --model ID             Modelo LLM (default por engine)
  --engine NAME          Engine: cursor-sdk, cursor, opencode, opencode2 ou opencode-v2 (default: cursor-sdk)
  --variant NAME         Variante do modelo / reasoning effort (ex: low, medium, high, max — OpenCode)
  --repo-root PATH       Raiz do repositório alvo
  --ado / --gh           Define a estratégia de execução/plataforma (Azure DevOps ou GitHub)
  --stack NAME           Stack tecnológica para o review (ABP/Angular, PHP/Laravel, Next.js/React, TypeScript, Custom, none — genérico (**/*, sem prompt builtin de stack). Default: ABP/Angular)
  --custom-prompt VAL    Caminho do arquivo ou string de prompt quando a stack é Custom (requerido para --stack=Custom)
  --review-policy-ref M  Modo de leitura de REVIEW.md/--custom-prompt repo-local: base (default), head ou none
  --include-patterns VAL Lista separada por vírgulas de padrões glob de inclusão (sobrescreve o default da stack)
  --exclude-patterns VAL Lista separada por vírgulas de padrões glob de exclusão (mescla com AGENTIC_CODE_REVIEWERS_EXTRA_EXCLUDE_PATTERNS)
  --score-min N          Score mínimo (inclusive) para publicar issue como thread (default: 6)
  --diff-max-bytes BYTES Limite de bytes do diff embutido no prompt do reviewer (default: 100000)
  --review-level LEVEL   Preset de intensidade: quick, standard ou deep (default: standard, sem alterar knobs explícitos)
  --timeout-ms MS        Timeout dos engines em ms (sobrepõe o preset; default: 600000)
  --max-rounds N         Máximo de rodadas fix→review (sobrepõe o preset; default: 10)
  --max-tokens-per-run N Orçamento de tokens por run, 0 = desligado (default: 0)
  --max-minor N          Cap on net-new minor findings per run, 0 = unlimited (default: 0; env ${ENV.MAX_MINOR})
  --generate-commit-message  Gera mensagem de commit convencional (stdout)
  --generate-pr-description  Gera descrição de PR (stdout)
  --artifacts-only       Gera artefatos sem executar review
  --auto-fix             Executa correção automática de threads ativas usando subagentes
  --verify-findings      Roda uma sessão separada somente-leitura para confirmar/descartar findings net-new antes de publicar (default: desligado; env AGENTIC_CODE_REVIEWERS_VERIFY)
  --report-path FILE     Escreve o relatório JSON somente-metadados do run (schema v1) em FILE (default: desligado; env AGENTIC_CODE_REVIEWERS_REPORT_PATH)

Pré-requisitos do projeto alvo (obrigatórios — o script encerra se ausentes):
  skills/CODE_REVIEW.md
  skills/SYSTEM_PROMPT.md

Variáveis: ${ENV.CURSOR_API_KEY} (engine cursor-sdk), ${ENV.OPENCODE_API_KEY} (engine opencode); demais com prefixo ${ENV_PREFIX}: ${ENV.ENGINE} (default: cursor-sdk),
  ${ENV.TARGET_BRANCH} (default: refs/heads/master),
  ${ENV.SCORE_MIN} (default: 6), ${ENV.DIFF_MAX_BYTES} (default: 100000), ${ENV.INCLUDE_UNCOMMITTED}, ${ENV.SEED_TEST},
  ${ENV.REVIEW_SELF}, ${ENV.EXTRA_EXCLUDE_PATTERNS}, ...

Branches:
  - Source: sempre a branch da PR (SYSTEM_PULLREQUEST_SOURCEBRANCH na pipeline; branch git atual localmente)
  - Target: ${ENV.TARGET_BRANCH} ou --target-branch (default: refs/heads/master)

Exemplo local:
  npm run review -- --dry-run

Exemplo local com target customizado:
  ${ENV.TARGET_BRANCH}=refs/heads/develop npm run review -- --dry-run
`);
}

function assertPathInsideRepo(resolvedPath: string, repoRoot: string): void {
  const rel = relative(resolve(repoRoot), resolve(resolvedPath));
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(
      `Arquivo de prompt customizado deve estar dentro do repositório: "${resolvedPath}"`,
    );
  }
}

/**
 * Classifies a `--custom-prompt` value as a file path (existing file, absolute
 * path, `./`/`../` prefix, or a `.md`/`.txt` path with a separator) rather
 * than an inline operator-supplied string. Inline strings never contain a
 * newline/carriage return here — those are classified by the caller.
 */
function looksLikeCustomPromptFilePath(customPromptVal: string, repoRoot: string): boolean {
  const trimmed = customPromptVal.trim();
  if (!trimmed || trimmed.includes('\n') || trimmed.includes('\r')) {
    return false;
  }
  if (isAbsolute(trimmed) || existsSync(resolve(repoRoot, trimmed))) {
    return true;
  }
  return (
    trimmed.startsWith('./') ||
    trimmed.startsWith('.\\') ||
    trimmed.startsWith('../') ||
    trimmed.startsWith('..\\') ||
    /^[A-Za-z]:[\\/]/.test(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    ((trimmed.endsWith('.md') || trimmed.endsWith('.txt')) &&
      !/\s/.test(trimmed))
  );
}

function resolveCustomPromptContent(
  customPromptVal: string,
  repoRoot: string,
): { content: string; relativePath?: string } {
  const trimmed = customPromptVal.trim();
  if (!trimmed) {
    return { content: '' };
  }

  if (trimmed.includes('\n') || trimmed.includes('\r')) {
    return { content: trimmed };
  }

  const p = resolve(repoRoot, trimmed);
  if (existsSync(p)) {
    const canonicalPath = realpathSync(p);
    const canonicalRepoRoot = realpathSync(repoRoot);
    assertPathInsideRepo(canonicalPath, canonicalRepoRoot);
    try {
      return {
        content: readFileSync(canonicalPath, 'utf8'),
        relativePath: relative(canonicalRepoRoot, canonicalPath).replace(/\\/g, '/'),
      };
    } catch (err: any) {
      throw new Error(`Erro ao ler o arquivo de prompt customizado em "${p}": ${err.message}`);
    }
  }

  if (looksLikeCustomPromptFilePath(trimmed, repoRoot)) {
    throw new Error(`Arquivo de prompt customizado não encontrado: "${trimmed}"`);
  }

  return { content: trimmed };
}
