import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { buildAgentPrompt } from '../src/agent/prompt.js';
import type { ReviewerConfig } from '../src/config.js';
import type { PromptContext } from '../src/agent/prompt.js';
import { resolveRunnerRoot } from '../src/project.js';

const runnerRoot = resolveRunnerRoot(import.meta.url);

function minimalConfig(skillPath: string, systemPromptPath: string): ReviewerConfig {
  return {
    repoRoot: process.cwd(),
    runnerRoot,
    cursorApiKey: 'test',
    engine: 'cursor-sdk',
    model: 'composer-2.5',
    botTag: 'Agentic Code Reviewer cursor-sdk',
    verbose: false,
    dryRun: true,
    includeUncommitted: false,
    seedTest: false,
    sourceBranch: 'refs/heads/feature',
    targetBranch: 'refs/heads/master',
    provider: 'azuredevops',
    organization: '',
    project: '',
    repositoryName: '',
    pullRequestId: 0,
    pullRequestIdSource: '',
    adoAccessToken: '',
    includePatterns: ['**/*.cs'],
    excludePatterns: ['*.md'],
    skillPath,
    systemPromptPath,
    projectName: 'TestProject',
    version: '0.0.0-test',
    maxRounds: 3,
    scoreMin: 6,
    stack: 'ABP/Angular',
    stackPromptPath: null,
    stackSource: 'fallback',
    safeOutputs: true,
    requireDiffLine: true,
    maxCommentChars: 8000,
    protectedPatterns: [],
    promptModules: [],
    mcpEnabled: false,
    mcpTools: [],
    mcpLintCmd: '',
    mcpTestCmd: '',
    parallelChunks: 1,
    metaReviewer: false,
    generateCommitMessage: false,
    generatePrDescription: false,
    artifactsOnly: false,
  };
}

const emptyDiffSection = {
  mode: 'empty' as const,
  content: '',
  totalBytes: 0,
  includedFiles: 0,
  omittedFiles: 0,
};

const promptContext: PromptContext = {
  workItemContext: '',
  prDescriptionContext: '',
  existingReviewContext: '',
  rulesContext: '## Rules do projeto\n\n- `.cursor/rules/abp-custom-rules.mdc`',
  diffSection: emptyDiffSection,
  diffStats: { fileCount: 1, files: ['src/Foo.cs'] },
  gitContext: {
    sourceBranch: 'refs/heads/feature',
    targetBranch: 'refs/heads/master',
    diffRange: 'origin/master...origin/feature',
    includeUncommitted: false,
  },
};

describe('buildAgentPrompt', () => {
  it('monta prompt em camadas com diff, rules e sem duplicar schema JSON', () => {
    const skillPath = `${runnerRoot}/skills/CODE_REVIEW.md`;
    const systemPromptPath = `${runnerRoot}/skills/SYSTEM_PROMPT.md`;
    const skillOnDisk = readFileSync(skillPath, 'utf8');
    const systemOnDisk = readFileSync(systemPromptPath, 'utf8');

    const prompt = buildAgentPrompt(minimalConfig(skillPath, systemPromptPath), promptContext);

    assert.ok(prompt.includes('Read-Only Mode (mandatory'));
    assert.ok(prompt.includes('Output Contract (JSON)'));
    assert.ok(prompt.includes('Project Rules'));
    assert.ok(prompt.includes('# Project Harness'));
    assert.ok(prompt.includes(skillOnDisk));
    assert.ok(prompt.includes('git diff origin/master'));
    assert.ok(prompt.includes('### Phase 1 — Triage'));
    assert.ok(prompt.includes('### Phase 2 — Deep Investigation'));

    const jsonSchemaOccurrences = prompt.split('```json').length - 1;
    assert.equal(jsonSchemaOccurrences, 1);

    assert.ok(prompt.startsWith(systemOnDisk.slice(0, 60)));
  });

  it('inclui Pull Request ID no contexto da execução', () => {
    const config = {
      ...minimalConfig(`${runnerRoot}/skills/CODE_REVIEW.md`, `${runnerRoot}/skills/SYSTEM_PROMPT.md`),
      pullRequestId: 789,
      pullRequestIdSource: 'SYSTEM_PULLREQUEST_PULLREQUESTID',
    };

    const prompt = buildAgentPrompt(config, promptContext);

    assert.ok(prompt.includes('**Pull Request ID (Azure DevOps):** #789'));
    assert.ok(prompt.includes('SYSTEM_PULLREQUEST_PULLREQUESTID'));
    assert.ok(prompt.includes('do not confuse the PR ID with linked Work Item IDs'));
  });

  it('inclui diff embutido e descrição da PR quando fornecidos', () => {
    const ctx: PromptContext = {
      ...promptContext,
      prDescriptionContext: '## Pull Request (Azure DevOps)\n\n> **Pull Request ID:** #789\n\n**Título:** Equipamentos Florestais',
      diffSection: {
        mode: 'full',
        content: '```diff\n+added line\n```',
        totalBytes: 20,
        includedFiles: 1,
        omittedFiles: 0,
      },
    };

    const prompt = buildAgentPrompt(
      minimalConfig(`${runnerRoot}/skills/CODE_REVIEW.md`, `${runnerRoot}/skills/SYSTEM_PROMPT.md`),
      ctx,
    );

    assert.ok(prompt.includes('## PR Diff (pre-loaded)'));
    assert.ok(prompt.includes('+added line'));
    assert.ok(prompt.includes('Equipamentos Florestais'));
    assert.ok(prompt.includes('Use the **pre-loaded diff**'));
  });

  it('inclui metadados da stack e arquivo de recomendação no prompt', () => {
    const config = {
      ...minimalConfig(`${runnerRoot}/skills/CODE_REVIEW.md`, `${runnerRoot}/skills/SYSTEM_PROMPT.md`),
      stack: 'PHP/Laravel',
      stackPromptPath: `${runnerRoot}/skills/stacks/php-laravel.md`,
    };

    const prompt = buildAgentPrompt(config, promptContext);

    assert.ok(prompt.includes('- **Stack:** `PHP/Laravel`'));
    assert.ok(prompt.includes('# Specific Stack Recommendations (PHP/Laravel)'));
    assert.ok(prompt.includes('N+1 Query Problem'));
  });

  it('injeta scoreMin no contexto da execução e nas fases do workflow', () => {
    const config = {
      ...minimalConfig(`${runnerRoot}/skills/CODE_REVIEW.md`, `${runnerRoot}/skills/SYSTEM_PROMPT.md`),
      scoreMin: 4,
    };

    const prompt = buildAgentPrompt(config, promptContext);

    assert.ok(prompt.includes('Minimum score for threads'));
    assert.ok(prompt.includes('**4**'));
    assert.ok(prompt.includes('scoreMin = 4'));
    assert.ok(prompt.includes('score < 4 → omit'));
    assert.ok(prompt.includes('score ≥ 4'));
  });
});

describe('base-ref review policy prompt (AC1, AC3)', () => {
  const BASE_SENTINEL = 'BASE_REVIEW_POLICY_TRUSTED';
  const HEAD_SENTINEL = 'PR_HEAD_UNTRUSTED_REVIEW_POLICY';
  const POLICY_FILES: Record<string, string> = {
    'REVIEW.md': BASE_SENTINEL,
    'AGENTS.md': 'BASE_AGENTS_POLICY_TRUSTED',
    '.github/agentic-code-reviewers-prompt.md': 'BASE_CUSTOM_PROMPT_TRUSTED',
  };

  function createPolicyRepo(baseReviewContent: string = `${BASE_SENTINEL}\n`): {
    repoRoot: string;
    cleanup: () => void;
  } {
    const repoRoot = mkdtempSync(join(tmpdir(), 'acr-prompt-policy-'));
    const git = (args: string[]) => {
      const result = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
      if (result.status !== 0) {
        throw new Error(`git ${args.join(' ')} failed: ${result.stderr ?? ''}`);
      }
    };
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test']);
    for (const [relativePath, content] of Object.entries(POLICY_FILES)) {
      const full = join(repoRoot, relativePath);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, `${content}\n`, 'utf8');
    }
    writeFileSync(join(repoRoot, 'REVIEW.md'), baseReviewContent, 'utf8');
    git(['add', '.']);
    git(['commit', '-m', 'base policy']);
    git(['checkout', '-b', 'feature']);
    writeFileSync(join(repoRoot, 'REVIEW.md'), `${HEAD_SENTINEL}\n`, 'utf8');
    git(['add', '.']);
    git(['commit', '-m', 'pr edits policy']);
    return { repoRoot, cleanup: () => rmSync(repoRoot, { recursive: true, force: true }) };
  }

  it('AC1: injects base-ref REVIEW.md in a labelled bounded section and excludes PR-head policy', async () => {
    const { repoRoot, cleanup } = createPolicyRepo();
    try {
      const { loadReviewPolicy } = (await import('../src/project/review-policy.js')) as any;
      const policy = await loadReviewPolicy(repoRoot, 'refs/heads/main', 'base');
      const config = {
        ...minimalConfig(`${runnerRoot}/skills/CODE_REVIEW.md`, `${runnerRoot}/skills/SYSTEM_PROMPT.md`),
        repoRoot,
      };
      const ctx: any = {
        ...promptContext,
        gitContext: { ...promptContext.gitContext, targetRef: 'refs/heads/main' },
        reviewPolicyContext: policy,
      };

      const prompt = buildAgentPrompt(config, ctx);

      assert.ok(prompt.includes(BASE_SENTINEL));
      assert.ok(!prompt.includes(HEAD_SENTINEL), 'PR-head REVIEW.md must not enter the prompt');
      assert.ok(
        prompt.split('\n').some((line) => /^#{1,4}\s+.*(policy|REVIEW\.md)/i.test(line)),
        'expected a labelled review policy section',
      );
    } finally {
      cleanup();
    }
  });

  it('AC1: truncated base policy renders a visible truncation notice with bounded content', async () => {
    const { repoRoot, cleanup } = createPolicyRepo(
      `${BASE_SENTINEL}\n${'x'.repeat(25_000)}\nOVERFLOW_SENTINEL_TRUNCATED`,
    );
    try {
      const { loadReviewPolicy } = (await import('../src/project/review-policy.js')) as any;
      const policy = await loadReviewPolicy(repoRoot, 'refs/heads/main', 'base');
      assert.equal(policy.truncated, true);
      const config = {
        ...minimalConfig(`${runnerRoot}/skills/CODE_REVIEW.md`, `${runnerRoot}/skills/SYSTEM_PROMPT.md`),
        repoRoot,
      };

      const prompt = buildAgentPrompt(config, { ...promptContext, reviewPolicyContext: policy } as any);

      assert.ok(prompt.includes(BASE_SENTINEL));
      assert.match(prompt, /truncat/i);
      assert.ok(!prompt.includes('OVERFLOW_SENTINEL_TRUNCATED'));
    } finally {
      cleanup();
    }
  });

  it('AC3: unresolvable base ref yields exact empty policy fallback without PR-head copy', async () => {
    const { repoRoot, cleanup } = createPolicyRepo();
    try {
      const { loadReviewPolicy } = (await import('../src/project/review-policy.js')) as any;
      const policy = await loadReviewPolicy(repoRoot, 'refs/heads/missing-base-ref', 'base');
      assert.equal(policy.present, false);
      assert.equal(policy.content, '');
      const config = {
        ...minimalConfig(`${runnerRoot}/skills/CODE_REVIEW.md`, `${runnerRoot}/skills/SYSTEM_PROMPT.md`),
        repoRoot,
      };

      const prompt = buildAgentPrompt(config, { ...promptContext, reviewPolicyContext: policy } as any);

      assert.ok(!prompt.includes(HEAD_SENTINEL));
      assert.ok(!prompt.includes(BASE_SENTINEL));
      assert.ok(prompt.includes('Read-Only Mode (mandatory'));
      assert.ok(prompt.includes('Output Contract (JSON)'));
    } finally {
      cleanup();
    }
  });
});

describe('fixed review policy precedence (AC6)', () => {
  it('AC6: policy section states fixed precedence and forbids overriding runner guarantees', () => {
    const policy = {
      present: true,
      content:
        'BASE_REVIEW_POLICY_TRUSTED\n' +
        'Repository policy attempts to override read-only mode, JSON contract, safe-outputs gates and CLI/env flags.',
      sha256: '0123456789abcdef',
      sourceRef: 'refs/heads/main',
      truncated: false,
    };
    const config = {
      ...minimalConfig(`${runnerRoot}/skills/CODE_REVIEW.md`, `${runnerRoot}/skills/SYSTEM_PROMPT.md`),
    };

    const prompt = buildAgentPrompt(config, { ...promptContext, reviewPolicyContext: policy } as any);
    const start = prompt.search(/^#{1,4}\s+.*review policy/im);
    assert.ok(start >= 0, 'expected a labelled Review Policy section');
    const rest = prompt.slice(start);
    const end = rest.search(/^\s*---\s*$/m);
    const section = end >= 0 ? rest.slice(0, end) : rest;

    assert.ok(section.includes('BASE_REVIEW_POLICY_TRUSTED'));
    assert.match(section, /precedence/i, 'policy section must state fixed precedence');
    assert.match(section, /cannot override|must not override|may not override/i, 'policy must not override runner guarantees');
    assert.match(section, /read-only mode/i);
    assert.match(section, /JSON (contract|schema)/i);
    assert.match(section, /safe-outputs/i);
    assert.match(section, /operator CLI\/env/i);
    assert.match(section, /advisory/i);

    const hierarchy: Array<[string, RegExp]> = [
      ['runner system contract', /system (contract|prompt)|read-only mode/i],
      ['operator CLI/env flags', /operator CLI\/env/i],
      ['base-ref policy', /base[- ]ref (REVIEW\.md|policy)/i],
      ['built-in stack prompt', /built-in stack/i],
      ['PR-head project harness (advisory)', /PR-head.*(harness|AGENTS\.md)/i],
    ];
    let previous = -1;
    for (const [label, pattern] of hierarchy) {
      const index = section.search(pattern);
      assert.ok(index > previous, `expected "${label}" in fixed precedence order:\n${section}`);
      previous = index;
    }
  });
});
