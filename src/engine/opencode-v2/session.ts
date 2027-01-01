import { ENGINE_METRIC_KEYS } from '../types.js';
import { resolveOpencodeV2ModelSelection } from './model.js';

export interface OpencodeV2SessionCreateInput {
  title: string;
  location: { directory: string };
  agent?: string;
  model: {
    providerID: string;
    id: string;
    variant?: string;
  };
}

export interface OpencodeV2SessionPromptInput {
  sessionID: string;
  text: string;
}

export interface OpencodeV2TokenUsage {
  input: number;
  output: number;
  reasoning?: number;
  cache?: {
    read?: number;
    write?: number;
  };
}

export interface OpencodeV2AssistantContent {
  type: string;
  text?: string;
}

export interface OpencodeV2ContextMessage {
  type: string;
  id: string;
  content?: readonly OpencodeV2AssistantContent[];
  tokens?: OpencodeV2TokenUsage;
  finish?: string;
  error?: {
    type?: string;
    message?: string;
  };
}

export interface OpencodeV2AssistantTurn {
  runId: string;
  status: string;
  fullText: string;
  metrics: Record<string, number>;
}

/** Sessão v2 é scoped por location; o model usa `{ providerID, id, variant? }`. */
export function buildOpencodeV2SessionCreateInput(input: {
  title: string;
  directory: string;
  model: string;
  variant?: string;
  agent?: string;
}): OpencodeV2SessionCreateInput {
  const selection = resolveOpencodeV2ModelSelection(input.model);
  const variant = input.variant?.trim() || selection.variant;
  const agent = input.agent?.trim() || undefined;

  return {
    title: input.title,
    location: { directory: input.directory },
    ...(agent ? { agent } : {}),
    model: {
      providerID: selection.providerID,
      id: selection.modelID,
      ...(variant ? { variant } : {}),
    },
  };
}

export function buildOpencodeV2SessionPromptInput(
  sessionID: string,
  text: string,
): OpencodeV2SessionPromptInput {
  return { sessionID, text };
}

function tokenMetrics(tokens: OpencodeV2TokenUsage | undefined): Record<string, number> {
  if (!tokens) return {};

  const input = tokens.input ?? 0;
  const output = tokens.output ?? 0;
  const metrics: Record<string, number> = {
    [ENGINE_METRIC_KEYS.inputTokens]: input,
    [ENGINE_METRIC_KEYS.outputTokens]: output,
    [ENGINE_METRIC_KEYS.totalTokens]: input + output,
  };

  const cacheRead = tokens.cache?.read ?? 0;
  const cacheWrite = tokens.cache?.write ?? 0;
  if (cacheRead > 0) {
    metrics[ENGINE_METRIC_KEYS.cacheReadTokens] = cacheRead;
  }
  if (cacheWrite > 0) {
    metrics[ENGINE_METRIC_KEYS.cacheWriteTokens] = cacheWrite;
  }

  return metrics;
}

/** Soma input/output/cache de todas as mensagens assistant; turnos sem tokens são ignorados. */
function summedTokenMetrics(
  messages: readonly OpencodeV2ContextMessage[],
): Record<string, number> {
  const summed: OpencodeV2TokenUsage = { input: 0, output: 0, cache: { read: 0, write: 0 } };
  let hasTokens = false;
  for (const message of messages) {
    if (message.type !== 'assistant' || !message.tokens) continue;
    hasTokens = true;
    summed.input += message.tokens.input ?? 0;
    summed.output += message.tokens.output ?? 0;
    summed.cache!.read = (summed.cache!.read ?? 0) + (message.tokens.cache?.read ?? 0);
    summed.cache!.write = (summed.cache!.write ?? 0) + (message.tokens.cache?.write ?? 0);
  }
  return hasTokens ? tokenMetrics(summed) : {};
}

/** Última mensagem assistant do `session.context` → texto final; tokens somados de todos os turnos assistant. */
export function resolveOpencodeV2AssistantTurn(
  messages: readonly OpencodeV2ContextMessage[],
): OpencodeV2AssistantTurn {
  const assistant = [...messages].reverse().find((message) => message.type === 'assistant');
  if (!assistant) {
    throw new Error('OpenCode v2: nenhuma mensagem assistant encontrada no contexto da sessão');
  }

  if (assistant.error || assistant.finish === 'error') {
    const type = assistant.error?.type ?? 'error';
    const message = assistant.error?.message ?? 'no detail';
    throw new Error(`OpenCode v2 assistant error: ${type} — ${message}`);
  }

  const fullText = (assistant.content ?? [])
    .filter((part) => part.type === 'text')
    .map((part) => part.text ?? '')
    .join('')
    .trim();

  return {
    runId: assistant.id,
    status: assistant.finish ?? 'completed',
    fullText,
    metrics: summedTokenMetrics(messages),
  };
}
