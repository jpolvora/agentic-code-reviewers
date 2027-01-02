import type { ReviewerConfig } from '../../config.js';
/** Níveis aceitos pelo CLI OpenCode 2 (`--log-level`). */
export declare const OPENCODE_V2_LOG_LEVELS: readonly ["all", "trace", "debug", "info", "warn", "warning", "error", "fatal", "none"];
export type OpencodeV2LogLevel = (typeof OPENCODE_V2_LOG_LEVELS)[number];
export declare const DEFAULT_OPENCODE_V2_LOG_LEVEL: OpencodeV2LogLevel;
/**
 * Normaliza o log level do OpenCode 2 (case-insensitive).
 * Valor ilegal cai no default e emite exatamente um warning com o valor original.
 */
export declare function resolveOpencodeV2LogLevel(value?: string, warn?: (message: string) => void): OpencodeV2LogLevel;
export interface OpencodeV2ServerConfig {
    model: string;
    logLevel?: OpencodeV2LogLevel;
    instructions?: string[];
    permission?: Record<string, 'deny'>;
}
/** Config inline do servidor v2: harness do projeto + sandbox read-only. */
export declare function buildOpencodeV2ServerConfig(model: string, config?: ReviewerConfig, warn?: (message: string) => void): OpencodeV2ServerConfig;
//# sourceMappingURL=server-config.d.ts.map