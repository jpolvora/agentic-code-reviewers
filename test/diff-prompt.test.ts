import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildDiffPromptSection } from '../src/git/diff-prompt.js';
import { formatDiffSizeKb, getDiffBreakdown, getDiffPatch } from '../src/git/diff.js';

function createTempGitRepo(prefix: string): string {
  const baseDir = join(
    tmpdir(),
    `cursor-reviewer-diff-prompt-${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  mkdirSync(baseDir, { recursive: true });
  return baseDir;
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function initRepo(cwd: string): void {
  runGit(cwd, ['init', '-q']);
  runGit(cwd, ['config', 'user.email', 'cursor-reviewer@example.com']);
  runGit(cwd, ['config', 'user.name', 'Cursor Reviewer Test']);
}

describe('buildDiffPromptSection', () => {
  it('injeta unified diff completo para PR pequena', () => {
    const repo = createTempGitRepo('small');
    try {
      initRepo(repo);
      writeFileSync(resolve(repo, 'README.md'), 'base\n');
      runGit(repo, ['add', 'README.md']);
      runGit(repo, ['commit', '-q', '-m', 'base']);

      runGit(repo, ['checkout', '-q', '-b', 'feature']);
      writeFileSync(resolve(repo, 'Foo.cs'), 'class Foo { public void Bar() { } }\n');
      runGit(repo, ['add', 'Foo.cs']);
      runGit(repo, ['commit', '-q', '-m', 'feature']);

      const breakdown = getDiffBreakdown(repo, 'master...HEAD', ['**/*.cs'], []);
      const section = buildDiffPromptSection(repo, 'master...HEAD', breakdown.filteredFiles);

      assert.equal(section.mode, 'full');
      assert.ok(section.content.includes('```diff'));
      assert.ok(section.content.includes('Bar'));
      assert.ok(section.totalBytes > 0);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('usa modo per-file quando diff excede o teto', () => {
    const repo = createTempGitRepo('large');
    try {
      initRepo(repo);
      writeFileSync(resolve(repo, 'README.md'), 'base\n');
      runGit(repo, ['add', 'README.md']);
      runGit(repo, ['commit', '-q', '-m', 'base']);

      runGit(repo, ['checkout', '-q', '-b', 'feature']);
      const payload = 'x'.repeat(8_000);
      writeFileSync(resolve(repo, 'Big.cs'), `class Big { const string S = "${payload}"; }\n`);
      runGit(repo, ['add', 'Big.cs']);
      runGit(repo, ['commit', '-q', '-m', 'feature']);

      const breakdown = getDiffBreakdown(repo, 'master...HEAD', ['**/*.cs'], []);
      const section = buildDiffPromptSection(repo, 'master...HEAD', breakdown.filteredFiles, {}, 2_000);

      assert.equal(section.mode, 'per-file');
      assert.ok(section.content.includes('### Big.cs'));
      assert.ok(section.includedFiles >= 1);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('retorna modo empty quando maxBytes <= 0', () => {
    const repo = createTempGitRepo('zero-cap');
    try {
      initRepo(repo);
      writeFileSync(resolve(repo, 'README.md'), 'base\n');
      runGit(repo, ['add', 'README.md']);
      runGit(repo, ['commit', '-q', '-m', 'base']);

      runGit(repo, ['checkout', '-q', '-b', 'feature']);
      writeFileSync(resolve(repo, 'Foo.cs'), 'class Foo { }\n');
      runGit(repo, ['add', 'Foo.cs']);
      runGit(repo, ['commit', '-q', '-m', 'feature']);

      const breakdown = getDiffBreakdown(repo, 'master...HEAD', ['**/*.cs'], []);
      const section = buildDiffPromptSection(repo, 'master...HEAD', breakdown.filteredFiles, {}, 0);

      assert.equal(section.mode, 'empty');
      assert.equal(section.totalBytes, 0);
      assert.equal(section.includedFiles, 0);
      assert.equal(section.omittedFiles, 1);
      assert.ok(section.content.includes('teto de bytes'));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('buildDiffPromptSection priority packing', () => {
  function createFeatureFiles(repo: string, files: Record<string, string>): {
    base: string;
    diffRange: string;
    filteredFiles: string[];
  } {
    initRepo(repo);
    writeFileSync(resolve(repo, 'README.md'), 'base\n');
    runGit(repo, ['add', 'README.md']);
    runGit(repo, ['commit', '-q', '-m', 'base']);
    const base = runGit(repo, ['branch', '--show-current']);

    runGit(repo, ['checkout', '-q', '-b', 'feature']);
    for (const [file, content] of Object.entries(files)) {
      const fullPath = resolve(repo, file);
      mkdirSync(dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, content);
      runGit(repo, ['add', file]);
    }
    runGit(repo, ['commit', '-q', '-m', 'feature']);

    const diffRange = `${base}...HEAD`;
    const breakdown = getDiffBreakdown(repo, diffRange, [], []);
    return { base, diffRange, filteredFiles: breakdown.filteredFiles };
  }

  function includedPaths(content: string): string[] {
    return [...content.matchAll(/^### (.+)$/gm)].map((match) => match[1]!);
  }

  function sectionHeader(content: string): string {
    const first = content.search(/^### /m);
    return first === -1 ? content : content.slice(0, first);
  }

  function assertEnglishHeader(header: string): void {
    assert.match(header, /omitted|included/i, `expected English header, got: ${header}`);
    assert.doesNotMatch(header, /incluídos|omitido|arquivo|restante|por arquivo/i, header);
  }

  function assertOmittedWithSize(header: string, file: string, patchBytes: number): void {
    const index = header.indexOf(file);
    assert.notEqual(index, -1, `header must list omitted file ${file}: ${header}`);
    const window = header.slice(Math.max(0, index - 100), index + 100);
    const sizes = [...window.matchAll(/(\d+(?:\.\d+)?)\s*KB/g)].map((match) => Number(match[1]));
    const expectedKb = patchBytes / 1024;
    assert.ok(
      sizes.some((kb) => Math.abs(kb - expectedKb) <= 1.5),
      `header must report ~${formatDiffSizeKb(patchBytes)} near ${file}, got: ${window}`,
    );
  }

  it('packs production code first and skips an oversized spec with its size in the English header', () => {
    const repo = createTempGitRepo('priority-spec');
    try {
      const padding = 'x'.repeat(2_000);
      const files: Record<string, string> = {
        '.sdw/specs/big.md': `# Big\n\n${'y'.repeat(95_000)}\n`,
      };
      const skills: string[] = [];
      for (let index = 1; index <= 10; index += 1) {
        const name = `skills/skill-${String(index).padStart(2, '0')}.cjs`;
        skills.push(name);
        files[name] = `module.exports = '${padding}';\n`;
      }

      const { diffRange, filteredFiles } = createFeatureFiles(repo, files);
      const section = buildDiffPromptSection(repo, diffRange, filteredFiles, {}, 100_000);
      const header = sectionHeader(section.content);

      assert.equal(section.mode, 'per-file');
      assert.equal(section.includedFiles, 10);
      assert.equal(section.omittedFiles, 1);
      assert.deepEqual(includedPaths(section.content), skills);
      assert.equal(section.content.includes('y'.repeat(64)), false);
      assertEnglishHeader(header);
      assertOmittedWithSize(header, '.sdw/specs/big.md', Buffer.byteLength(files['.sdw/specs/big.md']!));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('orders production/config, tests, then docs/specs alphabetically in per-file mode', () => {
    const repo = createTempGitRepo('tiers');
    try {
      const content = (tag: string) => `// ${tag}\n${'z'.repeat(2_000)}\n`;
      const files: Record<string, string> = {
        'docs/b.md': content('docs-b'),
        '.sdw/specs/z.md': content('spec-z'),
        'test/z.test.ts': content('test-z'),
        'src/b.ts': content('src-b'),
        '.sdw/specs/a.md': content('spec-a'),
        'test/a.test.ts': content('test-a'),
        'config/z.json': content('config-z'),
        'src/a.ts': content('src-a'),
        'config/a.json': content('config-a'),
      };
      const expectedOrder = [
        'config/a.json',
        'config/z.json',
        'src/a.ts',
        'src/b.ts',
        'test/a.test.ts',
        'test/z.test.ts',
        '.sdw/specs/a.md',
        '.sdw/specs/z.md',
        'docs/b.md',
      ];
      const { diffRange, filteredFiles } = createFeatureFiles(repo, files);
      const fullBytes = Buffer.byteLength(getDiffPatch(repo, diffRange, { files: filteredFiles }), 'utf8');
      const included = expectedOrder.slice(0, 7);
      const budget =
        included.reduce((sum, file) => sum + Buffer.byteLength(files[file]!, 'utf8'), 0) + 1_500;
      assert.ok(fullBytes > budget, 'budget must force per-file mode');

      const section = buildDiffPromptSection(repo, diffRange, filteredFiles, {}, budget);
      const header = sectionHeader(section.content);

      assert.equal(section.mode, 'per-file');
      assert.equal(section.includedFiles, included.length);
      assert.equal(section.omittedFiles, expectedOrder.length - included.length);
      assert.deepEqual(includedPaths(section.content), included);
      assertEnglishHeader(header);
      for (const file of expectedOrder.slice(7)) {
        assertOmittedWithSize(header, file, Buffer.byteLength(files[file]!));
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('skips an oversized Tier 1 patch and continues packing smaller Tier 1 files', () => {
    const repo = createTempGitRepo('skip-tier1');
    try {
      const hugePayload = 'H'.repeat(120_000);
      const files: Record<string, string> = {
        'src/huge.ts': `export const huge = '${hugePayload}';\n`,
        'src/a.ts': `export const a = '${'a'.repeat(5_000)}';\n`,
        'src/b.ts': `export const b = '${'b'.repeat(5_000)}';\n`,
        'src/c.ts': `export const c = '${'c'.repeat(5_000)}';\n`,
      };
      const { diffRange, filteredFiles } = createFeatureFiles(repo, files);
      const section = buildDiffPromptSection(repo, diffRange, filteredFiles, {}, 100_000);
      const header = sectionHeader(section.content);

      assert.equal(section.mode, 'per-file');
      assert.equal(section.includedFiles, 3);
      assert.equal(section.omittedFiles, 1);
      assert.deepEqual(includedPaths(section.content), ['src/a.ts', 'src/b.ts', 'src/c.ts']);
      assert.equal(section.content.includes(hugePayload), false);
      assertEnglishHeader(header);
      assertOmittedWithSize(header, 'src/huge.ts', Buffer.byteLength(files['src/huge.ts']!));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('lists every omitted file and its patch size in the English header', () => {
    const repo = createTempGitRepo('omitted-list');
    try {
      const files: Record<string, string> = {
        'src/large.ts': `export const large = '${'L'.repeat(110_000)}';\n`,
        'src/small.ts': `export const small = '${'s'.repeat(2_000)}';\n`,
        'test/large.test.ts': `export const test = '${'T'.repeat(60_000)}';\n`,
        '.sdw/specs/big.md': `# Big\n\n${'D'.repeat(95_000)}\n`,
      };
      const { diffRange, filteredFiles } = createFeatureFiles(repo, files);
      const section = buildDiffPromptSection(repo, diffRange, filteredFiles, {}, 10_000);
      const header = sectionHeader(section.content);

      assert.equal(section.mode, 'per-file');
      assert.equal(section.includedFiles, 1);
      assert.equal(section.omittedFiles, 3);
      assert.deepEqual(includedPaths(section.content), ['src/small.ts']);
      assertEnglishHeader(header);
      for (const file of ['src/large.ts', 'test/large.test.ts', '.sdw/specs/big.md']) {
        assertOmittedWithSize(header, file, Buffer.byteLength(files[file]!));
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('preserves exact full unified diff mode when the diff fits within maxBytes', () => {
    const repo = createTempGitRepo('fits-budget');
    try {
      const files: Record<string, string> = {
        '.sdw/specs/notes.md': '# Notes\nsmall spec\n',
        'src/app.ts': 'export const app = 1;\n',
        'test/app.test.ts': 'export const ok = true;\n',
      };
      const { diffRange, filteredFiles } = createFeatureFiles(repo, files);
      const fullPatch = getDiffPatch(repo, diffRange, { files: filteredFiles });
      const maxBytes = Buffer.byteLength(fullPatch, 'utf8') + 1;

      const section = buildDiffPromptSection(repo, diffRange, filteredFiles, {}, maxBytes);

      assert.equal(section.mode, 'full');
      assert.equal(section.content, `\`\`\`diff\n${fullPatch.trimEnd()}\n\`\`\``);
      assert.equal(section.totalBytes, Buffer.byteLength(fullPatch, 'utf8'));
      assert.equal(section.includedFiles, filteredFiles.length);
      assert.equal(section.omittedFiles, 0);
      assert.equal(section.content.includes('> Diff per file'), false);
      assert.equal(section.content.includes('### '), false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('keeps the empty mode at a zero-byte cap without reading file patches', () => {
    const repo = createTempGitRepo('zero-cap-no-read');
    try {
      const marker = 'ZERO_CAP_PATCH_SENTINEL';
      const files: Record<string, string> = {
        'src/big.ts': `export const big = '${marker}_${'Q'.repeat(4_000)}';\n`,
        '.sdw/specs/big.md': `# Big\n${marker}\n`,
      };
      const { diffRange, filteredFiles } = createFeatureFiles(repo, files);

      const section = buildDiffPromptSection(repo, diffRange, filteredFiles, {}, 0);

      assert.equal(section.mode, 'empty');
      assert.equal(section.totalBytes, 0);
      assert.equal(section.includedFiles, 0);
      assert.equal(section.omittedFiles, filteredFiles.length);
      assert.equal(
        section.content,
        '> Diff elegível omitido devido ao teto de bytes (0). Use `git diff` via tools nos paths listados acima.',
      );
      assert.equal(section.content.includes(marker), false);
      assert.doesNotThrow(
        () => buildDiffPromptSection(repo, 'no-such-ref...HEAD', filteredFiles, {}, 0),
        'zero cap must return before invoking git diff on an invalid range',
      );
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('AC8 documentation contract', () => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const docs = ['README.md', 'AGENTS.md', 'docs/flow-analysis.md'];

  it('describes the 3-tier diff packing priority and GitHub Actions collapsible markers in English', () => {
    for (const doc of docs) {
      const content = readFileSync(join(repoRoot, doc), 'utf8');
      const label = `${doc}:`;

      const tier1 = content.search(/\bTier 1\b/i);
      const tier2 = content.search(/\bTier 2\b/i);
      const tier3 = content.search(/\bTier 3\b/i);
      if (tier1 !== -1 && tier2 !== -1 && tier3 !== -1) {
        assert.ok(tier1 < tier2 && tier2 < tier3, `${label} must order Tier 1, Tier 2 then Tier 3`);
      } else {
        assert.ok(/3-tier|three[- ]tier/i.test(content), `${label} must name the three priority tiers`);
      }
      assert.ok(/production|code|config/i.test(content), `${label} must describe production/config priority`);
      assert.ok(/tests?/i.test(content), `${label} must describe test priority`);
      assert.ok(/markdown|docs?|specs?|prose/i.test(content), `${label} must describe docs/specs priority`);

      assert.ok(content.includes('::group::'), `${label} must document ::group::`);
      assert.ok(content.includes('::endgroup::'), `${label} must document ::endgroup::`);
      assert.ok(/GitHub Actions|GITHUB_ACTIONS/i.test(content), `${label} must name GitHub Actions`);

      const englishLines = content
        .split('\n')
        .filter((line) => /::group::|::endgroup::|\bTier [123]\b|3-tier|three[- ]tier|collapsible/i.test(line))
        .join('\n');
      assert.doesNotMatch(
        englishLines,
        /\b(omitid[oa]s?|inclu[íi]d[oa]s?|teto de bytes|por arquivo|colaps[áa]vel|caracteres|linhas)\b|Inicio Prompt|Fim do prompt/i,
        `${label} must describe the new behaviour in English`,
      );
    }
  });
});
