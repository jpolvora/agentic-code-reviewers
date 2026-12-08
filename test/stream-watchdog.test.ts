import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  DEFAULT_STREAM_INACTIVITY_MS,
  DEFAULT_STREAM_PROBE_MS,
  createOpencodeStreamGoneError,
  formatOpencodeStreamBusyLog,
  resolveStreamInactivityMs,
  resolveStreamProbeMs,
} from '../src/engine/stream-watchdog.js';
import {
  OpencodeV2StreamEndedError,
  OpencodeV2StreamInactivityError,
  consumeOpencodeV2EventStream,
  startOpencodeV2EventStream,
} from '../src/engine/opencode-v2/event-stream.js';

const INACTIVITY_ENV = 'AGENTIC_CODE_REVIEWERS_OPENCODE_STREAM_INACTIVITY_MS';
const PROBE_ENV = 'AGENTIC_CODE_REVIEWERS_OPENCODE_STREAM_PROBE_MS';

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

type LoggerStub = {
  messages: string[];
  logger: {
    debug(message: string): void;
    info(message: string): void;
    warn(message: string): void;
    error(message: string): void;
  };
};

function createLoggerStub(): LoggerStub {
  const messages: string[] = [];
  return {
    messages,
    logger: {
      debug: (message) => messages.push(message),
      info: (message) => messages.push(message),
      warn: (message) => messages.push(message),
      error: (message) => messages.push(message),
    },
  };
}

/** Async iterable that never emits and only settles when its abort signal fires. */
function silentEventStream(signal: AbortSignal): AsyncIterable<never> {
  return {
    async *[Symbol.asyncIterator]() {
      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve();
          return;
        }
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
    },
  };
}

/** Async iterable that yields the provided events and then ends or throws. */
function finiteEventStream(events: unknown[], error?: Error): AsyncIterable<unknown> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const event of events) {
        yield event;
      }
      if (error) throw error;
    },
  };
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error(`condition not met within ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('stream watchdog defaults and env overrides', () => {
  it('exposes the 600000ms inactivity and 300000ms probe defaults', () => {
    assert.equal(DEFAULT_STREAM_INACTIVITY_MS, 600_000);
    assert.equal(DEFAULT_STREAM_PROBE_MS, 300_000);
  });

  it('reads the inactivity window from AGENTIC_CODE_REVIEWERS_OPENCODE_STREAM_INACTIVITY_MS', () => {
    setEnv(INACTIVITY_ENV, '120000');
    assert.equal(resolveStreamInactivityMs(), 120_000);
  });

  it('prefers a positive explicit inactivity override over the env value', () => {
    setEnv(INACTIVITY_ENV, '120000');
    assert.equal(resolveStreamInactivityMs(45_000), 45_000);
  });

  it('falls back to the inactivity default for empty or invalid values', () => {
    for (const value of [undefined, '', '   ', 'abc', '0', '-1']) {
      setEnv(INACTIVITY_ENV, value);
      assert.equal(resolveStreamInactivityMs(), DEFAULT_STREAM_INACTIVITY_MS, String(value));
    }
    assert.equal(resolveStreamInactivityMs(0), DEFAULT_STREAM_INACTIVITY_MS);
    assert.equal(resolveStreamInactivityMs(-1), DEFAULT_STREAM_INACTIVITY_MS);
  });

  it('reads the probe timeout from AGENTIC_CODE_REVIEWERS_OPENCODE_STREAM_PROBE_MS', () => {
    setEnv(PROBE_ENV, '90000');
    assert.equal(resolveStreamProbeMs(), 90_000);
  });

  it('prefers a positive explicit probe override over the env value', () => {
    setEnv(PROBE_ENV, '90000');
    assert.equal(resolveStreamProbeMs(15_000), 15_000);
  });

  it('falls back to the probe default for empty or invalid values', () => {
    for (const value of [undefined, '', '   ', 'abc', '0', '-1']) {
      setEnv(PROBE_ENV, value);
      assert.equal(resolveStreamProbeMs(), DEFAULT_STREAM_PROBE_MS, String(value));
    }
    assert.equal(resolveStreamProbeMs(0), DEFAULT_STREAM_PROBE_MS);
    assert.equal(resolveStreamProbeMs(-1), DEFAULT_STREAM_PROBE_MS);
  });
});

describe('stream watchdog messages', () => {
  it('formats a busy log line', () => {
    const message = formatOpencodeStreamBusyLog(600_000);
    assert.equal(typeof message, 'string');
    assert.match(message, /busy/i);
  });

  it('creates a server gone error with the same typed error used by the v2 stream', () => {
    const error = createOpencodeStreamGoneError(600_000);
    assert.ok(error instanceof Error);
    assert.ok(error instanceof OpencodeV2StreamInactivityError);
    assert.equal(error.name, 'OpencodeV2StreamInactivityError');
    assert.match(error.message, /server gone/i);
  });
});

describe('v2 stream watchdog behavior (fake client, short windows)', () => {
  it('keeps waiting and logs busy while the health probe succeeds', { timeout: 5_000 }, async () => {
    const abortController = new AbortController();
    const { logger, messages } = createLoggerStub();
    let probes = 0;

    const client = {
      location: {
        get: async () => {
          probes += 1;
          return { directory: '/repo' };
        },
      },
      event: {
        subscribe: ({ signal }: { signal: AbortSignal }) => silentEventStream(signal),
      },
    };

    const task = consumeOpencodeV2EventStream({
      client: client as never,
      sessionID: 'ses_1',
      directory: '/repo',
      logger: logger as never,
      signal: abortController.signal,
      verbose: true,
      streamInactivityMs: 10,
      probeMs: 1_000,
    });

    try {
      await waitFor(() => messages.some((message) => /busy/i.test(message)), 2_000);
    } finally {
      abortController.abort();
    }

    await task;
    assert.ok(probes >= 1);
    assert.ok(messages.some((message) => /busy/i.test(message)));
  });

  it('aborts with a server gone error when the health probe fails', { timeout: 5_000 }, async () => {
    const { logger } = createLoggerStub();
    const fatalAbort = new AbortController();

    const client = {
      location: {
        get: async () => {
          throw new Error('ECONNREFUSED');
        },
      },
      event: {
        subscribe: ({ signal }: { signal: AbortSignal }) => silentEventStream(signal),
      },
    };

    await assert.rejects(
      consumeOpencodeV2EventStream({
        client: client as never,
        sessionID: 'ses_1',
        directory: '/repo',
        logger: logger as never,
        signal: new AbortController().signal,
        verbose: true,
        streamInactivityMs: 10,
        probeMs: 1_000,
        fatalAbort,
      }),
      (error: unknown) => {
        assert.ok(error instanceof OpencodeV2StreamInactivityError);
        assert.match((error as Error).message, /server gone/i);
        return true;
      },
    );

    assert.equal(fatalAbort.signal.aborted, true);
  });

  it(
    'rejects and aborts fatalAbort when the stream ends after ready without a terminal event',
    { timeout: 5_000 },
    async () => {
      const { logger } = createLoggerStub();
      const fatalAbort = new AbortController();

      const client = {
        event: {
          subscribe: () => finiteEventStream([{ type: 'server.connected' }]),
        },
      };

      await assert.rejects(
        consumeOpencodeV2EventStream({
          client: client as never,
          sessionID: 'ses_1',
          directory: '/repo',
          logger: logger as never,
          signal: new AbortController().signal,
          verbose: true,
          streamInactivityMs: 60_000,
          fatalAbort,
        }),
        (error: unknown) => {
          assert.ok(error instanceof OpencodeV2StreamEndedError);
          assert.match((error as Error).message, /before a terminal event/i);
          return true;
        },
      );

      assert.equal(fatalAbort.signal.aborted, true);
    },
  );

  it('rejects and aborts fatalAbort when the stream throws after ready', { timeout: 5_000 }, async () => {
    const { logger } = createLoggerStub();
    const client = {
      event: {
        subscribe: () =>
          finiteEventStream([{ type: 'server.connected' }], new Error('ECONNRESET')),
      },
    };

    const options = {
      client: client as never,
      sessionID: 'ses_1',
      directory: '/repo',
      logger: logger as never,
      signal: new AbortController().signal,
      verbose: true,
      streamInactivityMs: 60_000,
    };

    await assert.rejects(consumeOpencodeV2EventStream({ ...options }), /ECONNRESET/);

    const fatalAbort = new AbortController();
    const handle = startOpencodeV2EventStream({ ...options, fatalAbort });
    await handle.ready;
    await waitFor(() => fatalAbort.signal.aborted, 1_000);

    assert.equal(fatalAbort.signal.aborted, true);
    assert.match(String((fatalAbort.signal.reason as Error).message), /ECONNRESET/);
  });
});
