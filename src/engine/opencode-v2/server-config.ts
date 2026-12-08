import type { ReviewerConfig } from '../../config.js';
import { env } from '../../env.js';
import { buildOpencodeMcpInstructions } from '../../mcp/mcp-prompt.js';
import { resolveOpencodeHarnessInstructions } from '../opencode/harness-instructions.js';

/** Níveis aceitos pelo CLI OpenCode 2 (`--log-level`). */
export const OPENCODE_V2_LOG_LEVELS = [
  'all',
  'trace',
  'debug',
  'info',
  'warn',
  'warning',
  'error',
  'fatal',
  'none',
] as const;

export type OpencodeV2LogLevel = (typeof OPENCODE_V2_LOG_LEVELS)[number];

export const DEFAULT_OPENCODE_V2_LOG_LEVEL: OpencodeV2LogLevel = 'info';

/**
 * Normaliza o log level do OpenCode 2 (case-insensitive).
 * Valor ilegal cai no default e emite exatamente um warning com o valor original.
 */
export function resolveOpencodeV2LogLevel(
  value?: string,
  warn: (message: string) => void = (message) => console.warn(message),
): OpencodeV2LogLevel {
  const raw = value?.trim() || env.opencodeLogLevel()?.trim();
  if (!raw) return DEFAULT_OPENCODE_V2_LOG_LEVEL;

  const normalized = raw.toLowerCase();
  if ((OPENCODE_V2_LOG_LEVELS as readonly string[]).includes(normalized)) {
    return normalized as OpencodeV2LogLevel;
  }

  warn(
    `OpenCode v2: log level inválido "${raw}" (aceitos: ${OPENCODE_V2_LOG_LEVELS.join(', ')}); ` +
      `usando "${DEFAULT_OPENCODE_V2_LOG_LEVEL}".`,
  );
  return DEFAULT_OPENCODE_V2_LOG_LEVEL;
}

export interface OpencodeV2ServerConfig {
  model: string;
  logLevel?: OpencodeV2LogLevel;
  instructions?: string[];
  permission?: Record<string, 'deny'>;
}

/** Config inline do servidor v2: harness do projeto + sandbox read-only. */
export function buildOpencodeV2ServerConfig(
  model: string,
  config?: ReviewerConfig,
  warn?: (message: string) => void,
): OpencodeV2ServerConfig {
  const mcpInstructions = config ? buildOpencodeMcpInstructions(config) : [];

  return {
    model,
    logLevel: resolveOpencodeV2LogLevel(undefined, warn),
    instructions: [...resolveOpencodeHarnessInstructions(), ...mcpInstructions],
    permission: {
      edit: 'deny',
      bash: 'deny',
      webfetch: 'deny',
      external_directory: 'deny',
      doom_loop: 'deny',
    },
  };
}
