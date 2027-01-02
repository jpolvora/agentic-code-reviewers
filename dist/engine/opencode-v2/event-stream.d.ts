import type { OpenCodeClient } from '@opencode/client';
import type { Logger } from '../../logger.js';
export { OpencodeV2StreamInactivityError } from '../stream-watchdog.js';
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
/** The SSE iterator ended after `ready` without a terminal event. */
export declare class OpencodeV2StreamEndedError extends Error {
    constructor(message?: string);
}
export type OpencodeV2PermissionReply = {
    sessionID: string;
    requestID: string;
    decision: 'reject';
};
/** Extrai o reply de auto-reject de um `permission.asked` válido. */
export declare function buildOpencodeV2PermissionReply(event: unknown): OpencodeV2PermissionReply | undefined;
/** Mapeia o evento v2 para a linha de log (`tag`, `message`) usada pelo adapter v1. */
export declare function mapOpencodeV2Event(event: unknown): OpencodeV2LogEntry | undefined;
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
export declare function consumeOpencodeV2EventStream(options: OpencodeV2EventStreamOptions): Promise<void>;
export type OpencodeV2EventStreamHandle = {
    /** Resolve no primeiro evento (`server.connected`) — evita perder eventos do prompt. */
    ready: Promise<void>;
    stop(): void;
};
export declare function startOpencodeV2EventStream(options: OpencodeV2EventStreamOptions): OpencodeV2EventStreamHandle;
//# sourceMappingURL=event-stream.d.ts.map