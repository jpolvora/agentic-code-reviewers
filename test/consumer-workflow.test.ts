import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { parseEngineName } from '../src/engine/index.js';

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

function consumerExampleOptionA(): { raw: string; uncommented: string } {
  const example = readWorkflow('examples/consumer-github-workflow.yml');
  const end = example.indexOf('# File 1:');
  assert.ok(end > 0, 'example must keep the Option A block before File 1');
  const raw = example.slice(example.indexOf('# name: Agentic Code Review'), end);
  // Simulate the documented copy: strip exactly one leading "# " from each line.
  const uncommented = lines(raw).map((line) => line.replace(/^# ?/, '')).join('\n');
  return { raw, uncommented };
}

function withIsolatedEngineEnv(action: () => void): void {
  const keys = [
    'AGENTIC_CODE_REVIEWERS_MODEL', 'AGENTIC_CODE_REVIEWERS_ENGINE', 'AGENTIC_CODE_REVIEWERS_STACK',
    'AGENTIC_CODE_REVIEWERS_CUSTOM_PROMPT', 'CURSOR_API_KEY', 'OPENCODE_API_KEY',
    'GITHUB_ACTIONS', 'GITHUB_REF', 'GITHUB_REPOSITORY', 'GITHUB_TOKEN', 'GH_TOKEN',
  ];
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  process.env.OPENCODE_API_KEY = 'test-opencode-key';
  process.env.CURSOR_API_KEY = 'test-cursor-key';
  try {
    action();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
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

function declaredWorkflowCallOutputs(workflow: string): string[] {
  const names: string[] = [];
  let inCall = false;
  let inOutputs = false;
  for (const line of lines(workflow)) {
    if (/^  workflow_call:\s*$/.test(line)) {
      inCall = true;
      continue;
    }
    if (inCall && /^  [a-zA-Z_]+:\s*$/.test(line)) {
      inCall = false;
      inOutputs = false;
    }
    if (inCall && /^    outputs:\s*$/.test(line)) {
      inOutputs = true;
      continue;
    }
    if (inCall && inOutputs && /^    [a-zA-Z_]+:\s*$/.test(line)) {
      inOutputs = false;
      continue;
    }
    if (inCall && inOutputs) {
      const match = line.match(/^      ([a-z_][a-z0-9_]*):\s*$/);
      if (match) names.push(match[1]);
    }
  }
  return names;
}

function runScript(stepText: string): string {
  const all = lines(stepText);
  const idx = all.findIndex((line) => /^\s+run:\s*[|>]-?\s*$/.test(line));
  if (idx < 0) return '';
  const indent = (all[idx].match(/^(\s*)/) ?? ['', ''])[1].length;
  const body: string[] = [];
  for (const line of all.slice(idx + 1)) {
    if (line.trim() !== '' && (line.match(/^(\s*)/) ?? ['', ''])[1].length <= indent) break;
    body.push(line);
  }
  return body.join('\n');
}

function stepBlocks(workflow: string): Array<{ header: string; text: string; script: string }> {
  const all = lines(workflow);
  const starts: number[] = [];
  for (let i = 0; i < all.length; i += 1) {
    if (/^      - /.test(all[i])) starts.push(i);
  }
  return starts.map((start, index) => {
    const text = all.slice(start, starts[index + 1] ?? all.length).join('\n');
    return { header: all[start], text, script: runScript(text) };
  });
}

function runBashScript(
  script: string,
  env: Record<string, string>,
  cwd: string,
): { status: number | null; stdout: string; githubOutput: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acr-consumer-workflow-'));
  try {
    const outputFile = path.join(dir, 'github-output.txt');
    fs.writeFileSync(outputFile, '', 'utf8');
    const result = spawnSync('bash', ['-c', script], {
      cwd,
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        ...process.env,
        GITHUB_WORKSPACE: cwd,
        GITHUB_OUTPUT: outputFile,
        ...env,
      },
    });
    return {
      status: result.status,
      stdout: `${result.stdout ?? ''}${result.stderr ?? ''}`,
      githubOutput: fs.readFileSync(outputFile, 'utf8'),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function enclosingIfBlock(script: string, marker: string): string | undefined {
  const all = lines(script);
  const at = all.findIndex((line) => line.includes(marker));
  if (at < 0) return undefined;
  let start = at;
  while (start > 0 && !/\bif\b[^\n]*\bthen\s*$/.test(all[start - 1])) start -= 1;
  let end = at;
  while (end < all.length - 1 && !/^\s*fi\s*$/.test(all[end])) end += 1;
  return all.slice(start === 0 ? 0 : start - 1, end + 1).join('\n');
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

  it('downloads run.sh and verifies runner_sha256 before executing it (AC4)', () => {
    assert.ok(
      declaredWorkflowCallInputs(REMOTE_WORKFLOW).includes('runner_sha256'),
      'review-remote.yml must declare input "runner_sha256"',
    );
    const runner = stepBlocks(REMOTE_WORKFLOW).find((block) => /name:\s*.*Run code reviewer/i.test(block.header));
    assert.ok(runner, 'expected a "Run code reviewer" step');
    assert.ok(
      /^\s+RUNNER_SHA256:\s*\$\{\{\s*inputs\.runner_sha256\s*\}\}/m.test(runner.text),
      'runner step must bind RUNNER_SHA256 from inputs.runner_sha256',
    );

    const script = runner.script;
    const download = script.match(/curl\b[^\n]*-o\s+"?\$([A-Z0-9_]+)"?[^\n]*\$RUNNER_SCRIPT_URL/);
    assert.ok(download, 'runner step must download run.sh from RUNNER_SCRIPT_URL to a local file');
    const downloadedVar = download[1];

    const verify = script.match(/if\s+\[\s+"?\$RUNNER_SHA256"?\s*!=\s*''\s*\];\s*then([\s\S]*?)\bfi\b/);
    assert.ok(verify, 'SHA-256 verification must be guarded by a non-empty runner_sha256');
    assert.ok(
      verify[1].includes(`$${downloadedVar}`),
      'checksum verification must target the downloaded run.sh',
    );
    assert.ok(
      /printf[^\n]*\$RUNNER_SHA256[^\n]*\|[^\n]*sha256sum\s+-c\b/.test(verify[1]),
      'checksum verification must feed runner_sha256 into sha256sum -c',
    );
    assert.ok(!/\|\|\s*true\b/.test(verify[1]), 'a checksum mismatch must abort, not be ignored');

    const checksumIndex = script.indexOf('sha256sum -c');
    const execIndex = script.search(new RegExp(`bash\\s+"?\\$${downloadedVar}"?`));
    assert.ok(execIndex >= 0, 'runner step must execute the downloaded run.sh');
    assert.ok(checksumIndex >= 0 && checksumIndex < execIndex, 'sha256sum -c must verify run.sh before it executes');
  });

  it('declares skip_on_missing_secrets (default false) and a skipped workflow output (AC5)', () => {
    assert.ok(
      declaredWorkflowCallInputs(REMOTE_WORKFLOW).includes('skip_on_missing_secrets'),
      'review-remote.yml must declare input "skip_on_missing_secrets"',
    );
    const declaration = REMOTE_WORKFLOW.match(/^      skip_on_missing_secrets:\s*\n(?:^        .*\n)*/m);
    assert.ok(declaration, 'expected skip_on_missing_secrets input declaration');
    assert.ok(/^\s+type:\s*boolean\s*$/m.test(declaration[0]), 'skip_on_missing_secrets must be boolean');
    assert.ok(/^\s+default:\s*false\s*$/m.test(declaration[0]), 'skip_on_missing_secrets must default to false (fail fast)');
    assert.ok(
      declaredWorkflowCallOutputs(REMOTE_WORKFLOW).includes('skipped'),
      'review-remote.yml must declare a "skipped" workflow_call output',
    );
  });

  it('skips with a notice and skipped=true output when the engine secret is absent (AC5)', () => {
    const blocks = stepBlocks(REMOTE_WORKFLOW);
    const validation = blocks.find((block) => /name:\s*.*Validate engine secret/i.test(block.header));
    assert.ok(validation, 'expected a "Validate engine secret" step');
    assert.ok(
      /^\s+SKIP_ON_MISSING_SECRETS:\s*\$\{\{\s*inputs\.skip_on_missing_secrets\s*\}\}/m.test(validation.text),
      'validation step must bind SKIP_ON_MISSING_SECRETS via env',
    );

    const script = validation.script;
    const noticeBlock = enclosingIfBlock(script, '::notice::');
    assert.ok(noticeBlock, 'missing-secret skip must be conditional and emit a ::notice::');
    assert.ok(/SKIP_ON_MISSING_SECRETS/.test(script), 'skip notice must depend on skip_on_missing_secrets');
    assert.ok(
      /skipped=true[^\n]*GITHUB_OUTPUT|GITHUB_OUTPUT[^\n]*skipped=true/.test(noticeBlock),
      'skip path must publish skipped=true to $GITHUB_OUTPUT',
    );
    assert.ok(/\bexit\s+0\b/.test(noticeBlock) && !/\bexit\s+1\b/.test(noticeBlock), 'skip path must exit 0 cleanly');
    assert.ok(
      /::error::/.test(script) && /\bexit\s+1\b/.test(script),
      'missing secret must still fail when skip_on_missing_secrets is not true',
    );

    const runner = blocks.find((block) => /name:\s*.*Run code reviewer/i.test(block.header));
    assert.ok(runner, 'expected a "Run code reviewer" step');
    assert.ok(
      /^\s+if:\s*[^\n]*\bskipped\b[^\n]*!=\s*['"]?true/m.test(runner.text)
      || /^\s+if:\s*[^\n]*SKIP_ON_MISSING_SECRETS/m.test(runner.text),
      'runner step must be guarded so skipped runs never execute the reviewer',
    );
    assert.ok(
      /skipped:\s*\$\{\{\s*steps\./.test(REMOTE_WORKFLOW),
      'job outputs must expose the validation step skipped output',
    );
  });

  it('validates pr_number is numeric before resolving branches via gh pr view (AC6)', () => {
    const blocks = stepBlocks(REMOTE_WORKFLOW);
    const prBlock = blocks.find((block) => block.script.includes('gh pr view'));
    assert.ok(prBlock, 'workflow must resolve PR refs via "gh pr view"');
    assert.ok(
      /^\s+PR_NUMBER:\s*\$\{\{\s*inputs\.pr_number/m.test(prBlock.text),
      'PR_NUMBER must be bound via env',
    );

    const script = prBlock.script;
    const numericCheck = script.search(/\^\[0-9\]\+\$|\[!\s*0-9\]|\bcase\s+"?\$PR_NUMBER"?\s+in/);
    const ghIndex = script.indexOf('gh pr view');
    assert.ok(numericCheck >= 0, 'pr_number must be validated as numeric');
    assert.ok(numericCheck < ghIndex, 'numeric validation must precede gh pr view');
    assert.ok(/::error::/.test(script) && /\bexit\s+1\b/.test(script), 'non-numeric pr_number must fail cleanly');
  });

  it('resolves both source_branch and target_branch via gh pr view when pr_number lacks explicit refs (AC6)', () => {
    const blocks = stepBlocks(REMOTE_WORKFLOW);
    const prBlock = blocks.find((block) => block.script.includes('gh pr view'));
    assert.ok(prBlock, 'workflow must resolve PR refs via "gh pr view"');
    const script = prBlock.script;

    assert.ok(/gh\s+pr\s+view[^\n]*\$PR_NUMBER/.test(script), 'gh pr view must target $PR_NUMBER');
    assert.ok(
      /--json[^\n]*headRefName/.test(script) && /--json[^\n]*baseRefName/.test(script),
      'gh pr view must request headRefName and baseRefName',
    );
    assert.ok(/\$\(gh\s+pr\s+view/.test(script), 'gh pr view output must feed branch resolution');
    assert.ok(
      /(?:SOURCE_BRANCH|source_branch)\s*=/.test(script) && /(?:TARGET_BRANCH|target_branch)\s*=/.test(script),
      'both source and target branch refs must be assigned from gh pr view output',
    );
    assert.ok(
      /\[\[?\s*-n\s+"?\$PR_NUMBER"?\s*\]\]?|"\$PR_NUMBER"\s*!=\s*''/.test(script),
      'branch resolution must require pr_number',
    );
    assert.ok(
      /\[\[?\s*-z\s+"?\$(?:SOURCE_BRANCH|TARGET_BRANCH)"?\s*\]\]?|"\$(?:SOURCE_BRANCH|TARGET_BRANCH)"\s*=\s*''/.test(script),
      'branch resolution must only run when explicit branch refs are absent',
    );
    assert.ok(!/\$\{\{/.test(script), 'untrusted PR values must not be interpolated directly in run blocks');

    const upToPrBlock = blocks.slice(0, blocks.indexOf(prBlock) + 1).map((block) => block.script).join('\n');
    const execIndex = upToPrBlock.indexOf('bash "$RUNNER_SCRIPT"');
    assert.ok(
      upToPrBlock.indexOf('gh pr view') < execIndex,
      'branch resolution must run before invoking run.sh',
    );
  });

  it('publishes verdict, open_bot_threads, open_introduced_important and report_path from the report file (AC7)', () => {
    const outputNames = ['verdict', 'open_bot_threads', 'open_introduced_important', 'report_path'];
    const declared = declaredWorkflowCallOutputs(REMOTE_WORKFLOW);
    for (const name of outputNames) {
      assert.ok(declared.includes(name), `review-remote.yml must declare workflow_call output "${name}"`);
      assert.ok(
        new RegExp(`^\\s+${name}:\\s*\\$\\{\\{\\s*steps\\.[\\w-]+\\.outputs\\.`, 'm').test(REMOTE_WORKFLOW),
        `review job must map output "${name}" from a step output`,
      );
    }
    assert.ok(
      /^\s+REPORT_PATH:\s*\$\{\{\s*inputs\.report_path\s*\}\}/m.test(REMOTE_WORKFLOW),
      'report path must be bound from inputs.report_path via env',
    );

    const blocks = stepBlocks(REMOTE_WORKFLOW);
    const reportStep = blocks.find((block) => /\.counts\.openBotTotal\b|\.openBotTotal\b/.test(block.script)
      || /\.counts\.openIntroducedImportant\b/.test(block.script));
    assert.ok(reportStep, 'a step must parse the review report JSON into outputs');
    const script = reportStep.script;
    assert.ok(/\bjq\b/.test(script), 'report fields must be parsed with jq');
    for (const selector of [/\.verdict\b/, /\.openBotTotal\b/, /\.openIntroducedImportant\b/]) {
      assert.ok(selector.test(script), `report parser must read ${selector}`);
    }
    for (const name of outputNames) {
      assert.ok(
        new RegExp(`\\b${name}=`).test(script),
        `report step must emit output "${name}"`,
      );
    }
    assert.ok(/\$GITHUB_OUTPUT/.test(script), 'report step must write to $GITHUB_OUTPUT');
    assert.ok(
      /(?:-[fes]\s+"?\$|if:\s*[^\n]*(?:hashFiles|REPORT_PATH))/.test(reportStep.text),
      'report output publishing must be guarded by report file existence',
    );
  });

  it('uploads the report artifact only when upload_report_artifact is true (AC7)', () => {
    assert.ok(
      declaredWorkflowCallInputs(REMOTE_WORKFLOW).includes('upload_report_artifact'),
      'review-remote.yml must declare input "upload_report_artifact"',
    );
    const blocks = stepBlocks(REMOTE_WORKFLOW);
    const upload = blocks.find((block) => /uses:\s*actions\/upload-artifact@/.test(block.text));
    assert.ok(upload, 'workflow must include an actions/upload-artifact step for the report');
    assert.ok(
      /if:\s*[^\n]*(?:inputs\.upload_report_artifact|\bUPLOAD_REPORT_ARTIFACT\b)[^\n]*==\s*['"]?true/.test(upload.text),
      'artifact upload must be gated on upload_report_artifact == true',
    );
    assert.ok(
      /path:\s*[^\n]*(?:REPORT_PATH|report_path|report\.json)/.test(upload.text),
      'artifact upload path must point to the review report file',
    );
    assert.ok(
      /name:\s*[^\n]*(?:report_artifact_name|REPORT_ARTIFACT_NAME|review-report)/.test(upload.text),
      'artifact upload must assign a review report artifact name',
    );
  });

  it('uses English for all comments, input descriptions and error/notice messages (AC8)', () => {
    const all = lines(REMOTE_WORKFLOW);
    const comments = all.filter((line) => /^\s*#/.test(line)).map((line) => line.replace(/^\s*#\s?/, ''));
    const descriptions = all
      .filter((line) => /^\s+description:/.test(line))
      .map((line) => line.replace(/^\s+description:\s*/, ''));
    const messages = all.filter((line) => /::(?:error|notice|warning)::/.test(line));
    const texts = [...comments, ...descriptions, ...messages];
    assert.ok(texts.length > 0, 'expected comments, descriptions and diagnostic messages to inspect');
    const nonEnglish = /[À-ÿ]|\b(?:reutilizavel|repositorios|consumidores|origem|destino|minimo|maximo|embutido|padrao|limite|verificacao|execucao|revisao|falha|erro|baixa|clona|apenas|quando|sem|com|para|nao)\b/i;
    for (const text of texts) {
      assert.ok(!nonEnglish.test(text), `review-remote.yml must use English only: "${text}"`);
    }
  });

  it('passes untrusted inputs exclusively via env bindings, never ${{ }} in run blocks (AC9, INV1)', () => {
    const blocks = stepBlocks(REMOTE_WORKFLOW);
    assert.ok(blocks.length > 0, 'expected workflow steps');
    for (const block of blocks) {
      if (!block.script) continue;
      assert.ok(
        !/\$\{\{/.test(block.script),
        `run block must not interpolate expressions directly: ${block.header}`,
      );
    }
    const runner = blocks.find((block) => /name:\s*.*Run code reviewer/i.test(block.header));
    assert.ok(runner, 'expected a "Run code reviewer" step');
    for (const variable of ['PR_NUMBER', 'SOURCE_BRANCH', 'TARGET_BRANCH', 'REPORT_PATH']) {
      assert.ok(
        new RegExp(`^\\s+${variable}:\\s*\\$\\{\\{`, 'm').test(runner.text),
        `${variable} must be passed through an env binding in the runner step`,
      );
    }
    const scripts = blocks.map((block) => block.script).join('\n');
    assert.ok(
      !/\$\{\{\s*(?:inputs\.|github\.(?:head_ref|event\.pull_request))/.test(scripts),
      'untrusted inputs and PR refs must never appear inside run blocks',
    );
  });

  it('CR-003 regression: validates engine secrets case-insensitively, matching run.sh and parseEngineName', () => {
    const validation = stepBlocks(REMOTE_WORKFLOW)
      .find((block) => /name:\s*.*Validate engine secret/i.test(block.header));
    assert.ok(validation, 'expected a "Validate engine secret" step');
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'acr-consumer-workflow-cwd-'));
    try {
      const base = { CURSOR_API_KEY: '', OPENCODE_API_KEY: '' };

      // Mixed-case engine + missing secret + skip=false must fail, not fall through.
      const failRun = runBashScript(validation.script, {
        ...base, ENGINE_INPUT: 'OpenCode-V2', SKIP_ON_MISSING_SECRETS: 'false',
      }, cwd);
      assert.equal(failRun.status, 1, `mixed-case engine missing secret must fail: ${failRun.stdout}`);
      assert.match(failRun.stdout, /::error::/);

      // Mixed-case engine + missing secret + skip=true must skip cleanly.
      const skipRun = runBashScript(validation.script, {
        ...base, ENGINE_INPUT: 'OpenCode-V2', SKIP_ON_MISSING_SECRETS: 'true',
      }, cwd);
      assert.equal(skipRun.status, 0, `mixed-case engine with skip=true must exit 0: ${skipRun.stdout}`);
      assert.match(skipRun.stdout, /::notice::/);
      assert.match(skipRun.githubOutput, /^skipped=true$/m);

      // Whitespace-padded mixed-case engine follows the same path (parseEngineName trims).
      const paddedRun = runBashScript(validation.script, {
        ...base, ENGINE_INPUT: '  OpenCode-V2  ', SKIP_ON_MISSING_SECRETS: 'true',
      }, cwd);
      assert.equal(paddedRun.status, 0, `padded mixed-case engine must skip cleanly: ${paddedRun.stdout}`);
      assert.match(paddedRun.githubOutput, /^skipped=true$/m);

      // Cursor branch is case-insensitive too.
      const cursorRun = runBashScript(validation.script, {
        CURSOR_API_KEY: '', OPENCODE_API_KEY: 'present',
        ENGINE_INPUT: 'Cursor-SDK', SKIP_ON_MISSING_SECRETS: 'true',
      }, cwd);
      assert.equal(cursorRun.status, 0, `mixed-case cursor engine must skip cleanly: ${cursorRun.stdout}`);
      assert.match(cursorRun.githubOutput, /^skipped=true$/m);

      // Present secret still publishes skipped=false for a lowercase engine.
      const okRun = runBashScript(validation.script, {
        CURSOR_API_KEY: '', OPENCODE_API_KEY: 'present',
        ENGINE_INPUT: 'opencode-v2', SKIP_ON_MISSING_SECRETS: 'false',
      }, cwd);
      assert.equal(okRun.status, 0, `present secret must pass validation: ${okRun.stdout}`);
      assert.match(okRun.githubOutput, /^skipped=false$/m);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('CR-001 regression: absolutizes a relative report_path against the consumer workspace end to end', () => {
    const blocks = stepBlocks(REMOTE_WORKFLOW);
    const runner = blocks.find((block) => /name:\s*.*Run code reviewer/i.test(block.header));
    assert.ok(runner, 'expected a "Run code reviewer" step');
    const absolutize = runner.script.indexOf('REPORT_PATH="$GITHUB_WORKSPACE/$REPORT_PATH"');
    assert.ok(absolutize >= 0, 'runner step must absolutize a relative REPORT_PATH against $GITHUB_WORKSPACE');
    assert.ok(
      absolutize < runner.script.indexOf('--report-path'),
      'absolutization must happen before --report-path is forwarded to run.sh',
    );

    const publish = blocks.find((block) => /name:\s*.*Publish review report outputs/i.test(block.header));
    assert.ok(publish, 'expected a "Publish review report outputs" step');
    assert.match(publish.text, /WORKSPACE:\s*\$\{\{\s*github\.workspace\s*\}\}/);

    const upload = blocks.find((block) => /uses:\s*actions\/upload-artifact@/.test(block.text));
    assert.ok(upload, 'expected an actions/upload-artifact step');
    assert.ok(
      /path:\s*\$\{\{\s*steps\.publish-report\.outputs\.report_path\s*\}\}/.test(upload.text),
      'artifact upload path must come from the publish step output, not the raw input',
    );

    // Executed publish script: a workspace-relative report resolves even when
    // the step cwd is somewhere else (the run.sh temp-clone failure shape).
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'acr-consumer-workflow-ws-'));
    const otherCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'acr-consumer-workflow-other-'));
    try {
      const reportFile = path.join(workspace, 'reports/review-report.json');
      fs.mkdirSync(path.dirname(reportFile), { recursive: true });
      fs.writeFileSync(reportFile, JSON.stringify({
        verdict: 'issues',
        counts: { openBotTotal: 2, openIntroducedImportant: 1 },
      }), 'utf8');
      const run = runBashScript(publish.script, {
        REPORT_PATH: 'reports/review-report.json',
        WORKSPACE: workspace,
      }, otherCwd);
      assert.equal(run.status, 0, `publish script must succeed: ${run.stdout}`);
      assert.match(run.githubOutput, /^verdict=issues$/m);
      assert.match(run.githubOutput, /^open_bot_threads=2$/m);
      assert.match(run.githubOutput, /^open_introduced_important=1$/m);
      assert.ok(
        run.githubOutput.includes(`report_path=${reportFile}`),
        `publish output must carry the absolutized report path: ${run.githubOutput}`,
      );
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
      fs.rmSync(otherCwd, { recursive: true, force: true });
    }
  });

  it('CR-002 regression: documents every reusable-workflow input and output in all consumer surfaces', () => {
    const allInputs = [
      ...CONSUMER_INPUTS, 'upload_report_artifact', 'report_artifact_name', 'skip_on_missing_secrets',
    ];
    const allOutputs = ['skipped', 'verdict', 'open_bot_threads', 'open_introduced_important', 'report_path'];

    const workflowsDoc = readWorkflow('docs/workflows.md');
    const optionAStart = workflowsDoc.indexOf('Option A');
    const optionBStart = workflowsDoc.indexOf('Option B', optionAStart);
    assert.ok(optionAStart >= 0 && optionBStart > optionAStart, 'docs/workflows.md must keep an Option A section');
    const optionA = workflowsDoc.slice(optionAStart, optionBStart);
    assert.ok(optionA.includes('opencode-v2'), 'docs Option A must show engine opencode-v2');
    for (const alias of ['cursor', 'opencode2', 'opencode-2']) {
      assert.ok(optionA.includes(alias), `docs Option A must mention engine alias "${alias}"`);
    }
    for (const name of allInputs) {
      assert.ok(optionA.includes(name), `docs Option A must document input "${name}"`);
    }
    for (const name of allOutputs) {
      assert.ok(optionA.includes(name), `docs Option A must document output "${name}"`);
    }

    const example = readWorkflow('examples/consumer-github-workflow.yml');
    assert.ok(
      example.includes('jpolvora/agentic-code-reviewers/.github/workflows/review-remote.yml@release'),
      'example must contain the reusable-workflow consumer template',
    );
    for (const token of [
      'engine: opencode-v2', 'workflow_dispatch', 'custom_prompt',
      'extra_exclude_patterns', 'skip_on_missing_secrets',
      'needs.review.outputs.open_introduced_important',
    ]) {
      assert.ok(example.includes(token), `example reusable template must include "${token}"`);
    }

    const readme = readWorkflow('README.md');
    const readmeStart = readme.indexOf('examples/consumer-github-workflow.yml');
    const readmeEnd = readme.indexOf('Opção B', readmeStart);
    assert.ok(readmeStart >= 0 && readmeEnd > readmeStart, 'README Option A section must exist');
    const readmeOptionA = readme.slice(readmeStart, readmeEnd);
    assert.ok(readmeOptionA.includes('opencode-v2'), 'README Option A must mention engine opencode-v2');
    for (const name of [...allOutputs, 'skip_on_missing_secrets']) {
      assert.ok(readmeOptionA.includes(name), `README Option A must document "${name}"`);
    }

    const header = REMOTE_WORKFLOW.slice(0, REMOTE_WORKFLOW.indexOf('\nname: Review'));
    assert.ok(header.includes('opencode-v2'), 'review-remote.yml header must show the opencode-v2 example');
    assert.ok(
      header.includes('open_introduced_important'),
      'review-remote.yml header must document the report outputs',
    );
  });

  it('CR-004 regression: release.yml uses English for its comments and log messages', () => {
    assert.ok(
      RELEASE_WORKFLOW.includes('Compiled engines: cursor-sdk, opencode, opencode-v2'),
      'release.yml must announce compiled engines in English',
    );
    for (const portuguese of ['Engines compiladas', 'Publicando artefatos', 'Merge em main']) {
      assert.ok(
        !RELEASE_WORKFLOW.includes(portuguese),
        `release.yml must not contain Portuguese text: "${portuguese}"`,
      );
    }
  });

  it('R2-CR-001 regression: empty workflow model default resolves a valid model per engine via loadConfig', () => {
    const declaration = REMOTE_WORKFLOW.match(/^      model:\s*\n(?:^        .*\n)*/m);
    assert.ok(declaration, 'expected the model input declaration');
    assert.match(
      declaration[0],
      /^\s+default:\s*''\s*$/m,
      'model input must default to empty so the runner omits --model and each engine resolves its own default',
    );

    const header = REMOTE_WORKFLOW.slice(0, REMOTE_WORKFLOW.indexOf('\nname: Review'));
    assert.ok(header.includes("model: ''"), 'review-remote.yml OpenCode v2 header example must pass an empty model');
    const { uncommented } = consumerExampleOptionA();
    assert.match(uncommented, /^\s+model:\s*''\s+# empty = engine default/m, 'example Option A must pass an empty model for opencode-v2');
    assert.match(uncommented, /^\s+engine:\s*opencode-v2(?:\s+#.*)?$/m, 'example Option A must select opencode-v2');

    withIsolatedEngineEnv(() => {
      // The documented opencode-v2 caller config (no --model, as the workflow forwards an empty default).
      const v2 = loadConfig(['--dry-run', '--source-branch', 'refs/heads/feature', '--engine', 'opencode-v2']);
      assert.equal(v2.engine, 'opencode-v2');
      assert.match(v2.model, /^\S+\/\S+$/, 'opencode-v2 must resolve its provider/model default, not the Cursor model');
      assert.notEqual(v2.model, 'composer-2.5');

      const v1 = loadConfig(['--dry-run', '--source-branch', 'refs/heads/feature', '--engine', 'opencode']);
      assert.match(v1.model, /^\S+\/\S+$/, 'opencode v1 must resolve its provider/model default');

      // Cursor parity: the empty workflow default still resolves the Cursor default in the runner.
      const cursor = loadConfig(['--dry-run', '--source-branch', 'refs/heads/feature', '--engine', 'cursor-sdk']);
      assert.equal(cursor.model, 'composer-2.5');

      // The guard that made the old default fatal stays intact for an explicit invalid value.
      assert.throws(
        () => loadConfig(['--dry-run', '--source-branch', 'refs/heads/feature', '--engine', 'opencode-v2', '--model', 'composer-2.5']),
        /inválido/i,
      );
    });
  });

  it('R2-CR-002 regression: Option A dispatch example supplies pr_number and docs say to copy only that block', () => {
    const { uncommented } = consumerExampleOptionA();
    assert.match(
      uncommented,
      /workflow_dispatch:\s*\n\s+inputs:\s*\n\s+pr_number:/,
      'Option A workflow_dispatch must declare a pr_number input',
    );
    assert.match(uncommented, /pr_number:\s*\n\s+description:\s*PR number/);
    assert.match(uncommented, /pr_number:\s*\n(?:\s+[^\n]*\n)*?\s+required:\s*true/);
    assert.match(
      uncommented,
      /^\s+pr_number:\s*\$\{\{\s*github\.event\.inputs\.pr_number\s*\|\|\s*''\s*\}\}/m,
      'Option A must forward the dispatch pr_number to the reusable workflow (empty on pull_request events)',
    );

    const workflowsDoc = readWorkflow('docs/workflows.md');
    assert.ok(
      workflowsDoc.includes('Copy only the Option A block'),
      'docs/workflows.md must tell consumers to copy only the Option A block, not the whole example file',
    );
    const readme = readWorkflow('README.md');
    assert.ok(
      readme.includes('Copie apenas o bloco Option A'),
      'README must tell consumers to copy only the Option A block, not the whole example file',
    );
  });

  it('R2-CR-002 regression: runner script resolves a dispatch-supplied pr_number via gh and omits an empty model', () => {
    const runner = stepBlocks(REMOTE_WORKFLOW).find((block) => /name:\s*.*Run code reviewer/i.test(block.header));
    assert.ok(runner, 'expected a "Run code reviewer" step');

    const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acr-consumer-workflow-stubs-'));
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'acr-consumer-workflow-cwd-'));
    try {
      fs.writeFileSync(
        path.join(stubDir, 'gh'),
        "#!/bin/sh\nprintf '%s\\n' '{\"headRefName\":\"feat/x\",\"baseRefName\":\"main\"}'\n",
        { mode: 0o755 },
      );
      fs.writeFileSync(
        path.join(stubDir, 'curl'),
        [
          '#!/bin/sh',
          'out=""',
          'prev=""',
          'for a in "$@"; do',
          '  if [ "$prev" = "-o" ]; then out="$a"; fi',
          '  prev="$a"',
          'done',
          "printf '%s\\n' '#!/bin/sh' 'echo \"RUNNER:$@\"' > \"$out\"",
          '',
        ].join('\n'),
        { mode: 0o755 },
      );

      const run = runBashScript(runner.script, {
        PATH: `${stubDir}:${process.env.PATH ?? ''}`,
        REPOSITORY: 'owner/repo',
        AGENTIC_CODE_REVIEWERS_ENGINE: 'opencode-v2',
        RUNNER_MODEL: '',
        PR_NUMBER: '42',
        INPUT_PR_NUMBER: '42',
        SOURCE_BRANCH: '',
        INPUT_SOURCE_BRANCH: '',
        TARGET_BRANCH: '',
        INPUT_TARGET_BRANCH: '',
        RUNNER_SCRIPT_URL: 'https://example.invalid/run.sh',
        VARIANT: '',
        STACK: '',
        CUSTOM_PROMPT: '',
        INCLUDE_PATTERNS: '',
        EXTRA_EXCLUDE_PATTERNS: '',
        MAX_ROUNDS: '',
        TIMEOUT_MS: '',
        PARALLEL_CHUNKS: '',
        VERBOSE: '',
        RUNNER_SHA256: '',
        VERIFY_FINDINGS: '',
        REVIEW_POLICY_REF: '',
        REVIEW_LEVEL: '',
        MAX_MINOR: '',
        MAX_TOKENS_PER_RUN: '',
        REPORT_PATH: '',
      }, workspace);

      assert.equal(run.status, 0, `runner script must succeed for a dispatch pr_number: ${run.stdout}`);
      assert.match(run.stdout, /--pr-id 42\b/, 'runner must receive the dispatch pr_number');
      assert.match(run.stdout, /--source-branch feat\/x\b/, 'source branch must resolve via gh pr view');
      assert.match(run.stdout, /--target-branch main\b/, 'target branch must resolve via gh pr view');
      assert.doesNotMatch(run.stdout, /--model\b/, 'an empty model input must not forward --model to the runner');
    } finally {
      fs.rmSync(stubDir, { recursive: true, force: true });
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('R2-CR-003 regression: Option A custom_prompt example is paired with stack Custom or stays commented for auto-loaded REVIEW.md', () => {
    const { raw, uncommented } = consumerExampleOptionA();
    const activeLines = lines(uncommented).filter((line) => line.trim() !== '' && !/^\s*#/.test(line));
    const customIndex = activeLines.findIndex((line) => /^\s*custom_prompt:/.test(line));
    if (customIndex >= 0) {
      assert.ok(
        activeLines.slice(0, customIndex).some((line) => /^\s*stack:\s*Custom\s*$/.test(line)),
        'an active custom_prompt line must be preceded by an active stack: Custom line',
      );
    }
    assert.match(
      raw,
      /Root REVIEW\.md is loaded from the base ref automatically; omit custom_prompt for it\./,
      'example must explain that root REVIEW.md needs no custom_prompt',
    );
    assert.match(raw, /#\s*stack:\s*Custom/, 'example must show the paired stack: Custom line');
    assert.match(raw, /#\s*custom_prompt:\s*REVIEW\.md/, 'example must show the paired custom_prompt line');

    assert.ok(
      REMOTE_WORKFLOW.includes('Custom prompt file or inline string (requires stack Custom)'),
      'review-remote.yml must state that custom_prompt requires stack: Custom',
    );
    assert.ok(
      readWorkflow('docs/workflows.md').includes('`custom_prompt` requires `stack: Custom`'),
      'docs/workflows.md must state that custom_prompt requires stack: Custom',
    );
    assert.ok(
      readWorkflow('README.md').includes('`custom_prompt` exige `stack: Custom`'),
      'README must state that custom_prompt requires stack: Custom',
    );
  });

  it('R2-CR-004 regression: README alias list matches the engine registry (opencode selects v1, not v2)', () => {
    assert.equal(parseEngineName('opencode'), 'opencode');
    assert.equal(parseEngineName('opencode2'), 'opencode-v2');
    assert.equal(parseEngineName('opencode-2'), 'opencode-v2');

    const readme = readWorkflow('README.md');
    const readmeStart = readme.indexOf('examples/consumer-github-workflow.yml');
    const readmeEnd = readme.indexOf('Opção B', readmeStart);
    assert.ok(readmeStart >= 0 && readmeEnd > readmeStart, 'README Option A section must exist');
    const readmeOptionA = readme.slice(readmeStart, readmeEnd);
    assert.doesNotMatch(readmeOptionA, /aliases aceitos:\s*`opencode`,/, 'README must not list opencode as an opencode-v2 alias');
    assert.match(readmeOptionA, /aliases de `opencode-v2`: `opencode2`, `opencode-2`/, 'README must list only the v2 aliases for opencode-v2');
    assert.match(
      readmeOptionA,
      /`engine: opencode` seleciona o adaptador OpenCode v1/,
      'README must state that engine: opencode selects the v1 adapter',
    );

    // Sibling surfaces reviewed for the same mislabel shape.
    assert.match(
      readWorkflow('docs/workflows.md'),
      /opencode2\/opencode-2=opencode-v2; opencode=v1/,
      'docs/workflows.md must keep opencode on the v1 side of the alias list',
    );
    const { uncommented } = consumerExampleOptionA();
    assert.match(uncommented, /opencode2\/opencode-2=opencode-v2; opencode=v1/, 'example must keep opencode on the v1 side');
    const header = REMOTE_WORKFLOW.slice(0, REMOTE_WORKFLOW.indexOf('\nname: Review'));
    assert.ok(header.includes('(aliases: opencode2, opencode-2;'), 'workflow header must list only the v2 aliases');
  });

  it('R3-CR-001 regression: run.sh normalize_engine trims and defaults empty like parseEngineName and secret validation', () => {
    const runShText = readWorkflow('run.sh');
    // Every engine source (env default, --engine, --engine=, -e) funnels through ENGINE_RAW.
    assert.ok(
      runShText.includes('ENGINE_RAW="${AGENTIC_CODE_REVIEWERS_ENGINE:-cursor-sdk}"'),
      'run.sh must seed ENGINE_RAW from the engine env with the cursor-sdk default',
    );
    assert.ok(
      runShText.includes('AGENTIC_CODE_REVIEWERS_ENGINE="$(normalize_engine "$ENGINE_RAW")"'),
      'run.sh must export the normalized ENGINE_RAW as the engine env',
    );

    const runShLines = lines(runShText);
    const fnStart = runShLines.findIndex((line) => /^normalize_engine\(\)/.test(line));
    assert.ok(fnStart >= 0, 'run.sh must define normalize_engine');
    const fnEnd = runShLines.findIndex((line, index) => index > fnStart && /^}/.test(line));
    assert.ok(fnEnd > fnStart, 'normalize_engine body must be extractable');
    const fnText = runShLines.slice(fnStart, fnEnd + 1).join('\n');
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'acr-consumer-workflow-cwd-'));
    try {
      const cases: Array<{ input: string; expected: string }> = [
        { input: '  OpenCode-V2  ', expected: 'opencode-v2' },
        { input: '\tCursor\n', expected: 'cursor-sdk' },
        { input: '  OPENCODE2  ', expected: 'opencode-v2' },
        { input: '', expected: 'cursor-sdk' },
        { input: '   ', expected: 'cursor-sdk' },
      ];
      for (const { input, expected } of cases) {
        const run = runBashScript(`${fnText}\nnormalize_engine "$ENGINE_CASE"\n`, { ENGINE_CASE: input }, cwd);
        assert.equal(run.status, 0, `normalize_engine(${JSON.stringify(input)}) must succeed: ${run.stdout}`);
        assert.equal(run.stdout.trim(), expected, `normalize_engine(${JSON.stringify(input)})`);
        assert.equal(parseEngineName(input), expected, `parseEngineName(${JSON.stringify(input)}) must agree`);
      }
      // Trimming is outer-only: unknown and internally-space-separated values still fail.
      for (const input of ['  bogus  ', 'open code-v2']) {
        const run = runBashScript(`${fnText}\nnormalize_engine "$ENGINE_CASE"\n`, { ENGINE_CASE: input }, cwd);
        assert.equal(run.status, 1, `normalize_engine(${JSON.stringify(input)}) must fail`);
        assert.match(run.stdout, /Engine inválida/);
      }
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }

    // Empty/whitespace-only engine defaults to cursor-sdk everywhere, so secret
    // validation must check CURSOR_API_KEY for it (not fall through to skipped=false).
    const validation = stepBlocks(REMOTE_WORKFLOW)
      .find((block) => /name:\s*.*Validate engine secret/i.test(block.header));
    assert.ok(validation, 'expected a "Validate engine secret" step');
    const cwd2 = fs.mkdtempSync(path.join(os.tmpdir(), 'acr-consumer-workflow-cwd-'));
    try {
      for (const engineInput of ['', '   ']) {
        const skipRun = runBashScript(validation.script, {
          CURSOR_API_KEY: '', OPENCODE_API_KEY: 'present',
          ENGINE_INPUT: engineInput, SKIP_ON_MISSING_SECRETS: 'true',
        }, cwd2);
        assert.equal(skipRun.status, 0, `empty engine ${JSON.stringify(engineInput)} with skip=true must exit 0: ${skipRun.stdout}`);
        assert.match(skipRun.githubOutput, /^skipped=true$/m);
        const failRun = runBashScript(validation.script, {
          CURSOR_API_KEY: '', OPENCODE_API_KEY: 'present',
          ENGINE_INPUT: engineInput, SKIP_ON_MISSING_SECRETS: 'false',
        }, cwd2);
        assert.equal(failRun.status, 1, `empty engine ${JSON.stringify(engineInput)} with skip=false must fail`);
        assert.match(failRun.stdout, /::error::/);
        const okRun = runBashScript(validation.script, {
          CURSOR_API_KEY: 'present', OPENCODE_API_KEY: '',
          ENGINE_INPUT: engineInput, SKIP_ON_MISSING_SECRETS: 'false',
        }, cwd2);
        assert.equal(okRun.status, 0, `empty engine ${JSON.stringify(engineInput)} with cursor secret must pass`);
        assert.match(okRun.githubOutput, /^skipped=false$/m);
      }
    } finally {
      fs.rmSync(cwd2, { recursive: true, force: true });
    }
  });

  it('R3-CR-002 regression: workflow trims report_path before absolutizing in both Run and Publish steps', () => {
    const blocks = stepBlocks(REMOTE_WORKFLOW);
    const runner = blocks.find((block) => /name:\s*.*Run code reviewer/i.test(block.header));
    assert.ok(runner, 'expected a "Run code reviewer" step');
    const publish = blocks.find((block) => /name:\s*.*Publish review report outputs/i.test(block.header));
    assert.ok(publish, 'expected a "Publish review report outputs" step');

    // Trim must precede the non-empty guard/absolutization so a whitespace-only
    // value forwards nothing (matching config.ts trimming it to '' = disabled).
    const trimAt = runner.script.indexOf('REPORT_PATH="${REPORT_PATH#"${REPORT_PATH%%[![:space:]]*}"}"');
    assert.ok(trimAt >= 0, 'runner step must trim REPORT_PATH');
    assert.ok(
      trimAt < runner.script.indexOf('REPORT_PATH="$GITHUB_WORKSPACE/$REPORT_PATH"'),
      'runner trim must precede absolutization',
    );
    assert.ok(
      trimAt < runner.script.indexOf('if [ "$REPORT_PATH" !='),
      'runner trim must precede the non-empty guard',
    );
    const publishTrimAt = publish.script.indexOf('REPORT_PATH="${REPORT_PATH#"${REPORT_PATH%%[![:space:]]*}"}"');
    assert.ok(publishTrimAt >= 0, 'publish step must trim REPORT_PATH');
    assert.ok(
      publishTrimAt < publish.script.indexOf('REPORT_PATH="$WORKSPACE/$REPORT_PATH"'),
      'publish trim must precede absolutization',
    );

    const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acr-consumer-workflow-stubs-'));
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'acr-consumer-workflow-ws-'));
    const otherCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'acr-consumer-workflow-other-'));
    try {
      fs.writeFileSync(
        path.join(stubDir, 'curl'),
        [
          '#!/bin/sh',
          'out=""',
          'prev=""',
          'for a in "$@"; do',
          '  if [ "$prev" = "-o" ]; then out="$a"; fi',
          '  prev="$a"',
          'done',
          "printf '%s\\n' '#!/bin/sh' 'echo \"RUNNER:$@\"' > \"$out\"",
          '',
        ].join('\n'),
        { mode: 0o755 },
      );

      const runnerEnv = (reportPath: string): Record<string, string> => ({
        PATH: `${stubDir}:${process.env.PATH ?? ''}`,
        REPOSITORY: 'owner/repo',
        AGENTIC_CODE_REVIEWERS_ENGINE: 'opencode-v2',
        RUNNER_MODEL: '',
        PR_NUMBER: '',
        INPUT_PR_NUMBER: '',
        SOURCE_BRANCH: 'refs/heads/feat',
        INPUT_SOURCE_BRANCH: 'refs/heads/feat',
        TARGET_BRANCH: 'refs/heads/main',
        INPUT_TARGET_BRANCH: 'refs/heads/main',
        RUNNER_SCRIPT_URL: 'https://example.invalid/run.sh',
        VARIANT: '',
        STACK: '',
        CUSTOM_PROMPT: '',
        INCLUDE_PATTERNS: '',
        EXTRA_EXCLUDE_PATTERNS: '',
        MAX_ROUNDS: '',
        TIMEOUT_MS: '',
        PARALLEL_CHUNKS: '',
        VERBOSE: '',
        RUNNER_SHA256: '',
        VERIFY_FINDINGS: '',
        REVIEW_POLICY_REF: '',
        REVIEW_LEVEL: '',
        MAX_MINOR: '',
        MAX_TOKENS_PER_RUN: '',
        REPORT_PATH: reportPath,
      });

      // Padded relative: forwarded absolutized without the surrounding spaces.
      const paddedRun = runBashScript(runner.script, runnerEnv(' reports/review-report.json '), workspace);
      assert.equal(paddedRun.status, 0, `runner must succeed for padded report_path: ${paddedRun.stdout}`);
      assert.ok(
        paddedRun.stdout.includes(`--report-path ${workspace}/reports/review-report.json --gh`),
        `runner must forward the trimmed absolutized report path: ${paddedRun.stdout}`,
      );

      // Padded absolute: forwarded trimmed, never workspace-prefixed.
      const absReport = path.join(workspace, 'abs/report.json');
      const absRun = runBashScript(runner.script, runnerEnv(`  ${absReport}  `), workspace);
      assert.equal(absRun.status, 0, `runner must succeed for padded absolute report_path: ${absRun.stdout}`);
      assert.ok(
        absRun.stdout.includes(`--report-path ${absReport} --gh`),
        `runner must forward the trimmed absolute report path: ${absRun.stdout}`,
      );

      // Internal spaces are preserved; only the outer padding is trimmed.
      const spacedRun = runBashScript(runner.script, runnerEnv(' my reports/review-report.json '), workspace);
      assert.equal(spacedRun.status, 0, `runner must succeed for report_path with internal spaces: ${spacedRun.stdout}`);
      assert.ok(
        spacedRun.stdout.includes(`--report-path ${workspace}/my reports/review-report.json --gh`),
        `runner must preserve internal spaces in report_path: ${spacedRun.stdout}`,
      );

      // Whitespace-only forwards no --report-path at all.
      const wsRun = runBashScript(runner.script, runnerEnv('   '), workspace);
      assert.equal(wsRun.status, 0, `runner must succeed for whitespace-only report_path: ${wsRun.stdout}`);
      assert.doesNotMatch(wsRun.stdout, /--report-path\b/, 'whitespace-only report_path must forward nothing');

      // Publish step resolves the same trimmed paths the runner/config write to.
      const reportFile = path.join(workspace, 'reports/review-report.json');
      fs.mkdirSync(path.dirname(reportFile), { recursive: true });
      const reportJson = JSON.stringify({
        verdict: 'issues',
        counts: { openBotTotal: 2, openIntroducedImportant: 1 },
      });
      fs.writeFileSync(reportFile, reportJson, 'utf8');
      const spacedFile = path.join(workspace, 'my reports/review-report.json');
      fs.mkdirSync(path.dirname(spacedFile), { recursive: true });
      fs.writeFileSync(spacedFile, reportJson, 'utf8');

      const publishCases: Array<{ input: string; expectedPath: string }> = [
        { input: ' reports/review-report.json ', expectedPath: reportFile },
        { input: `  ${reportFile}  `, expectedPath: reportFile },
        { input: ' my reports/review-report.json ', expectedPath: spacedFile },
      ];
      for (const { input, expectedPath } of publishCases) {
        const run = runBashScript(publish.script, { REPORT_PATH: input, WORKSPACE: workspace }, otherCwd);
        assert.equal(run.status, 0, `publish must succeed for ${JSON.stringify(input)}: ${run.stdout}`);
        assert.match(run.githubOutput, /^verdict=issues$/m);
        assert.ok(
          run.githubOutput.includes(`report_path=${expectedPath}`),
          `publish must resolve ${JSON.stringify(input)} to ${expectedPath}: ${run.githubOutput}`,
        );
      }

      const wsPublish = runBashScript(publish.script, { REPORT_PATH: '   ', WORKSPACE: workspace }, otherCwd);
      assert.equal(wsPublish.status, 0, `publish must succeed for whitespace-only report_path: ${wsPublish.stdout}`);
      assert.equal(wsPublish.githubOutput, '', 'whitespace-only report_path must publish no outputs');

      // Config parity: loadConfig trims the same outer whitespace before resolving.
      withIsolatedEngineEnv(() => {
        const padded = loadConfig([
          '--dry-run', '--source-branch', 'refs/heads/feature', '--engine', 'opencode-v2',
          '--report-path', ' reports/review-report.json ',
        ]);
        assert.equal(padded.reportPath, path.join(repoRoot, 'reports/review-report.json'));
        const wsOnly = loadConfig([
          '--dry-run', '--source-branch', 'refs/heads/feature', '--engine', 'opencode-v2',
          '--report-path', '   ',
        ]);
        assert.equal(wsOnly.reportPath, '');
      });
    } finally {
      fs.rmSync(stubDir, { recursive: true, force: true });
      fs.rmSync(workspace, { recursive: true, force: true });
      fs.rmSync(otherCwd, { recursive: true, force: true });
    }
  });
});
