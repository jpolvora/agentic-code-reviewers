import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';
import {
  getAllChangedPathsIncludingDeletions,
  getChangedFileNames,
  prepareLocalReviewWorkspace,
} from '../src/git/diff.js';
import {
  findChangedPolicyFiles,
  loadBaseRefFile,
  loadReviewPolicy,
  policyChangeModeNote,
} from '../src/project/review-policy.js';

const RUNNER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const ISOLATED_ENV: Record<string, string | undefined> = {
  GITHUB_ACTIONS: undefined,
  GITHUB_REPOSITORY: undefined,
  GITHUB_REF: undefined,
  GITHUB_TOKEN: undefined,
  GH_TOKEN: undefined,
  TF_BUILD: undefined,
  SYSTEM_COLLECTIONURI: undefined,
  SYSTEM_PULLREQUEST_PULLREQUESTID: undefined,
  SYSTEM_ACCESSTOKEN: undefined,
  AGENTIC_CODE_REVIEWERS_STACK: undefined,
  AGENTIC_CODE_REVIEWERS_CUSTOM_PROMPT: undefined,
  AGENTIC_CODE_REVIEWERS_REVIEW_POLICY_REF: undefined,
  AGENTIC_CODE_REVIEWERS_TARGET_BRANCH: undefined,
};

function withEnv(env: Record<string, string | undefined>, action: () => void): void {
  const merged = { ...ISOLATED_ENV, ...env };
  const previous = new Map<string, string | undefined>();
  for (const key of Object.keys(merged)) {
    previous.set(key, process.env[key]);
    if (merged[key] === undefined) delete process.env[key];
    else process.env[key] = merged[key];
  }
  try {
    action();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function captureWarnSync<T>(action: () => T): { result: T; warnings: string[] } {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args.join(' '));
  try {
    return { result: action(), warnings };
  } finally {
    console.warn = original;
  }
}

async function captureWarn<T>(action: () => Promise<T>): Promise<{ result: T; warnings: string[] }> {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args.join(' '));
  try {
    return { result: await action(), warnings };
  } finally {
    console.warn = original;
  }
}

function git(cwd: string, args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr ?? ''}`);
  }
  return (result.stdout ?? '').trim();
}

function gitOk(cwd: string, args: string[]): boolean {
  return spawnSync('git', args, { cwd, encoding: 'utf8' }).status === 0;
}

function write(cwd: string, relativePath: string, content: string): void {
  const full = join(cwd, relativePath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

function makeRepo(): { repoRoot: string; cleanup: () => void } {
  const repoRoot = mkdtempSync(join(tmpdir(), 'acr-policy-regression-'));
  git(repoRoot, ['init', '-b', 'main']);
  git(repoRoot, ['config', 'user.email', 'test@example.com']);
  git(repoRoot, ['config', 'user.name', 'Test']);
  return { repoRoot, cleanup: () => rmSync(repoRoot, { recursive: true, force: true }) };
}

function commitAll(repoRoot: string, message: string): void {
  git(repoRoot, ['add', '-A']);
  git(repoRoot, ['commit', '-m', message]);
}

describe('CR-001: head-mode symlink containment', () => {
  it('rejects a REVIEW.md symlink escaping the repo root', async (t) => {
    const { repoRoot, cleanup } = makeRepo();
    const outside = mkdtempSync(join(tmpdir(), 'acr-policy-outside-'));
    const secret = join(outside, 'secret.md');
    writeFileSync(secret, 'OUTSIDE_SECRET_SHOULD_NOT_ENTER_PROMPT\n', 'utf8');
    try {
      symlinkSync(secret, join(repoRoot, 'REVIEW.md'));
    } catch {
      cleanup();
      rmSync(outside, { recursive: true, force: true });
      t.skip('symlinks não suportados neste ambiente');
      return;
    }
    try {
      const { result: policy, warnings } = await captureWarn(() =>
        loadReviewPolicy(repoRoot, 'refs/heads/main', 'head'),
      );
      assert.equal(policy.present, false);
      assert.equal(policy.content, '');
      assert.ok(!JSON.stringify(policy).includes('OUTSIDE_SECRET'));
      assert.match(String(policy.warning ?? ''), /outside the repository root|symlink/i);
      assert.ok(warnings.join('\n').length > 0, 'escape must warn');
    } finally {
      cleanup();
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('rejects a custom prompt reached through a symlinked parent directory', async (t) => {
    const { repoRoot, cleanup } = makeRepo();
    const outside = mkdtempSync(join(tmpdir(), 'acr-policy-outside-dir-'));
    writeFileSync(join(outside, 'prompt.md'), 'OUTSIDE_DIR_SECRET\n', 'utf8');
    try {
      symlinkSync(outside, join(repoRoot, '.github'));
    } catch {
      cleanup();
      rmSync(outside, { recursive: true, force: true });
      t.skip('symlinks não suportados neste ambiente');
      return;
    }
    try {
      const { result: policy } = await captureWarn(() =>
        loadBaseRefFile(repoRoot, 'refs/heads/main', '.github/prompt.md', 'head'),
      );
      assert.equal(policy.present, false);
      assert.ok(!policy.content.includes('OUTSIDE_DIR_SECRET'));
      assert.match(String(policy.warning ?? ''), /outside the repository root|symlink/i);
    } finally {
      cleanup();
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('still loads a symlink that stays inside the repo root', async (t) => {
    const { repoRoot, cleanup } = makeRepo();
    write(repoRoot, 'real-policy.md', 'INSIDE_SYMLINK_POLICY\n');
    try {
      symlinkSync(join(repoRoot, 'real-policy.md'), join(repoRoot, 'REVIEW.md'));
    } catch {
      cleanup();
      t.skip('symlinks não suportados neste ambiente');
      return;
    }
    try {
      const policy = await loadReviewPolicy(repoRoot, 'refs/heads/main', 'head');
      assert.equal(policy.present, true);
      assert.ok(policy.content.includes('INSIDE_SYMLINK_POLICY'));
    } finally {
      cleanup();
    }
  });

  it('head mode with a directory at the policy path warns and loads nothing', async () => {
    const { repoRoot, cleanup } = makeRepo();
    mkdirSync(join(repoRoot, 'REVIEW.md'), { recursive: true });
    try {
      const { result: policy } = await captureWarn(() =>
        loadReviewPolicy(repoRoot, 'refs/heads/main', 'head'),
      );
      assert.equal(policy.present, false);
      assert.equal(policy.content, '');
      assert.match(String(policy.warning ?? ''), /could not read/);
    } finally {
      cleanup();
    }
  });

  it('loadConfig head probe does not let an escaping symlink satisfy --stack Custom', async (t) => {
    const { repoRoot, cleanup } = makeRepo();
    const outside = mkdtempSync(join(tmpdir(), 'acr-policy-outside-'));
    const secret = join(outside, 'secret.md');
    writeFileSync(secret, 'OUTSIDE_SECRET\n', 'utf8');
    try {
      symlinkSync(secret, join(repoRoot, 'REVIEW.md'));
    } catch {
      cleanup();
      rmSync(outside, { recursive: true, force: true });
      t.skip('symlinks não suportados neste ambiente');
      return;
    }
    try {
      withEnv({ CURSOR_API_KEY: 'cursor_test' }, () => {
        const { result: config } = captureWarnSync(() =>
          loadConfig([
            '--dry-run',
            '--repo-root',
            repoRoot,
            '--source-branch',
            'refs/heads/feature',
            '--target-branch',
            'refs/heads/main',
            '--review-policy-ref',
            'head',
            '--stack',
            'custom',
          ]),
        );
        assert.notEqual(config.stack, 'Custom');
      });
    } finally {
      cleanup();
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('CR-002: fetch-first exact target-ref probe', () => {
  function makeSingleBranchClone(withCustomPrompt: boolean): {
    cloneRoot: string;
    cleanup: () => void;
  } {
    const parent = mkdtempSync(join(tmpdir(), 'acr-policy-clone-src-'));
    const src = join(parent, 'src');
    mkdirSync(src);
    git(src, ['init', '-b', 'main']);
    git(src, ['config', 'user.email', 'test@example.com']);
    git(src, ['config', 'user.name', 'Test']);
    write(src, 'REVIEW.md', 'BASE_REVIEW_POLICY\n');
    write(src, 'sample.ts', 'export const base = 1;\n');
    if (withCustomPrompt) write(src, '.github/prompt.md', 'BASE_CUSTOM_PROMPT\n');
    commitAll(src, 'base');
    git(src, ['checkout', '-b', 'feature']);
    write(src, 'sample.ts', 'export const feature = 2;\n');
    if (withCustomPrompt) git(src, ['rm', '-q', '.github/prompt.md']);
    commitAll(src, 'feature');
    const cloneRoot = join(parent, 'clone');
    git(parent, ['clone', '--single-branch', '--branch', 'feature', src, cloneRoot]);
    assert.ok(!gitOk(cloneRoot, ['rev-parse', '--verify', 'origin/main']), 'precondition: origin/main not cloned yet');
    return { cloneRoot, cleanup: () => rmSync(parent, { recursive: true, force: true }) };
  }

  it('--stack Custom without --custom-prompt fetches origin/main before probing REVIEW.md', () => {
    const { cloneRoot, cleanup } = makeSingleBranchClone(false);
    try {
      withEnv({ CURSOR_API_KEY: 'cursor_test' }, () => {
        const { result: config, warnings } = captureWarnSync(() =>
          loadConfig([
            '--dry-run',
            '--repo-root',
            cloneRoot,
            '--source-branch',
            'refs/heads/feature',
            '--target-branch',
            'refs/heads/main',
            '--stack',
            'custom',
          ]),
        );
        assert.equal(config.stack, 'Custom');
        assert.ok(!warnings.join('\n').includes('Fallback ativado'), warnings.join('\n'));
        assert.ok(gitOk(cloneRoot, ['rev-parse', '--verify', 'origin/main']), 'probe must have fetched origin/main');
      });
    } finally {
      cleanup();
    }
  });

  it('repo-local --custom-prompt deleted on the PR head but present at the fetched base defers to base loading', async () => {
    const { cloneRoot, cleanup } = makeSingleBranchClone(true);
    try {
      withEnv({ CURSOR_API_KEY: 'cursor_test' }, () => {
        const config = loadConfig([
          '--dry-run',
          '--repo-root',
          cloneRoot,
          '--source-branch',
          'refs/heads/feature',
          '--target-branch',
          'refs/heads/main',
          '--stack',
          'custom',
          '--custom-prompt',
          '.github/prompt.md',
        ]);
        assert.equal(config.stack, 'Custom');
        assert.equal(config.customPromptPath, '.github/prompt.md');
        assert.equal(config.customPromptContent, undefined, 'base-mode content is deferred to src/index.ts');
      });
      const base = await loadBaseRefFile(cloneRoot, 'origin/main', '.github/prompt.md', 'base');
      assert.equal(base.present, true);
      assert.ok(base.content.includes('BASE_CUSTOM_PROMPT'));
    } finally {
      cleanup();
    }
  });

});

describe('CR-003: none mode loads no repo-local file content', () => {
  const SENTINEL = 'PR_HEAD_CUSTOM_PROMPT_SENTINEL';

  function makeTempDirWithPrompt(): { repoRoot: string; cleanup: () => void } {
    const repoRoot = mkdtempSync(join(tmpdir(), 'acr-policy-none-'));
    write(repoRoot, '.github/prompt.md', `${SENTINEL}\n`);
    return { repoRoot, cleanup: () => rmSync(repoRoot, { recursive: true, force: true }) };
  }

  it('--review-policy-ref none with a repo-local file path leaves custom prompt content empty', () => {
    const { repoRoot, cleanup } = makeTempDirWithPrompt();
    try {
      withEnv({ CURSOR_API_KEY: 'cursor_test' }, () => {
        const config = loadConfig([
          '--dry-run',
          '--repo-root',
          repoRoot,
          '--source-branch',
          'refs/heads/feature',
          '--stack',
          'custom',
          '--custom-prompt',
          '.github/prompt.md',
          '--review-policy-ref',
          'none',
        ]);
        assert.equal(config.stack, 'Custom');
        assert.equal(config.customPromptContent, undefined);
        assert.equal(config.customPromptPath, undefined);
        assert.ok(!JSON.stringify(config).includes(SENTINEL));
      });
    } finally {
      cleanup();
    }
  });

  it('--review-policy-ref none still keeps an inline multi-line operator prompt', () => {
    const { repoRoot, cleanup } = makeTempDirWithPrompt();
    try {
      withEnv({ CURSOR_API_KEY: 'cursor_test' }, () => {
        const config = loadConfig([
          '--dry-run',
          '--repo-root',
          repoRoot,
          '--source-branch',
          'refs/heads/feature',
          '--stack',
          'custom',
          '--custom-prompt',
          'first line\nsecond line',
          '--review-policy-ref',
          'none',
        ]);
        assert.equal(config.stack, 'Custom');
        assert.ok(config.customPromptContent?.includes('second line'));
      });
    } finally {
      cleanup();
    }
  });

  it('policyChangeModeNote is mode-aware', () => {
    assert.match(policyChangeModeNote('base'), /base-ref policy; the PR-head copy is ignored/);
    const head = policyChangeModeNote('head');
    assert.match(head, /working-tree policy/);
    assert.match(head, /opt-in/);
    assert.ok(!/PR-head copy is ignored/.test(head));
    const none = policyChangeModeNote('none');
    assert.match(none, /no review policy is loaded/);
    assert.ok(!/base-ref/.test(none));
  });

  function runCli(repoRoot: string, refMode: string): string {
    const env = Object.fromEntries(
      Object.entries({
        ...process.env,
        ...ISOLATED_ENV,
        NODE_TEST_CONTEXT: undefined,
        CURSOR_API_KEY: undefined,
        AGENTIC_CODE_REVIEWERS_ENGINE: 'opencode',
      }).filter(([, value]) => value !== undefined),
    ) as NodeJS.ProcessEnv;
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        join(RUNNER_ROOT, 'src/index.ts'),
        '--dry-run',
        '--repo-root',
        repoRoot,
        '--source-branch',
        'refs/heads/feature',
        '--target-branch',
        'refs/heads/main',
        '--review-policy-ref',
        refMode,
      ],
      { cwd: RUNNER_ROOT, env, encoding: 'utf8', timeout: 60_000 },
    );
    return `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  }

  it('CLI policy-change warning on a deleted REVIEW.md is mode-aware (base/head/none)', () => {
    const { repoRoot, cleanup } = makeRepo();
    try {
      write(repoRoot, 'REVIEW.md', 'BASE_POLICY\n');
      write(repoRoot, 'sample.ts', 'export const base = 1;\n');
      commitAll(repoRoot, 'base');
      git(repoRoot, ['checkout', '-b', 'feature']);
      git(repoRoot, ['rm', '-q', 'REVIEW.md']);
      commitAll(repoRoot, 'delete policy');

      const baseOut = runCli(repoRoot, 'base');
      assert.match(baseOut, /review policy file changed in PR.*REVIEW\.md/);
      assert.match(baseOut, /base-ref policy; the PR-head copy is ignored/);

      const headOut = runCli(repoRoot, 'head');
      assert.match(headOut, /review policy file changed in PR.*REVIEW\.md/);
      assert.match(headOut, /working-tree policy.*opt-in/);
      assert.ok(!/PR-head copy is ignored/.test(headOut), headOut);

      const noneOut = runCli(repoRoot, 'none');
      assert.match(noneOut, /review policy file changed in PR.*REVIEW\.md/);
      assert.match(noneOut, /no review policy is loaded/);
      assert.ok(!/base-ref policy/.test(noneOut), noneOut);
    } finally {
      cleanup();
    }
  });
});

describe('CR-004: base read failures vs confirmed absence', () => {
  it('confirmed absent REVIEW.md at a resolved ref stays silent', async () => {
    const { repoRoot, cleanup } = makeRepo();
    try {
      write(repoRoot, 'sample.ts', 'export const base = 1;\n');
      commitAll(repoRoot, 'base without policy');
      const { result: policy, warnings } = await captureWarn(() =>
        loadReviewPolicy(repoRoot, 'refs/heads/main', 'base'),
      );
      assert.equal(policy.present, false);
      assert.equal(policy.warning, undefined);
      assert.equal(warnings.length, 0);
    } finally {
      cleanup();
    }
  });

  it('present-but-unreadable blob at a resolved ref warns prominently', async () => {
    const { repoRoot, cleanup } = makeRepo();
    try {
      write(repoRoot, 'REVIEW.md', 'BASE_POLICY_BLOB\n');
      commitAll(repoRoot, 'base with policy');
      const sha = git(repoRoot, ['rev-parse', 'refs/heads/main:REVIEW.md']);
      rmSync(join(repoRoot, '.git', 'objects', sha.slice(0, 2), sha.slice(2)), { force: true });
      assert.ok(!gitOk(repoRoot, ['show', 'refs/heads/main:REVIEW.md']), 'precondition: blob unreadable');

      const { result: policy, warnings } = await captureWarn(() =>
        loadReviewPolicy(repoRoot, 'refs/heads/main', 'base'),
      );
      assert.equal(policy.present, false);
      assert.equal(policy.content, '');
      assert.match(String(policy.warning ?? ''), /could not read review policy/);
      assert.ok(warnings.join('\n').includes('could not read review policy'));
    } finally {
      cleanup();
    }
  });
});

describe('CR-005: deletion/rename-aware policy candidates', () => {
  it('includes deletions and both rename sides while the review-scope diff stays AMR', () => {
    const { repoRoot, cleanup } = makeRepo();
    try {
      write(repoRoot, 'REVIEW.md', 'BASE_POLICY\n');
      write(repoRoot, 'AGENTS.md', 'BASE_AGENTS\n');
      write(repoRoot, '.github/prompt.md', 'BASE_CUSTOM\n');
      write(repoRoot, '.cursor/rules/old.mdc', 'rule content that stays the same\n');
      write(repoRoot, 'sample.ts', 'export const base = 1;\n');
      commitAll(repoRoot, 'base');
      git(repoRoot, ['checkout', '-b', 'feature']);
      git(repoRoot, ['rm', '-q', 'REVIEW.md', 'AGENTS.md']);
      git(repoRoot, ['mv', '.github/prompt.md', '.github/renamed-prompt.md']);
      git(repoRoot, ['mv', '.cursor/rules/old.mdc', '.cursor/rules/new.mdc']);
      write(repoRoot, 'sample.ts', 'export const feature = 2;\n');
      commitAll(repoRoot, 'feature');

      const range = 'refs/heads/main...refs/heads/feature';
      const candidates = getAllChangedPathsIncludingDeletions(repoRoot, range);
      for (const expected of [
        'REVIEW.md',
        'AGENTS.md',
        '.github/prompt.md',
        '.github/renamed-prompt.md',
        '.cursor/rules/old.mdc',
        '.cursor/rules/new.mdc',
      ]) {
        assert.ok(candidates.includes(expected), `${expected} missing from candidates: ${candidates.join(', ')}`);
      }

      const changed = findChangedPolicyFiles(candidates, '.github/prompt.md');
      assert.ok(changed.includes('REVIEW.md'));
      assert.ok(changed.includes('AGENTS.md'));
      assert.ok(changed.includes('.github/prompt.md'));
      assert.ok(changed.some((file) => file.startsWith('.cursor/rules/')));

      const reviewScope = getChangedFileNames(repoRoot, range);
      assert.ok(!reviewScope.includes('REVIEW.md'), 'review-scope diff must remain AMR (deletions excluded)');
      assert.ok(!reviewScope.includes('AGENTS.md'));

      // Uncommitted shape: an unstaged deletion plus an untracked policy file.
      rmSync(join(repoRoot, '.cursor', 'rules', 'new.mdc'), { force: true });
      write(repoRoot, 'REVIEW.md', 'UNCOMMITTED_POLICY\n');
      const withUncommitted = getAllChangedPathsIncludingDeletions(repoRoot, range, {
        includeUncommitted: true,
      });
      assert.ok(withUncommitted.includes('.cursor/rules/new.mdc'), withUncommitted.join(', '));
      assert.ok(withUncommitted.includes('REVIEW.md'));
    } finally {
      cleanup();
    }
  });
});

describe('CR-006: documentation drift', () => {
  it('.env.example documents AGENTIC_CODE_REVIEWERS_REVIEW_POLICY_REF', () => {
    const content = readFileSync(join(RUNNER_ROOT, '.env.example'), 'utf8');
    assert.ok(content.includes('AGENTIC_CODE_REVIEWERS_REVIEW_POLICY_REF=base'));
    assert.match(content, /base \| head \| none/);
    assert.match(content, /--review-policy-ref/);
  });

  it('CLI help lists the none stack as generic', () => {
    const env = Object.fromEntries(
      Object.entries({ ...process.env, NODE_TEST_CONTEXT: undefined }).filter(
        ([, value]) => value !== undefined,
      ),
    ) as NodeJS.ProcessEnv;
    const result = spawnSync(process.execPath, ['--import', 'tsx', join(RUNNER_ROOT, 'src/index.ts'), '--help'], {
      cwd: RUNNER_ROOT,
      env,
      encoding: 'utf8',
      timeout: 60_000,
    });
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
    const stackLine = output.split('\n').find((line) => line.includes('--stack NAME'));
    assert.ok(stackLine, output);
    assert.ok(stackLine.includes('none'), stackLine);
    assert.ok(stackLine.includes('**/*'), stackLine);
  });
});

describe('CR-007: target fetch keeps history for merge-base', () => {
  function makeAdvancedClone(): { cloneRoot: string; cleanup: () => void; mergeBaseSha: string } {
    const parent = mkdtempSync(join(tmpdir(), 'acr-policy-advanced-src-'));
    const src = join(parent, 'src');
    mkdirSync(src);
    git(src, ['init', '-b', 'main']);
    git(src, ['config', 'user.email', 'test@example.com']);
    git(src, ['config', 'user.name', 'Test']);
    write(src, 'REVIEW.md', 'BASE_REVIEW_POLICY\n');
    write(src, 'sample.ts', 'export const a = 1;\n');
    commitAll(src, 'A base');
    const mergeBaseSha = git(src, ['rev-parse', 'HEAD']);
    git(src, ['checkout', '-b', 'feature']);
    write(src, 'sample.ts', 'export const a = 2;\n');
    commitAll(src, 'B feature');
    git(src, ['checkout', 'main']);
    write(src, 'sample.ts', 'export const a = 3;\n');
    commitAll(src, 'C main advanced past merge-base');
    const cloneRoot = join(parent, 'clone');
    git(parent, ['clone', '--single-branch', '--branch', 'feature', src, cloneRoot]);
    assert.ok(!gitOk(cloneRoot, ['rev-parse', '--verify', 'origin/main']), 'precondition: origin/main not cloned yet');
    return { cloneRoot, cleanup: () => rmSync(parent, { recursive: true, force: true }), mergeBaseSha };
  }

  it('base probe fetch in a detached single-branch clone does not graft origin/main', () => {
    const { cloneRoot, cleanup, mergeBaseSha } = makeAdvancedClone();
    try {
      git(cloneRoot, ['checkout', '-q', '--detach', 'HEAD']);
      withEnv({ CURSOR_API_KEY: 'cursor_test' }, () => {
        const { result: config } = captureWarnSync(() =>
          loadConfig([
            '--dry-run',
            '--repo-root',
            cloneRoot,
            '--source-branch',
            'refs/heads/feature',
            '--target-branch',
            'refs/heads/main',
            '--stack',
            'custom',
          ]),
        );
        assert.equal(config.stack, 'Custom');
      });
      assert.ok(gitOk(cloneRoot, ['rev-parse', '--verify', 'origin/main']), 'probe must have fetched origin/main');
      assert.equal(
        git(cloneRoot, ['merge-base', 'origin/main', 'origin/feature']),
        mergeBaseSha,
        'fetched target must keep history back to the merge-base',
      );
      assert.ok(
        !existsSync(join(cloneRoot, '.git', 'shallow')),
        '.git/shallow must not graft the fetched target tip',
      );
    } finally {
      cleanup();
    }
  });

  it('local-mode resolveTargetRef fetch also keeps history for the three-dot diff', () => {
    const { cloneRoot, cleanup } = makeAdvancedClone();
    try {
      const ctx = prepareLocalReviewWorkspace(cloneRoot, 'feature', 'main', () => {});
      const changed = getChangedFileNames(cloneRoot, ctx.diffRange);
      assert.ok(changed.includes('sample.ts'), `expected sample.ts in diff, got ${changed.join(', ')}`);
      assert.ok(!existsSync(join(cloneRoot, '.git', 'shallow')));
    } finally {
      cleanup();
    }
  });
});

describe('CR-008: base-mode custom-prompt path classification', () => {
  const LOAD_ARGS = (repoRoot: string, customPrompt: string) => [
    '--dry-run',
    '--repo-root',
    repoRoot,
    '--source-branch',
    'refs/heads/feature',
    '--target-branch',
    'refs/heads/main',
    '--stack',
    'custom',
    '--custom-prompt',
    customPrompt,
    '--review-policy-ref',
    'base',
  ];

  function makeRepoWithBasePrompt(): { repoRoot: string; cleanup: () => void } {
    const { repoRoot, cleanup } = makeRepo();
    write(repoRoot, 'REVIEW.md', 'BASE_REVIEW\n');
    write(repoRoot, '.github/prompt.md', 'BASE_CUSTOM_PROMPT_TRUSTED\n');
    write(repoRoot, 'sample.ts', 'export const a = 1;\n');
    commitAll(repoRoot, 'base');
    git(repoRoot, ['checkout', '-b', 'feature']);
    git(repoRoot, ['rm', '-q', '.github/prompt.md']);
    write(repoRoot, 'sample.ts', 'export const a = 2;\n');
    commitAll(repoRoot, 'feature deletes prompt');
    return { repoRoot, cleanup };
  }

  it('absolute repo-local path deleted on the PR head defers to the base copy', async () => {
    const { repoRoot, cleanup } = makeRepoWithBasePrompt();
    try {
      withEnv({ CURSOR_API_KEY: 'cursor_test' }, () => {
        const config = loadConfig(LOAD_ARGS(repoRoot, join(repoRoot, '.github/prompt.md')));
        assert.equal(config.stack, 'Custom');
        assert.equal(config.customPromptPath, '.github/prompt.md');
        assert.equal(config.customPromptContent, undefined, 'base-mode content is deferred to src/index.ts');
      });
      const base = await loadBaseRefFile(repoRoot, 'refs/heads/main', '.github/prompt.md', 'base');
      assert.equal(base.present, true);
      assert.ok(base.content.includes('BASE_CUSTOM_PROMPT_TRUSTED'));
    } finally {
      cleanup();
    }
  });

  it('non-normalized repo-local paths normalize to the repo-relative base path', () => {
    const { repoRoot, cleanup } = makeRepoWithBasePrompt();
    try {
      withEnv({ CURSOR_API_KEY: 'cursor_test' }, () => {
        for (const value of ['./.github/prompt.md', '.github/./prompt.md', '.github/sub/../prompt.md']) {
          const config = loadConfig(LOAD_ARGS(repoRoot, value));
          assert.equal(config.stack, 'Custom', value);
          assert.equal(config.customPromptPath, '.github/prompt.md', value);
          assert.equal(config.customPromptContent, undefined, value);
        }
      });
    } finally {
      cleanup();
    }
  });

  it('repo-local file present only on the PR head is never read in base mode', () => {
    const { repoRoot, cleanup } = makeRepo();
    try {
      write(repoRoot, 'REVIEW.md', 'BASE_REVIEW\n');
      write(repoRoot, 'sample.ts', 'export const a = 1;\n');
      commitAll(repoRoot, 'base');
      git(repoRoot, ['checkout', '-b', 'feature']);
      write(repoRoot, '.github/prompt.md', 'PR_HEAD_CUSTOM_PROMPT_SENTINEL\n');
      write(repoRoot, 'sample.ts', 'export const a = 2;\n');
      commitAll(repoRoot, 'feature adds prompt');
      withEnv({ CURSOR_API_KEY: 'cursor_test' }, () => {
        const { result: config, warnings } = captureWarnSync(() =>
          loadConfig(LOAD_ARGS(repoRoot, '.github/prompt.md')),
        );
        assert.notEqual(config.stack, 'Custom');
        assert.equal(config.customPromptContent, undefined);
        assert.equal(config.customPromptPath, undefined);
        assert.ok(!JSON.stringify(config).includes('PR_HEAD_CUSTOM_PROMPT_SENTINEL'));
        assert.match(warnings.join('\n'), /ref base/);
        assert.match(warnings.join('\n'), /PR head/);
      });
    } finally {
      cleanup();
    }
  });

  it('absolute repo-local file present only on the PR head is likewise never read in base mode', () => {
    const { repoRoot, cleanup } = makeRepo();
    try {
      write(repoRoot, 'REVIEW.md', 'BASE_REVIEW\n');
      write(repoRoot, 'sample.ts', 'export const a = 1;\n');
      commitAll(repoRoot, 'base');
      git(repoRoot, ['checkout', '-b', 'feature']);
      write(repoRoot, '.github/prompt.md', 'PR_HEAD_CUSTOM_PROMPT_SENTINEL\n');
      commitAll(repoRoot, 'feature adds prompt');
      withEnv({ CURSOR_API_KEY: 'cursor_test' }, () => {
        const config = loadConfig(LOAD_ARGS(repoRoot, join(repoRoot, '.github/prompt.md')));
        assert.notEqual(config.stack, 'Custom');
        assert.equal(config.customPromptContent, undefined);
        assert.ok(!JSON.stringify(config).includes('PR_HEAD_CUSTOM_PROMPT_SENTINEL'));
      });
    } finally {
      cleanup();
    }
  });

  it('sweep: absolute path outside the repo and inline slash text keep prior semantics in base mode', () => {
    const { repoRoot, cleanup } = makeRepoWithBasePrompt();
    const outsideDir = mkdtempSync(join(tmpdir(), 'acr-policy-outside-abs-'));
    const outsideFile = join(outsideDir, 'prompt.md');
    writeFileSync(outsideFile, 'OUTSIDE_SECRET_SHOULD_NOT_BE_READ\n', 'utf8');
    try {
      withEnv({ CURSOR_API_KEY: 'cursor_test' }, () => {
        const outside = loadConfig(LOAD_ARGS(repoRoot, outsideFile));
        assert.notEqual(outside.stack, 'Custom');
        assert.equal(outside.customPromptContent, undefined);
        assert.ok(!JSON.stringify(outside).includes('OUTSIDE_SECRET'));

        const inline = loadConfig(LOAD_ARGS(repoRoot, 'Revisar APIs HTTP/REST e GraphQL'));
        assert.equal(inline.stack, 'Custom');
        assert.equal(inline.customPromptContent, 'Revisar APIs HTTP/REST e GraphQL');
        assert.equal(inline.customPromptPath, undefined);
      });
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
      cleanup();
    }
  });
});
