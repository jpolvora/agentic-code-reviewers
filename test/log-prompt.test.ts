import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { Logger } from '../src/logger.js';
import {
  PROMPT_END_MARKER,
  PROMPT_START_MARKER,
  colorizePromptForDisplay,
  logAgentPromptBeforeSend,
  useAnsiColors,
} from '../src/agent/log-prompt.js';

describe('useAnsiColors', () => {
  const envBackup = { ...process.env };

  afterEach(() => {
    process.env = { ...envBackup };
  });

  it('respeita NO_COLOR', () => {
    process.env.NO_COLOR = '1';
    delete process.env.FORCE_COLOR;
    assert.equal(useAnsiColors(), false);
  });

  it('respeita FORCE_COLOR', () => {
    delete process.env.NO_COLOR;
    process.env.FORCE_COLOR = '1';
    assert.equal(useAnsiColors(), true);
  });
});

describe('colorizePromptForDisplay', () => {
  it('não altera o texto quando color=false', () => {
    const prompt = '# Título\n---\n> citação\n**Negrito**';
    assert.equal(colorizePromptForDisplay(prompt, false), prompt);
  });

  it('envolve cabeçalhos markdown em ANSI quando color=true', () => {
    const out = colorizePromptForDisplay('# Harness do projeto', true);
    assert.match(out, /\u001b\[1m\u001b\[36m# Harness do projeto\u001b\[0m/);
  });
});

describe('logAgentPromptBeforeSend', () => {
  const envBackup = { ...process.env };
  let infoLines: string[];
  let stdoutLines: string[];

  beforeEach(() => {
    infoLines = [];
    stdoutLines = [];
    process.env = { ...envBackup };
    delete process.env.GITHUB_ACTIONS;
    delete process.env.TF_BUILD;
    delete process.env.NO_COLOR;
    delete process.env.FORCE_COLOR;

    console.log = (...args: unknown[]) => {
      stdoutLines.push(String(args[0]));
    };
  });

  afterEach(() => {
    process.env = { ...envBackup };
  });

  it('emite banners locais e prompt colorizado quando não é pipeline', () => {
    process.env.NO_COLOR = '1';
    const logger = { info(message: string) { infoLines.push(message); } } as Logger;
    const prompt = 'linha 1\nlinha 2';

    logAgentPromptBeforeSend(logger, prompt);

    assert.equal(infoLines.length, 2);
    assert.match(infoLines[0], new RegExp(PROMPT_START_MARKER));
    assert.match(infoLines[1], new RegExp(PROMPT_END_MARKER));
    assert.equal(stdoutLines.length, 1);
    assert.equal(stdoutLines[0], prompt);
  });

  it('keeps local output when GITHUB_ACTIONS is inherited from CI (CR-001 regression)', () => {
    // beforeEach must have cleared any inherited GITHUB_ACTIONS; this test
    // intentionally does not set it, so it only passes in CI if isolation holds.
    assert.equal(process.env.GITHUB_ACTIONS, undefined);
    process.env.NO_COLOR = '1';
    const logger = { info(message: string) { infoLines.push(message); } } as Logger;
    const prompt = 'linha 1\nlinha 2';

    logAgentPromptBeforeSend(logger, prompt);

    assert.equal(infoLines.length, 2);
    assert.equal(stdoutLines.length, 1);
    assert.equal(stdoutLines[0], prompt);
  });

  it('usa ##[group] colapsável na Azure Pipeline', () => {
    process.env.TF_BUILD = 'True';
    process.env.NO_COLOR = '1';
    const logger = { info(message: string) { infoLines.push(message); } } as Logger;
    const prompt = '# Secao\nconteudo';

    logAgentPromptBeforeSend(logger, prompt);

    assert.match(stdoutLines[0], /^##\[group\]/);
    assert.match(stdoutLines[0], new RegExp(PROMPT_START_MARKER));
    assert.equal(stdoutLines[1], prompt);
    assert.match(stdoutLines[2], new RegExp(PROMPT_END_MARKER));
    assert.equal(stdoutLines[3], '##[endgroup]');
    assert.equal(infoLines.length, 1);
    assert.match(infoLines[0], /grupo colapsável acima/);
  });

  it('wraps the prompt in GitHub Actions collapsible groups with English labels', () => {
    process.env.GITHUB_ACTIONS = 'true';
    delete process.env.TF_BUILD;
    process.env.NO_COLOR = '1';
    const logger = { info(message: string) { infoLines.push(message); } } as Logger;
    const prompt = '# Review\nBody line';

    logAgentPromptBeforeSend(logger, prompt);

    const firstGroup = stdoutLines.findIndex((line) => line.startsWith('::group::'));
    const lastEndGroup = stdoutLines.lastIndexOf('::endgroup::');
    const promptIndex = stdoutLines.indexOf(prompt);
    assert.notEqual(firstGroup, -1, `expected ::group:: marker, got: ${stdoutLines.join(' | ')}`);
    assert.notEqual(lastEndGroup, -1, `expected ::endgroup:: marker, got: ${stdoutLines.join(' | ')}`);
    assert.notEqual(promptIndex, -1);
    assert.ok(firstGroup < promptIndex && promptIndex < lastEndGroup);
    assert.match(stdoutLines[firstGroup]!, /Prompt start:/);
    assert.match(stdoutLines[firstGroup]!, /\bchars\b.*\blines\b/);
    assert.ok(
      stdoutLines.slice(firstGroup + 1, lastEndGroup).some((line) => line.includes('Prompt end')),
      'expected an English prompt end footer inside the group',
    );
    assert.doesNotMatch(
      stdoutLines.join('\n'),
      /##\[group\]|##\[endgroup\]|Inicio Prompt|Fim do prompt|caracteres|linhas/,
    );
    assert.equal(infoLines.length, 1);
    assert.match(infoLines[0]!, /Prompt end|collapsible/i);
  });

  it('keeps local output ungrouped when GITHUB_ACTIONS is not true', () => {
    process.env.GITHUB_ACTIONS = 'false';
    delete process.env.TF_BUILD;
    process.env.NO_COLOR = '1';
    const logger = { info(message: string) { infoLines.push(message); } } as Logger;
    const prompt = '# Review\nBody line';

    logAgentPromptBeforeSend(logger, prompt);

    assert.equal(stdoutLines[0], prompt);
    assert.equal(
      stdoutLines.some((line) => line.startsWith('::group::') || line === '::endgroup::'),
      false,
    );
    assert.equal(infoLines.length, 2);
  });
});
