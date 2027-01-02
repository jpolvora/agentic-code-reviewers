export interface OpencodeV2SessionCreateInput {
    title: string;
    location: {
        directory: string;
    };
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
export declare function buildOpencodeV2SessionCreateInput(input: {
    title: string;
    directory: string;
    model: string;
    variant?: string;
    agent?: string;
}): OpencodeV2SessionCreateInput;
export declare function buildOpencodeV2SessionPromptInput(sessionID: string, text: string): OpencodeV2SessionPromptInput;
/** Última mensagem assistant do `session.context` → texto final; tokens somados de todos os turnos assistant. */
export declare function resolveOpencodeV2AssistantTurn(messages: readonly OpencodeV2ContextMessage[]): OpencodeV2AssistantTurn;
//# sourceMappingURL=session.d.ts.map