import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { scoreCorpus, type CorpusScore, type EvalManifest, type EvalScenario } from './score.js';
import { getStackConfig } from '../config.js';

const FORBIDDEN_FILES = new Set(['manifest.json', 'SEED-ISSUES.md', 'expected-scenarios.json']);

export interface EvalManifestFile {
  path: string;
  content: string;
}

export interface ReviewRunnerContext {
  cwd: string;
  argv: string[];
  scenario: EvalScenario;
}

export type ReviewRunner = (
  context: ReviewRunnerContext,
) => Promise<{ output: string } | string | { text?: string; fullText?: string }>;

export interface EvalConfigurationInput {
  engine?: string;
  model?: string;
  variant?: string;
  reviewLevel?: string;
  promptHash?: string;
  policyHash?: string;
}

export interface RunEvalOptions extends EvalConfigurationInput {
  cwd?: string;
  output?: string;
  outputText?: string;
  captures?: Record<string, string> | Map<string, string>;
  manifestPath?: string;
  manifest?: EvalManifest;
  live?: boolean;
  reviewRunner?: ReviewRunner;
  scoreMin?: number;
  safeOutputs?: boolean;
  reportPath?: string;
  configurations?: EvalConfigurationInput[];
}

export interface EvalConfigurationReport extends CorpusScore {
  engine: string;
  model: string;
  variant: string;
  reviewLevel: string;
  promptHash: string;
  policyHash?: string;
  byClass: CorpusScore['byClass'];
  classes: CorpusScore['byClass'];
  perClass: CorpusScore['byClass'];
}

export interface EvalReport extends CorpusScore {
  engine: string;
  model: string;
  variant: string;
  reviewLevel: string;
  promptHash: string;
  policyHash?: string;
  configurations: EvalConfigurationReport[];
  byClass: CorpusScore['byClass'];
  classes: CorpusScore['byClass'];
  perClass: CorpusScore['byClass'];
  mode: 'offline' | 'live';
}

const EVAL_CLASSES = new Set(['introduced-bug', 'false-positive-bait', 'pre-existing', 'minor', 'clean']);

export function validateEvalManifest(manifest: EvalManifest, source: string): void {
  if (
    !manifest ||
    typeof manifest !== 'object' ||
    Array.isArray(manifest) ||
    !Number.isInteger(manifest.version) ||
    !Array.isArray(manifest.scenarios) ||
    manifest.scenarios.length === 0
  ) {
    throw new Error(
      `Invalid eval manifest at ${source}: version and non-empty scenarios array are mandatory`,
    );
  }
  const seenScenarioIds = new Set<string>();
  for (const scenario of manifest.scenarios) {
    if (
      typeof scenario.id !== 'string' ||
      !scenario.id ||
      !EVAL_CLASSES.has(scenario.class) ||
      typeof scenario.stack !== 'string' ||
      !scenario.stack
    ) {
      throw new Error(
        `Invalid eval manifest at ${source}: scenario ${scenario.id ?? '(missing id)'} must declare id, valid class and stack`,
      );
    }
    if (seenScenarioIds.has(scenario.id)) {
      throw new Error(`Invalid eval manifest at ${source}: duplicate scenario id ${scenario.id}`);
    }
    seenScenarioIds.add(scenario.id);
    for (const field of ['includePatterns', 'excludePatterns'] as const) {
      const patterns = scenario[field];
      if (
        patterns !== undefined &&
        (!Array.isArray(patterns) ||
          patterns.some((pattern) => typeof pattern !== 'string' || !pattern.trim()))
      ) {
        throw new Error(
          `Invalid eval manifest at ${source}: scenario ${scenario.id} ${field} must be an array of non-empty strings`,
        );
      }
    }
    if (!Array.isArray(scenario.baseFiles) || scenario.baseFiles.length === 0) {
      throw new Error(`Invalid eval manifest at ${source}: scenario ${scenario.id} must declare baseFiles`);
    }
    if (!Array.isArray(scenario.headFiles) || scenario.headFiles.length === 0) {
      throw new Error(`Invalid eval manifest at ${source}: scenario ${scenario.id} must declare headFiles`);
    }
    if (!Array.isArray(scenario.expectations) || scenario.expectations.length === 0) {
      throw new Error(`Invalid eval manifest at ${source}: scenario ${scenario.id} must declare expectations`);
    }
    for (const expectation of scenario.expectations) {
      const lineTolerance = expectation.lineTolerance ?? scenario.lineTolerance;
      if (!expectation.file || typeof lineTolerance !== 'number' || !Number.isInteger(lineTolerance) || lineTolerance < 0) {
        throw new Error(
          `Invalid eval manifest at ${source}: scenario ${scenario.id} expectation must declare file and non-negative integer lineTolerance`,
        );
      }
      if (expectation.mustPost === true && expectation.mustNotPost === true) {
        throw new Error(
          `Invalid eval manifest at ${source}: scenario ${scenario.id} expectation must not declare both mustPost and mustNotPost`,
        );
      }
      if (expectation.mustPost !== true && expectation.mustNotPost !== true) {
        throw new Error(
          `Invalid eval manifest at ${source}: scenario ${scenario.id} expectation must declare mustPost or mustNotPost (mandatory expectation)`,
        );
      }
      if (scenario.class === 'introduced-bug' && expectation.mustPost !== true) {
        throw new Error(
          `Invalid eval manifest at ${source}: scenario ${scenario.id} introduced-bug expectation must declare mandatory mustPost`,
        );
      }
    }
  }
}

function loadManifest(options: RunEvalOptions, hostCwd: string): EvalManifest {
  if (options.manifest) {
    validateEvalManifest(options.manifest, 'options.manifest');
    return options.manifest;
  }
  const manifestPath = options.manifestPath
    ? isAbsolute(options.manifestPath)
      ? options.manifestPath
      : resolve(hostCwd, options.manifestPath)
    : join(hostCwd, 'fixtures/eval/manifest.json');
  let parsed: EvalManifest;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as EvalManifest;
  } catch (error) {
    throw new Error(`Invalid eval manifest at ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  validateEvalManifest(parsed, manifestPath);
  return parsed;
}

function normalizeManifestFile(entry: unknown): EvalManifestFile {
  if (typeof entry === 'string') return { path: entry, content: '' };
  const record = entry as { path?: unknown; content?: unknown };
  return { path: String(record.path ?? ''), content: String(record.content ?? '') };
}

function assertSafeTargetPath(tempDir: string, relativePath: string): string {
  if (!relativePath || isAbsolute(relativePath) || relativePath.split(/[\\/]/).includes('..')) {
    throw new Error(`Invalid eval scenario file path: ${relativePath}`);
  }
  if (FORBIDDEN_FILES.has(basename(relativePath))) {
    throw new Error(`Eval scenario must not materialize answer-key file: ${relativePath}`);
  }
  const destination = resolve(tempDir, relativePath);
  if (destination !== tempDir && !destination.startsWith(`${tempDir}/`)) {
    throw new Error(`Eval scenario file escapes temp repository: ${relativePath}`);
  }
  return destination;
}

function writeScenarioFiles(tempDir: string, files: unknown, scenario: EvalScenario): void {
  const entries = Array.isArray(files) ? files.map(normalizeManifestFile) : [];
  for (const entry of entries) {
    if (!entry.path) continue;
    const destination = assertSafeTargetPath(tempDir, entry.path);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, entry.content);
  }
  const reviewPolicy = typeof scenario.reviewPolicy === 'string' ? scenario.reviewPolicy : '';
  if (reviewPolicy) {
    writeFileSync(join(tempDir, 'REVIEW.md'), reviewPolicy);
  }
}

function clearWorktree(tempDir: string): void {
  for (const entry of readdirSync(tempDir)) {
    if (entry === '.git') continue;
    rmSync(join(tempDir, entry), { recursive: true, force: true });
  }
}

function git(tempDir: string, args: string[]): string {
  return execFileSync('git', args, { cwd: tempDir, encoding: 'utf8' });
}

function materializeScenario(tempDir: string, scenario: EvalScenario): void {
  git(tempDir, ['init', '-q', '-b', 'main']);
  git(tempDir, ['config', 'user.email', 'eval@example.invalid']);
  git(tempDir, ['config', 'user.name', 'Eval Runner']);
  writeScenarioFiles(tempDir, scenario.baseFiles, scenario);
  git(tempDir, ['add', '-A']);
  git(tempDir, ['commit', '-q', '--allow-empty', '-m', 'base']);
  clearWorktree(tempDir);
  git(tempDir, ['checkout', '-q', '-b', 'eval-head']);
  writeScenarioFiles(tempDir, scenario.headFiles, scenario);
  git(tempDir, ['add', '-A']);
  git(tempDir, ['commit', '-q', '--allow-empty', '-m', 'head']);
}

async function defaultReviewRunner(context: ReviewRunnerContext & { hostCwd: string }): Promise<{ output: string }> {
  const tsxBin = join(context.hostCwd, 'node_modules/.bin/tsx');
  const entry = join(context.hostCwd, 'src/index.ts');
  if (!existsSync(tsxBin)) {
    throw new Error(`Cannot run live eval: reviewer CLI tsx not found at ${tsxBin}`);
  }
  const output = execFileSync(tsxBin, [entry, ...context.argv], {
    cwd: context.cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env },
  });
  return { output };
}

function readOfflineCaptures(
  options: RunEvalOptions,
  hostCwd: string,
  manifest: EvalManifest,
): Record<string, string> {
  if (options.captures instanceof Map) return Object.fromEntries(options.captures);
  if (options.captures) return { ...options.captures };
  if (options.outputText) {
    return Object.fromEntries(manifest.scenarios.map((s) => [s.id, options.outputText as string]));
  }
  if (!options.output) return {};
  const outputPath = isAbsolute(options.output) ? options.output : resolve(hostCwd, options.output);
  if (!existsSync(outputPath)) throw new Error(`Eval capture not found: ${outputPath}`);
  if (!statSync(outputPath).isDirectory()) {
    const text = readFileSync(outputPath, 'utf8');
    return Object.fromEntries(manifest.scenarios.map((s) => [s.id, text]));
  }
  const captures: Record<string, string> = {};
  for (const entry of readdirSync(outputPath).sort()) {
    const scenarioId = entry.slice(0, entry.length - extname(entry).length);
    const fullPath = join(outputPath, entry);
    if (statSync(fullPath).isFile()) captures[scenarioId] = readFileSync(fullPath, 'utf8');
  }
  return captures;
}

function computePromptHash(hostCwd: string): string {
  let text = '';
  try {
    text =
      readFileSync(join(hostCwd, 'skills/SYSTEM_PROMPT.md'), 'utf8') +
      readFileSync(join(hostCwd, 'skills/CODE_REVIEW.md'), 'utf8');
  } catch {
    text = '';
  }
  return createHash('sha256').update(text).digest('hex');
}

interface ResolvedEvalConfiguration {
  engine: string;
  model: string;
  variant: string;
  reviewLevel: string;
  promptHash: string;
  policyHash?: string;
}

/** Flat capture key for one scenario under one measured configuration: `<engine>|<model>|<variant>|<reviewLevel>::<scenarioId>`. */
export function evalConfigurationCaptureKey(config: EvalConfigurationInput, scenarioId: string): string {
  const engine = config.engine ?? 'cursor-sdk';
  const model = config.model ?? '';
  const variant = config.variant ?? '';
  const reviewLevel = config.reviewLevel ?? 'standard';
  return `${engine}|${model}|${variant}|${reviewLevel}::${scenarioId}`;
}

function resolveConfigurations(options: RunEvalOptions, hostCwd: string): ResolvedEvalConfiguration[] {
  const promptHash = computePromptHash(hostCwd);
  const inputs: EvalConfigurationInput[] =
    options.configurations && options.configurations.length > 0
      ? options.configurations
      : [options];
  const configurations: ResolvedEvalConfiguration[] = inputs.map((input) => ({
    engine: input.engine ?? options.engine ?? 'cursor-sdk',
    model: input.model ?? options.model ?? '',
    variant: input.variant ?? options.variant ?? '',
    reviewLevel: input.reviewLevel ?? options.reviewLevel ?? 'standard',
    promptHash: input.promptHash ?? options.promptHash ?? promptHash,
    policyHash: input.policyHash ?? options.policyHash,
  }));
  configurations.sort(
    (a, b) =>
      a.engine.localeCompare(b.engine) ||
      a.model.localeCompare(b.model) ||
      a.variant.localeCompare(b.variant) ||
      a.reviewLevel.localeCompare(b.reviewLevel) ||
      a.promptHash.localeCompare(b.promptHash),
  );
  return configurations;
}

function readPerConfigurationCaptures(
  options: RunEvalOptions,
  configurations: ResolvedEvalConfiguration[],
  manifest: EvalManifest,
): Array<Record<string, string>> {
  const flat: Record<string, string> | null =
    options.captures instanceof Map
      ? Object.fromEntries(options.captures)
      : options.captures
        ? { ...(options.captures as Record<string, string>) }
        : null;
  if (!flat) {
    throw new Error(
      'Invalid eval captures: multiple configurations require per-configuration captures keyed by evalConfigurationCaptureKey',
    );
  }
  return configurations.map((config) => {
    const perConfiguration: Record<string, string> = {};
    for (const scenario of manifest.scenarios) {
      const key = evalConfigurationCaptureKey(config, scenario.id);
      if (key in flat) perConfiguration[scenario.id] = flat[key]!;
    }
    if (Object.keys(perConfiguration).length === 0) {
      throw new Error(
        `Invalid eval captures: configuration ${evalConfigurationCaptureKey(config, '').slice(0, -2)} has no per-configuration captures; refusing to reuse another configuration's captures`,
      );
    }
    return perConfiguration;
  });
}

function cloneScore(score: CorpusScore): CorpusScore {
  return JSON.parse(JSON.stringify(score)) as CorpusScore;
}

function toReport(
  scores: CorpusScore[],
  mode: 'offline' | 'live',
  configurations: ResolvedEvalConfiguration[],
): EvalReport {
  const entries: EvalConfigurationReport[] = configurations.map((config, index) => {
    const score = cloneScore(scores[index]!);
    return {
      ...config,
      byClass: score.byClass,
      classes: score.byClass,
      perClass: score.byClass,
      results: score.results,
      totals: score.totals,
    };
  });
  const primary = entries[0]!;
  const primaryScore = scores[0]!;
  return {
    ...primaryScore,
    engine: primary.engine,
    model: primary.model,
    variant: primary.variant,
    reviewLevel: primary.reviewLevel,
    promptHash: primary.promptHash,
    ...(primary.policyHash !== undefined ? { policyHash: primary.policyHash } : {}),
    configurations: entries,
    byClass: primaryScore.byClass,
    classes: primaryScore.byClass,
    perClass: primaryScore.byClass,
    mode,
  };
}

function stringArrayField(scenario: EvalScenario, field: string): string[] {
  const value = scenario[field];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

function resolveScenarioStack(stack: unknown): string | undefined {
  if (typeof stack !== 'string' || !stack.trim()) return undefined;
  const normalized = stack.trim().toLowerCase();
  if (normalized === 'node/ts' || normalized === 'node/typescript') return 'typescript';
  if (normalized === 'yaml' || normalized === 'yml' || normalized === 'node/yaml' || normalized === 'node/yml') {
    return 'none';
  }
  const stackConfig = getStackConfig(normalized);
  // Unknown or prompt-less custom stacks fall back to the generic stack so the
  // CLI keeps the scenario's explicit include patterns instead of resetting
  // them on ABP/Angular fallback.
  if (!stackConfig || stackConfig.name === 'Custom') return 'none';
  return stackConfig.name;
}

function buildLiveArgv(
  tempDir: string,
  scenario: EvalScenario,
  config: ResolvedEvalConfiguration,
): string[] {
  const argv = ['--dry-run', '--repo-root', tempDir, '--target-branch', 'main'];
  const stack = resolveScenarioStack(scenario.stack);
  if (stack) argv.push('--stack', stack);
  const includePatterns = stringArrayField(scenario, 'includePatterns');
  if (includePatterns.length > 0) argv.push('--include-patterns', includePatterns.join(','));
  const excludePatterns = stringArrayField(scenario, 'excludePatterns');
  if (excludePatterns.length > 0) argv.push('--exclude-patterns', excludePatterns.join(','));
  if (config.engine) argv.push('--engine', config.engine);
  if (config.model) argv.push('--model', config.model);
  if (config.variant) argv.push('--variant', config.variant);
  if (config.reviewLevel) argv.push('--review-level', config.reviewLevel);
  return argv;
}

export async function runEval(options: RunEvalOptions = {}): Promise<EvalReport> {
  const hostCwd = resolve(options.cwd ?? process.cwd());
  const manifest = loadManifest(options, hostCwd);
  const scoreOptions = {
    scoreMin: options.scoreMin ?? 6,
    safeOutputs: options.safeOutputs ?? true,
  };
  const configurations = resolveConfigurations(options, hostCwd);

  if (!options.live) {
    if (configurations.length > 1) {
      const capturesByConfiguration = readPerConfigurationCaptures(options, configurations, manifest);
      return toReport(
        configurations.map((_, index) => scoreCorpus(manifest, capturesByConfiguration[index]!, scoreOptions)),
        'offline',
        configurations,
      );
    }
    const captures = readOfflineCaptures(options, hostCwd, manifest);
    return toReport([scoreCorpus(manifest, captures, scoreOptions)], 'offline', configurations);
  }

  const scores: CorpusScore[] = [];
  for (const config of configurations) {
    const captures: Record<string, { output: string; diffText: string }> = {};
    for (const scenario of manifest.scenarios) {
      const tempDir = mkdtempSync(join(tmpdir(), 'acr-eval-'));
      try {
        materializeScenario(tempDir, scenario);
        const argv = buildLiveArgv(tempDir, scenario, config);
        const result = options.reviewRunner
          ? await options.reviewRunner({ cwd: tempDir, argv, scenario })
          : await defaultReviewRunner({ cwd: tempDir, argv, scenario, hostCwd });
        const output =
          typeof result === 'string'
            ? result
            : (result as { output?: string }).output ??
              (result as { text?: string }).text ??
              (result as { fullText?: string }).fullText ??
              '';
        let diffText = '';
        try {
          diffText = git(tempDir, ['diff', 'HEAD~1', 'HEAD']);
        } catch {
          diffText = '';
        }
        captures[scenario.id] = { output, diffText };
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    }
    scores.push(scoreCorpus(manifest, captures, scoreOptions));
  }

  return toReport(scores, 'live', configurations);
}

function parseCliArgs(argv: string[]): RunEvalOptions {
  const options: RunEvalOptions = { cwd: process.cwd() };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const readValue = (flag: string): string => {
      if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
      return argv[++i] ?? '';
    };
    if (arg === '--live') options.live = true;
    else if (arg === '--output' || arg.startsWith('--output=')) options.output = readValue('--output');
    else if (arg === '--manifest' || arg.startsWith('--manifest=')) options.manifestPath = readValue('--manifest');
    else if (arg === '--manifest-path' || arg.startsWith('--manifest-path=')) options.manifestPath = readValue('--manifest-path');
    else if (arg === '--report' || arg.startsWith('--report=')) options.reportPath = readValue('--report');
    else if (arg === '--cwd' || arg.startsWith('--cwd=')) options.cwd = readValue('--cwd');
    else if (arg === '--engine' || arg.startsWith('--engine=')) options.engine = readValue('--engine');
    else if (arg === '--model' || arg.startsWith('--model=')) options.model = readValue('--model');
    else if (arg === '--variant' || arg.startsWith('--variant=')) options.variant = readValue('--variant');
    else if (arg === '--review-level' || arg.startsWith('--review-level=')) options.reviewLevel = readValue('--review-level');
    else if (arg === '--reviewLevel' || arg.startsWith('--reviewLevel=')) options.reviewLevel = readValue('--reviewLevel');
  }
  return options;
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMain) {
  const cliOptions = parseCliArgs(process.argv.slice(2));
  const report = await runEval(cliOptions);
  const json = JSON.stringify(report, null, 2);
  if (cliOptions.reportPath) {
    const reportPath = isAbsolute(cliOptions.reportPath)
      ? cliOptions.reportPath
      : resolve(cliOptions.cwd ?? process.cwd(), cliOptions.reportPath);
    mkdirSync(dirname(reportPath), { recursive: true });
    writeFileSync(reportPath, `${json}\n`);
  }
  console.log(json);
}
