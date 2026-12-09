import type { Logger } from '../../logger.js';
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
/** Trims a captured server line and redacts the v2 `server password` token. */
export declare function redactOpencodeV2ServerLogLine(line: string): string;
/** `server listening on <url>` (v2) e `opencode server listening on <url>` (v1). */
export declare function parseOpencodeV2ServerListenUrl(line: string): string | undefined;
/** `server password <token>` — o servidor v2 exige HTTP Basic. */
export declare function parseOpencodeV2ServerPassword(line: string): string | undefined;
export declare function buildOpencodeV2AuthHeader(password: string): string;
export declare function formatOpencodeV2NotFoundError(): string;
/** Resolve o executável do OpenCode 2 (env, PATH, install padrão), exigindo major >= 2. */
export declare function resolveOpencodeV2Binary(explicit?: string): string;
/**
 * Sobe `opencode serve` (v2) e aguarda a URL e a senha do servidor.
 * Tenta a porta preferida, portas sequenciais e por fim uma porta efêmera (0),
 * repetindo apenas em falhas de colisão de porta. Rejeita outras falhas de imediato.
 */
export declare function createEmbeddedOpencodeV2Server(options?: EmbeddedOpencodeV2ServerOptions): Promise<EmbeddedOpencodeV2Server>;
//# sourceMappingURL=server.d.ts.map