import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

// Contract pinned by these tests (spec 00003):
// - fixtures/eval/schema.json + fixtures/eval/manifest.json describe labelled scenarios.
// - src/eval/score.ts exports scoreScenario(scenario, capture, options?) and
//   scoreCorpus(manifest, captures, options?), returning per-class
//   posted / missed / falsePositives counts after deterministic publication gates.
// - src/eval/run-eval.ts exports runEval(options); offline (default, no --live)
//   needs no credentials and never invokes an engine; --live accepts an injectable
//   reviewRunner for isolated temp git repo dry-runs.
// - Calibration report records engine, model, variant, reviewLevel, promptHash
//   (SHA-256 of skills/SYSTEM_PROMPT.md + skills/CODE_REVIEW.md) and per-class
//   precision/recall per measured configuration (AC4).
// - Manifest validation rejects malformed JSON or missing mandatory expectations
//   before any live reviewRunner/agent invocation (AC5).
// - Scorer applies declared line tolerance (per expectation or per scenario) when
//   matching findings on the expected file (AC6, INV1).
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST_PATH = join(ROOT, 'fixtures/eval/manifest.json');
const SCHEMA_PATH = join(ROOT, 'fixtures/eval/schema.json');
const SAMPLE_CAPTURE = join(ROOT, 'fixtures/seed/sample-evaluate-output.txt');
const CLASSES = ['introduced-bug', 'false-positive-bait', 'pre-existing', 'minor', 'clean'];
const FULL_ANALYSIS =
  '1. Evidence: src/app.ts line 1. 2. Scenario: dereference without guard. ' +
  '3. Protection: none in this diff. 4. Discards: no alternative cause.';

async function loadScoreModule(): Promise<any> {
  const mod = (await import('../src/eval/score.js')) as any;
  assert.equal(typeof mod.scoreScenario, 'function', 'src/eval/score.ts must export scoreScenario');
  assert.equal(typeof mod.scoreCorpus, 'function', 'src/eval/score.ts must export scoreCorpus');
  return mod;
}

async function loadRunEval(): Promise<any> {
  const mod = (await import('../src/eval/run-eval.js')) as any;
  assert.equal(typeof mod.runEval, 'function', 'src/eval/run-eval.ts must export runEval');
  return mod.runEval;
}

async function loadRunEvalModule(): Promise<any> {
  const mod = (await import('../src/eval/run-eval.js')) as any;
  assert.equal(typeof mod.runEval, 'function', 'src/eval/run-eval.ts must export runEval');
  assert.equal(
    typeof mod.evalConfigurationCaptureKey,
    'function',
    'src/eval/run-eval.ts must export evalConfigurationCaptureKey',
  );
  assert.equal(typeof mod.validateEvalManifest, 'function', 'src/eval/run-eval.ts must export validateEvalManifest');
  return mod;
}

function json(value: unknown): string {
  return `\`\`\`json\n${JSON.stringify(value)}\n\`\`\`\n`;
}

function capture(reviews: unknown[] = []): string {
  return json({ reviews, resolvedThreads: [], reviewSummary: '' });
}

function finding(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    fileName: 'src/app.ts',
    lineNumber: 1,
    severity: 'warning',
    comment: 'Missing null check before dereference',
    score: 8,
    developerAction: 'fix-code',
    analysis: FULL_ANALYSIS,
    impactPaths: ['src/app.ts'],
    ...overrides,
  };
}

function scenario(overrides: Record<string, unknown> = {}): any {
  return {
    id: 'eval-test-introduced',
    class: 'introduced-bug',
    stack: 'node/ts',
    expectations: [{ file: 'src/app.ts', lineTolerance: 2, mustPost: true }],
    ...overrides,
  };
}

const DIFF = '--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,1 +1,1 @@\n-old\n+new\n';

function validateAgainstSchema(value: unknown, schema: any, path = '$'): string[] {
  const errors: string[] = [];
  switch (schema?.type) {
    case 'object': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return [`${path}: expected object`];
      }
      const obj = value as Record<string, unknown>;
      for (const key of schema.required ?? []) {
        if (!(key in obj)) errors.push(`${path}.${key}: required`);
      }
      for (const [key, sub] of Object.entries(schema.properties ?? {})) {
        if (key in obj) errors.push(...validateAgainstSchema(obj[key], sub, `${path}.${key}`));
      }
      return errors;
    }
    case 'array': {
      if (!Array.isArray(value)) return [`${path}: expected array`];
      if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
        errors.push(`${path}: minItems ${schema.minItems}`);
      }
      if (schema.items) {
        value.forEach((item, i) => errors.push(...validateAgainstSchema(item, schema.items, `${path}[${i}]`)));
      }
      return errors;
    }
    case 'string':
      if (typeof value !== 'string') errors.push(`${path}: expected string`);
      else if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
        errors.push(`${path}: value "${value}" not in enum`);
      }
      return errors;
    case 'boolean':
      if (typeof value !== 'boolean') errors.push(`${path}: expected boolean`);
      return errors;
    case 'integer':
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) errors.push(`${path}: expected ${schema.type}`);
      return errors;
    default:
      return errors;
  }
}

describe('AC1: labelled multi-stack eval corpus', () => {
  it('manifest conforms to checked-in schema and covers all five classes across stacks', () => {
    assert.ok(existsSync(SCHEMA_PATH), 'fixtures/eval/schema.json must exist');
    assert.ok(existsSync(MANIFEST_PATH), 'fixtures/eval/manifest.json must exist');
    const schema = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8'));
    const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
    assert.deepEqual(validateAgainstSchema(manifest, schema), []);

    const scenarios = manifest.scenarios as any[];
    const foundClasses = new Set(scenarios.map((s) => s.class));
    for (const cls of CLASSES) {
      assert.ok(foundClasses.has(cls), `corpus missing scenario class ${cls}`);
    }
    const stacks = new Set(scenarios.map((s) => String(s.stack).toLowerCase()));
    assert.ok(
      [...stacks].some((s) => s.includes('abp') || s.includes('csharp') || s.includes('angular')),
      'corpus must include ABP/Angular stack scenarios',
    );
    assert.ok(
      [...stacks].some((s) => /node|js|ts|yaml/.test(s)),
      'corpus must include a consumer-style Node/JS/TS/YAML stack',
    );

    const introduced = scenarios.filter((s) => s.class === 'introduced-bug');
    assert.ok(introduced.length >= 6, 'six ABP/Angular seed defects must be introduced-bug scenarios');
    for (const id of ['SEED-B1', 'SEED-B2', 'SEED-B3', 'SEED-F1', 'SEED-F2', 'SEED-F3']) {
      assert.ok(introduced.some((s) => String(s.id).includes(id)), `missing seed defect ${id}`);
    }
    for (const cls of CLASSES.filter((c) => c !== 'introduced-bug')) {
      assert.ok(
        scenarios.some((s) => s.class === cls && /node|js|ts|yaml/.test(String(s.stack).toLowerCase())),
        `consumer-style stack missing class ${cls}`,
      );
    }
  });

  it('every scenario declares base/head commits and must-post or must-not-post expectations', () => {
    const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
    for (const s of manifest.scenarios as any[]) {
      assert.ok(s.id && s.class && s.stack, `scenario ${s.id}: id, class and stack are mandatory`);
      assert.ok(Array.isArray(s.baseFiles) && s.baseFiles.length > 0, `${s.id}: baseFiles mandatory`);
      assert.ok(Array.isArray(s.headFiles) && s.headFiles.length > 0, `${s.id}: headFiles mandatory`);
      const expectations = s.expectations;
      assert.ok(Array.isArray(expectations) && expectations.length > 0, `${s.id}: expectations mandatory`);
      for (const e of expectations) {
        assert.ok(e.file, `${s.id}: expectation.file mandatory`);
        assert.equal(typeof e.lineTolerance, 'number', `${s.id}: expectation.lineTolerance mandatory`);
        assert.ok(
          typeof e.mustPost === 'boolean' || typeof e.mustNotPost === 'boolean',
          `${s.id}: mustPost or mustNotPost mandatory`,
        );
      }
    }
  });
});

describe('AC2: offline post-gate scorer', () => {
  it('scores seed sample capture deterministically through publication gates without an engine', async () => {
    const { scoreScenario } = await loadScoreModule();
    const output = readFileSync(SAMPLE_CAPTURE, 'utf8');
    const target = scenario({ id: 'SEED-B1', stack: 'abp/angular' });

    const first = scoreScenario(target, { output, diffText: DIFF, scoreMin: 6, safeOutputs: true });
    const second = scoreScenario(target, { output, diffText: DIFF, scoreMin: 6, safeOutputs: true });

    assert.equal(JSON.stringify(first), JSON.stringify(second), 'repeated offline scoring must be byte-identical');
    assert.equal(first.posted, 0, 'sample findings lack valid developerAction/analysis and must be gated out');
    assert.equal(first.missed, 1, 'expected finding dropped by a gate is missed, not posted');
    assert.equal(first.falsePositives, 0);
  });

  it('counts a gate-passing finding as posted and a scoreMin or safeOutputs drop as missed', async () => {
    const { scoreScenario } = await loadScoreModule();
    const approved = capture([finding()]);

    const posted = scoreScenario(scenario(), { output: approved, diffText: DIFF, scoreMin: 6, safeOutputs: true });
    assert.equal(posted.posted, 1);
    assert.equal(posted.missed, 0);
    assert.equal(posted.falsePositives, 0);

    const belowThreshold = scoreScenario(scenario(), {
      output: capture([finding({ score: 5 })]),
      diffText: DIFF,
      scoreMin: 6,
      safeOutputs: true,
    });
    assert.equal(belowThreshold.posted, 0, 'finding below scoreMin must not be counted as posted');
    assert.equal(belowThreshold.missed, 1);
    assert.equal(belowThreshold.falsePositives, 0);

    const protectedPath = scoreScenario(scenario(), {
      output: capture([finding({ impactPaths: ['src/app.ts', 'package.json'] })]),
      diffText: DIFF,
      scoreMin: 6,
      safeOutputs: true,
    });
    assert.equal(protectedPath.posted, 0, 'safeOutputs protected-path drop must not be counted as posted');
    assert.equal(protectedPath.missed, 1);
  });

  it('counts false positives per class only when the finding survives publication gates', async () => {
    const { scoreScenario, scoreCorpus } = await loadScoreModule();
    const baitClasses = ['false-positive-bait', 'pre-existing', 'minor', 'clean'];
    const spurious = capture([finding()]);
    const gated = capture([finding({ score: 4 })]);

    for (const cls of baitClasses) {
      const s = scenario({ id: `eval-${cls}`, class: cls, expectations: [{ file: 'src/app.ts', lineTolerance: 0, mustNotPost: true }] });
      const hit = scoreScenario(s, { output: spurious, diffText: DIFF, scoreMin: 6, safeOutputs: true });
      assert.equal(hit.posted, 0, `${cls}: must-post scenarios only`);
      assert.equal(hit.missed, 0);
      assert.equal(hit.falsePositives, 1, `${cls}: publishable spurious finding is a false positive`);

      const dropped = scoreScenario(s, { output: gated, diffText: DIFF, scoreMin: 6, safeOutputs: true });
      assert.equal(dropped.falsePositives, 0, `${cls}: gated-out finding is not a false positive`);

      const clean = scoreScenario(s, { output: capture([]), diffText: DIFF, scoreMin: 6, safeOutputs: true });
      assert.equal(clean.posted, 0);
      assert.equal(clean.missed, 0);
      assert.equal(clean.falsePositives, 0);
    }

    const corpus = scoreCorpus(
      { scenarios: [
        scenario(),
        scenario({ id: 'eval-bait', class: 'false-positive-bait', expectations: [{ file: 'src/app.ts', lineTolerance: 0, mustNotPost: true }] }),
      ] },
      { 'eval-test-introduced': spurious, 'eval-bait': gated },
      { diffText: DIFF, scoreMin: 6, safeOutputs: true },
    );
    assert.equal(corpus.byClass['introduced-bug'].posted, 1);
    assert.equal(corpus.byClass['false-positive-bait'].falsePositives, 0);
    assert.equal(JSON.stringify(corpus), JSON.stringify(scoreCorpus(
      { scenarios: [
        scenario(),
        scenario({ id: 'eval-bait', class: 'false-positive-bait', expectations: [{ file: 'src/app.ts', lineTolerance: 0, mustNotPost: true }] }),
      ] },
      { 'eval-test-introduced': spurious, 'eval-bait': gated },
      { diffText: DIFF, scoreMin: 6, safeOutputs: true },
    )), 'scoreCorpus must be deterministic');
  });
});

describe('AC3 + INV2: offline default and isolated live dry-runs', () => {
  it('INV2: offline scoring is the credential-free default and test:eval exists', async () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    assert.ok(pkg.scripts['test:eval'], 'package.json must expose npm run test:eval');

    const runEval = await loadRunEval();
    const savedKeys = ['CURSOR_API_KEY', 'OPENCODE_API_KEY'].map((k) => [k, process.env[k]] as const);
    for (const k of ['CURSOR_API_KEY', 'OPENCODE_API_KEY']) delete process.env[k];
    try {
      const report = await runEval({ cwd: ROOT, output: SAMPLE_CAPTURE, manifestPath: MANIFEST_PATH });
      assert.ok(report && typeof report === 'object', 'offline mode must return a calibration report');
      assert.ok(report.byClass ?? report.classes ?? report.perClass, 'offline report must include per-class counts');
    } finally {
      for (const [k, v] of savedKeys) {
        if (v !== undefined) process.env[k] = v;
        else delete process.env[k];
      }
    }
  });

  it('AC3: live mode runs normal dry-run reviews in isolated temp repos without seed hints or answer keys', async () => {
    const runEval = await loadRunEval();
    const inspected: Array<{ cwd: string; argv: string[]; commits: number; files: string[] }> = [];
    let runnerCalls = 0;

    const report = await runEval({
      cwd: ROOT,
      live: true,
      manifestPath: MANIFEST_PATH,
      reviewRunner: async ({ cwd, argv }: { cwd: string; argv: string[] }) => {
        runnerCalls++;
        assert.ok(relative(ROOT, cwd).startsWith('..'), `live review must run outside host repo: ${cwd}`);
        assert.ok(argv.includes('--dry-run'), 'live review must invoke the normal dry-run pipeline');
        assert.ok(!argv.some((a) => a.includes('--seed-test')), 'live review must never pass --seed-test');
        const commits = Number(execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd, encoding: 'utf8' }).trim());
        const files = readdirSync(cwd);
        inspected.push({ cwd, argv: [...argv], commits, files });
        return { output: capture([finding()]) };
      },
    });

    assert.ok(runnerCalls >= 5, 'live mode must execute every corpus scenario');
    for (const entry of inspected) {
      assert.ok(entry.files.includes('.git'), 'scenario workspace must be a git repository');
      assert.equal(entry.commits, 2, 'scenario workspace must have base + PR-head commits');
      for (const forbidden of ['manifest.json', 'SEED-ISSUES.md', 'expected-scenarios.json']) {
        assert.ok(!entry.files.includes(forbidden), `answer key leaked into live workspace: ${forbidden}`);
      }
      assert.ok(!existsSync(entry.cwd), `temp repository must be removed after run: ${entry.cwd}`);
    }
    assert.ok(report && typeof report === 'object');
  });

  it('AC3: interrupted live run cleans up temp repos in finally without dirtying the host repo', async () => {
    const runEval = await loadRunEval();
    const before = new Set(readdirSync(tmpdir()));
    const statusBefore = execFileSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' }).trim();

    await assert.rejects(
      runEval({
        cwd: ROOT,
        live: true,
        manifestPath: MANIFEST_PATH,
        reviewRunner: async () => {
          throw new Error('simulated runner failure');
        },
      }),
      /simulated runner failure/,
    );

    const leaked = readdirSync(tmpdir()).filter((name) => !before.has(name) && name.startsWith('acr-eval-'));
    assert.deepEqual(leaked, [], `live eval leaked temp repositories: ${leaked.join(', ')}`);
    assert.equal(
      execFileSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' }).trim(),
      statusBefore,
      'host repository status must be unchanged after an interrupted live run',
    );
  });
});

const MULTI_LINE_DIFF =
  '--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,0 +1,40 @@\n' +
  Array.from({ length: 40 }, () => '+line').join('\n') +
  '\n';

const SYSTEM_PROMPT = readFileSync(join(ROOT, 'skills/SYSTEM_PROMPT.md'), 'utf8');
const CODE_REVIEW_PROMPT = readFileSync(join(ROOT, 'skills/CODE_REVIEW.md'), 'utf8');
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
const PROMPT_HASHES = new Set([sha256(SYSTEM_PROMPT + CODE_REVIEW_PROMPT), sha256(`${SYSTEM_PROMPT}\n${CODE_REVIEW_PROMPT}`)]);

function validScenario(overrides: Record<string, unknown> = {}): any {
  return scenario({
    baseFiles: [{ path: 'src/app.ts', content: 'export const value = 1;\n' }],
    headFiles: [{ path: 'src/app.ts', content: 'export const value = 2;\n' }],
    ...overrides,
  });
}

function configOf(report: any): any {
  return Array.isArray(report?.configurations) ? report.configurations[0] : report;
}

function classBuckets(entry: any): Record<string, any> {
  return entry?.perClass ?? entry?.classes ?? entry?.byClass ?? {};
}

describe('AC4: calibration report', () => {
  it('records engine, model, variant, review level, prompt hash and per-class precision/recall', async () => {
    const runEval = await loadRunEval();
    const manifest = {
      version: 1,
      scenarios: [
        validScenario({ id: 'AC4-BUG-1', expectations: [{ file: 'src/app.ts', line: 10, lineTolerance: 2, mustPost: true }] }),
        validScenario({ id: 'AC4-BUG-2', expectations: [{ file: 'src/app.ts', line: 20, lineTolerance: 2, mustPost: true }] }),
        validScenario({
          id: 'AC4-BAIT-1',
          class: 'false-positive-bait',
          expectations: [{ file: 'src/app.ts', line: 5, lineTolerance: 0, mustNotPost: true }],
        }),
        validScenario({
          id: 'AC4-BAIT-2',
          class: 'false-positive-bait',
          expectations: [{ file: 'src/app.ts', line: 6, lineTolerance: 0, mustNotPost: true }],
        }),
      ],
    };
    const captures = {
      'AC4-BUG-1': { output: capture([finding({ lineNumber: 11 })]), diffText: MULTI_LINE_DIFF },
      'AC4-BUG-2': { output: capture([]), diffText: MULTI_LINE_DIFF },
      'AC4-BAIT-1': { output: capture([finding({ lineNumber: 5 })]), diffText: MULTI_LINE_DIFF },
      'AC4-BAIT-2': { output: capture([finding({ score: 4, lineNumber: 6 })]), diffText: MULTI_LINE_DIFF },
    };

    const report = await runEval({
      cwd: ROOT,
      manifest,
      captures,
      engine: 'opencode-v2',
      model: 'opencode-go/hy4-flash',
      variant: 'high',
      reviewLevel: 'deep',
    });
    const config = configOf(report);
    assert.equal(config.engine, 'opencode-v2');
    assert.equal(config.model, 'opencode-go/hy4-flash');
    assert.equal(config.variant, 'high');
    assert.equal(config.reviewLevel, 'deep');
    assert.ok(
      PROMPT_HASHES.has(config.promptHash),
      `promptHash must be SHA-256 of skills/SYSTEM_PROMPT.md + skills/CODE_REVIEW.md, got ${config.promptHash}`,
    );

    const classes = classBuckets(config);
    assert.equal(classes['introduced-bug'].precision, 1, 'TP=1, FP=0 -> precision 1');
    assert.equal(classes['introduced-bug'].recall, 0.5, 'TP=1, FN=1 -> recall 0.5');
    assert.equal(classes['introduced-bug'].missed, 1, 'missed introduced-bug stays counted');
    assert.equal(classes['false-positive-bait'].precision, 0, 'publishable bait finding -> precision 0');
    assert.equal(classes['false-positive-bait'].falsePositives, 1);
  });

  it('orders measured configurations and scenarios deterministically with per-config precision/recall', async () => {
    const { runEval, evalConfigurationCaptureKey } = await loadRunEvalModule();
    const cursorConfig = { engine: 'cursor-sdk', model: 'a-model', variant: 'low', reviewLevel: 'quick' };
    const opencodeConfig = { engine: 'opencode-v2', model: 'z-model', variant: 'high', reviewLevel: 'deep' };
    const hit = (lineNumber: number) => ({ output: capture([finding({ lineNumber })]), diffText: MULTI_LINE_DIFF });
    const base = {
      cwd: ROOT,
      manifest: {
        version: 1,
        scenarios: [
          validScenario({ id: 'AC4-Z', expectations: [{ file: 'src/app.ts', line: 3, lineTolerance: 1, mustPost: true }] }),
          validScenario({ id: 'AC4-A', expectations: [{ file: 'src/app.ts', line: 1, lineTolerance: 1, mustPost: true }] }),
        ],
      },
      captures: {
        [evalConfigurationCaptureKey(cursorConfig, 'AC4-A')]: hit(1),
        [evalConfigurationCaptureKey(cursorConfig, 'AC4-Z')]: hit(3),
        [evalConfigurationCaptureKey(opencodeConfig, 'AC4-A')]: hit(1),
        [evalConfigurationCaptureKey(opencodeConfig, 'AC4-Z')]: { output: capture([]), diffText: MULTI_LINE_DIFF },
      },
      configurations: [opencodeConfig, cursorConfig],
    };

    const report = await runEval(base);
    assert.ok(Array.isArray(report?.configurations), 'report must list every measured configuration');
    assert.equal(report.configurations.length, 2);
    assert.equal(report.configurations[0].engine, 'cursor-sdk');
    assert.equal(report.configurations[0].model, 'a-model');
    assert.equal(report.configurations[0].reviewLevel, 'quick');
    assert.equal(report.configurations[1].engine, 'opencode-v2');
    assert.equal(report.configurations[1].model, 'z-model');
    assert.equal(report.configurations[1].reviewLevel, 'deep');
    for (const entry of report.configurations) {
      assert.ok(PROMPT_HASHES.has(entry.promptHash), 'each configuration must record the runtime prompt hash');
      assert.deepEqual(
        (entry.results ?? []).map((r: any) => r.scenarioId),
        ['AC4-A', 'AC4-Z'],
        'scenario results must sort by scenario id',
      );
    }
    assert.equal(classBuckets(report.configurations[0])['introduced-bug'].precision, 1);
    assert.equal(classBuckets(report.configurations[0])['introduced-bug'].recall, 1);
    assert.equal(classBuckets(report.configurations[1])['introduced-bug'].precision, 1);
    assert.equal(classBuckets(report.configurations[1])['introduced-bug'].recall, 0.5, 'opencode config missed AC4-Z in its own captures');
    assert.notEqual(report.configurations[0].byClass, report.configurations[1].byClass, 'configurations must not share score objects');
    assert.equal(JSON.stringify(report), JSON.stringify(await runEval(base)), 'report ordering must be deterministic');
  });
});

describe('AC5: fail-closed manifest validation before live runs', () => {
  it('rejects malformed JSON and missing mandatory expectations without invoking a reviewRunner', async () => {
    const runEval = await loadRunEval();
    const tempDir = mkdtempSync(join(tmpdir(), 'acr-eval-manifest-'));
    try {
      const badJsonPath = join(tempDir, 'malformed.json');
      writeFileSync(badJsonPath, '{ "scenarios": [');
      const baselineScenario = validScenario();
      const cases: Array<{ name: string; options: Record<string, unknown> }> = [
        { name: 'malformed JSON', options: { manifestPath: badJsonPath } },
        {
          name: 'expectation missing file',
          options: { manifest: { version: 1, scenarios: [validScenario({ expectations: [{ lineTolerance: 2, mustPost: true }] })] } },
        },
        {
          name: 'expectation missing lineTolerance',
          options: { manifest: { version: 1, scenarios: [validScenario({ expectations: [{ file: 'src/app.ts', mustPost: true }] })] } },
        },
        {
          name: 'expectation missing mustPost and mustNotPost',
          options: { manifest: { version: 1, scenarios: [validScenario({ expectations: [{ file: 'src/app.ts', lineTolerance: 2 }] })] } },
        },
        {
          name: 'introduced-bug missing mandatory mustPost',
          options: {
            manifest: {
              version: 1,
              scenarios: [validScenario({ expectations: [{ file: 'src/app.ts', lineTolerance: 2, mustNotPost: true }] })],
            },
          },
        },
        {
          name: 'invalid later scenario after a valid scenario',
          options: {
            manifest: {
              version: 1,
              scenarios: [
                baselineScenario,
                validScenario({ id: 'eval-invalid', expectations: [{ file: 'src/app.ts', lineTolerance: 2 }] }),
              ],
            },
          },
        },
      ];

      for (const testCase of cases) {
        let runnerCalls = 0;
        await assert.rejects(
          runEval({
            cwd: ROOT,
            live: true,
            ...testCase.options,
            reviewRunner: async () => {
              runnerCalls++;
              return { output: capture([]) };
            },
          }),
          /invalid|malformed|mandatory|expectation|mustpost/i,
          `${testCase.name}: must fail before any live run`,
        );
        assert.equal(runnerCalls, 0, `${testCase.name}: live agent must never be invoked`);
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('CLI --live with malformed manifest fails closed before the reviewer runs', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'acr-eval-cli-'));
    try {
      const badJsonPath = join(tempDir, 'malformed.json');
      writeFileSync(badJsonPath, '{ "scenarios": [');
      assert.throws(
        () =>
          execFileSync(
            'npx',
            ['--no-install', 'tsx', join(ROOT, 'src/eval/run-eval.ts'), '--live', '--manifest', badJsonPath],
            { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
          ),
        (error: any) =>
          /invalid eval manifest/i.test(String(error.stderr ?? '') + String(error.stdout ?? '')),
        'CLI must reject a malformed manifest before launching a live review',
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('AC6 + INV1: line tolerance matching', () => {
  it('AC6: matches expected file within declared line tolerance and rejects drift beyond it', async () => {
    const { scoreScenario } = await loadScoreModule();
    const target = scenario({
      expectations: [{ file: 'src/app.ts', line: 10, lineTolerance: 3, mustPost: true }],
    });

    for (const lineNumber of [7, 10, 13]) {
      const result = scoreScenario(target, {
        output: capture([finding({ lineNumber })]),
        diffText: MULTI_LINE_DIFF,
        scoreMin: 6,
        safeOutputs: true,
      });
      assert.equal(result.posted, 1, `line ${lineNumber} is within tolerance 3`);
      assert.equal(result.missed, 0);
      assert.equal(result.falsePositives, 0);
    }

    for (const lineNumber of [6, 14]) {
      const result = scoreScenario(target, {
        output: capture([finding({ lineNumber })]),
        diffText: MULTI_LINE_DIFF,
        scoreMin: 6,
        safeOutputs: true,
      });
      assert.equal(result.posted, 0, `line ${lineNumber} is outside tolerance 3`);
      assert.equal(result.missed, 1, 'outside tolerance must be a miss, not a match');
      assert.equal(result.falsePositives, 1, 'unmatched publishable finding is a false positive');
    }

    const wrongFile = scoreScenario(target, {
      output: capture([finding({ fileName: 'src/other.ts', lineNumber: 10, impactPaths: ['src/other.ts'] })]),
      diffText: MULTI_LINE_DIFF.replaceAll('src/app.ts', 'src/other.ts'),
      scoreMin: 6,
      safeOutputs: true,
    });
    assert.equal(wrongFile.posted, 0, 'finding on a different file must not match');
    assert.equal(wrongFile.missed, 1);
    assert.equal(wrongFile.falsePositives, 1);

    const zeroTolerance = scoreScenario(scenario({
      expectations: [{ file: 'src/app.ts', lineNumber: 10, lineTolerance: 0, mustPost: true }],
    }), {
      output: capture([finding({ lineNumber: 11 })]),
      diffText: MULTI_LINE_DIFF,
      scoreMin: 6,
      safeOutputs: true,
    });
    assert.equal(zeroTolerance.posted, 0, 'lineTolerance 0 requires an exact line match');
    assert.equal(zeroTolerance.missed, 1);
  });

  it('INV1 (AC6): scenario-declared line tolerance prevents false misses from line drift', async () => {
    const { scoreScenario } = await loadScoreModule();
    const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
    const seedB1 = (manifest.scenarios as any[]).find((s) => s.id === 'SEED-B1');
    assert.ok(seedB1?.expectations?.[0]?.lineTolerance > 0, 'manifest must declare line tolerance');

    const withinManifest = scoreScenario(seedB1, {
      output: capture([finding({
        fileName: seedB1.expectations[0].file,
        lineNumber: seedB1.expectations[0].line + seedB1.expectations[0].lineTolerance,
        impactPaths: [seedB1.expectations[0].file],
      })]),
      diffText: MULTI_LINE_DIFF.replaceAll('src/app.ts', seedB1.expectations[0].file),
      scoreMin: 6,
      safeOutputs: true,
    });
    assert.equal(withinManifest.posted, 1, 'upper tolerance boundary from manifest must match');
    assert.equal(withinManifest.missed, 0);

    const scenarioTolerance = scenario({
      lineTolerance: 4,
      expectations: [{ file: 'src/app.ts', line: 12, mustPost: true }],
    });
    const within = scoreScenario(scenarioTolerance, {
      output: capture([finding({ lineNumber: 16 })]),
      diffText: MULTI_LINE_DIFF,
      scoreMin: 6,
      safeOutputs: true,
    });
    assert.equal(within.posted, 1, 'scenario-level lineTolerance must be applied to line drift');
    assert.equal(within.missed, 0);
    assert.equal(within.falsePositives, 0);

    const beyond = scoreScenario(scenarioTolerance, {
      output: capture([finding({ lineNumber: 17 })]),
      diffText: MULTI_LINE_DIFF,
      scoreMin: 6,
      safeOutputs: true,
    });
    assert.equal(beyond.posted, 0, 'drift beyond scenario-level lineTolerance must not match');
    assert.equal(beyond.missed, 1);
  });
});

describe('Regression: step-7 review round 1 (CR-001..CR-006)', () => {
  function flagValue(argv: string[], flag: string): string | undefined {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  }

  it('CR-001: live head commits land on eval-head so main...HEAD is non-empty', async () => {
    const runEval = await loadRunEval();
    let observedBranch = '';
    let observedDiff = '';
    await runEval({
      cwd: ROOT,
      live: true,
      manifest: { version: 1, scenarios: [validScenario({ id: 'CR001-1' })] },
      reviewRunner: async ({ cwd, argv }: { cwd: string; argv: string[] }) => {
        observedBranch = execFileSync('git', ['branch', '--show-current'], { cwd, encoding: 'utf8' }).trim();
        observedDiff = execFileSync('git', ['diff', 'main...HEAD', '--stat'], { cwd, encoding: 'utf8' });
        assert.equal(flagValue(argv, '--target-branch'), 'main');
        return { output: capture([]) };
      },
    });
    assert.equal(observedBranch, 'eval-head');
    assert.match(observedDiff, /src\/app\.ts/, 'main...HEAD diff must include the head change');
  });

  it('CR-002: live argv forwards the mapped stack and scenario include/exclude patterns', async () => {
    const runEval = await loadRunEval();
    const argvByScenario = new Map<string, string[]>();
    await runEval({
      cwd: ROOT,
      live: true,
      manifest: {
        version: 1,
        scenarios: [
          validScenario({
            id: 'CR002-TS',
            stack: 'node/ts',
            includePatterns: ['src/**/*.ts'],
            excludePatterns: ['src/generated/**'],
          }),
          validScenario({
            id: 'CR002-YAML',
            class: 'clean',
            stack: 'node/yaml',
            includePatterns: ['config/**/*'],
            baseFiles: [{ path: 'config/settings.yaml', content: 'app:\n  name: demo\n' }],
            headFiles: [{ path: 'config/settings.yaml', content: 'app:\n  name: demo\n  version: 1\n' }],
            expectations: [{ file: 'config/settings.yaml', line: 3, lineTolerance: 0, mustNotPost: true }],
          }),
          validScenario({ id: 'CR002-ABP', stack: 'abp/angular', includePatterns: ['**/*.cs'] }),
        ],
      },
      reviewRunner: async ({ argv, scenario }: { argv: string[]; scenario: any }) => {
        argvByScenario.set(String(scenario.id), [...argv]);
        return { output: capture([]) };
      },
    });
    const tsArgv = argvByScenario.get('CR002-TS')!;
    assert.equal(flagValue(tsArgv, '--stack'), 'typescript', 'node/ts must map to the supported typescript stack');
    assert.equal(flagValue(tsArgv, '--include-patterns'), 'src/**/*.ts');
    assert.equal(flagValue(tsArgv, '--exclude-patterns'), 'src/generated/**');
    const yamlArgv = argvByScenario.get('CR002-YAML')!;
    assert.equal(flagValue(yamlArgv, '--stack'), 'none', 'node/yaml must map to the generic stack');
    assert.equal(flagValue(yamlArgv, '--include-patterns'), 'config/**/*');
    assert.equal(flagValue(argvByScenario.get('CR002-ABP')!, '--stack'), 'ABP/Angular');
  });

  it('CR-003: multi-configuration offline scoring rejects shared flat captures', async () => {
    const runEval = await loadRunEval();
    await assert.rejects(
      runEval({
        cwd: ROOT,
        manifest: { version: 1, scenarios: [validScenario({ id: 'CR003-1' })] },
        captures: { 'CR003-1': capture([finding()]) },
        configurations: [
          { engine: 'cursor-sdk', model: 'a-model' },
          { engine: 'opencode-v2', model: 'z-model' },
        ],
      }),
      /per-configuration/,
      'a score measured under one configuration must not be copied to another',
    );
  });

  it('CR-003: live mode runs and scores each configuration against its own captures', async () => {
    const runEval = await loadRunEval();
    let runnerCalls = 0;
    const report = await runEval({
      cwd: ROOT,
      live: true,
      manifest: {
        version: 1,
        scenarios: [
          validScenario({
            id: 'CR003-LIVE',
            expectations: [{ file: 'src/app.ts', line: 1, lineTolerance: 2, mustPost: true }],
          }),
        ],
      },
      configurations: [
        { engine: 'opencode-v2', model: 'z-model' },
        { engine: 'cursor-sdk', model: 'a-model' },
      ],
      reviewRunner: async ({ argv }: { argv: string[] }) => {
        runnerCalls++;
        return { output: flagValue(argv, '--engine') === 'cursor-sdk' ? capture([finding()]) : capture([]) };
      },
    });
    assert.equal(runnerCalls, 2, 'live mode must run once per scenario per configuration');
    const [cursorEntry, opencodeEntry] = report.configurations;
    assert.equal(cursorEntry!.engine, 'cursor-sdk');
    assert.equal(classBuckets(cursorEntry)['introduced-bug'].recall, 1);
    assert.equal(classBuckets(opencodeEntry)['introduced-bug'].recall, 0);
    assert.notEqual(cursorEntry!.byClass, opencodeEntry!.byClass);
    assert.notEqual(cursorEntry!.results, opencodeEntry!.results);
    assert.notEqual(cursorEntry!.totals, opencodeEntry!.totals);
  });

  it('CR-004: each seed fixture contains only its own defect and a correct finding scores no false positives', async () => {
    const { scoreScenario } = await loadScoreModule();
    const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
    const byId = new Map<string, any>((manifest.scenarios as any[]).map((s) => [s.id, s]));
    const content = (id: string): string => byId.get(id).headFiles[0].content as string;

    assert.ok(content('SEED-B1').includes('SEED-B1'));
    assert.ok(!content('SEED-B1').includes('SEED-B2'));
    assert.ok(!content('SEED-B1').includes('GetClienteNomeBloqueante'));
    assert.ok(!content('SEED-B1').includes('SEED-B3'));
    assert.ok(content('SEED-B2').includes('SEED-B2'));
    assert.ok(!content('SEED-B2').includes('DeleteClienteSeedAsync'));
    assert.ok(!content('SEED-B2').includes('SEED-B3'));
    assert.ok(content('SEED-B3').includes('SEED-B3'));
    assert.ok(!content('SEED-B3').includes('DeleteClienteSeedAsync'));
    assert.ok(!content('SEED-B3').includes('.Result'));
    assert.ok(content('SEED-F1').includes('[innerHTML]'));
    assert.ok(!content('SEED-F1').includes('excluirTodosRegistros'));
    assert.ok(content('SEED-F2').includes('excluirTodosRegistros'));
    assert.ok(!content('SEED-F2').includes('[innerHTML]'));
    assert.ok(content('SEED-F3').includes('atob('));
    assert.ok(!content('SEED-F3').includes('userGeneratedHtml'));
    assert.ok(!content('SEED-F3').includes('excluirTodosRegistros'));

    for (const id of ['SEED-B1', 'SEED-B2', 'SEED-B3', 'SEED-F1', 'SEED-F2', 'SEED-F3']) {
      const seed = byId.get(id);
      const expectation = seed.expectations[0];
      const lines = (seed.headFiles[0].content as string).split('\n');
      assert.ok(lines[expectation.line - 1]?.trim().length > 0, `${id}: expectation line must point inside the isolated fixture`);
      const scored = scoreScenario(seed, {
        output: capture([
          finding({ fileName: expectation.file, lineNumber: expectation.line, impactPaths: [expectation.file] }),
        ]),
        diffText: MULTI_LINE_DIFF.replaceAll('src/app.ts', expectation.file),
        scoreMin: 6,
        safeOutputs: true,
      });
      assert.equal(scored.posted, 1, `${id}: defect finding must post`);
      assert.equal(scored.falsePositives, 0, `${id}: defect finding must not count as a false positive`);
    }
  });

  it('CR-005: validation enforces version, class enum, non-negative integer tolerance and fails closed before live runs', async () => {
    const { validateEvalManifest, runEval } = await loadRunEvalModule();
    assert.throws(
      () => validateEvalManifest({ scenarios: [validScenario()] } as any, 'test'),
      /version/,
      'missing version must be rejected',
    );
    assert.throws(
      () => validateEvalManifest({ version: 1, scenarios: [validScenario({ class: 'not-a-class' })] } as any, 'test'),
      /valid class/,
      'class outside the schema enum must be rejected',
    );
    assert.throws(
      () =>
        validateEvalManifest(
          {
            version: 1,
            scenarios: [validScenario({ expectations: [{ file: 'src/app.ts', lineTolerance: -1, mustPost: true }] })],
          } as any,
          'test',
        ),
      /lineTolerance/,
      'negative lineTolerance must be rejected',
    );
    assert.throws(
      () =>
        validateEvalManifest(
          {
            version: 1,
            scenarios: [validScenario({ expectations: [{ file: 'src/app.ts', lineTolerance: 1.5, mustPost: true }] })],
          } as any,
          'test',
        ),
      /lineTolerance/,
      'non-integer lineTolerance must be rejected',
    );
    assert.throws(
      () =>
        validateEvalManifest(
          { version: 1, scenarios: [validScenario({ id: 'CR005-DUP' }), validScenario({ id: 'CR005-DUP' })] } as any,
          'test',
        ),
      /duplicate/,
      'duplicate scenario ids must be rejected',
    );

    let runnerCalls = 0;
    await assert.rejects(
      runEval({
        cwd: ROOT,
        live: true,
        manifest: { version: 1, scenarios: [validScenario({ class: 'not-a-class' })] },
        reviewRunner: async () => {
          runnerCalls++;
          return { output: capture([]) };
        },
      }),
      /valid class/,
    );
    assert.equal(runnerCalls, 0, 'invalid manifest must fail before any live agent run');
  });

  it('CR-006: test:eval is documented in README, docs index and AGENTS', () => {
    for (const relativePath of ['README.md', 'docs/index.md', 'AGENTS.md']) {
      assert.ok(
        readFileSync(join(ROOT, relativePath), 'utf8').includes('npm run test:eval'),
        `${relativePath} must document npm run test:eval`,
      );
    }
  });
});

describe('Regression: step-7 review round 2 (CR-007..CR-011)', () => {
  function flagValue(argv: string[], flag: string): string | undefined {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  }

  function preExistingScenario(): any {
    const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
    return (manifest.scenarios as any[]).find((s) => s.id === 'EVAL-PRE1');
  }

  it('CR-007: offline scoring reconstructs the scenario diff so unchanged-line findings are gated out', async () => {
    const runEval = await loadRunEval();
    const manifest = { version: 1, scenarios: [preExistingScenario()] };
    const offDiff = capture([finding({ fileName: 'src/legacy.ts', lineNumber: 2, impactPaths: ['src/legacy.ts'] })]);
    const onDiff = capture([finding({ fileName: 'src/legacy.ts', lineNumber: 6, impactPaths: ['src/legacy.ts'] })]);

    const gated = await runEval({ cwd: ROOT, manifest, outputText: offDiff });
    assert.equal(gated.results[0]!.falsePositives, 0, 'finding on unchanged src/legacy.ts:2 must be diff-line gated offline');
    assert.equal(gated.totals.falsePositives, 0);

    const published = await runEval({ cwd: ROOT, manifest, captures: { 'EVAL-PRE1': onDiff } });
    assert.equal(published.results[0]!.falsePositives, 1, 'finding on the changed line must survive the reconstructed-diff gate');

    const viaObject = await runEval({ cwd: ROOT, manifest, captures: { 'EVAL-PRE1': { output: offDiff } } });
    assert.equal(viaObject.results[0]!.falsePositives, 0, 'capture objects without diffText must also get the reconstructed diff');
  });

  it('CR-007: capture-supplied diffText takes precedence over the reconstructed diff', async () => {
    const runEval = await loadRunEval();
    const manifest = { version: 1, scenarios: [validScenario({ id: 'CR007-OBJ' })] };
    const line11 = capture([finding({ lineNumber: 11 })]);

    const asString = await runEval({ cwd: ROOT, manifest, captures: { 'CR007-OBJ': line11 } });
    assert.equal(asString.results[0]!.posted, 0, 'line 11 is not in the single-line reconstructed diff');

    const asObject = await runEval({
      cwd: ROOT,
      manifest,
      captures: { 'CR007-OBJ': { output: line11, diffText: MULTI_LINE_DIFF } },
    });
    assert.equal(asObject.results[0]!.posted, 1, 'explicit capture diffText must win over reconstruction');
  });

  it('CR-007: scorer rejects findings on an empty diff when safeOutputs requires a diff line', async () => {
    const { scoreScenario } = await loadScoreModule();
    const output = capture([finding()]);
    const gated = scoreScenario(scenario(), { output, diffText: '', scoreMin: 6, safeOutputs: true });
    assert.equal(gated.posted, 0, 'empty diff + requireDiffLine must not silently skip the gate');
    assert.equal(gated.falsePositives, 0);

    const ungated = scoreScenario(scenario(), { output, diffText: '', scoreMin: 6, safeOutputs: true, requireDiffLine: false });
    assert.equal(ungated.posted, 1, 'requireDiffLine:false keeps the legacy empty-diff behaviour');
  });

  it('CR-008: effective scoreMin follows the review-level preset and is forwarded to live argv', async () => {
    const runEval = await loadRunEval();
    const manifest = { version: 1, scenarios: [validScenario({ id: 'CR008-1' })] };
    const score6 = capture([finding({ score: 6, lineNumber: 1 })]);

    const quick = await runEval({ cwd: ROOT, manifest, captures: { 'CR008-1': score6 }, reviewLevel: 'quick' });
    assert.equal(quick.scoreMin, 7, 'quick preset scoreMin must be recorded on the report');
    assert.equal(quick.configurations[0]!.scoreMin, 7);
    assert.equal(quick.results[0]!.posted, 0, 'score-6 finding must be rejected under the quick preset');

    const standard = await runEval({ cwd: ROOT, manifest, captures: { 'CR008-1': score6 }, reviewLevel: 'standard' });
    assert.equal(standard.results[0]!.posted, 1);

    const explicit = await runEval({
      cwd: ROOT,
      manifest,
      captures: { 'CR008-1': score6 },
      reviewLevel: 'quick',
      scoreMin: 6,
    });
    assert.equal(explicit.scoreMin, 6, 'explicit scoreMin wins over the preset');
    assert.equal(explicit.results[0]!.posted, 1);

    let observedArgv: string[] = [];
    await runEval({
      cwd: ROOT,
      live: true,
      manifest,
      reviewLevel: 'quick',
      reviewRunner: async ({ argv }: { argv: string[] }) => {
        observedArgv = [...argv];
        return { output: capture([]) };
      },
    });
    assert.equal(flagValue(observedArgv, '--review-level'), 'quick');
    assert.equal(flagValue(observedArgv, '--score-min'), '7', 'live argv must forward the effective scoreMin');
  });

  it('CR-008: host AGENTIC_CODE_REVIEWERS_SCORE_MIN does not leak into offline scoring', async () => {
    const runEval = await loadRunEval();
    const previous = process.env.AGENTIC_CODE_REVIEWERS_SCORE_MIN;
    process.env.AGENTIC_CODE_REVIEWERS_SCORE_MIN = '9';
    try {
      const report = await runEval({
        cwd: ROOT,
        manifest: { version: 1, scenarios: [validScenario({ id: 'CR008-ENV' })] },
        captures: { 'CR008-ENV': capture([finding({ score: 6, lineNumber: 1 })]) },
      });
      assert.equal(report.scoreMin, 6, 'offline scoring must ignore the inherited host SCORE_MIN env');
      assert.equal(report.results[0]!.posted, 1);
    } finally {
      if (previous === undefined) delete process.env.AGENTIC_CODE_REVIEWERS_SCORE_MIN;
      else process.env.AGENTIC_CODE_REVIEWERS_SCORE_MIN = previous;
    }
  });

  it('CR-009: malformed file entries fail validation before any live run', async () => {
    const { validateEvalManifest, runEval } = await loadRunEvalModule();
    const cases: Array<{ name: string; scenario: any; pattern: RegExp }> = [
      { name: 'empty object entry', scenario: validScenario({ headFiles: [{}] }), pattern: /path|content/i },
      { name: 'traversal path', scenario: validScenario({ headFiles: [{ path: '../escape.txt', content: 'x' }] }), pattern: /safe relative|path/i },
      { name: 'absolute path', scenario: validScenario({ headFiles: [{ path: '/tmp/escape.txt', content: 'x' }] }), pattern: /safe relative|path/i },
      { name: 'missing content', scenario: validScenario({ headFiles: [{ path: 'src/app.ts' }] }), pattern: /content/i },
      { name: 'non-string content', scenario: validScenario({ headFiles: [{ path: 'src/app.ts', content: 42 }] }), pattern: /content/i },
      { name: 'string entry', scenario: validScenario({ headFiles: ['src/app.ts'] }), pattern: /path|content|object/i },
      { name: 'answer-key basename', scenario: validScenario({ headFiles: [{ path: 'src/manifest.json', content: '{}' }] }), pattern: /answer-key/i },
      {
        name: 'duplicate path',
        scenario: validScenario({
          headFiles: [
            { path: 'src/app.ts', content: 'a' },
            { path: 'src/app.ts', content: 'b' },
          ],
        }),
        pattern: /duplicate/i,
      },
      { name: 'non-string reviewPolicy', scenario: validScenario({ reviewPolicy: 42 }), pattern: /reviewPolicy/i },
    ];
    for (const testCase of cases) {
      assert.throws(
        () => validateEvalManifest({ version: 1, scenarios: [testCase.scenario] } as any, 'test'),
        testCase.pattern,
        `${testCase.name} must be rejected`,
      );
    }

    let runnerCalls = 0;
    await assert.rejects(
      runEval({
        cwd: ROOT,
        live: true,
        manifest: {
          version: 1,
          scenarios: [validScenario({ id: 'CR009-OK' }), validScenario({ id: 'CR009-BAD', headFiles: [{}] })],
        },
        reviewRunner: async () => {
          runnerCalls++;
          return { output: capture([]) };
        },
      }),
      /path|content/i,
    );
    assert.equal(runnerCalls, 0, 'a malformed later scenario must fail before the valid first scenario runs live');
  });

  it('CR-010: --exclude-patterns and the eval execution path are documented', () => {
    const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
    assert.ok(readme.includes('--include-patterns'), 'README must keep documenting --include-patterns');
    assert.ok(readme.includes('--exclude-patterns'), 'README must document --exclude-patterns next to --include-patterns');

    const workflows = readFileSync(join(ROOT, 'docs/workflows.md'), 'utf8');
    assert.ok(workflows.includes('test:eval'), 'docs/workflows.md must document the eval execution path');
    assert.ok(workflows.includes('--live'), 'docs/workflows.md eval section must cover --live');
    assert.ok(workflows.includes('--exclude-patterns'), 'docs/workflows.md eval section must mention --exclude-patterns');

    assert.ok(
      readFileSync(join(ROOT, 'AGENTS.md'), 'utf8').includes('--exclude-patterns'),
      'AGENTS.md must mention --exclude-patterns',
    );
  });

  it('CR-011: live calibration report records token metrics, wall time, per-scenario runs and a summary table', async () => {
    const runEval = await loadRunEval();
    const manifest = {
      version: 1,
      scenarios: [
        validScenario({
          id: 'CR011-1',
          expectations: [{ file: 'src/app.ts', line: 1, lineTolerance: 0, mustPost: true }],
        }),
      ],
    };
    const logged: string[] = [];
    const originalError = console.error;
    let report: any;
    try {
      console.error = (...args: unknown[]) => {
        logged.push(args.map(String).join(' '));
      };
      report = await runEval({
        cwd: ROOT,
        live: true,
        manifest,
        reviewRunner: async () => ({
          output: capture([finding({ lineNumber: 1 })]),
          metrics: { input_tokens: 120, output_tokens: 30, total_tokens: 150, cache_read_tokens: 10 },
          wallTimeMs: 42,
        }),
      });
    } finally {
      console.error = originalError;
    }

    const entry = report.configurations[0];
    assert.equal(entry.tokens.inputTokens, 120);
    assert.equal(entry.tokens.outputTokens, 30);
    assert.equal(entry.tokens.totalTokens, 150);
    assert.equal(entry.tokens.cacheReadTokens, 10);
    assert.equal(entry.metrics.input_tokens, 120);
    assert.equal(entry.wallTimeMs, 42);
    assert.equal(entry.scenarios.length, 1);
    assert.equal(entry.scenarios[0].scenarioId, 'CR011-1');
    assert.equal(entry.scenarios[0].tokens.totalTokens, 150);
    assert.equal(report.tokens.totalTokens, 150, 'top-level report must carry the primary configuration tokens');
    assert.equal(report.wallTimeMs, 42);
    assert.equal(report.results[0].wallTimeMs, 42);
    assert.equal(report.results[0].tokens.totalTokens, 150);
    assert.ok(String(report.summaryTable).includes('totalTokens'), 'summary table must be rendered on the report');
    assert.ok(String(report.summaryTable).includes('150'), 'summary table must show total tokens');
    assert.ok(
      logged.some((line) => line.includes('CR011-1') && line.includes('totalTokens=150') && line.includes('wallTimeMs=42')),
      `live mode must log scenario id, tokens and wall time per scenario, got: ${logged.join(' | ')}`,
    );

    const mod = (await import('../src/eval/run-eval.js')) as any;
    assert.equal(typeof mod.formatEvalReportSummary, 'function', 'run-eval must export the summary formatter');
    assert.ok(mod.formatEvalReportSummary(report).includes('wallTimeMs'));
  });

  it('CR-011: offline report carries zeroed token metrics and wall time deterministically', async () => {
    const runEval = await loadRunEval();
    const options = {
      cwd: ROOT,
      manifest: { version: 1, scenarios: [validScenario({ id: 'CR011-OFF' })] },
      captures: { 'CR011-OFF': capture([finding()]) },
    };
    const first = await runEval(options);
    const second = await runEval(options);
    assert.equal(first.tokens.totalTokens, 0);
    assert.equal(first.wallTimeMs, 0);
    assert.equal(JSON.stringify(first), JSON.stringify(second), 'offline report must stay byte-identical');
  });
});

describe('Regression: step-7 review round 3 (CR-012..CR-017)', () => {
  const AGENTIC = 'AGENTIC_CODE_REVIEWERS_';

  function withEnv(vars: Record<string, string>, fn: () => void | Promise<void>): Promise<void> {
    const saved = Object.entries(vars).map(([k]) => [k, process.env[k]] as const);
    for (const [k, v] of Object.entries(vars)) process.env[k] = v;
    const restore = () => {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    };
    try {
      const result = fn();
      if (result instanceof Promise) return result.finally(restore);
      restore();
      return Promise.resolve();
    } catch (error) {
      restore();
      throw error;
    }
  }

  function changedHeadLines(diff: string): number[] {
    const changed: number[] = [];
    let headLine = 0;
    for (const line of diff.split('\n')) {
      if (line.startsWith('@@')) {
        const match = /\+(\d+)/.exec(line);
        headLine = match ? Number(match[1]) - 1 : 0;
        continue;
      }
      if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ')) continue;
      if (line.startsWith('+')) changed.push(++headLine);
      else if (line.startsWith(' ') || line.startsWith('+')) headLine++;
    }
    return changed;
  }

  it('CR-012: no host AGENTIC_CODE_REVIEWERS_* behavior knob reaches the live child env', async () => {
    const mod = await loadRunEvalModule();
    assert.equal(typeof mod.sanitizedLiveEnv, 'function', 'run-eval must export sanitizedLiveEnv for regression coverage');
    const knobs = [
      'VERIFY', 'PARALLEL_CHUNKS', 'MCP_ENABLED', 'MCP_TOOLS', 'MCP_LINT_CMD', 'MCP_TEST_CMD', 'MODEL',
      'SCORE_MIN', 'AUTO_FIX', 'AUTO_FIX_BUILD_COMMAND', 'OPENCODE_BIN', 'OPENCODE_V2_BIN', 'SANDBOX', 'PR_ID',
      'ADO_ORG', 'ADO_PROJECT', 'ADO_REPO', 'OPENCODE_HOSTNAME', 'OPENCODE_PORT', 'OPENCODE_SERVER_LOG',
      'OPENCODE_LOG_LEVEL', 'OPENCODE_KILL_PORT', 'OPENCODE_STREAM_REASONING', 'OPENCODE_STREAM_INACTIVITY_MS',
      'OPENCODE_STREAM_PROBE_MS', 'ENGINE', 'VARIANT', 'REVIEW_LEVEL', 'TIMEOUT_MS', 'MAX_ROUNDS',
      'FUTURE_KNOB_XYZ', 'GIT_DIR',
    ];
    const vars: Record<string, string> = Object.fromEntries(knobs.map((s) => [`${AGENTIC}${s}`, 'leaked']));
    vars[`${AGENTIC}AZURE_DEVOPS_PAT`] = 'pat-value';
    vars[`${AGENTIC}GITHUB_TOKEN`] = 'gh-value';
    vars['CURSOR_API_KEY'] = 'cursor-value';
    vars['GIT_WORK_TREE'] = '/tmp/elsewhere';
    vars['GIT_INDEX_FILE'] = '/tmp/elsewhere/index';
    await withEnv(vars, async () => {
      const env = mod.sanitizedLiveEnv();
      for (const suffix of knobs) {
        assert.equal(env[`${AGENTIC}${suffix}`], undefined, `${AGENTIC}${suffix} must be stripped from the child env`);
      }
      assert.equal(env.GIT_WORK_TREE, undefined, 'GIT_WORK_TREE must be stripped');
      assert.equal(env.GIT_INDEX_FILE, undefined, 'GIT_INDEX_FILE must be stripped');
      assert.equal(env[`${AGENTIC}AZURE_DEVOPS_PAT`], 'pat-value', 'ADO credential must pass through');
      assert.equal(env[`${AGENTIC}GITHUB_TOKEN`], 'gh-value', 'GitHub credential must pass through');
      assert.equal(env.CURSOR_API_KEY, 'cursor-value', 'unprefixed credential must pass through');
      assert.ok(env.PATH, 'PATH must pass through');
    });
  });

  it('CR-013: host GIT_DIR cannot hijack the temp repo used by a live eval', async () => {
    const runEval = await loadRunEval();
    const hostDir = mkdtempSync(join(tmpdir(), 'acr-eval-host-'));
    const savedGit = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY']
      .map((k) => [k, process.env[k]] as const);
    try {
      const hostGit = (...args: string[]) => {
        const env = { ...process.env };
        for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY']) delete env[k];
        return execFileSync('git', args, { cwd: hostDir, encoding: 'utf8', env });
      };
      for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY']) delete process.env[k];
      hostGit('init', '-q', '-b', 'main');
      hostGit('config', 'user.email', 'host@example.invalid');
      hostGit('config', 'user.name', 'Host');
      writeFileSync(join(hostDir, 'host.txt'), 'host\n');
      hostGit('add', '-A');
      hostGit('commit', '-q', '-m', 'host-base');
      const headBefore = hostGit('rev-parse', 'HEAD').trim();
      const branchesBefore = hostGit('branch', '--format=%(refname)').trim();

      process.env.GIT_DIR = join(hostDir, '.git');
      process.env.GIT_WORK_TREE = hostDir;
      process.env.GIT_INDEX_FILE = join(hostDir, '.git', 'index');
      let runnerCalls = 0;
      await runEval({
        cwd: ROOT,
        live: true,
        manifest: { version: 1, scenarios: [validScenario({ id: 'CR013-1' })] },
        reviewRunner: async () => {
          runnerCalls++;
          return { output: capture([]) };
        },
      });
      assert.equal(runnerCalls, 1);
      for (const [k, v] of savedGit) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      delete process.env.GIT_DIR;
      delete process.env.GIT_WORK_TREE;
      delete process.env.GIT_INDEX_FILE;
      assert.equal(hostGit('rev-parse', 'HEAD').trim(), headBefore, 'host HEAD must be unchanged');
      assert.equal(hostGit('rev-list', '--count', 'HEAD').trim(), '1', 'host repo must gain no commits');
      assert.equal(hostGit('branch', '--format=%(refname)').trim(), branchesBefore, 'host branches must be unchanged');
      assert.equal(hostGit('status', '--porcelain').trim(), '', 'host working tree must be unchanged');
    } finally {
      for (const [k, v] of savedGit) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(hostDir, { recursive: true, force: true });
    }
  });

  it('CR-014: offline reconstructed changed lines match git diff for a >500-line file', async () => {
    const mod = await loadRunEvalModule();
    assert.equal(typeof mod.buildScenarioDiffText, 'function', 'run-eval must export buildScenarioDiffText');
    const baseLines = Array.from({ length: 600 }, (_, i) => `line ${i + 1} content`);
    const cases: Array<{ name: string; head: string[]; expected: number[] }> = [
      { name: 'insert at line 2', head: [baseLines[0]!, 'INSERTED', ...baseLines.slice(1)], expected: [2] },
      { name: 'insert at line 301', head: [...baseLines.slice(0, 300), 'INSERTED', ...baseLines.slice(300)], expected: [301] },
      { name: 'delete at line 2', head: [baseLines[0]!, ...baseLines.slice(2)], expected: [] },
      { name: 'two distant inserts', head: [baseLines[0]!, 'INS1', ...baseLines.slice(1, 400), 'INS2', ...baseLines.slice(400)], expected: [2, 402] },
    ];
    for (const testCase of cases) {
      const scenarioObj: any = {
        id: 'CR014-1',
        class: 'introduced-bug',
        stack: 'typescript',
        expectations: [],
        baseFiles: [{ path: 'big.ts', content: `${baseLines.join('\n')}\n` }],
        headFiles: [{ path: 'big.ts', content: `${testCase.head.join('\n')}\n` }],
      };
      const offline = changedHeadLines(mod.buildScenarioDiffText(scenarioObj));
      assert.deepEqual(offline, testCase.expected, `${testCase.name}: offline changed lines`);

      const tempDir = mkdtempSync(join(tmpdir(), 'acr-eval-diff-'));
      try {
        const g = (...args: string[]) => execFileSync('git', args, { cwd: tempDir, encoding: 'utf8' });
        g('init', '-q', '-b', 'main');
        g('config', 'user.email', 'eval@example.invalid');
        g('config', 'user.name', 'Eval Runner');
        writeFileSync(join(tempDir, 'big.ts'), `${baseLines.join('\n')}\n`);
        g('add', '-A');
        g('commit', '-q', '-m', 'base');
        writeFileSync(join(tempDir, 'big.ts'), `${testCase.head.join('\n')}\n`);
        g('add', '-A');
        g('commit', '-q', '-m', 'head');
        const gitChanged = changedHeadLines(g('diff', 'HEAD~1', 'HEAD'));
        assert.deepEqual(offline, gitChanged, `${testCase.name}: offline diff must match git diff changed lines`);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    }
  });

  it('CR-015: --score-min is validated as a finite integer in 0..10 before scoring or live runs', async () => {
    const runEval = await loadRunEval();
    const manifest = { version: 1, scenarios: [validScenario({ id: 'CR015-1' })] };
    for (const bad of [Number.NaN, -1, 11, 6.5, Number.POSITIVE_INFINITY]) {
      await assert.rejects(
        runEval({ cwd: ROOT, manifest, captures: { 'CR015-1': capture([finding()]) }, scoreMin: bad }),
        /--score-min|scoreMin/,
        `scoreMin ${bad} must be rejected`,
      );
      await assert.rejects(
        runEval({
          cwd: ROOT,
          manifest,
          captures: {},
          configurations: [{ engine: 'opencode-v2', model: 'm', scoreMin: bad }],
        }),
        /--score-min|scoreMin/,
        `per-configuration scoreMin ${bad} must be rejected`,
      );
    }
    for (const flag of ['--score-min=abc', '--score-min=-1', '--score-min=11', '--score-min=6.5']) {
      assert.throws(
        () =>
          execFileSync(
            'npx',
            ['--no-install', 'tsx', join(ROOT, 'src/eval/run-eval.ts'), '--output', SAMPLE_CAPTURE, flag],
            { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
          ),
        (error: any) => /--score-min/.test(String(error.stderr ?? '') + String(error.stdout ?? '')),
        `${flag} must fail fast naming --score-min`,
      );
    }
  });

  it('CR-016: capture keys include scoreMin, promptHash and policyHash', async () => {
    const { runEval, evalConfigurationCaptureKey } = await loadRunEvalModule();
    const base = { engine: 'opencode-v2', model: 'm', variant: '', reviewLevel: 'standard' };
    const key6 = evalConfigurationCaptureKey({ ...base, scoreMin: 6 }, 'CR016-1');
    const key9 = evalConfigurationCaptureKey({ ...base, scoreMin: 9 }, 'CR016-1');
    assert.notEqual(key6, key9, 'configs differing only by scoreMin must not share a capture key');
    assert.equal(
      evalConfigurationCaptureKey({ ...base }, 'CR016-1'),
      key6,
      'absent scoreMin under standard must resolve to the same key segment as explicit 6',
    );
    assert.notEqual(
      evalConfigurationCaptureKey({ ...base, scoreMin: 6, promptHash: 'aaa' }, 'CR016-1'),
      evalConfigurationCaptureKey({ ...base, scoreMin: 6, promptHash: 'bbb' }, 'CR016-1'),
      'configs differing only by promptHash must not share a capture key',
    );
    assert.notEqual(
      evalConfigurationCaptureKey({ ...base, scoreMin: 6, policyHash: 'aaa' }, 'CR016-1'),
      evalConfigurationCaptureKey({ ...base, scoreMin: 6, policyHash: 'bbb' }, 'CR016-1'),
      'configs differing only by policyHash must not share a capture key',
    );

    const manifest = { version: 1, scenarios: [validScenario({ id: 'CR016-1' })] };
    const cfg6 = { ...base, scoreMin: 6 };
    const cfg9 = { ...base, scoreMin: 9 };
    await assert.rejects(
      runEval({
        cwd: ROOT,
        manifest,
        captures: { [key6]: capture([finding()]) },
        configurations: [cfg6, cfg9],
      }),
      /refusing to reuse another configuration's captures/,
      'a capture shared across different scoreMin configurations must be refused',
    );

    const hit = { output: capture([finding()]), diffText: MULTI_LINE_DIFF };
    const report = await runEval({
      cwd: ROOT,
      manifest,
      captures: { [key6]: hit, [key9]: { output: capture([]), diffText: MULTI_LINE_DIFF } },
      configurations: [cfg9, cfg6],
    });
    assert.equal(report.configurations.length, 2);
    assert.deepEqual(
      report.configurations.map((c: any) => c.scoreMin),
      [6, 9],
      'configurations must order deterministically by scoreMin',
    );
    assert.ok(!('capturePromptHash' in report.configurations[0]), 'internal capture-key field must not leak into the report');
  });

  it('CR-017: malformed expectation lines and flags fail manifest validation before live runs', async () => {
    const { validateEvalManifest, runEval } = await loadRunEvalModule();
    const badExpectations: Array<{ name: string; expectation: any }> = [
      { name: 'line string', expectation: { file: 'config/settings.yaml', line: 'abc', lineTolerance: 0, mustNotPost: true } },
      { name: 'line negative', expectation: { file: 'src/app.ts', line: -5, lineTolerance: 0, mustPost: true } },
      { name: 'line zero', expectation: { file: 'src/app.ts', line: 0, lineTolerance: 0, mustPost: true } },
      { name: 'line fractional', expectation: { file: 'src/app.ts', line: 1.5, lineTolerance: 0, mustPost: true } },
      { name: 'lineNumber string', expectation: { file: 'src/app.ts', lineNumber: '3', lineTolerance: 0, mustPost: true } },
      { name: 'lineNumber negative', expectation: { file: 'src/app.ts', lineNumber: -1, lineTolerance: 0, mustPost: true } },
      { name: 'null expectation', expectation: null },
      { name: 'array expectation', expectation: [] },
      { name: 'string expectation', expectation: 'src/app.ts' },
      { name: 'mustPost string', expectation: { file: 'src/app.ts', line: 1, lineTolerance: 0, mustPost: 'yes' } },
      { name: 'mustNotPost number', expectation: { file: 'src/app.ts', line: 1, lineTolerance: 0, mustNotPost: 1 } },
    ];
    for (const testCase of badExpectations) {
      const scenarioClass = testCase.expectation && testCase.expectation.mustNotPost === true ? 'clean' : 'introduced-bug';
      assert.throws(
        () =>
          validateEvalManifest(
            {
              version: 1,
              scenarios: [
                validScenario({
                  id: 'CR017-1',
                  class: testCase.expectation?.file === 'config/settings.yaml' ? 'clean' : scenarioClass,
                  expectations: [testCase.expectation],
                }),
              ],
            } as any,
            'test',
          ),
        /Invalid eval manifest/,
        `${testCase.name} must be rejected with an Invalid eval manifest error`,
      );
    }

    let runnerCalls = 0;
    await assert.rejects(
      runEval({
        cwd: ROOT,
        live: true,
        manifest: {
          version: 1,
          scenarios: [
            validScenario({
              id: 'BADLINE',
              class: 'clean',
              expectations: [{ file: 'config/settings.yaml', line: 'abc', lineTolerance: 0, mustNotPost: true }],
            }),
          ],
        },
        reviewRunner: async () => {
          runnerCalls++;
          return { output: capture([]) };
        },
      }),
      /Invalid eval manifest/,
    );
    assert.equal(runnerCalls, 0, 'a malformed manifest must fail before any live agent run');

    const { scoreScenario } = await loadScoreModule();
    for (const badLine of ['abc', -5, 0, 1.5] as any[]) {
      const scored = scoreScenario(
        scenario({ expectations: [{ file: 'src/app.ts', line: badLine, lineTolerance: 10, mustPost: true }] }) as any,
        { output: capture([finding({ lineNumber: 1 })]), diffText: MULTI_LINE_DIFF, scoreMin: 6, safeOutputs: true },
      );
      assert.equal(scored.posted, 0, `direct scorer must never match invalid expectation line ${badLine}`);
      assert.equal(scored.missed, 1);
    }
  });

  it('CR-012..CR-017: docs/workflows.md documents the sanitized env, git isolation, capture key and score-min validation', () => {
    const workflows = readFileSync(join(ROOT, 'docs/workflows.md'), 'utf8');
    assert.ok(workflows.includes('GIT_*'), 'workflows.md must document GIT_* stripping');
    assert.ok(workflows.includes('evalConfigurationCaptureKey'), 'workflows.md must document the capture key');
    assert.ok(workflows.includes('--score-min'), 'workflows.md must document --score-min validation');
  });
});

describe('Regression: step-7 review round 4 (CR-018..CR-020)', () => {
  function withEnv(vars: Record<string, string>, fn: () => void | Promise<void>): Promise<void> {
    const saved = Object.entries(vars).map(([k]) => [k, process.env[k]] as const);
    for (const [k, v] of Object.entries(vars)) process.env[k] = v;
    const restore = () => {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    };
    try {
      const result = fn();
      if (result instanceof Promise) return result.finally(restore);
      restore();
      return Promise.resolve();
    } catch (error) {
      restore();
      throw error;
    }
  }

  function changedHeadLines(diff: string): number[] {
    const changed: number[] = [];
    let headLine = 0;
    for (const line of diff.split('\n')) {
      if (line.startsWith('@@')) {
        const match = /\+(\d+)/.exec(line);
        headLine = match ? Number(match[1]) - 1 : 0;
        continue;
      }
      if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ')) continue;
      if (line.startsWith('+')) changed.push(++headLine);
      else if (line.startsWith(' ')) headLine++;
    }
    return changed;
  }

  function gitChangedLines(base: string | null, head: string | null, filePath = 'f.ts'): number[] {
    const tempDir = mkdtempSync(join(tmpdir(), 'acr-eval-diff-'));
    try {
      const env = { ...process.env };
      for (const k of Object.keys(env)) if (k.startsWith('GIT_')) delete env[k];
      const g = (...args: string[]) => execFileSync('git', args, { cwd: tempDir, encoding: 'utf8', env });
      g('init', '-q', '-b', 'main');
      g('config', 'user.email', 'eval@example.invalid');
      g('config', 'user.name', 'Eval Runner');
      if (base !== null) writeFileSync(join(tempDir, filePath), base);
      g('add', '-A');
      g('commit', '-q', '--allow-empty', '-m', 'base');
      if (head === null) rmSync(join(tempDir, filePath), { force: true });
      else writeFileSync(join(tempDir, filePath), head);
      g('add', '-A');
      g('commit', '-q', '--allow-empty', '-m', 'head');
      return changedHeadLines(g('diff', 'HEAD~1', 'HEAD'));
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  function diffScenario(base: string | null, head: string | null): any {
    return {
      id: 'CR019-1',
      class: 'introduced-bug',
      stack: 'typescript',
      expectations: [],
      baseFiles: base === null ? [] : [{ path: 'f.ts', content: base }],
      headFiles: head === null ? [] : [{ path: 'f.ts', content: head }],
    };
  }

  it('CR-018: ADO/GitHub CI variables never reach the live child env', async () => {
    const mod = await loadRunEvalModule();
    const ciVars: Record<string, string> = {
      SYSTEM_PULLREQUEST_SOURCEBRANCH: 'refs/heads/other-branch',
      SYSTEM_PULLREQUEST_TARGETBRANCH: 'refs/heads/develop',
      SYSTEM_PULLREQUEST_PULLREQUESTID: '123',
      SYSTEM_PULLREQUEST_FUTURE_X: 'x',
      SYSTEM_COLLECTIONURI: 'https://example.visualstudio.com/',
      SYSTEM_TEAMPROJECT: 'Proj',
      SYSTEM_ACCESSTOKEN: 'ado-token',
      BUILD_REPOSITORY_NAME: 'repo',
      TF_BUILD: 'true',
      GITHUB_ACTIONS: 'true',
      GITHUB_REPOSITORY: 'owner/repo',
      GITHUB_REPOSITORY_OWNER: 'owner',
      GITHUB_REF: 'refs/pull/123/merge',
      GITHUB_SHA: 'abc123',
      GITHUB_HEAD_REF: 'other-branch',
      GITHUB_BASE_REF: 'develop',
      GITHUB_EVENT_PATH: '/tmp/event.json',
      GITHUB_STEP_SUMMARY: '/tmp/summary.md',
      GITHUB_FUTURE_X: 'x',
      GITHUB_TOKEN: 'gh-value',
      GH_TOKEN: 'gh-cli-value',
      CURSOR_API_KEY: 'cursor-value',
      OPENCODE_API_KEY: 'opencode-value',
      AGENTIC_CODE_REVIEWERS_AZURE_DEVOPS_PAT: 'pat-value',
      AGENTIC_CODE_REVIEWERS_GITHUB_TOKEN: 'prefixed-gh-value',
    };
    await withEnv(ciVars, async () => {
      const env = mod.sanitizedLiveEnv();
      for (const key of Object.keys(ciVars)) {
        if (['GITHUB_TOKEN', 'GH_TOKEN', 'CURSOR_API_KEY', 'OPENCODE_API_KEY'].includes(key)) continue;
        if (key.startsWith('AGENTIC_CODE_REVIEWERS_')) continue;
        assert.equal(env[key], undefined, `${key} must be stripped from the child env`);
      }
      assert.equal(env.GITHUB_TOKEN, 'gh-value', 'GITHUB_TOKEN credential must pass through');
      assert.equal(env.GH_TOKEN, 'gh-cli-value', 'GH_TOKEN credential must pass through');
      assert.equal(env.CURSOR_API_KEY, 'cursor-value');
      assert.equal(env.OPENCODE_API_KEY, 'opencode-value');
      assert.equal(env.AGENTIC_CODE_REVIEWERS_AZURE_DEVOPS_PAT, 'pat-value');
      assert.equal(env.AGENTIC_CODE_REVIEWERS_GITHUB_TOKEN, 'prefixed-gh-value');
      assert.ok(env.PATH, 'PATH must pass through');
    });

    const runEval = await loadRunEval();
    await withEnv(ciVars, async () => {
      let seenBranch = '';
      let seenArgv: string[] = [];
      await runEval({
        cwd: ROOT,
        live: true,
        manifest: { version: 1, scenarios: [validScenario({ id: 'CR018-1' })] },
        reviewRunner: async (context: any) => {
          seenArgv = context.argv;
          const env = { ...process.env };
          for (const k of Object.keys(env)) if (k.startsWith('GIT_')) delete env[k];
          seenBranch = execFileSync('git', ['branch', '--show-current'], { cwd: context.cwd, encoding: 'utf8', env }).trim();
          return { output: capture([]) };
        },
      });
      assert.equal(seenBranch, 'eval-head', 'live eval must materialize the eval-head branch despite host CI vars');
      assert.equal(seenArgv[seenArgv.indexOf('--target-branch') + 1], 'main', 'live argv must target main');
    });
  });

  it('CR-019: offline diff matches git beyond 2000 edits', async () => {
    const mod = await loadRunEvalModule();
    const bLines = Array.from({ length: 1200 }, (_, i) => `B${i}`);
    const cLines = Array.from({ length: 1200 }, (_, i) => `C${i}`);
    const base = `${[...bLines, ...cLines].join('\n')}\n`;
    const head = `${[...cLines, ...bLines].join('\n')}\n`;
    const offline = changedHeadLines(mod.buildScenarioDiffText(diffScenario(base, head)));
    assert.equal(offline.length, 1200, 'block swap must keep one half as context, not mark every line');
    assert.deepEqual(offline, gitChangedLines(base, head), 'offline changed lines must equal git diff changed lines');
  });

  it('CR-019: trailing-newline-only changes match git diff', async () => {
    const mod = await loadRunEvalModule();
    const cases: Array<{ name: string; base: string | null; head: string | null }> = [
      { name: 'newline added at EOF', base: 'a\nb', head: 'a\nb\n' },
      { name: 'newline removed at EOF', base: 'a\nb\n', head: 'a\nb' },
      { name: 'newline added to single line', base: 'x', head: 'x\n' },
      { name: 'both sides lack trailing newline, first line changes', base: 'a\nb', head: 'x\nb' },
      { name: 'trailing newline gained while appending', base: 'a\nb', head: 'a\nb\nc' },
      { name: 'added file without trailing newline', base: null, head: 'a\nb' },
      { name: 'deleted file without trailing newline', base: 'a\nb', head: null },
    ];
    for (const testCase of cases) {
      const offlineDiff = mod.buildScenarioDiffText(diffScenario(testCase.base, testCase.head));
      assert.deepEqual(
        changedHeadLines(offlineDiff),
        gitChangedLines(testCase.base, testCase.head),
        `${testCase.name}: offline changed lines must equal git diff changed lines`,
      );
    }
    const trailing = mod.buildScenarioDiffText(diffScenario('a\nb', 'a\nb\n'));
    assert.ok(trailing.includes('\\ No newline at end of file'), 'offline diff must mark the no-newline side like git');
  });

  it('CR-020: null/malformed scenario entries fail with Invalid eval manifest, not TypeError', async () => {
    const { validateEvalManifest, runEval, buildScenarioDiffText } = await loadRunEvalModule();
    for (const bad of [null, 42, 'scenario', []] as any[]) {
      assert.throws(
        () => validateEvalManifest({ version: 1, scenarios: [bad] } as any, 'probe'),
        /Invalid eval manifest at probe: scenario entry must be an object declaring id, class and stack/,
        `scenario entry ${JSON.stringify(bad)} must be rejected with an Invalid eval manifest error`,
      );
    }
    let runnerCalls = 0;
    await assert.rejects(
      runEval({
        cwd: ROOT,
        live: true,
        manifest: { version: 1, scenarios: [null] } as any,
        reviewRunner: async () => {
          runnerCalls++;
          return { output: capture([]) };
        },
      }),
      /Invalid eval manifest/,
    );
    assert.equal(runnerCalls, 0, 'a malformed scenario entry must fail before any live agent run');

    // Same-class sweep: file entries are normalized without dereferencing null.
    const diff = buildScenarioDiffText({
      ...diffScenario('', 'x\n'),
      baseFiles: [null],
      headFiles: [{ path: 'f.ts', content: 'x\n' }],
    } as any);
    assert.ok(diff.includes('+x'), 'null file entry must normalize to an empty path instead of throwing');
  });

  it('CR-018..CR-020: docs/workflows.md documents CI env stripping and diff parity details', () => {
    const workflows = readFileSync(join(ROOT, 'docs/workflows.md'), 'utf8');
    assert.ok(workflows.includes('SYSTEM_*'), 'workflows.md must document SYSTEM_* stripping');
    assert.ok(workflows.includes('GITHUB_*'), 'workflows.md must document GITHUB_* stripping');
    assert.ok(workflows.includes('No newline at end of file'), 'workflows.md must document trailing-newline parity');
  });
});
