import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  consumeOpencodeV2EventStream,
  mapOpencodeV2Event,
  type OpencodeV2EventStreamOptions,
} from '../src/engine/opencode-v2/event-stream.js';
import { Logger } from '../src/logger.js';
import {
  assertOpencodeV2Model,
  DEFAULT_OPENCODE_V2_MODEL,
  resolveOpencodeV2ModelSelection,
} from '../src/engine/opencode-v2/model.js';
import {
  buildOpencodeV2AuthHeader,
  createEmbeddedOpencodeV2Server,
  formatOpencodeV2NotFoundError,
  parseOpencodeV2ServerListenUrl,
  parseOpencodeV2ServerPassword,
  redactOpencodeV2ServerLogLine,
} from '../src/engine/opencode-v2/server.js';
import {
  DEFAULT_OPENCODE_V2_LOG_LEVEL,
  OPENCODE_V2_LOG_LEVELS,
  resolveOpencodeV2LogLevel,
} from '../src/engine/opencode-v2/server-config.js';
import {
  buildOpencodeV2SessionCreateInput,
  buildOpencodeV2SessionPromptInput,
  resolveOpencodeV2AssistantTurn,
} from '../src/engine/opencode-v2/session.js';
import { formatTerminalFailure } from '../src/engine/opencode-v2/stream.js';
import { ENGINE_METRIC_KEYS } from '../src/engine/types.js';

const savedEnv = new Map<string, string | undefined>();

function setEnv(key: string, value: string | undefined): void {
  if (!savedEnv.has(key)) {
    savedEnv.set(key, process.env[key]);
  }
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  savedEnv.clear();
});

type StartedServer = Awaited<ReturnType<typeof createEmbeddedOpencodeV2Server>>;

function writeFakeBinary(dir: string, name: string, lines: string[]): string {
  const binary = path.join(dir, name);
  fs.writeFileSync(binary, ['#!/bin/sh', ...lines].join('\n'));
  fs.chmodSync(binary, 0o755);
  return binary;
}

async function waitForProcessExit(pid: number, timeoutMs = 2_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

describe('opencode-v2 server bootstrap', () => {
  it('parses the v2 listening URL', () => {
    assert.equal(
      parseOpencodeV2ServerListenUrl('server listening on http://127.0.0.1:4096'),
      'http://127.0.0.1:4096',
    );
  });

  it('also parses the v1 listening line', () => {
    assert.equal(
      parseOpencodeV2ServerListenUrl('opencode server listening on http://127.0.0.1:4097'),
      'http://127.0.0.1:4097',
    );
  });

  it('ignores lines without a listening URL', () => {
    assert.equal(parseOpencodeV2ServerListenUrl('starting...'), undefined);
    assert.equal(parseOpencodeV2ServerListenUrl('server failed'), undefined);
  });

  it('parses the v2 server password', () => {
    assert.equal(parseOpencodeV2ServerPassword('server password s3cret-token'), 's3cret-token');
  });

  it('returns undefined when the output has no password', () => {
    assert.equal(
      parseOpencodeV2ServerPassword('server listening on http://127.0.0.1:4096'),
      undefined,
    );
  });

  it('builds the HTTP Basic header for opencode:<password>', () => {
    const expected = `Basic ${Buffer.from('opencode:s3cret-token').toString('base64')}`;
    assert.equal(buildOpencodeV2AuthHeader('s3cret-token'), expected);
  });

  it('redacts the server password from captured log lines', () => {
    const redacted = redactOpencodeV2ServerLogLine(
      '  2026-01-01 INFO server password s3cret-token  ',
    );

    assert.equal(redacted, '2026-01-01 INFO server password ***');
    assert.doesNotMatch(redacted, /s3cret-token/);
  });

  it(
    'formats the not-found error with the v2 installer and install dir',
    { skip: process.platform === 'win32' },
    () => {
      const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-v2-home-'));
      try {
        setEnv('HOME', homeDir);
        const message = formatOpencodeV2NotFoundError();

        assert.match(message, /@opencode\/cli/);
        assert.match(message, /opencode2/);
        assert.ok(message.includes(path.join(homeDir, '.opencode', 'bin')), message);
        assert.doesNotMatch(message, /opencode\.ai\/install/);
      } finally {
        fs.rmSync(homeDir, { recursive: true, force: true });
      }
    },
  );

  it(
    'spawns the serve command and exposes the parsed url and password',
    { skip: process.platform === 'win32' },
    async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-v2-server-'));
      const argsFile = path.join(tempDir, 'args.txt');
      const binary = path.join(tempDir, 'opencode2');
      const url = 'http://127.0.0.1:43117';

      fs.writeFileSync(
        binary,
        [
          '#!/bin/sh',
          'if [ "$1" = "--version" ]; then echo "2.4.6"; exit 0; fi',
          `printf '%s\\n' "$@" > "${argsFile}"`,
          `echo "server listening on ${url}"`,
          'echo "server password s3cret-token"',
          'exec sleep 30',
        ].join('\n'),
      );
      fs.chmodSync(binary, 0o755);
      setEnv('AGENTIC_CODE_REVIEWERS_OPENCODE_V2_BIN', binary);

      let server: StartedServer | undefined;
      try {
        server = await createEmbeddedOpencodeV2Server({
          hostname: '127.0.0.1',
          port: 0,
          timeout: 10_000,
        });

        assert.equal(server.url, url);
        assert.equal(server.port, 43117);
        assert.equal(server.password, 's3cret-token');

        const args = fs.readFileSync(argsFile, 'utf8').trim().split(/\r?\n/);
        assert.equal(args[0], 'serve');
        assert.ok(args.includes('--hostname=127.0.0.1'));
        assert.ok(args.some((arg) => /^--port=\d+$/.test(arg)));
      } finally {
        server?.close();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    },
  );

  it(
    'rejects a v1-only PATH quickly with the major requirement error',
    { skip: process.platform === 'win32' },
    async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-v2-v1-'));
      try {
        writeFakeBinary(tempDir, 'opencode2', ['echo "1.19.6"', 'exit 0']);
        writeFakeBinary(tempDir, 'opencode', ['echo "1.19.6"', 'exit 0']);
        setEnv('HOME', tempDir);
        setEnv('AGENTIC_CODE_REVIEWERS_OPENCODE_V2_BIN', undefined);
        setEnv('PATH', `${tempDir}${path.delimiter}${process.env.PATH ?? ''}`);

        const startedAt = Date.now();
        await assert.rejects(createEmbeddedOpencodeV2Server({ timeout: 30_000 }), (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /major\s*>=\s*2/i);
          assert.match(error.message, /detected major 1/);
          assert.ok(error.message.includes(tempDir), error.message);
          return true;
        });
        assert.ok(
          Date.now() - startedAt < 5_000,
          'version gate must fail before the server startup timeout',
        );
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    },
  );

  it(
    'falls back to the ~/.opencode/bin install dir when PATH has no v2 CLI',
    { skip: process.platform === 'win32' },
    async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-v2-install-'));
      const installBin = path.join(tempDir, '.opencode', 'bin');
      const pathDir = path.join(tempDir, 'path');
      const resolvedFile = path.join(tempDir, 'resolved.txt');
      const url = 'http://127.0.0.1:43121';
      let server: StartedServer | undefined;
      try {
        fs.mkdirSync(installBin, { recursive: true });
        fs.mkdirSync(pathDir, { recursive: true });
        writeFakeBinary(pathDir, 'which', ['exit 1']);
        writeFakeBinary(installBin, 'opencode2', [
          'if [ "$1" = "--version" ]; then echo "2.4.6"; exit 0; fi',
          `printf '%s' "$0" > "${resolvedFile}"`,
          `echo "server listening on ${url}"`,
          'echo "server password install-token"',
          'exec /bin/sleep 30',
        ]);
        setEnv('HOME', tempDir);
        setEnv('AGENTIC_CODE_REVIEWERS_OPENCODE_V2_BIN', undefined);
        setEnv('PATH', pathDir);

        server = await createEmbeddedOpencodeV2Server({
          hostname: '127.0.0.1',
          port: 0,
          timeout: 10_000,
        });

        assert.equal(server.url, url);
        assert.equal(server.port, 43121);
        assert.equal(server.password, 'install-token');
        assert.equal(
          fs.readFileSync(resolvedFile, 'utf8'),
          path.join(installBin, 'opencode2'),
          'must start the CLI from the install dir',
        );
      } finally {
        server?.close();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    },
  );

  it(
    'skips an incompatible explicit binary and uses a v2 fallback on PATH',
    { skip: process.platform === 'win32' },
    async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-v2-fallback-'));
      const url = 'http://127.0.0.1:43119';
      let server: StartedServer | undefined;
      try {
        const v1 = writeFakeBinary(tempDir, 'opencode-v1', ['echo "1.19.6"', 'exit 0']);
        writeFakeBinary(tempDir, 'opencode2', [
          'if [ "$1" = "--version" ]; then echo "2.4.6"; exit 0; fi',
          `echo "server listening on ${url}"`,
          'echo "server password fallback-token"',
          'exec sleep 30',
        ]);
        setEnv('AGENTIC_CODE_REVIEWERS_OPENCODE_V2_BIN', v1);
        setEnv('PATH', `${tempDir}${path.delimiter}${process.env.PATH ?? ''}`);

        server = await createEmbeddedOpencodeV2Server({
          hostname: '127.0.0.1',
          port: 0,
          timeout: 10_000,
        });

        assert.equal(server.url, url);
        assert.equal(server.port, 43119);
        assert.equal(server.password, 'fallback-token');
      } finally {
        server?.close();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    },
  );

  it(
    'retries on a port collision and closes the server on the next port',
    { skip: process.platform === 'win32' },
    async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-v2-collision-'));
      const pidFile = path.join(tempDir, 'pid.txt');
      const warnings: string[] = [];
      const logger = new Logger(false);
      logger.warn = (message: string) => warnings.push(message);
      let server: StartedServer | undefined;
      try {
        const binary = writeFakeBinary(tempDir, 'opencode2', [
          'if [ "$1" = "--version" ]; then echo "2.4.6"; exit 0; fi',
          'for arg in "$@"; do',
          '  case "$arg" in',
          '    --port=*) port="${arg#--port=}" ;;',
          '  esac',
          'done',
          'if [ "$port" = "4096" ]; then',
          '  echo "ServeError: Failed to start server. Is port 4096 in use?" >&2',
          '  sleep 0.2',
          '  exit 1',
          'fi',
          `echo $$ > "${pidFile}"`,
          'echo "server listening on http://127.0.0.1:4097"',
          'echo "server password collision-token"',
          'exec sleep 30',
        ]);
        setEnv('AGENTIC_CODE_REVIEWERS_OPENCODE_V2_BIN', binary);

        server = await createEmbeddedOpencodeV2Server({
          hostname: '127.0.0.1',
          port: 4096,
          timeout: 10_000,
          logger,
        });

        assert.equal(server.url, 'http://127.0.0.1:4097');
        assert.equal(server.port, 4097);
        assert.equal(server.password, 'collision-token');
        assert.ok(
          warnings.some((warning) => warning.includes('4096')),
          `expected a collision warning, got: ${warnings.join(' | ')}`,
        );

        const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
        assert.ok(pid > 0);
        server.close();
        server = undefined;
        assert.equal(await waitForProcessExit(pid), true, 'close() must terminate the child process');
      } finally {
        server?.close();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    },
  );

  it(
    'does not retry on a non-collision startup error',
    { skip: process.platform === 'win32' },
    async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-v2-fatal-'));
      const invocationsFile = path.join(tempDir, 'invocations.txt');
      try {
        const binary = writeFakeBinary(tempDir, 'opencode2', [
          'if [ "$1" = "--version" ]; then echo "2.4.6"; exit 0; fi',
          `printf '%s\\n' "$*" >> "${invocationsFile}"`,
          'echo "Invalid log level: bogus" >&2',
          'exit 1',
        ]);
        setEnv('AGENTIC_CODE_REVIEWERS_OPENCODE_V2_BIN', binary);

        await assert.rejects(
          createEmbeddedOpencodeV2Server({ hostname: '127.0.0.1', port: 4096, timeout: 10_000 }),
          /exited with code 1/,
        );

        const invocations = fs.readFileSync(invocationsFile, 'utf8').trim().split(/\r?\n/);
        assert.equal(invocations.length, 1);
        assert.match(invocations[0]!, /--port=4096/);
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    },
  );
});

describe('opencode-v2 log level normalization', () => {
  it('exposes exactly the legal v2 levels', () => {
    assert.deepEqual(
      [...OPENCODE_V2_LOG_LEVELS],
      ['all', 'trace', 'debug', 'info', 'warn', 'warning', 'error', 'fatal', 'none'],
    );
  });

  it('normalizes the env value regardless of case', () => {
    setEnv('AGENTIC_CODE_REVIEWERS_OPENCODE_LOG_LEVEL', 'WaRn');
    assert.equal(resolveOpencodeV2LogLevel(), 'warn');

    setEnv('AGENTIC_CODE_REVIEWERS_OPENCODE_LOG_LEVEL', 'ERROR');
    assert.equal(resolveOpencodeV2LogLevel(), 'error');
  });

  it('normalizes explicit values regardless of case', () => {
    for (const level of OPENCODE_V2_LOG_LEVELS) {
      assert.equal(resolveOpencodeV2LogLevel(level.toUpperCase()), level);
    }
    assert.equal(resolveOpencodeV2LogLevel('Warning'), 'warning');
  });

  it('falls back to the default level and emits a warning for an illegal value', () => {
    const warnings: string[] = [];

    const level = resolveOpencodeV2LogLevel('BOGUS', (message) => warnings.push(message));

    assert.equal(level, DEFAULT_OPENCODE_V2_LOG_LEVEL);
    assert.ok(OPENCODE_V2_LOG_LEVELS.includes(level));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /BOGUS/);
  });

  it('returns the default level for BOGUS without throwing', () => {
    assert.equal(resolveOpencodeV2LogLevel('BOGUS'), DEFAULT_OPENCODE_V2_LOG_LEVEL);
  });

  it('does not warn for legal values', () => {
    const warnings: string[] = [];
    resolveOpencodeV2LogLevel('INFO', (message) => warnings.push(message));
    assert.deepEqual(warnings, []);
  });
});

describe('opencode-v2 model selection', () => {
  it('defaults to the same model as the v1 adapter', () => {
    assert.equal(DEFAULT_OPENCODE_V2_MODEL, 'anthropic/claude-sonnet-4-6');
  });

  it('splits provider/model', () => {
    const selection = resolveOpencodeV2ModelSelection('anthropic/claude-sonnet-4-6');

    assert.equal(selection.providerID, 'anthropic');
    assert.equal(selection.modelID, 'claude-sonnet-4-6');
    assert.equal(selection.variant, undefined);
  });

  it('maps provider/model#variant onto the v2 model shape', () => {
    const selection = resolveOpencodeV2ModelSelection('anthropic/claude-sonnet-4-6#high');

    assert.equal(selection.providerID, 'anthropic');
    assert.equal(selection.modelID, 'claude-sonnet-4-6');
    assert.equal(selection.variant, 'high');
  });

  it('accepts a provider whose model id contains a slash', () => {
    const selection = resolveOpencodeV2ModelSelection('openrouter/anthropic/claude-3.5');

    assert.equal(selection.providerID, 'openrouter');
    assert.equal(selection.modelID, 'anthropic/claude-3.5');
  });

  it('rejects a model without provider', () => {
    assert.throws(() => resolveOpencodeV2ModelSelection('composer-2.5'), /Modelo opencode.*inválido/i);
  });

  it('assertOpencodeV2Model returns the trimmed model', () => {
    assert.equal(assertOpencodeV2Model(` ${DEFAULT_OPENCODE_V2_MODEL} `), DEFAULT_OPENCODE_V2_MODEL);
  });
});

describe('opencode-v2 session contract', () => {
  it('builds a location-scoped session input with model and variant', () => {
    const input = buildOpencodeV2SessionCreateInput({
      title: 'PR review',
      directory: '/repo',
      model: 'opencode-go/deepseek-v4-flash',
      variant: 'high',
    });

    assert.equal(input.title, 'PR review');
    assert.deepEqual(input.location, { directory: '/repo' });
    assert.deepEqual(input.model, {
      providerID: 'opencode-go',
      id: 'deepseek-v4-flash',
      variant: 'high',
    });
  });

  it('maps the provider/model#variant composite onto the session model', () => {
    const input = buildOpencodeV2SessionCreateInput({
      title: 'PR review',
      directory: '/repo',
      model: 'anthropic/claude-sonnet-4-6#high',
    });

    assert.deepEqual(input.model, {
      providerID: 'anthropic',
      id: 'claude-sonnet-4-6',
      variant: 'high',
    });
  });

  it('omits variant when neither the model nor the variant option defines it', () => {
    const input = buildOpencodeV2SessionCreateInput({
      title: 'PR review',
      directory: '/repo',
      model: 'anthropic/claude-sonnet-4-6',
    });

    assert.deepEqual(input.model, { providerID: 'anthropic', id: 'claude-sonnet-4-6' });
  });

  it('includes a trimmed agent in the session input when provided', () => {
    const input = buildOpencodeV2SessionCreateInput({
      title: 'PR review',
      directory: '/repo',
      model: 'anthropic/claude-sonnet-4-6',
      agent: '  explore  ',
    });

    assert.equal(input.agent, 'explore');
  });

  it('omits the agent when it is absent or blank', () => {
    for (const agent of [undefined, '', '   ']) {
      const input = buildOpencodeV2SessionCreateInput({
        title: 'PR review',
        directory: '/repo',
        model: 'anthropic/claude-sonnet-4-6',
        agent,
      });

      assert.equal('agent' in input, false, String(agent));
    }
  });

  it('builds the v2 session prompt input', () => {
    assert.deepEqual(buildOpencodeV2SessionPromptInput('ses_123', 'Review this PR'), {
      sessionID: 'ses_123',
      text: 'Review this PR',
    });
  });

  it('resolves the final assistant text and token metrics from the session context', () => {
    const turn = resolveOpencodeV2AssistantTurn([
      { type: 'user', id: 'user-1', content: [{ type: 'text', text: 'Review this PR' }] },
      {
        type: 'assistant',
        id: 'assistant-1',
        finish: 'stop',
        content: [
          { type: 'reasoning', text: 'internal reasoning' },
          { type: 'text', text: '{"reviews":[]}' },
        ],
        tokens: { input: 100, output: 50, reasoning: 7, cache: { read: 10, write: 5 } },
      },
    ]);

    assert.equal(turn.runId, 'assistant-1');
    assert.equal(turn.status, 'stop');
    assert.equal(turn.fullText, '{"reviews":[]}');
    assert.deepEqual(turn.metrics, {
      [ENGINE_METRIC_KEYS.inputTokens]: 100,
      [ENGINE_METRIC_KEYS.outputTokens]: 50,
      [ENGINE_METRIC_KEYS.totalTokens]: 150,
      [ENGINE_METRIC_KEYS.cacheReadTokens]: 10,
      [ENGINE_METRIC_KEYS.cacheWriteTokens]: 5,
    });
  });

  it('sums token metrics across all assistant messages in a multi-turn tool session', () => {
    const turn = resolveOpencodeV2AssistantTurn([
      { type: 'user', id: 'user-1', content: [{ type: 'text', text: 'Review this PR' }] },
      {
        type: 'assistant',
        id: 'assistant-1',
        finish: 'tool-calls',
        content: [{ type: 'tool', text: '' }],
        tokens: { input: 1200, output: 300, cache: { read: 100, write: 40 } },
      },
      { type: 'tool', id: 'tool-1', content: [{ type: 'text', text: 'tool output' }] },
      {
        type: 'assistant',
        id: 'assistant-2',
        finish: 'tool-calls',
        content: [{ type: 'tool', text: '' }],
        tokens: { input: 800, output: 150, cache: { read: 50, write: 10 } },
      },
      { type: 'tool', id: 'tool-2', content: [{ type: 'text', text: 'more output' }] },
      {
        type: 'assistant',
        id: 'assistant-3',
        finish: 'stop',
        content: [
          { type: 'reasoning', text: 'final reasoning' },
          { type: 'text', text: '{"reviews":[]}' },
        ],
        tokens: { input: 500, output: 80, cache: { read: 20, write: 5 } },
      },
    ]);

    assert.equal(turn.runId, 'assistant-3');
    assert.equal(turn.status, 'stop');
    assert.equal(turn.fullText, '{"reviews":[]}');
    assert.equal(turn.metrics[ENGINE_METRIC_KEYS.inputTokens], 2500);
    assert.equal(turn.metrics[ENGINE_METRIC_KEYS.outputTokens], 530);
    assert.equal(turn.metrics[ENGINE_METRIC_KEYS.totalTokens], 3030);
    assert.equal(turn.metrics[ENGINE_METRIC_KEYS.cacheReadTokens], 170);
    assert.equal(turn.metrics[ENGINE_METRIC_KEYS.cacheWriteTokens], 55);
  });

  it('ignores assistant turns without token metadata when summing multi-turn metrics', () => {
    const turn = resolveOpencodeV2AssistantTurn([
      { type: 'assistant', id: 'assistant-1', content: [{ type: 'text', text: 'first' }] },
      {
        type: 'assistant',
        id: 'assistant-2',
        finish: 'stop',
        content: [{ type: 'text', text: '{"reviews":[]}' }],
        tokens: { input: 40, output: 10 },
      },
    ]);

    assert.equal(turn.runId, 'assistant-2');
    assert.equal(turn.fullText, '{"reviews":[]}');
    assert.equal(turn.metrics[ENGINE_METRIC_KEYS.inputTokens], 40);
    assert.equal(turn.metrics[ENGINE_METRIC_KEYS.outputTokens], 10);
    assert.equal(turn.metrics[ENGINE_METRIC_KEYS.totalTokens], 50);
  });

  it('uses the last assistant message in the context', () => {
    const turn = resolveOpencodeV2AssistantTurn([
      { type: 'assistant', id: 'assistant-1', content: [{ type: 'text', text: 'first' }] },
      { type: 'assistant', id: 'assistant-2', content: [{ type: 'text', text: 'second' }] },
    ]);

    assert.equal(turn.runId, 'assistant-2');
    assert.equal(turn.fullText, 'second');
  });

  it('throws when the context has no assistant message', () => {
    assert.throws(() => resolveOpencodeV2AssistantTurn([]), /assistant/i);
  });

  it('throws with the provider error type and message from the assistant message', () => {
    assert.throws(
      () =>
        resolveOpencodeV2AssistantTurn([
          {
            type: 'assistant',
            id: 'assistant-1',
            error: { type: 'provider_error', message: 'rate limited' },
          },
        ]),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /provider_error/);
        assert.match(error.message, /rate limited/);
        return true;
      },
    );
  });

  it('throws when the assistant message finished with an error but has no error object', () => {
    assert.throws(
      () =>
        resolveOpencodeV2AssistantTurn([
          { type: 'assistant', id: 'assistant-1', finish: 'error' },
        ]),
      /assistant error: error — no detail/,
    );
  });
});

describe('opencode-v2 event mapping', () => {
  it('maps session.status to [status]', () => {
    const entry = mapOpencodeV2Event({
      type: 'session.status',
      data: { sessionID: 'ses_1', status: { type: 'busy' } },
    });

    assert.equal(entry?.tag, '[status]');
    assert.match(entry!.message, /busy/);
  });

  it('maps session.status retry details to [status]', () => {
    const entry = mapOpencodeV2Event({
      type: 'session.status',
      data: { sessionID: 'ses_1', status: { type: 'retry', attempt: 2, message: 'rate limited' } },
    });

    assert.equal(entry?.tag, '[status]');
    assert.match(entry!.message, /retry/);
    assert.match(entry!.message, /rate limited/);
  });

  it('maps session.idle to [status]', () => {
    const entry = mapOpencodeV2Event({
      type: 'session.idle',
      data: { sessionID: 'ses_1' },
    });

    assert.equal(entry?.tag, '[status]');
    assert.match(entry!.message, /idle/);
  });

  it('maps every tool lifecycle event to [tool]', () => {
    for (const type of ['session.tool.called', 'session.tool.success', 'session.tool.failed']) {
      const entry = mapOpencodeV2Event({
        type,
        data: { sessionID: 'ses_1', assistantMessageID: 'assistant-1', id: 'call-1' },
      });

      assert.equal(entry?.tag, '[tool]', type);
      assert.match(entry!.message, /call-1/, type);
    }
  });

  it('includes the tool name and safe target summary alongside the call ID', () => {
    const entry = mapOpencodeV2Event({
      type: 'session.tool.called',
      data: {
        sessionID: 'ses_1',
        id: 'call_abc123',
        tool: 'read',
        input: { filePath: 'src/git/diff-prompt.ts' },
      },
    });

    assert.equal(entry?.tag, '[tool]');
    const message = entry!.message;
    assert.equal(/[\r\n]/.test(message), false, 'tool log must stay single-line');
    assert.match(message, /^called\b/);
    assert.ok(message.includes('read'), message);
    assert.ok(message.includes('src/git/diff-prompt.ts'), message);
    assert.ok(message.includes('call_abc123'), message);
    assert.ok(
      message.indexOf('read') < message.indexOf('src/git/diff-prompt.ts') &&
        message.indexOf('src/git/diff-prompt.ts') < message.indexOf('call_abc123'),
      `expected tool, target, call ID order: ${message}`,
    );
  });

  it('falls back to data.name when data.tool is blank or non-string (CR-002 regression)', () => {
    const cases: Array<{ label: string; data: Record<string, unknown>; expected: string }> = [
      {
        label: 'empty tool string falls back to name',
        data: { sessionID: 'ses_1', id: 'c5', tool: '', name: 'grep', input: { pattern: 'foo' } },
        expected: 'called — grep (foo) [c5]',
      },
      {
        label: 'whitespace-only tool string falls back to name',
        data: { sessionID: 'ses_1', id: 'c6', tool: '  \n\t ', name: 'grep', input: { pattern: 'foo' } },
        expected: 'called — grep (foo) [c6]',
      },
      {
        label: 'non-string tool falls back to name',
        data: { sessionID: 'ses_1', id: 'c7', tool: 42, name: 'grep', input: { pattern: 'foo' } },
        expected: 'called — grep (foo) [c7]',
      },
      {
        label: 'non-blank tool still wins over name',
        data: { sessionID: 'ses_1', id: 'c8', tool: 'read', name: 'grep' },
        expected: 'called — read [c8]',
      },
      {
        label: 'both names blank yields the call ID fallback',
        data: { sessionID: 'ses_1', id: 'c9', tool: '', name: '  ' },
        expected: 'called — c9',
      },
    ];

    for (const { label, data, expected } of cases) {
      const entry = mapOpencodeV2Event({ type: 'session.tool.called', data });
      assert.equal(entry?.tag, '[tool]', label);
      assert.equal(entry?.message, expected, label);
    }
  });

  it('bounds multiline target metadata to 100 single-line characters and ignores unsafe fields', () => {
    const longPattern = 'p'.repeat(180) + '\nAPI_SECRET=do-not-log\n' + 'q'.repeat(180);
    const entry = mapOpencodeV2Event({
      type: 'session.tool.called',
      data: {
        sessionID: 'ses_1',
        id: 'call_long',
        name: 'grep',
        input: {
          pattern: longPattern,
          content: 'RAW_FILE_BODY_LEAK',
          token: 'SECRET_TOKEN_VALUE',
        },
      },
    });

    assert.equal(entry?.tag, '[tool]');
    const message = entry!.message;
    assert.equal(/[\r\n\u0000-\u001f]/.test(message), false, 'control chars and newlines must be stripped');
    assert.ok(message.includes('grep'), message);
    assert.ok(message.includes('call_long'), message);
    assert.ok(message.includes('p'.repeat(20)), message);
    assert.equal(message.includes('p'.repeat(101)), false, 'target preview must be truncated to 100 chars');
    assert.equal(message.includes('q'.repeat(20)), false, message);
    assert.equal(message.includes('API_SECRET'), false, message);
    assert.equal(message.includes('RAW_FILE_BODY_LEAK'), false, message);
    assert.equal(message.includes('SECRET_TOKEN_VALUE'), false, message);
    const parenthesized = message.match(/\(([^()]*)\)/);
    if (parenthesized) {
      assert.ok(
        parenthesized[1]!.length <= 100,
        `target summary must be at most 100 chars, got ${parenthesized[1]!.length}`,
      );
    } else {
      assert.ok(message.length <= 100 + 'grep'.length + 'call_long'.length + 32, message);
    }
  });

  it('extracts only the command basename from safe locator metadata', () => {
    const entry = mapOpencodeV2Event({
      type: 'session.tool.called',
      data: {
        sessionID: 'ses_1',
        id: 'call_bash',
        tool: 'bash',
        args: { command: '/usr/local/bin/node scripts/run.cjs' },
      },
    });

    assert.equal(entry?.tag, '[tool]');
    const message = entry!.message;
    assert.ok(message.includes('bash'), message);
    assert.ok(message.includes('node'), message);
    assert.ok(message.includes('call_bash'), message);
    assert.equal(message.includes('/usr/local/bin/node'), false, 'command basename only');
    assert.equal(/[\r\n]/.test(message), false);
  });

  it('falls back to the exact call ID line for every tool phase without tool or input metadata', () => {
    for (const type of ['session.tool.called', 'session.tool.success', 'session.tool.failed']) {
      const phase = type.slice('session.tool.'.length);
      const event = { type, data: { sessionID: 'ses_1', id: 'call_bare' } };

      assert.doesNotThrow(() => mapOpencodeV2Event(event), type);
      const entry = mapOpencodeV2Event(event);
      assert.equal(entry?.tag, '[tool]', type);
      assert.equal(entry?.message, `${phase} — call_bare`, type);
    }
  });

  it('falls back to the exact call ID when metadata is absent, blank, or unsafe-only', () => {
    const cases: Array<{ label: string; event: unknown; expected: string }> = [
      {
        label: 'no data',
        event: { type: 'session.tool.called' },
        expected: 'called — unknown',
      },
      {
        label: 'blank tool name and unsafe-only input',
        event: {
          type: 'session.tool.called',
          data: {
            sessionID: 'ses_1',
            id: 'call_unsafe',
            tool: '  \n\t ',
            input: {
              content: 'RAW_FILE_BODY_LEAK',
              token: 'SECRET_TOKEN_VALUE',
              path: 42,
              filePath: '   ',
            },
            args: ['not-a-record'],
          },
        },
        expected: 'called — call_unsafe',
      },
      {
        label: 'empty tool name and empty locator',
        event: {
          type: 'session.tool.success',
          data: { sessionID: 'ses_1', id: 'call_blank', name: '', args: { pattern: '\n\t' } },
        },
        expected: 'success — call_blank',
      },
      {
        label: 'non-string call ID',
        event: { type: 'session.tool.failed', data: { sessionID: 'ses_1', id: 123 } },
        expected: 'failed — unknown',
      },
    ];

    for (const { label, event, expected } of cases) {
      assert.doesNotThrow(() => mapOpencodeV2Event(event), label);
      const entry = mapOpencodeV2Event(event);
      assert.equal(entry?.tag, '[tool]', label);
      assert.equal(entry?.message, expected, label);
      assert.equal(/[\r\n\u0000-\u001f]/.test(entry!.message), false, label);
      assert.equal(entry!.message.includes('RAW_FILE_BODY_LEAK'), false, label);
      assert.equal(entry!.message.includes('SECRET_TOKEN_VALUE'), false, label);
    }
  });

  it('logs the exact call ID fallback through consumeOpencodeV2EventStream', async () => {
    const logs: string[] = [];
    const logger = new Logger(false);
    logger.info = (message: string) => {
      logs.push(message);
    };
    const client = {
      event: {
        subscribe: async function* () {
          yield { type: 'session.tool.called', data: { sessionID: 'ses_1', id: 'call_stream' } };
          yield { type: 'session.idle', data: { sessionID: 'ses_1' } };
        },
      },
    } as unknown as OpencodeV2EventStreamOptions['client'];

    await consumeOpencodeV2EventStream({
      client,
      sessionID: 'ses_1',
      directory: '/repo',
      logger,
      signal: AbortSignal.timeout(2_000),
      verbose: false,
      streamInactivityMs: 60_000,
    });

    assert.ok(logs.includes('[tool] called — call_stream'), logs.join('\n'));
  });

  it('maps session.reasoning.delta to [reasoning]', () => {
    const entry = mapOpencodeV2Event({
      type: 'session.reasoning.delta',
      data: { sessionID: 'ses_1', delta: 'thinking' },
    });

    assert.equal(entry?.tag, '[reasoning]');
    assert.equal(entry!.message, 'thinking');
  });

  it('maps session.text.delta to [assistant]', () => {
    const entry = mapOpencodeV2Event({
      type: 'session.text.delta',
      data: { sessionID: 'ses_1', delta: 'hello' },
    });

    assert.equal(entry?.tag, '[assistant]');
    assert.equal(entry!.message, 'hello');
  });

  it('ignores unrelated events', () => {
    assert.equal(mapOpencodeV2Event({ type: 'session.created', data: { sessionID: 'ses_1' } }), undefined);
    assert.equal(mapOpencodeV2Event({ type: 'server.connected' }), undefined);
    assert.equal(mapOpencodeV2Event(undefined), undefined);
  });
});

describe('opencode-v2 terminal failures', () => {
  it('formats an interrupted execution with the event reason', () => {
    const message = formatTerminalFailure({
      type: 'session.execution.interrupted',
      data: { reason: 'user cancelled' },
    });

    assert.match(message, /interrompida/i);
    assert.match(message, /user cancelled/);
  });

  it('formats a failed execution with the error type and message', () => {
    const message = formatTerminalFailure({
      type: 'session.execution.failed',
      data: { error: { type: 'provider_error', message: 'rate limited' } },
    });

    assert.match(message, /falhou/i);
    assert.match(message, /provider_error/);
    assert.match(message, /rate limited/);
  });
});

describe('opencode-v2 reasoning ended consumption', () => {
  async function runStream(
    events: unknown[],
    overrides: Partial<OpencodeV2EventStreamOptions> = {},
  ): Promise<{ stdout: string; logs: string[] }> {
    const writes: string[] = [];
    const originalWrite = process.stdout.write;
    const logs: string[] = [];
    const logger = new Logger(false);
    logger.info = (message: string) => logs.push(message);
    logger.warn = () => {};
    logger.error = () => {};
    const sessionID = overrides.sessionID ?? 'ses_1';
    const client = {
      event: {
        subscribe: async function* () {
          for (const event of events) yield event;
          yield { type: 'session.idle', data: { sessionID } };
        },
      },
    } as unknown as OpencodeV2EventStreamOptions['client'];

    process.stdout.write = ((chunk: string | Uint8Array) => {
      writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    }) as typeof process.stdout.write;
    try {
      await consumeOpencodeV2EventStream({
        client,
        sessionID,
        directory: '/repo',
        logger,
        signal: AbortSignal.timeout(5_000),
        verbose: false,
        streamInactivityMs: 60_000,
        ...overrides,
      });
    } finally {
      process.stdout.write = originalWrite;
    }
    return { stdout: writes.join(''), logs };
  }

  it('emits the full reasoning text once for an ended-only part (AC1)', async () => {
    const { stdout } = await runStream([
      {
        type: 'session.reasoning.ended',
        data: {
          sessionID: 'ses_1',
          assistantMessageID: 'msg_1',
          ordinal: 0,
          text: 'ended-only reasoning',
        },
      },
    ]);

    assert.equal(stdout.match(/\[reasoning\]/g)?.length ?? 0, 1, stdout);
    assert.match(stdout, /\[INFO\] \[reasoning\] ended-only reasoning\n$/);
  });

  it('emits ended-only reasoning when assistantMessageID is absent (AC1)', async () => {
    const { stdout } = await runStream([
      {
        type: 'session.reasoning.ended',
        data: { sessionID: 'ses_1', ordinal: 2, text: 'no assistantMessageID' },
      },
    ]);

    assert.equal(stdout.match(/\[reasoning\]/g)?.length ?? 0, 1, stdout);
    assert.match(stdout, /\[INFO\] \[reasoning\] no assistantMessageID\n$/);
  });

  it('emits only the unprinted suffix when deltas precede the ended text (AC2)', async () => {
    const { stdout } = await runStream([
      {
        type: 'session.reasoning.delta',
        data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, delta: 'a' },
      },
      {
        type: 'session.reasoning.delta',
        data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, delta: 'bc' },
      },
      {
        type: 'session.reasoning.ended',
        data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, text: 'abcdef' },
      },
    ]);

    assert.equal(stdout.match(/\[reasoning\]/g)?.length ?? 0, 1, stdout);
    assert.match(stdout, /\[INFO\] \[reasoning\] abcdef\n$/);
  });

  it('emits no extra reasoning when ended text diverges from accumulated deltas (AC2)', async () => {
    const { stdout } = await runStream([
      {
        type: 'session.reasoning.delta',
        data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, delta: 'abc' },
      },
      {
        type: 'session.reasoning.ended',
        data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, text: 'xyz' },
      },
    ]);

    assert.match(stdout, /\[INFO\] \[reasoning\] abc\n$/);
    assert.equal(stdout.includes('xyz'), false, stdout);
  });

  it('accumulates deltas per reasoning part key (AC2)', async () => {
    const { stdout } = await runStream([
      {
        type: 'session.reasoning.delta',
        data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, delta: 'alpha' },
      },
      {
        type: 'session.reasoning.delta',
        data: { sessionID: 'ses_1', assistantMessageID: 'msg_2', ordinal: 0, delta: 'beta' },
      },
      {
        type: 'session.reasoning.ended',
        data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, text: 'alphabet' },
      },
      {
        type: 'session.reasoning.ended',
        data: { sessionID: 'ses_1', assistantMessageID: 'msg_2', ordinal: 0, text: 'betagamma' },
      },
    ]);

    const printed = stdout
      .replace(/\[\d{4}-\d{2}-\d{2}T[^\]]+\] \[INFO\] \[reasoning\] /g, '')
      .replace(/\n/g, '');
    assert.equal(printed, 'alphabetabetgamma', stdout);
  });

  it('emits only the suffix when the delta carries assistantMessageID but the ended event does not (CR-001)', async () => {
    const { stdout } = await runStream([
      {
        type: 'session.reasoning.delta',
        data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, delta: 'abc' },
      },
      {
        type: 'session.reasoning.ended',
        data: { sessionID: 'ses_1', ordinal: 0, text: 'abcdef' },
      },
    ]);

    assert.equal(stdout.match(/\[reasoning\]/g)?.length ?? 0, 1, stdout);
    assert.match(stdout, /\[INFO\] \[reasoning\] abcdef\n$/);
  });

  it('emits only the suffix when the delta lacks assistantMessageID but the ended event carries it (CR-001)', async () => {
    const { stdout } = await runStream([
      {
        type: 'session.reasoning.delta',
        data: { sessionID: 'ses_1', ordinal: 0, delta: 'ab' },
      },
      {
        type: 'session.reasoning.delta',
        data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, delta: 'cd' },
      },
      {
        type: 'session.reasoning.ended',
        data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, text: 'abcdef' },
      },
    ]);

    assert.equal(stdout.match(/\[reasoning\]/g)?.length ?? 0, 1, stdout);
    assert.match(stdout, /\[INFO\] \[reasoning\] abcdef\n$/);
  });

  it('keeps parts whose ids collide under a colon-joined key separate (CR-001)', async () => {
    const { stdout } = await runStream([
      {
        type: 'session.reasoning.delta',
        data: { sessionID: 'ses_1', assistantMessageID: 'a:1', ordinal: 2, delta: 'AA' },
      },
      {
        type: 'session.reasoning.delta',
        data: { sessionID: 'ses_1', assistantMessageID: 'a', ordinal: '1:2', delta: 'BB' },
      },
      {
        type: 'session.reasoning.ended',
        data: { sessionID: 'ses_1', assistantMessageID: 'a:1', ordinal: 2, text: 'AA11' },
      },
      {
        type: 'session.reasoning.ended',
        data: { sessionID: 'ses_1', assistantMessageID: 'a', ordinal: '1:2', text: 'BB22' },
      },
    ]);

    const printed = stdout
      .replace(/\[\d{4}-\d{2}-\d{2}T[^\]]+\] \[INFO\] \[reasoning\] /g, '')
      .replace(/\n/g, '');
    assert.equal(printed, 'AABB1122', stdout);
  });

  it('emits an identical ended event delivered twice only once (CR-002)', async () => {
    const ended = {
      type: 'session.reasoning.ended',
      data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, text: 'replayed thought' },
    };
    const { stdout } = await runStream([ended, ended]);

    assert.equal(stdout.match(/\[reasoning\]/g)?.length ?? 0, 1, stdout);
    assert.equal(stdout.split('replayed thought').length - 1, 1, stdout);
  });

  it('suppresses a replayed ended event that arrives without assistantMessageID (CR-002)', async () => {
    for (const events of [
      [
        {
          type: 'session.reasoning.ended',
          data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, text: 'thought once' },
        },
        {
          type: 'session.reasoning.ended',
          data: { sessionID: 'ses_1', ordinal: 0, text: 'thought once' },
        },
      ],
      [
        {
          type: 'session.reasoning.ended',
          data: { sessionID: 'ses_1', ordinal: 0, text: 'thought once' },
        },
        {
          type: 'session.reasoning.ended',
          data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, text: 'thought once' },
        },
      ],
    ]) {
      const { stdout } = await runStream(events);
      assert.equal(stdout.match(/\[reasoning\]/g)?.length ?? 0, 1, stdout);
      assert.equal(stdout.split('thought once').length - 1, 1, stdout);
    }
  });

  it('still emits ended texts of distinct assistant parts sharing an ordinal (CR-002)', async () => {
    const { stdout } = await runStream([
      {
        type: 'session.reasoning.ended',
        data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, text: 'first thought' },
      },
      {
        type: 'session.reasoning.ended',
        data: { sessionID: 'ses_1', assistantMessageID: 'msg_2', ordinal: 0, text: 'second thought' },
      },
    ]);

    assert.equal(stdout.match(/\[reasoning\]/g)?.length ?? 0, 2, stdout);
    assert.match(stdout, /first thought/);
    assert.match(stdout, /second thought/);
  });

  it('emits identical texts of distinct assistant parts sharing an ordinal (CR-004)', async () => {
    const { stdout } = await runStream([
      {
        type: 'session.reasoning.ended',
        data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, text: 'thinking' },
      },
      {
        type: 'session.reasoning.ended',
        data: { sessionID: 'ses_1', assistantMessageID: 'msg_2', ordinal: 0, text: 'thinking' },
      },
    ]);

    assert.equal(stdout.match(/\[reasoning\]/g)?.length ?? 0, 2, stdout);
    assert.equal(stdout.split('thinking').length - 1, 2, stdout);
  });

  it('emits a no-assistant ended with different text after an identified ended (CR-004)', async () => {
    const { stdout } = await runStream([
      {
        type: 'session.reasoning.ended',
        data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, text: 'first thought' },
      },
      {
        type: 'session.reasoning.ended',
        data: { sessionID: 'ses_1', ordinal: 0, text: 'second thought' },
      },
    ]);

    assert.equal(stdout.match(/\[reasoning\]/g)?.length ?? 0, 2, stdout);
    assert.match(stdout, /first thought/);
    assert.match(stdout, /second thought/);
  });

  it('emits a distinct identified part after a no-assistant ended consumed a known part (CR-004)', async () => {
    const { stdout } = await runStream([
      {
        type: 'session.reasoning.delta',
        data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, delta: 'abc' },
      },
      {
        type: 'session.reasoning.ended',
        data: { sessionID: 'ses_1', ordinal: 0, text: 'abcdef' },
      },
      {
        type: 'session.reasoning.ended',
        data: { sessionID: 'ses_1', assistantMessageID: 'msg_2', ordinal: 0, text: 'abcdef' },
      },
    ]);

    assert.equal(stdout.match(/\[reasoning\]/g)?.length ?? 0, 2, stdout);
    const printed = stdout
      .replace(/\[\d{4}-\d{2}-\d{2}T[^\]]+\] \[INFO\] \[reasoning\] /g, '')
      .replace(/\n/g, '');
    assert.equal(printed, 'abcdefabcdef', stdout);
  });

  it('claims a session-only tombstone once so a later distinct part still emits (CR-004)', async () => {
    const { stdout } = await runStream([
      {
        type: 'session.reasoning.ended',
        data: { sessionID: 'ses_1', ordinal: 0, text: 'thought once' },
      },
      {
        type: 'session.reasoning.ended',
        data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, text: 'thought once' },
      },
      {
        type: 'session.reasoning.ended',
        data: { sessionID: 'ses_1', assistantMessageID: 'msg_2', ordinal: 0, text: 'thought once' },
      },
    ]);

    assert.equal(stdout.match(/\[reasoning\]/g)?.length ?? 0, 2, stdout);
    assert.equal(stdout.split('thought once').length - 1, 2, stdout);
  });

  it('does not borrow another part\'s accumulated prefix for a divergent ended text (CR-005)', async () => {
    const { stdout } = await runStream([
      {
        type: 'session.reasoning.delta',
        data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, delta: 'x' },
      },
      {
        type: 'session.reasoning.delta',
        data: { sessionID: 'ses_1', assistantMessageID: 'msg_2', ordinal: 0, delta: 'abc' },
      },
      {
        type: 'session.reasoning.ended',
        data: { sessionID: 'ses_1', assistantMessageID: 'msg_2', ordinal: 0, text: 'xyz' },
      },
    ]);

    const printed = stdout
      .replace(/\[\d{4}-\d{2}-\d{2}T[^\]]+\] \[INFO\] \[reasoning\] /g, '')
      .replace(/\n/g, '');
    assert.equal(printed, 'xabc', stdout);
    assert.equal(stdout.includes('xyz'), false, stdout);
  });

  it('emits an ended-only part in full while another part\'s deltas are pending (CR-005)', async () => {
    const { stdout } = await runStream([
      {
        type: 'session.reasoning.delta',
        data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, delta: 'abc' },
      },
      {
        type: 'session.reasoning.ended',
        data: { sessionID: 'ses_1', assistantMessageID: 'msg_2', ordinal: 0, text: 'abcdef' },
      },
      {
        type: 'session.reasoning.ended',
        data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, text: 'abc' },
      },
    ]);

    const printed = stdout
      .replace(/\[\d{4}-\d{2}-\d{2}T[^\]]+\] \[INFO\] \[reasoning\] /g, '')
      .replace(/\n/g, '');
    assert.equal(printed, 'abcabcdef', stdout);
  });

  it('suppresses delta and ended reasoning when streamReasoning is false (AC3)', async () => {
    const { stdout } = await runStream(
      [
        {
          type: 'session.reasoning.delta',
          data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, delta: 'hidden delta' },
        },
        {
          type: 'session.reasoning.ended',
          data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, text: 'hidden ended' },
        },
      ],
      { streamReasoning: false },
    );

    assert.equal(stdout.includes('[reasoning]'), false, stdout);
    assert.equal(stdout.includes('hidden delta'), false, stdout);
    assert.equal(stdout.includes('hidden ended'), false, stdout);
  });

  it('suppresses delta and ended reasoning for false env values (AC3)', async () => {
    for (const value of ['false', '0', 'off', 'no', ' FALSE ']) {
      setEnv('AGENTIC_CODE_REVIEWERS_OPENCODE_STREAM_REASONING', value);
      const { stdout } = await runStream([
        {
          type: 'session.reasoning.delta',
          data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, delta: 'hidden delta' },
        },
        {
          type: 'session.reasoning.ended',
          data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, text: 'hidden ended' },
        },
      ]);

      assert.equal(stdout.includes('[reasoning]'), false, `${value}: ${stdout}`);
      assert.equal(stdout.includes('hidden delta'), false, `${value}: ${stdout}`);
      assert.equal(stdout.includes('hidden ended'), false, `${value}: ${stdout}`);
    }
  });

  it('emits no reasoning header for empty or absent ended text and closes an open line (INV1)', async () => {
    for (const data of [
      { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, text: '' },
      { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0 },
    ]) {
      const emptyOnly = await runStream([{ type: 'session.reasoning.ended', data }]);
      assert.equal(emptyOnly.stdout.includes('[reasoning]'), false, JSON.stringify(data));
      assert.equal(emptyOnly.stdout, '', JSON.stringify(data));

      const afterDelta = await runStream([
        {
          type: 'session.reasoning.delta',
          data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, delta: 'partial' },
        },
        { type: 'session.reasoning.ended', data },
      ]);
      assert.equal(
        afterDelta.stdout.match(/\[reasoning\]/g)?.length ?? 0,
        1,
        afterDelta.stdout,
      );
      assert.match(afterDelta.stdout, /\[INFO\] \[reasoning\] partial\n$/);
    }
  });

  it('writes only data.text from ended events, never native or metadata records (INV2)', async () => {
    const { stdout, logs } = await runStream([
      {
        type: 'session.reasoning.ended',
        data: {
          sessionID: 'ses_1',
          assistantMessageID: 'msg_1',
          ordinal: 0,
          text: 'safe thought',
          native: { raw: 'NATIVE_SECRET_PAYLOAD' },
          metadata: { trace: 'METADATA_SECRET_PAYLOAD' },
        },
      },
    ]);

    assert.match(stdout, /\[INFO\] \[reasoning\] safe thought\n$/);
    assert.equal(stdout.includes('NATIVE_SECRET_PAYLOAD'), false, stdout);
    assert.equal(stdout.includes('METADATA_SECRET_PAYLOAD'), false, stdout);
    assert.equal(logs.join('\n').includes('NATIVE_SECRET_PAYLOAD'), false);
    assert.equal(logs.join('\n').includes('METADATA_SECRET_PAYLOAD'), false);
  });

  async function runOrderedStream(
    events: unknown[],
    overrides: Partial<OpencodeV2EventStreamOptions> = {},
  ): Promise<string> {
    const writes: string[] = [];
    const originalWrite = process.stdout.write;
    const sessionID = overrides.sessionID ?? 'ses_1';
    const logger = new Logger(false);
    logger.info = (message: string) => writes.push(`${message}\n`);
    logger.warn = () => {};
    logger.error = () => {};
    const client = {
      event: {
        subscribe: async function* () {
          for (const event of events) yield event;
          yield { type: 'session.idle', data: { sessionID } };
        },
      },
    } as unknown as OpencodeV2EventStreamOptions['client'];

    process.stdout.write = ((chunk: string | Uint8Array) => {
      writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    }) as typeof process.stdout.write;
    try {
      await consumeOpencodeV2EventStream({
        client,
        sessionID,
        directory: '/repo',
        logger,
        signal: AbortSignal.timeout(5_000),
        verbose: false,
        streamInactivityMs: 60_000,
        ...overrides,
      });
    } finally {
      process.stdout.write = originalWrite;
    }
    return writes.join('').replace(/\[\d{4}-\d{2}-\d{2}T[^\]]+\] /g, '');
  }

  it('closes an open reasoning line on session.reasoning.ended before a [tool] log (AC4)', async () => {
    const output = await runOrderedStream([
      {
        type: 'session.reasoning.delta',
        data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, delta: 'thinking' },
      },
      {
        type: 'session.reasoning.ended',
        data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, text: 'thinking' },
      },
      {
        type: 'session.tool.called',
        data: { sessionID: 'ses_1', id: 'call_1', tool: 'read' },
      },
    ]);

    assert.equal(
      output,
      '[INFO] [reasoning] thinking\n[tool] called — read [call_1]\n[status] idle\n',
    );
  });

  it('closes an open assistant line on session.text.ended before a [tool] log (AC4)', async () => {
    const output = await runOrderedStream(
      [
        {
          type: 'session.text.delta',
          data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, delta: 'hello' },
        },
        {
          type: 'session.text.ended',
          data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, text: 'hello' },
        },
        {
          type: 'session.tool.called',
          data: { sessionID: 'ses_1', id: 'call_1', tool: 'read' },
        },
      ],
      { verbose: true },
    );

    assert.equal(
      output,
      '[INFO] [assistant] hello\n[tool] called — read [call_1]\n[status] idle\n',
    );
  });

  it('closes an open assistant line on session.text.ended before the next [assistant] delta (AC4)', async () => {
    const { stdout } = await runStream(
      [
        {
          type: 'session.text.delta',
          data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, delta: 'first' },
        },
        {
          type: 'session.text.ended',
          data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, text: 'first' },
        },
        {
          type: 'session.text.delta',
          data: { sessionID: 'ses_1', assistantMessageID: 'msg_2', ordinal: 0, delta: 'second' },
        },
      ],
      { verbose: true },
    );

    assert.equal(stdout.match(/\[assistant\]/g)?.length ?? 0, 2, stdout);
    assert.match(stdout, /^\[[^\]]+\] \[INFO\] \[assistant\] first\n\[[^\]]+\] \[INFO\] \[assistant\] second\n$/);
  });

  it('emits no reasoning header on empty or absent ended text and only closes the open line (INV1, AC4)', async () => {
    for (const endedData of [
      { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, text: '' },
      { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0 },
    ]) {
      const standalone = await runOrderedStream([
        { type: 'session.reasoning.ended', data: endedData },
        { type: 'session.tool.called', data: { sessionID: 'ses_1', id: 'call_1', tool: 'read' } },
      ]);
      assert.equal(
        standalone,
        '[tool] called — read [call_1]\n[status] idle\n',
        JSON.stringify(endedData),
      );

      const afterDelta = await runOrderedStream([
        {
          type: 'session.reasoning.delta',
          data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, delta: 'partial' },
        },
        { type: 'session.reasoning.ended', data: endedData },
        { type: 'session.tool.called', data: { sessionID: 'ses_1', id: 'call_1', tool: 'read' } },
      ]);
      assert.equal(
        afterDelta,
        '[INFO] [reasoning] partial\n[tool] called — read [call_1]\n[status] idle\n',
        JSON.stringify(endedData),
      );
    }
  });

  it('ignores reasoning delta and ended events from another session (AC5)', async () => {
    const { stdout } = await runStream([
      {
        type: 'session.reasoning.delta',
        data: { sessionID: 'ses_other', assistantMessageID: 'msg_1', ordinal: 0, delta: 'other delta' },
      },
      {
        type: 'session.reasoning.ended',
        data: { sessionID: 'ses_other', assistantMessageID: 'msg_1', ordinal: 0, text: 'other ended' },
      },
      {
        type: 'session.reasoning.ended',
        data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, text: 'run reasoning' },
      },
    ]);

    assert.equal(stdout.match(/\[reasoning\]/g)?.length ?? 0, 1, stdout);
    assert.match(stdout, /\[INFO\] \[reasoning\] run reasoning\n$/);
    assert.equal(stdout.includes('other delta'), false, stdout);
    assert.equal(stdout.includes('other ended'), false, stdout);
  });

  it('ignores reasoning delta and ended events from another directory (AC5)', async () => {
    const { stdout } = await runStream([
      {
        type: 'session.reasoning.delta',
        location: { directory: '/other' },
        data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, delta: 'other dir delta' },
      },
      {
        type: 'session.reasoning.ended',
        location: { directory: '/other' },
        data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, text: 'other dir ended' },
      },
      {
        type: 'session.reasoning.ended',
        location: { directory: '/repo' },
        data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, text: 'run reasoning' },
      },
    ]);

    assert.equal(stdout.match(/\[reasoning\]/g)?.length ?? 0, 1, stdout);
    assert.match(stdout, /\[INFO\] \[reasoning\] run reasoning\n$/);
    assert.equal(stdout.includes('other dir delta'), false, stdout);
    assert.equal(stdout.includes('other dir ended'), false, stdout);
  });

  it('does not close the run session open line on ended events from another session or directory (AC5)', async () => {
    for (const foreign of [
      { type: 'session.reasoning.ended', data: { sessionID: 'ses_other', assistantMessageID: 'msg_1', ordinal: 0, text: 'other ended' } },
      { type: 'session.reasoning.ended', location: { directory: '/other' }, data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, text: 'other dir ended' } },
    ]) {
      const { stdout } = await runStream([
        {
          type: 'session.reasoning.delta',
          data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, delta: 'open ' },
        },
        foreign,
        {
          type: 'session.reasoning.delta',
          data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, delta: 'tail' },
        },
      ]);

      assert.equal(stdout.match(/\[reasoning\]/g)?.length ?? 0, 1, stdout);
      assert.match(stdout, /\[INFO\] \[reasoning\] open tail\n$/);
    }
  });

  it('streams delta-only reasoning exactly as before, with one header and no ended follow-up (AC6)', async () => {
    const { stdout } = await runStream([
      {
        type: 'session.reasoning.delta',
        data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, delta: 'think-' },
      },
      {
        type: 'session.reasoning.delta',
        data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, delta: 'ing deeper' },
      },
    ]);

    assert.equal(stdout.match(/\[reasoning\]/g)?.length ?? 0, 1, stdout);
    assert.match(stdout, /^\[[^\]]+\] \[INFO\] \[reasoning\] think-ing deeper\n$/);
  });

  it('keeps a delta-only reasoning line open across deltas until the next [tool] log (AC6)', async () => {
    const output = await runOrderedStream([
      {
        type: 'session.reasoning.delta',
        data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, delta: 'still ' },
      },
      {
        type: 'session.reasoning.delta',
        data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, delta: 'thinking' },
      },
      {
        type: 'session.tool.called',
        data: { sessionID: 'ses_1', id: 'call_1', tool: 'read' },
      },
    ]);

    assert.equal(
      output,
      '[INFO] [reasoning] still thinking\n[tool] called — read [call_1]\n[status] idle\n',
    );
  });

  it('emits exactly nothing for delta-only reasoning when streamReasoning is false (AC6)', async () => {
    const { stdout } = await runStream(
      [
        {
          type: 'session.reasoning.delta',
          data: { sessionID: 'ses_1', assistantMessageID: 'msg_1', ordinal: 0, delta: 'hidden delta-only' },
        },
      ],
      { streamReasoning: false },
    );

    assert.equal(stdout, '');
  });
});
