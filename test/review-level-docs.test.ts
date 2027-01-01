import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

function read(relativePath: string): string {
  return fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
}

function assertMentions(content: string, tokens: string[], source: string): void {
  for (const token of tokens) {
    assert.ok(content.includes(token), `${source} must mention ${token}`);
  }
}

const PRESET_TOKENS = ['quick', 'standard', 'deep', '300000', '50000', '1200000', '200000'];
const FLAG_TOKENS = ['--review-level', '--timeout-ms', '--max-rounds', '--max-tokens-per-run'];

describe('review-level presets documentation (CR-005)', () => {
  it('.env.example documents REVIEW_LEVEL and MAX_TOKENS_PER_RUN in section 5', () => {
    const example = read('.env.example');
    assertMentions(
      example,
      [
        'AGENTIC_CODE_REVIEWERS_REVIEW_LEVEL',
        'AGENTIC_CODE_REVIEWERS_MAX_TOKENS_PER_RUN',
        ...PRESET_TOKENS,
        ...FLAG_TOKENS,
      ],
      '.env.example',
    );
    // Pre-existing drift fixed alongside: MAX_ROUNDS default is 10, not 5.
    assert.ok(example.includes('AGENTIC_CODE_REVIEWERS_MAX_ROUNDS=10'), '.env.example MAX_ROUNDS default must be 10');
    assert.ok(!example.includes('AGENTIC_CODE_REVIEWERS_MAX_ROUNDS=5'), '.env.example must not claim MAX_ROUNDS default 5');
  });

  it('README documents the preset knob table and the new CLI flags', () => {
    const readme = read('README.md');
    assertMentions(readme, [...PRESET_TOKENS, ...FLAG_TOKENS], 'README.md');
  });

  it('AGENTS documents the preset knob mapping and the new CLI flags', () => {
    const agents = read('AGENTS.md');
    assertMentions(agents, [...PRESET_TOKENS, ...FLAG_TOKENS], 'AGENTS.md');
  });

  it('docs/workflows documents presets and consumer trigger guidance (drafts, forks, bots)', () => {
    const workflows = read('docs/workflows.md');
    assertMentions(workflows, [...PRESET_TOKENS, ...FLAG_TOKENS], 'docs/workflows.md');
    for (const token of ['opened', 'synchronize', 'draft', 'fork', 'bot']) {
      assert.ok(
        workflows.toLowerCase().includes(token),
        `docs/workflows.md must mention consumer trigger guidance token ${token}`,
      );
    }
  });
});
