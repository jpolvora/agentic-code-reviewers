/** Intervalo padrão sem eventos SSE antes de sondar o servidor. */
export declare const DEFAULT_STREAM_INACTIVITY_MS = 600000;
/** Timeout padrão da sonda de saúde. */
export declare const DEFAULT_STREAM_PROBE_MS = 300000;
/** Override explícito > `AGENTIC_CODE_REVIEWERS_OPENCODE_STREAM_INACTIVITY_MS` > default. */
export declare function resolveStreamInactivityMs(override?: number): number;
/** Override explícito > `AGENTIC_CODE_REVIEWERS_OPENCODE_STREAM_PROBE_MS` > default. */
export declare function resolveStreamProbeMs(override?: number): number;
export declare function formatOpencodeStreamBusyLog(ms: number): string;
/** Erro tipado compartilhado pelos adapters quando o servidor OpenCode não responde. */
export declare class OpencodeV2StreamInactivityError extends Error {
    constructor(message: string);
}
export declare function createOpencodeStreamGoneError(ms: number): OpencodeV2StreamInactivityError;
//# sourceMappingURL=stream-watchdog.d.ts.map