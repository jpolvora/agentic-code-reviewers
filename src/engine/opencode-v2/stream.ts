import { OpenCode, type OpenCodeClient } from '@opencode/client';
import { logAgentPromptBeforeSend } from '../../agent/log-prompt.js';
import type { ReviewerConfig } from '../../config.js';
import { ENV, env } from '../../env.js';
import type { Logger } from '../../logger.js';
import {
  closeAllOpencodeAgents,
  createOpencodeFetch,
  isHeadersTimeoutError,
  withAbortSignal,
} from '../opencode/fetch.js';
import { resolveServerLogEnabled } from '../opencode/server-config.js';
import {
  OpencodeV2StreamInactivityError,
  startOpencodeV2EventStream,
  type OpencodeV2Event,
} from './event-stream.js';
import {
  buildOpencodeV2AuthHeader,
  createEmbeddedOpencodeV2Server,
  type EmbeddedOpencodeV2Server,
} from './server.js';
import { buildOpencodeV2ServerConfig } from './server-config.js';
import {
  buildOpencodeV2SessionCreateInput,
  buildOpencodeV2SessionPromptInput,
  resolveOpencodeV2AssistantTurn,
} from './session.js';

export interface OpencodeV2RunResult {
  sessionId: string;
  runId: string;
  status: string;
  fullText: string;
  metrics: Record<string, number>;
}

export interface RunOpencodeV2Options {
  name: string;
  prompt: string;
  resumeSessionId?: string;
}

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_HOSTNAME = '127.0.0.1';
const DEFAULT_PORT = 4096;

function resolveTimeoutMs(config?: ReviewerConfig): number {
  // `loadConfig` owns the resolved timeout (preset or explicit override);
  // env/default remain the fallback for configs built outside `loadConfig`.
  if (config?.timeoutMs != null && Number.isFinite(config.timeoutMs) && config.timeoutMs > 0) {
    return config.timeoutMs;
  }
  const envValue = env.timeoutMs()?.trim();
  if (!envValue) return DEFAULT_TIMEOUT_MS;
  const parsed = Number(envValue);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_TIMEOUT_MS;
}

function resolveHostname(): string {
  return env.opencodeHostname()?.trim() || DEFAULT_HOSTNAME;
}

function resolvePort(): number {
  const raw = env.opencodePort()?.trim();
  if (!raw || raw.toLowerCase() === 'auto') return DEFAULT_PORT;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_PORT;
}

export function formatTerminalFailure(event: OpencodeV2Event): string {
  if (event.type === 'session.execution.interrupted') {
    const reason = event.data?.reason;
    const detail = typeof reason === 'string' && reason ? reason : 'sem detalhe';
    return `OpenCode v2: execução interrompida (${detail}).`;
  }

  const error = event.data?.error;
  const detail =
    error && typeof error === 'object'
      ? `${(error as { type?: string }).type ?? 'error'} — ${(error as { message?: string }).message ?? 'sem detalhe'}`
      : 'sem detalhe';
  return `OpenCode v2: execução falhou (${detail}).`;
}

export async function runOpencodeV2Stream(
  config: ReviewerConfig,
  options: RunOpencodeV2Options,
  logger: Logger,
): Promise<OpencodeV2RunResult> {
  logger.section(`Agente (OpenCode v2): ${options.name}`);

  const timeoutMs = resolveTimeoutMs(config);
  const hostname = resolveHostname();
  const port = resolvePort();
  const agent = env.opencodeAgent()?.trim() || undefined;
  const directory = config.repoRoot;

  logger.info(`Modelo (config): ${config.model}`);
  if (config.variant) {
    logger.info(`Variant: ${config.variant}`);
  }
  logger.info(`Agent: ${agent ?? 'default'}`);
  logger.info(`CWD: ${directory}`);
  logger.info(`Timeout: ${(timeoutMs / 1000).toFixed(0)}s`);
  logger.debug('Prompt length (chars):', options.prompt.length);

  logAgentPromptBeforeSend(logger, options.prompt);

  const abortController = new AbortController();
  let timedOut = false;
  const timeoutHandle = setTimeout(() => {
    timedOut = true;
    abortController.abort();
  }, timeoutMs);

  let server: EmbeddedOpencodeV2Server | undefined;
  let runClient: OpenCodeClient | undefined;
  let cleanupClient: OpenCodeClient | undefined;
  let sessionId: string | undefined;
  let eventStream: ReturnType<typeof startOpencodeV2EventStream> | undefined;
  let phase = 'bootstrap';

  try {
    const serverConfig = buildOpencodeV2ServerConfig(config.model, config, (message) =>
      logger.warn(message),
    );
    logger.info(
      `OpenCode v2: servidor embutido ${hostname}:${port} (log level: ${serverConfig.logLevel})`,
    );

    server = await createEmbeddedOpencodeV2Server({
      hostname,
      port,
      signal: abortController.signal,
      timeout: 30_000,
      config: serverConfig,
      logger,
      logServerOutput: resolveServerLogEnabled(),
    });
    logger.info(`OpenCode v2 server: ${server.url} (porta ${server.port})`);
    if (serverConfig.instructions?.length) {
      logger.info(`OpenCode v2 harness instructions: ${serverConfig.instructions.join(', ')}`);
    }

    const headers = { Authorization: buildOpencodeV2AuthHeader(server.password) };
    runClient = OpenCode.make({
      baseUrl: server.url,
      headers,
      fetch: createOpencodeFetch(timeoutMs, abortController.signal),
    });
    cleanupClient = OpenCode.make({
      baseUrl: server.url,
      headers,
      fetch: createOpencodeFetch(timeoutMs),
    });

    phase = 'session.create';
    const session = await runClient.session.create(
      buildOpencodeV2SessionCreateInput({
        title: options.name,
        directory,
        model: config.model,
        variant: config.variant,
        agent,
      }),
      { signal: abortController.signal },
    );
    sessionId = session.id;
    logger.info(`Sessão v2 criada: ${sessionId}`);

    phase = 'stream';
    let resolveTerminal!: (event: OpencodeV2Event) => void;
    const terminal = new Promise<OpencodeV2Event>((resolve) => {
      resolveTerminal = resolve;
    });

    eventStream = startOpencodeV2EventStream({
      client: runClient,
      sessionID: sessionId,
      directory,
      logger,
      signal: abortController.signal,
      verbose: config.verbose,
      fatalAbort: abortController,
      onTerminal: resolveTerminal,
    });

    await withAbortSignal(abortController.signal, eventStream.ready);

    phase = 'session.prompt';
    logger.info('Enviando prompt ao agente OpenCode v2 (aguarde — progresso via event stream)...');
    await runClient.session.prompt(
      buildOpencodeV2SessionPromptInput(sessionId, options.prompt),
      { signal: abortController.signal },
    );

    phase = 'execution';
    const finished = await withAbortSignal(abortController.signal, terminal);
    if (
      finished.type === 'session.execution.failed' ||
      finished.type === 'session.execution.interrupted'
    ) {
      throw new Error(formatTerminalFailure(finished));
    }

    phase = 'session.context';
    const context = await runClient.session.context(
      { sessionID: sessionId },
      { signal: abortController.signal },
    );
    const turn = resolveOpencodeV2AssistantTurn(context);

    if (!turn.fullText.trim()) {
      throw new Error(
        'OpenCode v2 retornou resposta vazia (nenhum text part na mensagem assistant).',
      );
    }

    logger.info('');
    logger.info(`Mensagem concluída: ${turn.status}`);

    return {
      sessionId,
      runId: turn.runId,
      status: turn.status,
      fullText: turn.fullText,
      metrics: turn.metrics,
    };
  } catch (error) {
    if (error instanceof OpencodeV2StreamInactivityError) {
      process.exitCode = 1;
      throw error;
    }

    if (timedOut) {
      throw new Error(
        `Timeout: agente OpenCode v2 excedeu ${(timeoutMs / 1000).toFixed(0)}s. ` +
          `Aumente ${ENV.TIMEOUT_MS} se necessário.`,
      );
    }

    if (isHeadersTimeoutError(error)) {
      throw new Error(
        `OpenCode v2 ${phase} excedeu o limite HTTP antes de responder. ` +
          `Aumente ${ENV.TIMEOUT_MS} (atual: ${timeoutMs}ms).`,
        { cause: error instanceof Error ? error : undefined },
      );
    }

    const detail = error instanceof Error ? error.message : String(error);
    if (/auth|unauthorized|401/i.test(detail)) {
      throw new Error(
        `OpenCode v2 ${phase}: falha de autenticação HTTP Basic (${detail}). ` +
          'O servidor v2 exige o header Authorization com opencode:<server password>.',
        { cause: error instanceof Error ? error : undefined },
      );
    }

    process.exitCode = 1;
    if (detail.startsWith('OpenCode v2')) {
      throw error instanceof Error ? error : new Error(detail);
    }
    throw new Error(`OpenCode v2 ${phase}: ${detail}`, {
      cause: error instanceof Error ? error : undefined,
    });
  } finally {
    clearTimeout(timeoutHandle);
    eventStream?.stop();

    if (cleanupClient && sessionId) {
      await cleanupClient.session.interrupt({ sessionID: sessionId }).catch(() => {});
      await cleanupClient.session.remove({ sessionID: sessionId }).catch(() => {});
    }

    server?.close();
    if (config.parallelChunks <= 1) {
      await closeAllOpencodeAgents().catch(() => {});
    }
  }
}
