import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const REMOTE_WORKFLOW = readWorkflow('.github/workflows/review-remote.yml');
const RELEASE_WORKFLOW = readWorkflow('.github/workflows/release.yml');

const OPENCODE_V2_ENGINES = ['opencode-v2', 'opencode2', 'opencode-2'] as const;

const CONSUMER_INPUTS = [
  'variant', 'stack', 'custom_prompt', 'include_patterns', 'extra_exclude_patterns',
  'max_rounds', 'timeout_ms', 'parallel_chunks', 'verbose', 'runner_sha256',
  'verify_findings', 'review_policy_ref', 'review_level', 'max_minor',
  'max_tokens_per_run', 'report_path',
] as const;

const NON_EMPTY_GUARD = /(?:\b-n\s+"?\$|!=\s*''|!=\s*"")/;

function readWorkflow(relativePath: string): string {
  return fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
}

function lines(text: string): string[] {
  return text.split(/\r?\n/);
}

function stepBounds(workflow: string, stepName: RegExp): { start: number; end: number } | undefined {
  const all = lines(workflow);
  const starts: number[] = [];
  for (let i = 0; i < all.length; i += 1) {
    if (/^      - /.test(all[i])) starts.push(i);
  }
  for (let s = 0; s < starts.length; s += 1) {
    if (stepName.test(all[starts[s]])) {
      return { start: starts[s], end: starts[s + 1] ?? all.length };
    }
  }
  return undefined;
}

function declaredWorkflowCallInputs(workflow: string): string[] {
  const names: string[] = [];
  let inCall = false;
  let inInputs = false;
  for (const line of lines(workflow)) {
    if (/^  workflow_call:\s*$/.test(line)) {
      inCall = true;
      continue;
    }
    if (inCall && /^  [a-zA-Z_]+:\s*$/.test(line)) {
      inCall = false;
      inInputs = false;
    }
    if (inCall && /^    inputs:\s*$/.test(line)) {
      inInputs = true;
      continue;
    }
    if (inCall && inInputs && /^    [a-zA-Z_]+:\s*$/.test(line)) {
      inInputs = false;
      continue;
    }
    if (inCall && inInputs) {
      const match = line.match(/^      ([a-z_][a-z0-9_]*):\s*$/);
      if (match) names.push(match[1]);
    }
  }
  return names;
}

describe('consumer reusable workflow contract', () => {
  it('validates OPENCODE_API_KEY for opencode-v2 and its aliases before downloading run.sh (AC1)', () => {
    const all = lines(REMOTE_WORKFLOW);
    const runner = stepBounds(REMOTE_WORKFLOW, /name:\s*.*Run code reviewer/i);
    assert.ok(runner, 'expected a "Run code reviewer" step');

    const preRunner = all.slice(0, runner.start).join('\n');
    assert.ok(/::error::/.test(preRunner), 'missing required secret must emit an error');
    assert.ok(/OPENCODE_API_KEY/.test(preRunner), 'validation must check OPENCODE_API_KEY');
    for (const engine of OPENCODE_V2_ENGINES) {
      assert.ok(
        new RegExp(`\\b${engine}\\b`).test(preRunner),
        `secret validation must cover engine "${engine}"`,
      );
    }
  });

  it('passes OPENCODE_API_KEY to the runner for opencode-v2, opencode2 and opencode-2 (AC1)', () => {
    const runner = stepBounds(REMOTE_WORKFLOW, /name:\s*.*Run code reviewer/i);
    assert.ok(runner, 'expected a "Run code reviewer" step');
    const runnerStep = lines(REMOTE_WORKFLOW).slice(runner.start, runner.end).join('\n');

    const binding = lines(runnerStep).find((line) => /^\s+OPENCODE_API_KEY:/.test(line));
    assert.ok(binding, 'expected OPENCODE_API_KEY env binding in the runner step');
    assert.ok(/secrets\.OPENCODE_API_KEY/.test(binding), 'binding must source secrets.OPENCODE_API_KEY');
    assert.ok(
      !/inputs\.engine\s*==\s*['"]opencode['"]\s*&&/.test(binding),
      'OPENCODE_API_KEY must not be gated on engine == opencode alone',
    );
    for (const engine of OPENCODE_V2_ENGINES) {
      assert.ok(
        new RegExp(`\\b${engine}\\b`).test(REMOTE_WORKFLOW),
        `runner env or engine normalization must handle "${engine}"`,
      );
    }
  });

  it('release.yml verifies all three compiled engine entrypoints including opencode-v2 (AC2)', () => {
    for (const entrypoint of [
      'dist/engine/cursor-sdk/engine.js',
      'dist/engine/opencode/engine.js',
      'dist/engine/opencode-v2/engine.js',
    ]) {
      assert.ok(RELEASE_WORKFLOW.includes(entrypoint), `release.yml must verify ${entrypoint}`);
    }
  });

  it('release.yml packages review-remote.yml into the deployed artifact tree (AC2)', () => {
    const packagingLines = lines(RELEASE_WORKFLOW)
      .filter((line) => /review-remote\.yml/.test(line) && /\.release-tmp/.test(line));
    assert.ok(
      packagingLines.length > 0,
      'release.yml must copy .github/workflows/review-remote.yml into .release-tmp',
    );
  });

  it('declares every consumer configuration input in workflow_call (AC3)', () => {
    const declared = declaredWorkflowCallInputs(REMOTE_WORKFLOW);
    for (const name of CONSUMER_INPUTS) {
      assert.ok(declared.includes(name), `review-remote.yml must declare input "${name}"`);
    }
  });

  it('forwards every optional consumer input only under a non-empty guard (AC3)', () => {
    const jobsSection = REMOTE_WORKFLOW.slice(REMOTE_WORKFLOW.indexOf('jobs:'));
    const guardedLines = lines(jobsSection).filter((line) => NON_EMPTY_GUARD.test(line));
    for (const name of CONSUMER_INPUTS) {
      const upper = name.toUpperCase();
      const kebab = name.replace(/_/g, '-');
      const token = new RegExp(`(?:inputs\\.${name}|\\b${upper}\\b|${kebab})`, 'i');
      assert.ok(
        guardedLines.some((line) => token.test(line)),
        `optional input "${name}" must be forwarded only when non-empty`,
      );
    }
  });

  it('aligns with the named external consumer jpolvora/spec-driven-workflow (AC1, AC3)', () => {
    const declared = declaredWorkflowCallInputs(REMOTE_WORKFLOW);
    for (const name of ['engine', 'variant', 'custom_prompt', 'extra_exclude_patterns', 'runner_sha256']) {
      assert.ok(declared.includes(name), `named consumer requires input "${name}"`);
      assert.ok(REMOTE_WORKFLOW.includes(name), `named consumer requires token "${name}"`);
    }
    assert.ok(/\bopencode-v2\b/.test(REMOTE_WORKFLOW), 'named consumer uses engine opencode-v2');
  });

  it('does not mask runner execution failures behind continue-on-error (INV2)', () => {
    assert.ok(
      !/\bcontinue-on-error:\s*true\b/i.test(REMOTE_WORKFLOW),
      'review step must not hide runner crashes behind continue-on-error: true',
    );
  });
});
