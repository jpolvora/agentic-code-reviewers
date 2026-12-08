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
/** Portas sequenciais após a preferida antes de tentar uma porta efêmera. */
const PORT_ATTEMPTS = 10;
const OPENCODE_V2_FALLBACKS = ['opencode2', 'opencode'] as const;
/** Nunca propaga o token do servidor v2 para o log do runner. */
const SERVER_PASSWORD_LINE = /\bserver password\s+\S+/g;

/** Diretório default do instalador oficial; resolvido por chamada para isolar `HOME` em testes. */
function opencodeV2InstallBin(): string {
  return path.join(os.homedir(), '.opencode', 'bin');
}

function stopProcess(proc: ChildProcess): void {
  if (proc.exitCode !== null || proc.signalCode !== null) return;

  if (process.platform === 'win32' && proc.pid) {
    const out = spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true });
    if (!out.error && out.status === 0) return;
  }

  proc.kill();
}

/** Trims a captured server line and redacts the v2 `server password` token. */
export function redactOpencodeV2ServerLogLine(line: string): string {
  return line.trim().replace(SERVER_PASSWORD_LINE, 'server password ***');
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
      const redacted = redactOpencodeV2ServerLogLine(line);
      if (!redacted) continue;
      const message = `[opencode-v2-server] ${redacted}`;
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
  const installBin = opencodeV2InstallBin();
  return (
    `CLI OpenCode 2 não encontrado no PATH nem em ${installBin}. ` +
    `Defina ${ENV.OPENCODE_V2_BIN} apontando para o binário opencode2 ` +
    `ou instale via npm i -g @opencode/cli@latest (alternativa: opencode upgrade). ` +
    `Ordem de resolução: ${ENV.OPENCODE_V2_BIN}, ${OPENCODE_V2_FALLBACKS.join(', ')} no PATH, depois em ${installBin}.`
  );
}

/** Major reportado por `--version`; `0` quando o comando falha ou o output não é parseável. */
function readOpencodeV2MajorVersion(binary: string): number {
  const out = spawnSync(binary, ['--version'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10_000,
  });
  if (out.error || out.status !== 0) return 0;

  const version = out.stdout?.trim().split(/\r?\n/)[0]?.trim();
  const major = Number(version?.match(/(\d+)/)?.[1] ?? NaN);
  return Number.isFinite(major) ? major : 0;
}

function formatOpencodeV2VersionError(rejected: string[]): string {
  return (
    `OpenCode 2 CLI rejected: ${rejected.join(', ')}. ` +
    `"--version" must report major >= 2. ` +
    `Set ${ENV.OPENCODE_V2_BIN} to an OpenCode 2.x binary, or install with npm i -g @opencode/cli@latest ` +
    `(opencode2 on PATH or in ${opencodeV2InstallBin()}).`
  );
}

/** Resolve o executável do OpenCode 2 (env, PATH, install padrão), exigindo major >= 2. */
export function resolveOpencodeV2Binary(explicit?: string): string {
  const fromEnv = explicit?.trim() || env.opencodeV2Bin()?.trim();
  const rejected = new Set<string>();

  const accept = (binary: string): boolean => {
    const major = readOpencodeV2MajorVersion(binary);
    if (major >= 2) return true;
    rejected.add(`${binary} (detected major ${major})`);
    return false;
  };

  if (fromEnv && fs.existsSync(fromEnv) && accept(fromEnv)) return fromEnv;

  const whichCmd = process.platform === 'win32' ? 'where' : 'which';
  for (const name of OPENCODE_V2_FALLBACKS) {
    const which = spawnSync(whichCmd, [name], { encoding: 'utf8', windowsHide: true });
    const resolved = which.status === 0 ? which.stdout?.trim().split(/\r?\n/)[0]?.trim() : undefined;
    if (resolved && accept(resolved)) return resolved;
  }

  const installBin = opencodeV2InstallBin();
  const suffix = process.platform === 'win32' ? '.exe' : '';
  for (const name of OPENCODE_V2_FALLBACKS) {
    const installed = path.join(installBin, `${name}${suffix}`);
    if (fs.existsSync(installed) && accept(installed)) return installed;
  }

  if (rejected.size > 0) throw new Error(formatOpencodeV2VersionError([...rejected]));

  return fromEnv || 'opencode2';
}

type StartedOpencodeV2Server = {
  proc: ChildProcess;
  url: string;
  password: string;
  removeAbort(): void;
};

/** Uma única tentativa de spawn em uma porta; rejeita no exit/timeout com o output acumulado. */
async function startOnPort(
  binary: string,
  hostname: string,
  port: number,
  options: EmbeddedOpencodeV2ServerOptions,
): Promise<StartedOpencodeV2Server> {
  const timeout = options.timeout ?? 30_000;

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

    const onAbort = () => {
      stopProcess(proc);
      const reason = options.signal?.reason;
      fail(reason instanceof Error ? reason : new Error('OpenCode 2 server startup aborted'));
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) onAbort();

    removeAbort = () => options.signal?.removeEventListener('abort', onAbort);
  });

  try {
    const ready = await waitForReady;
    return { proc, ...ready, removeAbort: () => removeAbort() };
  } catch (error) {
    removeAbort();
    proc.stdout?.destroy();
    proc.stderr?.destroy();
    throw error;
  }
}

function isPortCollisionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /ServeError|EADDRINUSE|address already in use|is port .* in use/i.test(message);
}

/**
 * Sobe `opencode serve` (v2) e aguarda a URL e a senha do servidor.
 * Tenta a porta preferida, portas sequenciais e por fim uma porta efêmera (0),
 * repetindo apenas em falhas de colisão de porta. Rejeita outras falhas de imediato.
 */
export async function createEmbeddedOpencodeV2Server(
  options: EmbeddedOpencodeV2ServerOptions = {},
): Promise<EmbeddedOpencodeV2Server> {
  const hostname = options.hostname ?? '127.0.0.1';
  const preferredPort = options.port ?? DEFAULT_PORT;
  const binary = resolveOpencodeV2Binary();

  const ports: number[] = [];
  if (preferredPort > 0) {
    for (let offset = 0; offset <= PORT_ATTEMPTS; offset++) {
      ports.push(preferredPort + offset);
    }
  }
  ports.push(0);

  let lastError: Error | undefined;

  for (let index = 0; index < ports.length; index++) {
    const port = ports[index]!;

    if (options.signal?.aborted) {
      const reason = options.signal.reason;
      throw reason instanceof Error ? reason : new Error('OpenCode 2 server startup aborted');
    }

    try {
      const started = await startOnPort(binary, hostname, port, options);

      if (preferredPort > 0 && port !== preferredPort) {
        options.logger?.warn(
          `OpenCode v2: porta preferida ${preferredPort} indisponível; servidor embutido em ${started.url}`,
        );
      }

      if (options.logServerOutput && options.logger) {
        pipeServerLines(started.proc.stdout, 'info', options.logger);
        pipeServerLines(started.proc.stderr, 'warn', options.logger);
      }

      return {
        url: started.url,
        port: parseUrlPort(started.url),
        password: started.password,
        close() {
          started.removeAbort();
          stopProcess(started.proc);
          started.proc.stdout?.destroy();
          started.proc.stderr?.destroy();
        },
      };
    } catch (error) {
      if (!isPortCollisionError(error)) throw error;

      lastError = error instanceof Error ? error : new Error(String(error));
      const next = ports[index + 1];
      if (next !== undefined) {
        options.logger?.warn(
          `OpenCode v2: porta ${port} indisponível; tentando ${
            next === 0 ? 'porta efêmera' : `porta ${next}`
          }...`,
        );
      }
    }
  }

  throw new Error(
    `Não foi possível iniciar servidor OpenCode 2 embutido em ${hostname}: ${
      lastError?.message ?? 'todas as portas falharam'
    }`,
  );
}
