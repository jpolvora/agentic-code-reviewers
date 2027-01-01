import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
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
      '',
      'host repository must remain clean after an interrupted live run',
    );
  });
});
