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
import {
  scoreCorpus,
  type CorpusScore,
  type EvalCapture,
  type EvalManifest,
  type EvalScenario,
  type EvalTokenMetrics,
} from './score.js';
import { getReviewLevelPreset, getStackConfig, resolveScoreMinForReviewLevel } from '../config.js';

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
) => Promise<
  | { output: string }
  | string
  | {
      text?: string;
      fullText?: string;
      output?: string;
      metrics?: Record<string, number>;
      tokens?: Partial<EvalTokenMetrics> | number;
      tokenUsage?: Partial<EvalTokenMetrics>;
      usage?: Partial<EvalTokenMetrics>;
      wallTimeMs?: number;
      durationMs?: number;
    }
>;

export interface EvalConfigurationInput {
  engine?: string;
  model?: string;
  variant?: string;
  reviewLevel?: string;
  scoreMin?: number;
  promptHash?: string;
  policyHash?: string;
}

export interface RunEvalOptions extends EvalConfigurationInput {
  cwd?: string;
  output?: string;
  outputText?: string;
  captures?: Record<string, EvalCapture> | Map<string, EvalCapture>;
  manifestPath?: string;
  manifest?: EvalManifest;
  live?: boolean;
  reviewRunner?: ReviewRunner;
  scoreMin?: number;
  safeOutputs?: boolean;
  reportPath?: string;
  configurations?: EvalConfigurationInput[];
}

export interface EvalScenarioRunMetrics {
  scenarioId: string;
  engine: string;
  model: string;
  variant: string;
  reviewLevel: string;
  scoreMin: number;
  wallTimeMs: number;
  durationMs: number;
  tokens: EvalTokenMetrics;
  metrics: Record<string, number>;
}

export interface EvalConfigurationReport extends CorpusScore {
  engine: string;
  model: string;
  variant: string;
  reviewLevel: string;
  scoreMin: number;
  promptHash: string;
  policyHash?: string;
  tokens: EvalTokenMetrics;
  metrics: Record<string, number>;
  wallTimeMs: number;
  totalWallTimeMs: number;
  scenarios: EvalScenarioRunMetrics[];
  byClass: CorpusScore['byClass'];
  classes: CorpusScore['byClass'];
  perClass: CorpusScore['byClass'];
}

export interface EvalReport extends CorpusScore {
  engine: string;
  model: string;
  variant: string;
  reviewLevel: string;
  scoreMin: number;
  promptHash: string;
  policyHash?: string;
  tokens: EvalTokenMetrics;
  metrics: Record<string, number>;
  wallTimeMs: number;
  totalWallTimeMs: number;
  scenarios: EvalScenarioRunMetrics[];
  summaryTable: string;
  configurations: EvalConfigurationReport[];
  byClass: CorpusScore['byClass'];
  classes: CorpusScore['byClass'];
  perClass: CorpusScore['byClass'];
  mode: 'offline' | 'live';
}

const EVAL_CLASSES = new Set(['introduced-bug', 'false-positive-bait', 'pre-existing', 'minor', 'clean']);

function validateManifestFiles(files: unknown, field: string, scenarioId: string, source: string): void {
  const seenPaths = new Set<string>();
  for (const entry of files as unknown[]) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(
        `Invalid eval manifest at ${source}: scenario ${scenarioId} ${field} entries must be objects declaring path and content`,
      );
    }
    const { path, content } = entry as { path?: unknown; content?: unknown };
    if (typeof path !== 'string' || !path.trim()) {
      throw new Error(
        `Invalid eval manifest at ${source}: scenario ${scenarioId} ${field} entry must declare a non-empty string path`,
      );
    }
    if (typeof content !== 'string') {
      throw new Error(
        `Invalid eval manifest at ${source}: scenario ${scenarioId} ${field} entry ${path} must declare string content`,
      );
    }
    if (
      isAbsolute(path) ||
      /^[A-Za-z]:[\\/]/.test(path) ||
      path.startsWith('\\\\') ||
      path.split(/[\\/]/).includes('..')
    ) {
      throw new Error(
        `Invalid eval manifest at ${source}: scenario ${scenarioId} ${field} entry path must be a safe relative path: ${path}`,
      );
    }
    if (FORBIDDEN_FILES.has(basename(path))) {
      throw new Error(
        `Invalid eval manifest at ${source}: scenario ${scenarioId} ${field} entry must not materialize answer-key file: ${path}`,
      );
    }
    if (seenPaths.has(path)) {
      throw new Error(
        `Invalid eval manifest at ${source}: scenario ${scenarioId} ${field} declares duplicate path ${path}`,
      );
    }
    seenPaths.add(path);
  }
}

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
    if (!scenario || typeof scenario !== 'object' || Array.isArray(scenario)) {
      throw new Error(
        `Invalid eval manifest at ${source}: scenario entry must be an object declaring id, class and stack`,
      );
    }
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
    validateManifestFiles(scenario.baseFiles, 'baseFiles', scenario.id, source);
    validateManifestFiles(scenario.headFiles, 'headFiles', scenario.id, source);
    if (scenario.reviewPolicy !== undefined && typeof scenario.reviewPolicy !== 'string') {
      throw new Error(
        `Invalid eval manifest at ${source}: scenario ${scenario.id} reviewPolicy must be a string`,
      );
    }
    if (
      scenario.lineTolerance !== undefined &&
      (!Number.isInteger(scenario.lineTolerance) || (scenario.lineTolerance as number) < 0)
    ) {
      throw new Error(
        `Invalid eval manifest at ${source}: scenario ${scenario.id} lineTolerance must be a non-negative integer`,
      );
    }
    if (!Array.isArray(scenario.expectations) || scenario.expectations.length === 0) {
      throw new Error(`Invalid eval manifest at ${source}: scenario ${scenario.id} must declare expectations`);
    }
    for (const expectation of scenario.expectations) {
      if (!expectation || typeof expectation !== 'object' || Array.isArray(expectation)) {
        throw new Error(
          `Invalid eval manifest at ${source}: scenario ${scenario.id} expectation must be an object declaring file, lineTolerance and mustPost or mustNotPost`,
        );
      }
      for (const lineField of ['line', 'lineNumber'] as const) {
        const lineValue = expectation[lineField];
        if (lineValue !== undefined && (!Number.isInteger(lineValue) || lineValue < 1)) {
          throw new Error(
            `Invalid eval manifest at ${source}: scenario ${scenario.id} expectation ${lineField} must be a positive integer`,
          );
        }
      }
      for (const flagField of ['mustPost', 'mustNotPost'] as const) {
        const flagValue = expectation[flagField];
        if (flagValue !== undefined && typeof flagValue !== 'boolean') {
          throw new Error(
            `Invalid eval manifest at ${source}: scenario ${scenario.id} expectation ${flagField} must be a boolean`,
          );
        }
      }
      const lineTolerance = expectation.lineTolerance ?? scenario.lineTolerance;
      if (typeof expectation.file !== 'string' || !expectation.file.trim() || typeof lineTolerance !== 'number' || !Number.isInteger(lineTolerance) || lineTolerance < 0) {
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
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return { path: '', content: '' };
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

const NO_NEWLINE_MARK = '\u0000';

function splitDiffLines(content: string): string[] {
  if (!content) return [];
  const lines = content.split('\n');
  const hasFinalNewline = content.endsWith('\n');
  if (hasFinalNewline) lines.pop();
  const stripped = lines.map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  if (!hasFinalNewline && stripped.length > 0) stripped[stripped.length - 1] += NO_NEWLINE_MARK;
  return stripped;
}

type DiffOp = { kind: 'equal' | 'delete' | 'insert'; line: string };

function diffOpsDp(base: string[], head: string[]): DiffOp[] {
  const dp: number[][] = Array.from({ length: base.length + 1 }, () => new Array(head.length + 1).fill(0));
  for (let i = base.length - 1; i >= 0; i--) {
    for (let j = head.length - 1; j >= 0; j--) {
      dp[i]![j] = base[i] === head[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < base.length && j < head.length) {
    if (base[i] === head[j]) {
      ops.push({ kind: 'equal', line: head[j]! });
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      ops.push({ kind: 'delete', line: base[i]! });
      i++;
    } else {
      ops.push({ kind: 'insert', line: head[j]! });
      j++;
    }
  }
  while (i < base.length) ops.push({ kind: 'delete', line: base[i++]! });
  while (j < head.length) ops.push({ kind: 'insert', line: head[j++]! });
  return ops;
}

/** Myers O(ND) diff for large middles; no edit-distance cap, so it never silently degrades to a non-minimal diff. */
function diffOpsMyers(a: string[], b: string[]): DiffOp[] | null {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  const trace: Array<Map<number, number>> = [];
  let v = new Map<number, number>([[1, 0]]);
  let found = -1;
  outer: for (let d = 0; d <= max; d++) {
    trace.push(new Map(v));
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && (v.get(k - 1) ?? 0) < (v.get(k + 1) ?? 0))) x = v.get(k + 1) ?? 0;
      else x = (v.get(k - 1) ?? 0) + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v.set(k, x);
      if (x >= n && y >= m) {
        found = d;
        break outer;
      }
    }
  }
  if (found < 0) return null;
  const ops: DiffOp[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const vPrev = trace[d]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && (vPrev.get(k - 1) ?? 0) < (vPrev.get(k + 1) ?? 0)) ? k + 1 : k - 1;
    const prevX = vPrev.get(prevK) ?? 0;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push({ kind: 'equal', line: b[y - 1]! });
      x--;
      y--;
    }
    if (x === prevX) {
      ops.push({ kind: 'insert', line: b[y - 1]! });
      y--;
    } else {
      ops.push({ kind: 'delete', line: a[x - 1]! });
      x--;
    }
  }
  while (x > 0 && y > 0) {
    ops.push({ kind: 'equal', line: b[y - 1]! });
    x--;
    y--;
  }
  while (x > 0) ops.push({ kind: 'delete', line: a[--x]! });
  while (y > 0) ops.push({ kind: 'insert', line: b[--y]! });
  return ops.reverse();
}

function diffOps(base: string[], head: string[]): DiffOp[] {
  let start = 0;
  while (start < base.length && start < head.length && base[start] === head[start]) start++;
  let baseEnd = base.length;
  let headEnd = head.length;
  while (baseEnd > start && headEnd > start && base[baseEnd - 1] === head[headEnd - 1]) {
    baseEnd--;
    headEnd--;
  }
  const prefix: DiffOp[] = base.slice(0, start).map((line) => ({ kind: 'equal', line }));
  const suffix: DiffOp[] = head.slice(headEnd).map((line) => ({ kind: 'equal', line }));
  const midBase = base.slice(start, baseEnd);
  const midHead = head.slice(start, headEnd);
  const middle =
    midBase.length * midHead.length <= 250_000
      ? diffOpsDp(midBase, midHead)
      : (diffOpsMyers(midBase, midHead) ?? diffOpsDp(midBase, midHead));
  return [...prefix, ...middle, ...suffix];
}

/** Unified diff reconstructed from a scenario's baseFiles/headFiles (same shape as `git diff HEAD~1 HEAD` in live mode). */
export function buildScenarioDiffText(scenario: EvalScenario): string {
  const toMap = (files: unknown): Map<string, string> => {
    const map = new Map<string, string>();
    if (!Array.isArray(files)) return map;
    for (const entry of files) {
      const normalized = normalizeManifestFile(entry);
      if (normalized.path) map.set(normalized.path, normalized.content);
    }
    return map;
  };
  const base = toMap(scenario.baseFiles);
  const head = toMap(scenario.headFiles);
  const paths = [...new Set([...base.keys(), ...head.keys()])].sort();
  const chunks: string[] = [];
  for (const filePath of paths) {
    const baseContent = base.get(filePath);
    const headContent = head.get(filePath);
    if (baseContent === headContent) continue;
    const baseLines = baseContent === undefined ? [] : splitDiffLines(baseContent);
    const headLines = headContent === undefined ? [] : splitDiffLines(headContent);
    const ops = diffOps(baseLines, headLines);
    chunks.push(`diff --git a/${filePath} b/${filePath}`);
    chunks.push(baseContent === undefined ? '--- /dev/null' : `--- a/${filePath}`);
    chunks.push(headContent === undefined ? '+++ /dev/null' : `+++ b/${filePath}`);
    chunks.push(
      `@@ -${baseLines.length ? 1 : 0},${baseLines.length} +${headLines.length ? 1 : 0},${headLines.length} @@`,
    );
    for (const op of ops) {
      const noNewline = op.line.endsWith(NO_NEWLINE_MARK);
      const text = noNewline ? op.line.slice(0, -NO_NEWLINE_MARK.length) : op.line;
      chunks.push(op.kind === 'equal' ? ` ${text}` : op.kind === 'delete' ? `-${text}` : `+${text}`);
      if (noNewline) chunks.push('\\ No newline at end of file');
    }
  }
  return chunks.length > 0 ? `${chunks.join('\n')}\n` : '';
}

function withScenarioDiff(scenario: EvalScenario, capture: EvalCapture): Exclude<EvalCapture, undefined> {
  const reconstructed = buildScenarioDiffText(scenario);
  if (typeof capture === 'string' || capture === undefined) {
    return { output: capture ?? '', diffText: reconstructed };
  }
  const supplied = capture.diffText ?? capture.diff;
  return { ...capture, diffText: supplied !== undefined && supplied !== '' ? supplied : reconstructed };
}

function parseCaptureJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      ('output' in parsed || 'text' in parsed || 'content' in parsed || 'fullText' in parsed)
    ) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Plain-text capture.
  }
  return null;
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

/** Environment without Git scoping variables (GIT_DIR, GIT_INDEX_FILE, …): a host hook/worktree must never redirect temp-repo git calls. */
function envWithoutGit(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_')) delete env[key];
  }
  return env;
}

function git(tempDir: string, args: string[]): string {
  return execFileSync('git', args, { cwd: tempDir, encoding: 'utf8', env: envWithoutGit() });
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

/**
 * Host env knobs that would alter the live review without appearing in the
 * recorded configuration are stripped by prefix, not by a partial denylist:
 * every `AGENTIC_CODE_REVIEWERS_*` behavior knob (and every `GIT_*` scoping
 * variable) is removed, so future knobs cannot leak either. The non-prefixed
 * CI variables `loadConfig` reads for provider/PR context — the `SYSTEM_*`
 * family (SYSTEM_PULLREQUEST_*, SYSTEM_COLLECTIONURI, SYSTEM_TEAMPROJECT,
 * SYSTEM_ACCESSTOKEN, …), every `GITHUB_*` variable except the `GITHUB_TOKEN`
 * credential (GITHUB_ACTIONS, GITHUB_REPOSITORY, GITHUB_REF, …), plus
 * `BUILD_REPOSITORY_NAME` and `TF_BUILD` — are removed too, so a PR pipeline
 * cannot redirect the temp-repo review or inject host PR context. Credentials
 * pass through: the prefixed PAT/GitHub tokens below plus the unprefixed
 * `CURSOR_API_KEY` / `OPENCODE_API_KEY` / `GITHUB_TOKEN` / `GH_TOKEN`.
 */
const LIVE_ENV_CREDENTIAL_SUFFIXES = new Set(['AZURE_DEVOPS_PAT', 'GITHUB_TOKEN']);
const LIVE_ENV_CI_VARIABLES = new Set(['BUILD_REPOSITORY_NAME', 'TF_BUILD']);

export function sanitizedLiveEnv(): NodeJS.ProcessEnv {
  const env = envWithoutGit();
  for (const key of Object.keys(env)) {
    if (LIVE_ENV_CI_VARIABLES.has(key) || key.startsWith('SYSTEM_')) {
      delete env[key];
      continue;
    }
    if (key.startsWith('GITHUB_') && key !== 'GITHUB_TOKEN') {
      delete env[key];
      continue;
    }
    if (!key.startsWith('AGENTIC_CODE_REVIEWERS_')) continue;
    const suffix = key.slice('AGENTIC_CODE_REVIEWERS_'.length);
    if (!LIVE_ENV_CREDENTIAL_SUFFIXES.has(suffix)) delete env[key];
  }
  return env;
}

export const EMPTY_TOKEN_METRICS: EvalTokenMetrics = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  totalTokens: 0,
};

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function tokenMetricsFromRecord(record: Record<string, unknown>): EvalTokenMetrics {
  const inputTokens =
    num(record.inputTokens) || num(record.input_tokens) || num(record.input) || num(record.promptTokens) || num(record.prompt_tokens);
  const outputTokens =
    num(record.outputTokens) || num(record.output_tokens) || num(record.output) || num(record.completionTokens) || num(record.completion_tokens);
  const cacheReadTokens = num(record.cacheReadTokens) || num(record.cache_read_tokens) || num(record.cacheRead) || num(record.cache_read);
  const cacheWriteTokens = num(record.cacheWriteTokens) || num(record.cache_write_tokens) || num(record.cacheWrite) || num(record.cache_write);
  const explicitTotal = num(record.totalTokens) || num(record.total_tokens) || num(record.total);
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens: explicitTotal || inputTokens + outputTokens,
  };
}

function isZeroTokens(tokens: EvalTokenMetrics): boolean {
  return tokens.totalTokens === 0 && tokens.inputTokens === 0 && tokens.outputTokens === 0;
}

function parseTokenLinesFromOutput(output: string): EvalTokenMetrics {
  const read = (label: string): number => {
    const match = new RegExp(`${label}:\\s*([0-9][0-9.,]*)`).exec(output);
    if (!match) return 0;
    return Number.parseInt(match[1]!.replace(/[.,]/g, ''), 10) || 0;
  };
  const inputTokens = read('Tokens input');
  const outputTokens = read('Tokens output');
  const explicitTotal = read('Tokens total');
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens: read('Cache read'),
    cacheWriteTokens: read('Cache write'),
    totalTokens: explicitTotal || inputTokens + outputTokens,
  };
}

function extractRunnerTokens(result: unknown, output: string): EvalTokenMetrics {
  if (result && typeof result === 'object') {
    const record = result as Record<string, unknown>;
    for (const key of ['metrics', 'tokens', 'tokenUsage', 'usage'] as const) {
      const value = record[key];
      if (typeof value === 'number' && value > 0) {
        return { ...EMPTY_TOKEN_METRICS, totalTokens: value };
      }
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const tokens = tokenMetricsFromRecord(value as Record<string, unknown>);
        if (!isZeroTokens(tokens)) return tokens;
      }
    }
  }
  return parseTokenLinesFromOutput(output);
}

function aggregateTokens(runs: EvalScenarioRunMetrics[]): EvalTokenMetrics {
  const total: EvalTokenMetrics = { ...EMPTY_TOKEN_METRICS };
  for (const run of runs) {
    total.inputTokens += run.tokens.inputTokens;
    total.outputTokens += run.tokens.outputTokens;
    total.cacheReadTokens += run.tokens.cacheReadTokens;
    total.cacheWriteTokens += run.tokens.cacheWriteTokens;
    total.totalTokens += run.tokens.totalTokens;
  }
  return total;
}

function metricsRecordFromTokens(tokens: EvalTokenMetrics): Record<string, number> {
  const metrics: Record<string, number> = {
    input_tokens: tokens.inputTokens,
    output_tokens: tokens.outputTokens,
    total_tokens: tokens.totalTokens,
  };
  if (tokens.cacheReadTokens > 0) metrics.cache_read_tokens = tokens.cacheReadTokens;
  if (tokens.cacheWriteTokens > 0) metrics.cache_write_tokens = tokens.cacheWriteTokens;
  return metrics;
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
    env: sanitizedLiveEnv(),
  });
  return { output };
}

function readOfflineCaptures(
  options: RunEvalOptions,
  hostCwd: string,
  manifest: EvalManifest,
): Record<string, Exclude<EvalCapture, undefined>> {
  const byId = new Map(manifest.scenarios.map((s) => [s.id, s]));
  const normalize = (scenarioId: string, capture: EvalCapture): Exclude<EvalCapture, undefined> => {
    const scenario = byId.get(scenarioId);
    return scenario ? withScenarioDiff(scenario, capture) : typeof capture === 'string' || capture === undefined ? { output: capture ?? '' } : capture;
  };
  if (options.captures instanceof Map) {
    return Object.fromEntries(
      [...options.captures].map(([id, capture]) => [id, normalize(id, capture)]),
    );
  }
  if (options.captures) {
    return Object.fromEntries(
      Object.entries(options.captures).map(([id, capture]) => [id, normalize(id, capture)]),
    );
  }
  if (options.outputText) {
    const parsed = parseCaptureJsonObject(options.outputText);
    return Object.fromEntries(
      manifest.scenarios.map((s) => [s.id, withScenarioDiff(s, parsed ? (parsed as EvalCapture) : options.outputText)]),
    );
  }
  if (!options.output) return {};
  const outputPath = isAbsolute(options.output) ? options.output : resolve(hostCwd, options.output);
  if (!existsSync(outputPath)) throw new Error(`Eval capture not found: ${outputPath}`);
  if (!statSync(outputPath).isDirectory()) {
    const text = readFileSync(outputPath, 'utf8');
    const parsed = parseCaptureJsonObject(text);
    return Object.fromEntries(
      manifest.scenarios.map((s) => [s.id, withScenarioDiff(s, parsed ? (parsed as EvalCapture) : text)]),
    );
  }
  const captures: Record<string, Exclude<EvalCapture, undefined>> = {};
  for (const entry of readdirSync(outputPath).sort()) {
    const scenarioId = entry.slice(0, entry.length - extname(entry).length);
    const fullPath = join(outputPath, entry);
    if (statSync(fullPath).isFile()) {
      const text = readFileSync(fullPath, 'utf8');
      const parsed = parseCaptureJsonObject(text);
      captures[scenarioId] = normalize(scenarioId, parsed ? (parsed as EvalCapture) : text);
    }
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
  scoreMin: number;
  promptHash: string;
  policyHash?: string;
  /** Prompt hash as supplied on the input configuration ('' when absent): the capture-key segment callers can reproduce from their own config objects. */
  capturePromptHash: string;
}

/**
 * Flat capture key for one scenario under one measured configuration:
 * `<engine>|<model>|<variant>|<reviewLevel>|<scoreMin>|<promptHash>|<policyHash>::<scenarioId>`.
 * scoreMin resolves through the review-level preset (explicit > preset > 6)
 * exactly as in resolveConfigurations, so keys built from raw inputs match
 * keys built from resolved configurations; promptHash/policyHash default to
 * '' when the caller did not supply them.
 */
export function evalConfigurationCaptureKey(config: EvalConfigurationInput, scenarioId: string): string {
  const engine = config.engine ?? 'cursor-sdk';
  const model = config.model ?? '';
  const variant = config.variant ?? '';
  const reviewLevel = config.reviewLevel ?? 'standard';
  const scoreMin = resolveScoreMinForReviewLevel(reviewLevel, config.scoreMin);
  const promptHash = config.promptHash ?? '';
  const policyHash = config.policyHash ?? '';
  return `${engine}|${model}|${variant}|${reviewLevel}|${scoreMin}|${promptHash}|${policyHash}::${scenarioId}`;
}

function resolveConfigurations(options: RunEvalOptions, hostCwd: string): ResolvedEvalConfiguration[] {
  const promptHash = computePromptHash(hostCwd);
  const inputs: EvalConfigurationInput[] =
    options.configurations && options.configurations.length > 0
      ? options.configurations
      : [options];
  const configurations: ResolvedEvalConfiguration[] = inputs.map((input) => {
    const reviewLevel = input.reviewLevel ?? options.reviewLevel ?? 'standard';
    // Fail fast on an unknown level before any scoring/live run (same contract as loadConfig).
    getReviewLevelPreset(reviewLevel);
    return {
      engine: input.engine ?? options.engine ?? 'cursor-sdk',
      model: input.model ?? options.model ?? '',
      variant: input.variant ?? options.variant ?? '',
      reviewLevel,
      scoreMin: resolveScoreMinForReviewLevel(
        reviewLevel,
        input.scoreMin ?? options.scoreMin,
      ),
      promptHash: input.promptHash ?? options.promptHash ?? promptHash,
      policyHash: input.policyHash ?? options.policyHash,
      capturePromptHash: input.promptHash ?? options.promptHash ?? '',
    };
  });
  configurations.sort(
    (a, b) =>
      a.engine.localeCompare(b.engine) ||
      a.model.localeCompare(b.model) ||
      a.variant.localeCompare(b.variant) ||
      a.reviewLevel.localeCompare(b.reviewLevel) ||
      a.scoreMin - b.scoreMin ||
      a.promptHash.localeCompare(b.promptHash) ||
      (a.policyHash ?? '').localeCompare(b.policyHash ?? ''),
  );
  return configurations;
}

function readPerConfigurationCaptures(
  options: RunEvalOptions,
  configurations: ResolvedEvalConfiguration[],
  manifest: EvalManifest,
): Array<Record<string, Exclude<EvalCapture, undefined>>> {
  const flat: Record<string, EvalCapture> | null =
    options.captures instanceof Map
      ? Object.fromEntries(options.captures)
      : options.captures
        ? { ...options.captures }
        : null;
  if (!flat) {
    throw new Error(
      'Invalid eval captures: multiple configurations require per-configuration captures keyed by evalConfigurationCaptureKey',
    );
  }
  return configurations.map((config) => {
    // Keys are built from the caller-supplied prompt hash (capturePromptHash),
    // not the computed report hash, so keys built from raw input configurations match.
    const keyConfig: EvalConfigurationInput = { ...config, promptHash: config.capturePromptHash };
    const perConfiguration: Record<string, Exclude<EvalCapture, undefined>> = {};
    for (const scenario of manifest.scenarios) {
      const key = evalConfigurationCaptureKey(keyConfig, scenario.id);
      if (key in flat) perConfiguration[scenario.id] = withScenarioDiff(scenario, flat[key]);
    }
    if (Object.keys(perConfiguration).length === 0) {
      throw new Error(
        `Invalid eval captures: configuration ${evalConfigurationCaptureKey(keyConfig, '').slice(0, -2)} has no per-configuration captures; refusing to reuse another configuration's captures`,
      );
    }
    return perConfiguration;
  });
}

function cloneScore(score: CorpusScore): CorpusScore {
  return JSON.parse(JSON.stringify(score)) as CorpusScore;
}

/** Human-readable calibration summary table (one row per measured configuration). */
export function formatEvalReportSummary(report: EvalReport): string {
  const lines = [
    '| engine | model | variant | reviewLevel | scoreMin | precision | recall | posted | missed | falsePositives | totalTokens | wallTimeMs |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|',
  ];
  for (const entry of report.configurations) {
    lines.push(
      `| ${entry.engine} | ${entry.model} | ${entry.variant} | ${entry.reviewLevel} | ${entry.scoreMin} | ${entry.totals.precision} | ${entry.totals.recall} | ${entry.totals.posted} | ${entry.totals.missed} | ${entry.totals.falsePositives} | ${entry.tokens.totalTokens} | ${entry.wallTimeMs} |`,
    );
  }
  return lines.join('\n');
}

export const renderEvalSummaryTable = formatEvalReportSummary;

function toReport(
  scores: CorpusScore[],
  mode: 'offline' | 'live',
  configurations: ResolvedEvalConfiguration[],
  runsByConfiguration: EvalScenarioRunMetrics[][] = [],
): EvalReport {
  const entries: EvalConfigurationReport[] = configurations.map(({ capturePromptHash: _capturePromptHash, ...config }, index) => {
    const score = cloneScore(scores[index]!);
    const runs = runsByConfiguration[index] ?? [];
    const tokens = aggregateTokens(runs);
    const wallTimeMs = runs.reduce((sum, run) => sum + run.wallTimeMs, 0);
    const runByScenario = new Map(runs.map((run) => [run.scenarioId, run]));
    const results = score.results.map((result) => {
      const run = runByScenario.get(result.scenarioId);
      return run
        ? { ...result, tokens: run.tokens, wallTimeMs: run.wallTimeMs }
        : { ...result, tokens: { ...EMPTY_TOKEN_METRICS }, wallTimeMs: 0 };
    });
    return {
      ...config,
      tokens,
      metrics: metricsRecordFromTokens(tokens),
      wallTimeMs,
      totalWallTimeMs: wallTimeMs,
      scenarios: runs,
      byClass: score.byClass,
      classes: score.byClass,
      perClass: score.byClass,
      results,
      totals: score.totals,
    };
  });
  const primary = entries[0]!;
  const primaryScore = scores[0]!;
  const report: EvalReport = {
    ...primaryScore,
    results: primary.results,
    engine: primary.engine,
    model: primary.model,
    variant: primary.variant,
    reviewLevel: primary.reviewLevel,
    scoreMin: primary.scoreMin,
    promptHash: primary.promptHash,
    tokens: primary.tokens,
    metrics: primary.metrics,
    wallTimeMs: primary.wallTimeMs,
    totalWallTimeMs: primary.totalWallTimeMs,
    scenarios: primary.scenarios,
    summaryTable: '',
    ...(primary.policyHash !== undefined ? { policyHash: primary.policyHash } : {}),
    configurations: entries,
    byClass: primaryScore.byClass,
    classes: primaryScore.byClass,
    perClass: primaryScore.byClass,
    mode,
  };
  report.summaryTable = formatEvalReportSummary(report);
  return report;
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
  argv.push('--score-min', String(config.scoreMin));
  return argv;
}

export async function runEval(options: RunEvalOptions = {}): Promise<EvalReport> {
  const hostCwd = resolve(options.cwd ?? process.cwd());
  const manifest = loadManifest(options, hostCwd);
  const configurations = resolveConfigurations(options, hostCwd);
  const scoreOptionsFor = (config: ResolvedEvalConfiguration) => ({
    scoreMin: config.scoreMin,
    safeOutputs: options.safeOutputs ?? true,
  });

  if (!options.live) {
    if (configurations.length > 1) {
      const capturesByConfiguration = readPerConfigurationCaptures(options, configurations, manifest);
      return toReport(
        configurations.map((config, index) =>
          scoreCorpus(manifest, capturesByConfiguration[index]!, scoreOptionsFor(config)),
        ),
        'offline',
        configurations,
      );
    }
    const captures = readOfflineCaptures(options, hostCwd, manifest);
    return toReport(
      [scoreCorpus(manifest, captures, scoreOptionsFor(configurations[0]!))],
      'offline',
      configurations,
    );
  }

  const scores: CorpusScore[] = [];
  const runsByConfiguration: EvalScenarioRunMetrics[][] = [];
  for (const config of configurations) {
    const captures: Record<string, { output: string; diffText: string }> = {};
    const runs: EvalScenarioRunMetrics[] = [];
    for (const scenario of manifest.scenarios) {
      const tempDir = mkdtempSync(join(tmpdir(), 'acr-eval-'));
      try {
        materializeScenario(tempDir, scenario);
        const baseArgv = buildLiveArgv(tempDir, scenario, config);
        // The default (subprocess) runner also writes the schema-v1 review report
        // inside the temp repo so its structured engine metrics can be harvested.
        const argv = options.reviewRunner ? baseArgv : [...baseArgv, '--report-path', 'acr-eval-report.json'];
        const startedAt = Date.now();
        const result = options.reviewRunner
          ? await options.reviewRunner({ cwd: tempDir, argv, scenario })
          : await defaultReviewRunner({ cwd: tempDir, argv, scenario, hostCwd });
        const wallTimeMs = Math.max(0, Date.now() - startedAt);
        const output =
          typeof result === 'string'
            ? result
            : (result as { output?: string }).output ??
              (result as { text?: string }).text ??
              (result as { fullText?: string }).fullText ??
              '';
        let tokens = extractRunnerTokens(result, output);
        if (!options.reviewRunner && isZeroTokens(tokens)) {
          try {
            const childReport = JSON.parse(readFileSync(join(tempDir, 'acr-eval-report.json'), 'utf8')) as {
              metrics?: Record<string, number>;
            };
            if (childReport.metrics) tokens = tokenMetricsFromRecord(childReport.metrics);
          } catch {
            // Child report unavailable; stdout token lines (already tried) are the fallback.
          }
        }
        const runnerWallTime =
          result && typeof result === 'object'
            ? num((result as { wallTimeMs?: unknown }).wallTimeMs) ||
              num((result as { durationMs?: unknown }).durationMs)
            : 0;
        const effectiveWallTimeMs = runnerWallTime > 0 ? runnerWallTime : wallTimeMs;
        runs.push({
          scenarioId: scenario.id,
          engine: config.engine,
          model: config.model,
          variant: config.variant,
          reviewLevel: config.reviewLevel,
          scoreMin: config.scoreMin,
          wallTimeMs: effectiveWallTimeMs,
          durationMs: effectiveWallTimeMs,
          tokens,
          metrics: metricsRecordFromTokens(tokens),
        });
        console.error(
          `[eval-live] scenario=${scenario.id} engine=${config.engine} model=${config.model} variant=${config.variant} reviewLevel=${config.reviewLevel} scoreMin=${config.scoreMin} inputTokens=${tokens.inputTokens} outputTokens=${tokens.outputTokens} totalTokens=${tokens.totalTokens} cacheReadTokens=${tokens.cacheReadTokens} cacheWriteTokens=${tokens.cacheWriteTokens} wallTimeMs=${effectiveWallTimeMs}`,
        );
        let diffText = '';
        try {
          diffText = git(tempDir, ['diff', 'HEAD~1', 'HEAD']);
        } catch {
          diffText = '';
        }
        captures[scenario.id] = { output, diffText: diffText || buildScenarioDiffText(scenario) };
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    }
    runsByConfiguration.push(runs);
    scores.push(scoreCorpus(manifest, captures, scoreOptionsFor(config)));
  }

  return toReport(scores, 'live', configurations, runsByConfiguration);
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
    else if (arg === '--score-min' || arg.startsWith('--score-min=')) {
      const raw = readValue('--score-min');
      const parsed = Number(raw);
      if (!raw.trim() || !Number.isInteger(parsed) || parsed < 0 || parsed > 10) {
        throw new Error(`Invalid --score-min (scoreMin) value "${raw}": expected a finite integer between 0 and 10.`);
      }
      options.scoreMin = parsed;
    }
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
  console.error(formatEvalReportSummary(report));
  console.log(json);
}
