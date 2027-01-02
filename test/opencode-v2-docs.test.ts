import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const ENGINES = ['cursor-sdk', 'opencode', 'opencode-v2'];
const PIN_VARS = [
  'AGENTIC_CODE_REVIEWERS_OPENCODE_BIN',
  'AGENTIC_CODE_REVIEWERS_OPENCODE_V2_BIN',
];
const WATCHDOG_VARS = [
  'AGENTIC_CODE_REVIEWERS_OPENCODE_STREAM_INACTIVITY_MS',
  'AGENTIC_CODE_REVIEWERS_OPENCODE_STREAM_PROBE_MS',
];

function read(relativePath: string): string {
  return fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
}

function assertMentions(content: string, tokens: string[], source: string): void {
  for (const token of tokens) {
    assert.ok(content.includes(token), `${source} must mention ${token}`);
  }
}

describe('opencode-v2 documentation', () => {
  it('README documents the three-engine matrix, v1/v2 pinning and watchdog env vars', () => {
    const readme = read('README.md');
    assert.match(readme, /opencode-v2/);
    assertMentions(readme, [...ENGINES, ...PIN_VARS, ...WATCHDOG_VARS], 'README.md');
  });

  it('AGENTS documents the opencode-v2 adapter and the watchdog env vars', () => {
    const agents = read('AGENTS.md');
    assert.match(agents, /opencode-v2/);
    assertMentions(agents, [...ENGINES, ...WATCHDOG_VARS], 'AGENTS.md');
  });

  it('docs/ index and workflows document the matrix and the watchdog env vars', () => {
    const docs = `${read('docs/index.md')}\n${read('docs/workflows.md')}`;
    assert.match(docs, /opencode-v2/);
    assertMentions(docs, [...ENGINES, ...WATCHDOG_VARS], 'docs/');
    assert.ok(
      docs.includes('AGENTIC_CODE_REVIEWERS_OPENCODE_V2_BIN'),
      'docs/ must document the v2 CLI pinning variable',
    );
  });

  it('all three documents describe the session.reasoning.ended fallback in English (AC7)', () => {
    for (const relativePath of ['AGENTS.md', 'README.md', 'docs/workflows.md']) {
      const content = read(relativePath);
      assert.ok(
        content.includes('session.reasoning.ended'),
        `${relativePath} must mention session.reasoning.ended`,
      );
      assert.match(
        content,
        /deltas are absent|deltas absent|no deltas|without deltas|missing deltas/i,
        `${relativePath} must describe the fallback as applying when deltas are absent`,
      );
      assert.match(
        content,
        /suffix-only/i,
        `${relativePath} must describe suffix-only emission (no duplication of streamed deltas)`,
      );
      assert.match(
        content,
        /duplicat/i,
        `${relativePath} must state that the ended fallback does not duplicate streamed reasoning`,
      );
      // Gate defaults unchanged: reasoning remains env-gated and default ON.
      assert.ok(
        content.includes('AGENTIC_CODE_REVIEWERS_OPENCODE_STREAM_REASONING'),
        `${relativePath} must keep documenting AGENTIC_CODE_REVIEWERS_OPENCODE_STREAM_REASONING`,
      );
      assert.match(
        content,
        /AGENTIC_CODE_REVIEWERS_OPENCODE_STREAM_REASONING[^\n]{0,120}default ON/,
        `${relativePath} must keep the stream-reasoning gate default ON`,
      );
    }
  });

  it('.env.example documents the opencode-v2 engine and the watchdog env vars', () => {
    const example = read('.env.example');
    assertMentions(
      example,
      ['opencode-v2', ...WATCHDOG_VARS, 'AGENTIC_CODE_REVIEWERS_OPENCODE_V2_BIN'],
      '.env.example',
    );
  });
});
