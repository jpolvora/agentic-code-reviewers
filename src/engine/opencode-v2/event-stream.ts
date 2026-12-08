import type { OpenCodeClient } from '@opencode/client';
import { env } from '../../env.js';
import type { Logger } from '../../logger.js';
import { directoriesMatch, formatSessionStatus } from '../opencode/event-stream.js';

export type OpencodeV2Event = {
  type: string;
  location?: {
    directory?: string;
  };
  data?: Record<string, unknown>;
};

export type OpencodeV2LogEntry = {
  tag: '[status]' | '[tool]' | '[reasoning]' | '[assistant]';
  message: string;
};

export class OpencodeV2StreamInactivityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OpencodeV2StreamInactivityError';
  }
}

const DEFAULT_STREAM_INACTIVITY_MS = 600_000;
const DEFAULT_PROBE_MS = 300_000;
const TERMINAL_EVENT_TYPES = new Set([
  'session.idle',
  'session.execution.succeeded',
  'session.execution.failed',
  'session.execution.interrupted',
]);

function readEvent(raw: unknown): OpencodeV2Event | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const event = raw as Record<string, unknown>;
  if (typeof event.type !== 'string') return undefined;

  const data =
    event.data && typeof event.data === 'object'
      ? (event.data as Record<string, unknown>)
      : undefined;
  const location =
    event.location && typeof event.location === 'object'
      ? (event.location as Record<string, unknown>)
      : undefined;

  return {
    type: event.type,
    ...(location
      ? { location: { directory: typeof location.directory === 'string' ? location.directory : undefined } }
      : {}),
    ...(data ? { data } : {}),
  };
}

/** Mapeia o evento v2 para a linha de log (`tag`, `message`) usada pelo adapter v1. */
export function mapOpencodeV2Event(event: unknown): OpencodeV2LogEntry | undefined {
  const parsed = readEvent(event);
  if (!parsed) return undefined;

  const data = parsed.data ?? {};

  switch (parsed.type) {
    case 'session.status': {
      const status = data.status;
      if (!status || typeof status !== 'object') return undefined;
      return {
        tag: '[status]',
        message: formatSessionStatus(status as { type: string; message?: string; attempt?: number }),
      };
    }
    case 'session.idle':
      return { tag: '[status]', message: 'idle' };
    case 'session.tool.called':
    case 'session.tool.success':
    case 'session.tool.failed': {
      const callID = typeof data.id === 'string' ? data.id : 'unknown';
      return {
        tag: '[tool]',
        message: `${parsed.type.slice('session.tool.'.length)} — ${callID}`,
      };
    }
    case 'session.reasoning.delta': {
      if (typeof data.delta !== 'string') return undefined;
      return { tag: '[reasoning]', message: data.delta };
    }
    case 'session.text.delta': {
      if (typeof data.delta !== 'string') return undefined;
      return { tag: '[assistant]', message: data.delta };
    }
    default:
      return undefined;
  }
}

export type OpencodeV2EventStreamOptions = {
  client: OpenCodeClient;
  sessionID: string;
  directory: string;
  logger: Logger;
  signal: AbortSignal;
  /** `[assistant]` deltas só com verbose (paridade com o v1). */
  verbose: boolean;
  /** `[reasoning]` deltas (default: env / true). */
  streamReasoning?: boolean;
  /** Aborta o run principal quando o watchdog detecta servidor morto. */
  fatalAbort?: AbortController;
  /** Janela sem eventos antes de sondar o servidor (default 600000ms). */
  streamInactivityMs?: number;
  /** Timeout da sonda de saúde (default 300000ms). */
  probeMs?: number;
  onTerminal?: (event: OpencodeV2Event) => void;
  onReady?: () => void;
  onStartupError?: (error: unknown) => void;
};

function resolvePositiveMs(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}

function resolveStreamReasoning(value: boolean | undefined): boolean {
  if (value !== undefined) return value;
  const raw = env.opencodeStreamReasoning()?.trim().toLowerCase();
  if (!raw) return true;
  return !['false', '0', 'off', 'no'].includes(raw);
}

function belongsToSession(event: OpencodeV2Event, sessionID: string): boolean {
  return event.data?.sessionID === sessionID;
}

type StreamState = { last: 'assistant' | 'reasoning' | 'other' };

function writeStreamDelta(
  state: StreamState,
  tag: '[reasoning]' | '[assistant]',
  message: string,
): void {
  const stream = tag === '[assistant]' ? 'assistant' : 'reasoning';
  if (state.last !== stream) {
    if (state.last !== 'other') process.stdout.write('\n');
    process.stdout.write(`[${new Date().toISOString()}] [INFO] ${tag} `);
    state.last = stream;
  }
  process.stdout.write(message);
}

function finishStreamLine(state: StreamState): void {
  if (state.last !== 'other') {
    process.stdout.write('\n');
    state.last = 'other';
  }
}

type HealthWatchdog = {
  touch: () => void;
  dispose: () => void;
};

function createWatchdog(
  options: OpencodeV2EventStreamOptions,
  abort: AbortController,
  signal: AbortSignal,
): HealthWatchdog {
  const inactivityMs = resolvePositiveMs(options.streamInactivityMs, DEFAULT_STREAM_INACTIVITY_MS);
  const probeMs = resolvePositiveMs(options.probeMs, DEFAULT_PROBE_MS);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let probing = false;

  const clear = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const failServerGone = () => {
    const error = new OpencodeV2StreamInactivityError(
      `OpenCode v2: server gone — servidor não responde após ${Math.round(inactivityMs / 1000)}s ` +
        'sem eventos no stream',
    );
    options.fatalAbort?.abort(error);
    abort.abort(error);
  };

  const schedule = () => {
    clear();
    if (signal.aborted) return;
    timer = setTimeout(() => void probe(), inactivityMs);
  };

  const probe = async () => {
    if (signal.aborted || probing) return;
    probing = true;
    try {
      const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(probeMs)]);
      let healthy = true;
      try {
        await options.client.location.get(
          { location: { directory: options.directory } },
          { signal: probeSignal },
        );
      } catch {
        healthy = false;
      }
      if (signal.aborted) return;

      if (healthy) {
        options.logger.info(
          `OpenCode v2: sem eventos há ${Math.round(inactivityMs / 1000)}s, servidor OK (busy) — aguardando...`,
        );
        schedule();
        return;
      }

      options.logger.error(
        `OpenCode v2: sem eventos há ${Math.round(inactivityMs / 1000)}s e health probe falhou — encerrando stream`,
      );
      failServerGone();
    } finally {
      probing = false;
    }
  };

  schedule();

  return { touch: schedule, dispose: clear };
}

async function rejectPermission(
  options: OpencodeV2EventStreamOptions,
  event: OpencodeV2Event,
): Promise<void> {
  const data = event.data ?? {};
  const requestID = typeof data.id === 'string' ? data.id : undefined;
  const sessionID = typeof data.sessionID === 'string' ? data.sessionID : options.sessionID;
  const action = typeof data.action === 'string' ? data.action : 'unknown';

  if (!requestID) {
    options.logger.warn('[permission] evento sem requestID; ignorado');
    return;
  }

  options.logger.info(`[permission] ${action} — auto-reject`);
  try {
    await options.client.permission.reply({ sessionID, requestID, decision: 'reject' });
  } catch (error) {
    options.logger.warn(
      `[permission] falha ao rejeitar: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export async function consumeOpencodeV2EventStream(
  options: OpencodeV2EventStreamOptions,
): Promise<void> {
  const abort = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, abort.signal]) : abort.signal;
  const watchdog = createWatchdog(options, abort, signal);
  const streamState: StreamState = { last: 'other' };
  let ready = false;

  try {
    const events = options.client.event.subscribe({
      signal,
      onActivity: () => watchdog.touch(),
    });

    for await (const raw of events) {
      if (signal.aborted) break;
      watchdog.touch();

      if (!ready) {
        ready = true;
        options.onReady?.();
      }

      const event = readEvent(raw);
      if (!event) continue;

      if (event.location?.directory && !directoriesMatch(event.location.directory, options.directory)) {
        continue;
      }

      if (event.type === 'permission.asked') {
        if (belongsToSession(event, options.sessionID)) {
          void rejectPermission(options, event);
        }
        continue;
      }

      if (!belongsToSession(event, options.sessionID)) continue;

      if (TERMINAL_EVENT_TYPES.has(event.type)) {
        options.onTerminal?.(event);
      }

      const entry = mapOpencodeV2Event(event);
      if (!entry) continue;

      if (entry.tag === '[reasoning]' && !resolveStreamReasoning(options.streamReasoning)) continue;
      if (entry.tag === '[assistant]' && !options.verbose) continue;

      if (entry.tag === '[reasoning]' || entry.tag === '[assistant]') {
        writeStreamDelta(streamState, entry.tag, entry.message);
        continue;
      }

      finishStreamLine(streamState);
      options.logger.info(`${entry.tag} ${entry.message}`);
    }

    if (!signal.aborted) {
      options.logger.warn('OpenCode v2 event stream encerrado pelo servidor');
    }
    if (!ready) {
      options.onStartupError?.(new Error('OpenCode v2 event stream encerrado antes do primeiro evento'));
    }

    const reason = abort.signal.reason;
    if (reason instanceof OpencodeV2StreamInactivityError) {
      throw reason;
    }
  } catch (error) {
    if (!ready) {
      options.onStartupError?.(error);
    }
    throw error;
  } finally {
    watchdog.dispose();
    finishStreamLine(streamState);
  }
}

export type OpencodeV2EventStreamHandle = {
  /** Resolve no primeiro evento (`server.connected`) — evita perder eventos do prompt. */
  ready: Promise<void>;
  stop(): void;
};

export function startOpencodeV2EventStream(
  options: OpencodeV2EventStreamOptions,
): OpencodeV2EventStreamHandle {
  const controller = new AbortController();
  const linkedSignal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;

  let settled = false;
  let resolveReady!: () => void;
  let rejectReady!: (error: unknown) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  ready.catch(() => {});

  const settle = (error?: unknown) => {
    if (settled) return;
    settled = true;
    if (error === undefined) {
      resolveReady();
    } else {
      rejectReady(error);
    }
  };

  const task = consumeOpencodeV2EventStream({
    ...options,
    signal: linkedSignal,
    onReady: () => settle(),
    onStartupError: (error) => settle(error),
    onTerminal: options.onTerminal,
  }).catch((error) => {
    settle(error);
    if (controller.signal.aborted) return;

    if (error instanceof OpencodeV2StreamInactivityError) {
      options.logger.error(error.message);
      options.fatalAbort?.abort(error);
      return;
    }

    if (linkedSignal.aborted) return;
    options.logger.warn(
      `OpenCode v2 event stream encerrado: ${error instanceof Error ? error.message : String(error)}`,
    );
  });

  return {
    ready,
    stop() {
      controller.abort();
      void task;
    },
  };
}
