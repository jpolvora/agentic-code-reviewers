import {
  createOpencodeClient,
  type AssistantMessage,
  type OpencodeClient,
  type Part,
} from '@opencode-ai/sdk';
import { logAgentPromptBeforeSend } from '../../agent/log-prompt.js';
import type { ReviewerConfig } from '../../config.js';
import { env, ENV } from '../../env.js';
import type { Logger } from '../../logger.js';
import { ENGINE_METRIC_KEYS, EMPTY_METRICS } from '../types.js';
import { startOpencodeEventStream, OpencodeStreamInactivityError } from './event-stream.js';
import { type OpencodeModelSelection, resolveOpencodeModelSelection } from './model.js';
import {
  buildSessionPromptBody,
  shouldFallbackSessionPromptWithoutModel,
} from './prompt-body.js';
import { buildOpencodeServerConfig, resolveServerLogEnabled } from './server-config.js';
import { createEmbeddedOpencodeServer } from './server.js';
import {
  EMPTY_ASSISTANT_TEXT_CONTINUATION,
  extractTextFromParts,
  formatIncompleteAssistantDiagnostics,
  mergeAssistantMetrics,
  resolveIncompleteAssistantTurn,
} from './assistant-text.js';
import {
  closeAllOpencodeAgents,
  createOpencodeFetch,
  isHeadersTimeoutError,
  withAbortSignal,
} from './fetch.js';

export interface OpencodeRunResult {
  sessionId: string;
  runId: string;
  status: string;
  fullText: string;
  metrics: Record<string, number>;
}

export interface RunOpencodeOptions {
  name: string;
  prompt: string;
  resumeSessionId?: string;
}

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_HOSTNAME = '127.0.0.1';
const DEFAULT_PORT = 4096;
const DEFAULT_AGENT = 'explore';

type OpencodeRuntime = {
  client: OpencodeClient;
  /** Cliente sem runSignal — operações de cleanup após timeout/abort. */
  cleanupClient: OpencodeClient;
  close: () => void;
};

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

function resolveServerUrl(): string | undefined {
  const raw = env.opencodeUrl()?.trim();
  return raw || undefined;
}

function resolveHostname(): string {
  return env.opencodeHostname()?.trim() || DEFAULT_HOSTNAME;
}

function resolvePort(): number {
  const raw = env.opencodePort()?.trim();
  if (!raw || raw.toLowerCase() === 'auto') return DEFAULT_PORT;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_PORT;
  return parsed;
}

function resolveAgentName(): string {
  return env.opencodeAgent()?.trim() || DEFAULT_AGENT;
}

function assertResponseData<T>(result: { data?: T; error?: unknown }, context: string): T {
  if (result.error) {
    throw new Error(`${context}: ${JSON.stringify(result.error)}`);
  }
  if (result.data === undefined) {
    throw new Error(`${context}: resposta vazia do servidor OpenCode`);
  }
  return result.data;
}

function logToolParts(parts: Part[], logger: Logger): void {
  for (const part of parts) {
    if (part.type === 'tool') {
      logger.info(`[tool] ${part.tool} — ${part.state.status}`);
    }
  }
}

function assistantMessageToMetrics(info: AssistantMessage): Record<string, number> {
  const tokens = info.tokens;
  if (!tokens || (tokens.input === 0 && tokens.output === 0)) {
    return { ...EMPTY_METRICS };
  }

  const metrics: Record<string, number> = {
    [ENGINE_METRIC_KEYS.inputTokens]: tokens.input,
    [ENGINE_METRIC_KEYS.outputTokens]: tokens.output,
    [ENGINE_METRIC_KEYS.totalTokens]: tokens.input + tokens.output,
  };

  if (tokens.cache.read > 0) {
    metrics[ENGINE_METRIC_KEYS.cacheReadTokens] = tokens.cache.read;
  }
  if (tokens.cache.write > 0) {
    metrics[ENGINE_METRIC_KEYS.cacheWriteTokens] = tokens.cache.write;
  }

  return metrics;
}

async function createRuntime(
  config: ReviewerConfig,
  model: string,
  timeoutMs: number,
  signal: AbortSignal,
  logger: Logger,
): Promise<OpencodeRuntime> {
  const directory = config.repoRoot;
  const externalUrl = resolveServerUrl();
  const runFetch = createOpencodeFetch(timeoutMs, signal);
  const cleanupFetch = createOpencodeFetch(timeoutMs);

  if (externalUrl) {
    logger.info(`OpenCode: conectando ao servidor existente em ${externalUrl}`);
    logger.info(
      'OpenCode harness: AGENTS.md/opencode.json nativos do repo + prompt do runner (sem inject via OPENCODE_CONFIG_CONTENT)',
    );
    return {
      client: createOpencodeClient({ baseUrl: externalUrl, directory, fetch: runFetch }),
      cleanupClient: createOpencodeClient({ baseUrl: externalUrl, directory, fetch: cleanupFetch }),
      close: () => {},
    };
  }

  const hostname = resolveHostname();
  const port = resolvePort();
  logger.info(
    port === 0
      ? `OpenCode: servidor embutido em ${hostname} (porta livre do SO)`
      : `OpenCode: servidor embutido ${hostname}:${port} (reutiliza, sequência ou porta livre)`,
  );

  const logServerOutput = resolveServerLogEnabled();
  const serverConfig = buildOpencodeServerConfig(model, config);
  const server = await createEmbeddedOpencodeServer({
    hostname,
    port,
    signal,
    timeout: 30_000,
    config: serverConfig,
    logServerOutput,
    logger,
  });

  logger.info(`OpenCode server: ${server.url} (porta ${server.port})`);
  if (serverConfig.instructions?.length) {
    logger.info(`OpenCode harness instructions: ${serverConfig.instructions.join(', ')}`);
  }
  if (logServerOutput) {
    logger.info('OpenCode server log: ON (defina AGENTIC_CODE_REVIEWERS_OPENCODE_SERVER_LOG=false para desativar)');
  }

  return {
    client: createOpencodeClient({ baseUrl: server.url, directory, fetch: runFetch }),
    cleanupClient: createOpencodeClient({ baseUrl: server.url, directory, fetch: cleanupFetch }),
    close: () => server.close(),
  };
}

async function resolveSessionId(
  client: OpencodeClient,
  options: RunOpencodeOptions,
  directory: string,
  logger: Logger,
  signal: AbortSignal,
): Promise<string> {
  if (options.resumeSessionId) {
    const existing = await client.session.get({
      path: { id: options.resumeSessionId },
      query: { directory },
      signal,
    });
    assertResponseData(existing, 'session.get');
    logger.info(`Sessão retomada: ${options.resumeSessionId}`);
    return options.resumeSessionId;
  }

  const created = await client.session.create({
    body: { title: options.name },
    query: { directory },
    signal,
  });
  const session = assertResponseData(created, 'session.create');
  logger.info(`Sessão criada: ${session.id}`);
  return session.id;
}

type SessionPromptResponse = {
  info: AssistantMessage;
  parts: Part[];
};

async function sendSessionPrompt(
  client: OpencodeClient,
  sessionId: string,
  directory: string,
  agentName: string,
  prompt: string,
  modelSelection: OpencodeModelSelection,
  logger: Logger,
  signal: AbortSignal,
  variant?: string,
): Promise<SessionPromptResponse> {
  const withModel = await client.session.prompt({
    path: { id: sessionId },
    query: {
      directory,
      ...(variant ? { variant } : {}),
    },
    body: buildSessionPromptBody(agentName, prompt, modelSelection, variant),
    signal,
  });

  if (!withModel.error) {
    logger.info(`Modelo no prompt: ${modelSelection.composite}${variant ? ` (variant: ${variant})` : ''}`);
    return assertResponseData(withModel, 'session.prompt');
  }

  if (!shouldFallbackSessionPromptWithoutModel(withModel.error)) {
    throw new Error(`session.prompt: ${JSON.stringify(withModel.error)}`);
  }

  logger.warn(
    `session.prompt com model=${modelSelection.composite} rejeitado pelo servidor; ` +
      `usando default do OpenCode. Erro: ${JSON.stringify(withModel.error)}`,
  );

  const fallback = await client.session.prompt({
    path: { id: sessionId },
    query: {
      directory,
      ...(variant ? { variant } : {}),
    },
    body: buildSessionPromptBody(agentName, prompt, undefined, variant),
    signal,
  });

  return assertResponseData(fallback, 'session.prompt (fallback sem model)');
}

export async function runOpencodeStream(
  config: ReviewerConfig,
  options: RunOpencodeOptions,
  logger: Logger,
): Promise<OpencodeRunResult> {
  logger.section(`Agente (OpenCode): ${options.name}`);

  const modelSelection = resolveOpencodeModelSelection(config.model);
  const timeoutMs = resolveTimeoutMs(config);
  const agentName = resolveAgentName();
  const directory = config.repoRoot;

  logger.info(`Modelo (config): ${modelSelection.composite}`);
  if (config.variant) {
    logger.info(`Variant: ${config.variant}`);
  }
  logger.info(`Agente OpenCode: ${agentName}`);
  logger.info(`CWD: ${directory}`);
  logger.info(`Timeout: ${(timeoutMs / 1000).toFixed(0)}s`);
  logger.debug('Prompt length (chars):', options.prompt.length);

  logAgentPromptBeforeSend(logger, options.prompt);

  const abortController = new AbortController();
  let timeoutHandle = setTimeout(() => abortController.abort(), timeoutMs);
  let runtime: OpencodeRuntime | undefined;
  let sessionId: string | undefined;

  try {
    runtime = await createRuntime(config, modelSelection.composite, timeoutMs, abortController.signal, logger);
    const { client } = runtime;

    sessionId = await resolveSessionId(client, options, directory, logger, abortController.signal);
    const activeSessionId = sessionId;

    const eventStream = startOpencodeEventStream({
      client,
      sessionId: activeSessionId,
      directory,
      logger,
      verbose: config.verbose,
      signal: abortController.signal,
      fatalAbort: abortController,
    });

    logger.info('Enviando prompt ao agente OpenCode (aguarde — progresso via event stream)...');

    let response: SessionPromptResponse;
    try {
      response = await withAbortSignal(
        abortController.signal,
        sendSessionPrompt(
          client,
          activeSessionId,
          directory,
          agentName,
          options.prompt,
          modelSelection,
          logger,
          abortController.signal,
          config.variant,
        ),
      );

      logToolParts(response.parts, logger);
      const firstMetrics = assistantMessageToMetrics(response.info);

      const resolved = await resolveIncompleteAssistantTurn(
        { info: response.info, parts: response.parts },
        async () => {
          clearTimeout(timeoutHandle);
          timeoutHandle = setTimeout(() => abortController.abort(), timeoutMs);
          const followUp = await withAbortSignal(
            abortController.signal,
            sendSessionPrompt(
              client,
              activeSessionId,
              directory,
              agentName,
              EMPTY_ASSISTANT_TEXT_CONTINUATION,
              modelSelection,
              logger,
              abortController.signal,
              config.variant,
            ),
          );
          logToolParts(followUp.parts, logger);
          return { info: followUp.info, parts: followUp.parts };
        },
        () => {
          const diagnostics = formatIncompleteAssistantDiagnostics(response.info, response.parts);
          logger.warn(
            `OpenCode: resposta incompleta sem textPart utilizável (${diagnostics}). ` +
              'Enviando um follow-up para obter o JSON final.',
          );
        },
      );

      response = { info: resolved.turn.info, parts: resolved.turn.parts };
      const fullText = resolved.fullText;
      const info = response.info;
      const metrics = resolved.retried
        ? mergeAssistantMetrics(firstMetrics, assistantMessageToMetrics(info))
        : firstMetrics;

      if (info.error) {
        throw new Error(
          `OpenCode assistant error: ${info.error.name} — ${JSON.stringify(info.error.data)} ` +
            `(${formatIncompleteAssistantDiagnostics(info, response.parts)})`,
        );
      }

      if (!fullText.trim()) {
        throw new Error(
          'OpenCode retornou resposta vazia (nenhum textPart na mensagem). ' +
            formatIncompleteAssistantDiagnostics(info, response.parts),
        );
      }

      logger.info('');
      logger.info(`Mensagem concluída: ${info.finish ?? 'completed'}`);

      return {
        sessionId,
        runId: info.id,
        status: info.finish ?? 'completed',
        fullText,
        metrics,
      };
    } finally {
      eventStream.stop();
    }
  } catch (error) {
    if (error instanceof OpencodeStreamInactivityError) {
      process.exitCode = 1;
      throw error;
    }

    if (abortController.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
      const reason = abortController.signal.reason;
      if (reason instanceof OpencodeStreamInactivityError) {
        process.exitCode = 1;
        throw reason;
      }
      if (runtime?.cleanupClient && sessionId) {
        await runtime.cleanupClient.session
          .abort({ path: { id: sessionId }, query: { directory } })
          .catch(() => {});
      }
      throw new Error(
        `Timeout: agente OpenCode excedeu ${(timeoutMs / 1000).toFixed(0)}s. ` +
          `Aumente ${ENV.TIMEOUT_MS} se necessário.`,
      );
    }

    if (isHeadersTimeoutError(error)) {
      throw new Error(
        `OpenCode session.prompt excedeu o limite HTTP antes de devolver resposta. ` +
          `Aumente ${ENV.TIMEOUT_MS} (atual: ${timeoutMs}ms).`,
        { cause: error instanceof Error ? error : undefined },
      );
    }

    logger.error('\n[DETALHES DO ERRO FATAL - OPENCODE]');
    if (error instanceof Error) {
      logger.error(`Message: ${error.message}`);
      if (error.cause) logger.error(`Cause: ${error.cause}`);
      logger.error(`Stack: ${error.stack}`);
    } else {
      logger.error(String(error));
    }

    process.exitCode = 1;
    throw error;
  } finally {
    clearTimeout(timeoutHandle);

    if (runtime?.cleanupClient && sessionId && !options.resumeSessionId) {
      await runtime.cleanupClient.session
        .delete({ path: { id: sessionId }, query: { directory } })
        .catch(() => {});
    }

    runtime?.close();
    if (config.parallelChunks <= 1) {
      await closeAllOpencodeAgents().catch(() => {});
    }
  }
}
