import { readEnv } from '../env.js';

/** Intervalo padrão sem eventos SSE antes de sondar o servidor. */
export const DEFAULT_STREAM_INACTIVITY_MS = 600_000;
/** Timeout padrão da sonda de saúde. */
export const DEFAULT_STREAM_PROBE_MS = 300_000;

function resolvePositiveMs(override: number | undefined, envValue: string | undefined, fallback: number): number {
  if (override !== undefined && Number.isFinite(override) && override > 0) {
    return override;
  }
  const parsed = Number(envValue);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Override explícito > `AGENTIC_CODE_REVIEWERS_OPENCODE_STREAM_INACTIVITY_MS` > default. */
export function resolveStreamInactivityMs(override?: number): number {
  return resolvePositiveMs(override, readEnv('OPENCODE_STREAM_INACTIVITY_MS'), DEFAULT_STREAM_INACTIVITY_MS);
}

/** Override explícito > `AGENTIC_CODE_REVIEWERS_OPENCODE_STREAM_PROBE_MS` > default. */
export function resolveStreamProbeMs(override?: number): number {
  return resolvePositiveMs(override, readEnv('OPENCODE_STREAM_PROBE_MS'), DEFAULT_STREAM_PROBE_MS);
}

export function formatOpencodeStreamBusyLog(ms: number): string {
  return `OpenCode: no stream events for ${Math.round(ms / 1000)}s, server still busy — waiting...`;
}

/** Erro tipado compartilhado pelos adapters quando o servidor OpenCode não responde. */
export class OpencodeV2StreamInactivityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OpencodeV2StreamInactivityError';
  }
}

export function createOpencodeStreamGoneError(ms: number): OpencodeV2StreamInactivityError {
  return new OpencodeV2StreamInactivityError(
    `OpenCode: server gone — no response after ${Math.round(ms / 1000)}s without stream events`,
  );
}
