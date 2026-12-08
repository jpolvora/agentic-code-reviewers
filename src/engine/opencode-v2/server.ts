import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ENV, env } from '../../env.js';
import type { Logger } from '../../logger.js';
import { isOpencodeNotFoundError, parseUrlPort } from '../opencode/server.js';
import type { OpencodeV2ServerConfig } from './server-config.js';

export type EmbeddedOpencodeV2ServerOptions = {
  hostname?: string;
  /** Porta preferida (default 4096). `0` = porta livre do SO. */
  port?: number;
  timeout?: number;
  config?: OpencodeV2ServerConfig;
  logger?: Logger;
  signal?: AbortSignal;
  logServerOutput?: boolean;
};

export type EmbeddedOpencodeV2Server = {
  url: string;
  port: number;
  password: string;
  close(): void;
};

const DEFAULT_PORT = 4096;
const OPENCODE_V2_INSTALL_BIN = path.join(os.homedir(), '.opencode', 'bin');
const OPENCODE_V2_FALLBACKS = ['opencode2', 'opencode'] as const;

function stopProcess(proc: ChildProcess): void {
  if (proc.exitCode !== null || proc.signalCode !== null) return;

  if (process.platform === 'win32' && proc.pid) {
    const out = spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true });
    if (!out.error && out.status === 0) return;
  }

  proc.kill();
}

function pipeServerLines(
  stream: NodeJS.ReadableStream | null | undefined,
  level: 'info' | 'warn',
  logger: Logger,
): void {
  if (!stream) return;

  let buffer = '';
  stream.on('data', (chunk: Buffer | string) => {
    buffer += chunk.toString();
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const message = `[opencode-v2-server] ${trimmed}`;
      if (level === 'warn') {
        logger.warn(message);
      } else {
        logger.info(message);
      }
    }
  });
}

/** `server listening on <url>` (v2) e `opencode server listening on <url>` (v1). */
export function parseOpencodeV2ServerListenUrl(line: string): string | undefined {
  const match = line.match(/server listening on\s+(https?:\/\/\S+)/);
  return match?.[1];
}

/** `server password <token>` — o servidor v2 exige HTTP Basic. */
export function parseOpencodeV2ServerPassword(line: string): string | undefined {
  const match = line.match(/server password\s+(\S+)/);
  return match?.[1];
}

export function buildOpencodeV2AuthHeader(password: string): string {
  return `Basic ${Buffer.from(`opencode:${password}`, 'utf8').toString('base64')}`;
}

export function formatOpencodeV2NotFoundError(): string {
  return (
    `CLI OpenCode 2 não encontrado. Defina ${ENV.OPENCODE_V2_BIN} apontando para o binário opencode2 ` +
    `(install padrão: ${OPENCODE_V2_INSTALL_BIN}) ou instale via curl -fsSL https://opencode.ai/install | bash. ` +
    `Ordem de resolução: ${ENV.OPENCODE_V2_BIN}, ${OPENCODE_V2_FALLBACKS.join(', ')}.`
  );
}

/** Resolve o executável do OpenCode 2 (env, `opencode2`, depois `opencode`). */
export function resolveOpencodeV2Binary(explicit?: string): string {
  const fromEnv = explicit?.trim() || env.opencodeV2Bin()?.trim();
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;

  const whichCmd = process.platform === 'win32' ? 'where' : 'which';
  for (const name of OPENCODE_V2_FALLBACKS) {
    const which = spawnSync(whichCmd, [name], { encoding: 'utf8', windowsHide: true });
    const resolved = which.status === 0 ? which.stdout?.trim().split(/\r?\n/)[0]?.trim() : undefined;
    if (resolved) return resolved;
  }

  return fromEnv || 'opencode2';
}

/**
 * Sobe `opencode serve` (v2) e aguarda a URL e a senha do servidor.
 * Rejeita em exit/timeout com o output acumulado do processo.
 */
export async function createEmbeddedOpencodeV2Server(
  options: EmbeddedOpencodeV2ServerOptions = {},
): Promise<EmbeddedOpencodeV2Server> {
  const hostname = options.hostname ?? '127.0.0.1';
  const port = options.port ?? DEFAULT_PORT;
  const timeout = options.timeout ?? 30_000;
  const binary = resolveOpencodeV2Binary();

  const args = ['serve', `--hostname=${hostname}`, `--port=${port}`];
  if (options.config?.logLevel) {
    args.push(`--log-level=${options.config.logLevel}`);
  }

  const proc = spawn(binary, args, {
    env: {
      ...process.env,
      ...(options.config ? { OPENCODE_CONFIG_CONTENT: JSON.stringify(options.config) } : {}),
    },
    windowsHide: true,
  });

  let removeAbort = () => {};
  let onAbort = () => {};

  const waitForReady = new Promise<{ url: string; password: string }>((resolve, reject) => {
    let output = '';
    let settled = false;

    const fail = (error: Error | string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    };

    const withOutput = (message: string) =>
      output.trim() ? `${message}\nServer output: ${output.trim()}` : message;

    const timer = setTimeout(() => {
      stopProcess(proc);
      fail(
        withOutput(`Timeout waiting for OpenCode 2 server to start after ${timeout}ms`),
      );
    }, timeout);

    const onChunk = (chunk: Buffer | string) => {
      if (settled) return;
      output += chunk.toString();
      const url = parseOpencodeV2ServerListenUrl(output);
      const password = parseOpencodeV2ServerPassword(output);
      if (!url || !password) return;

      settled = true;
      clearTimeout(timer);
      resolve({ url, password });
    };

    proc.stdout?.on('data', onChunk);
    proc.stderr?.on('data', onChunk);

    proc.on('exit', (code) => {
      fail(withOutput(`OpenCode 2 server exited with code ${code}`));
    });

    proc.on('error', (error) => {
      if (isOpencodeNotFoundError(error)) {
        fail(formatOpencodeV2NotFoundError());
        return;
      }
      fail(error);
    });

    onAbort = () => {
      stopProcess(proc);
      const reason = options.signal?.reason;
      fail(reason instanceof Error ? reason : new Error('OpenCode 2 server startup aborted'));
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) onAbort();

    removeAbort = () => options.signal?.removeEventListener('abort', onAbort);
  });

  let ready: { url: string; password: string };
  try {
    ready = await waitForReady;
  } catch (error) {
    removeAbort();
    proc.stdout?.destroy();
    proc.stderr?.destroy();
    throw error;
  }

  if (options.logServerOutput && options.logger) {
    pipeServerLines(proc.stdout, 'info', options.logger);
    pipeServerLines(proc.stderr, 'warn', options.logger);
  }

  return {
    url: ready.url,
    port: parseUrlPort(ready.url),
    password: ready.password,
    close() {
      removeAbort();
      stopProcess(proc);
      proc.stdout?.destroy();
      proc.stderr?.destroy();
    },
  };
}
