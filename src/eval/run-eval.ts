import { execFileSync } from 'node:child_process';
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

export interface RunEvalOptions {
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
}

export interface EvalReport extends CorpusScore {
  byClass: CorpusScore['byClass'];
  classes: CorpusScore['byClass'];
  perClass: CorpusScore['byClass'];
  mode: 'offline' | 'live';
}

export function validateEvalManifest(manifest: EvalManifest, source: string): void {
  if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.scenarios) || manifest.scenarios.length === 0) {
    throw new Error(`Invalid eval manifest at ${source}: scenarios array is mandatory`);
  }
  for (const scenario of manifest.scenarios) {
    if (!scenario.id || !scenario.class || !scenario.stack) {
      throw new Error(`Invalid eval manifest at ${source}: scenario ${scenario.id ?? '(missing id)'} must declare id, class and stack`);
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
      if (!expectation.file || typeof expectation.lineTolerance !== 'number') {
        throw new Error(
          `Invalid eval manifest at ${source}: scenario ${scenario.id} expectation must declare file and lineTolerance`,
        );
      }
      if (typeof expectation.mustPost !== 'boolean' && typeof expectation.mustNotPost !== 'boolean') {
        throw new Error(
          `Invalid eval manifest at ${source}: scenario ${scenario.id} expectation must declare mustPost or mustNotPost`,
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

function toReport(score: CorpusScore, mode: 'offline' | 'live'): EvalReport {
  return {
    ...score,
    byClass: score.byClass,
    classes: score.byClass,
    perClass: score.byClass,
    mode,
  };
}

export async function runEval(options: RunEvalOptions = {}): Promise<EvalReport> {
  const hostCwd = resolve(options.cwd ?? process.cwd());
  const manifest = loadManifest(options, hostCwd);
  const scoreOptions = {
    scoreMin: options.scoreMin ?? 6,
    safeOutputs: options.safeOutputs ?? true,
  };

  if (!options.live) {
    const captures = readOfflineCaptures(options, hostCwd, manifest);
    return toReport(scoreCorpus(manifest, captures, scoreOptions), 'offline');
  }

  const captures: Record<string, { output: string; diffText: string }> = {};
  for (const scenario of manifest.scenarios) {
    const tempDir = mkdtempSync(join(tmpdir(), 'acr-eval-'));
    try {
      materializeScenario(tempDir, scenario);
      const argv = ['--dry-run', '--repo-root', tempDir, '--target-branch', 'main'];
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

  return toReport(scoreCorpus(manifest, captures, scoreOptions), 'live');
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
