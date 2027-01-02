import { ENGINE_METRIC_KEYS } from '../types.js';
import { resolveOpencodeV2ModelSelection } from './model.js';
/** Sessão v2 é scoped por location; o model usa `{ providerID, id, variant? }`. */
export function buildOpencodeV2SessionCreateInput(input) {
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
export function buildOpencodeV2SessionPromptInput(sessionID, text) {
    return { sessionID, text };
}
function tokenMetrics(tokens) {
    if (!tokens)
        return {};
    const input = tokens.input ?? 0;
    const output = tokens.output ?? 0;
    const metrics = {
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
function summedTokenMetrics(messages) {
    const summed = { input: 0, output: 0, cache: { read: 0, write: 0 } };
    let hasTokens = false;
    for (const message of messages) {
        if (message.type !== 'assistant' || !message.tokens)
            continue;
        hasTokens = true;
        summed.input += message.tokens.input ?? 0;
        summed.output += message.tokens.output ?? 0;
        summed.cache.read = (summed.cache.read ?? 0) + (message.tokens.cache?.read ?? 0);
        summed.cache.write = (summed.cache.write ?? 0) + (message.tokens.cache?.write ?? 0);
    }
    return hasTokens ? tokenMetrics(summed) : {};
}
/** Última mensagem assistant do `session.context` → texto final; tokens somados de todos os turnos assistant. */
export function resolveOpencodeV2AssistantTurn(messages) {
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
//# sourceMappingURL=session.js.map