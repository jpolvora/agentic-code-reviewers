/** Default quando `AGENTIC_CODE_REVIEWERS_ENGINE=opencode-v2` e modelo omitido. */
export const DEFAULT_OPENCODE_V2_MODEL = 'anthropic/claude-sonnet-4-6';

export interface OpencodeV2ModelSelection {
  providerID: string;
  modelID: string;
  /** `provider/model#variant` variant (optional). */
  variant?: string;
  /** `provider/model` sem variant. */
  composite: string;
}

/**
 * Valida e decompõe `provider/model#variant`.
 * O provider é o trecho antes da primeira `/`; o model pode conter `/`.
 */
export function resolveOpencodeV2ModelSelection(model: string): OpencodeV2ModelSelection {
  const trimmed = model.trim();
  const hash = trimmed.indexOf('#');
  const base = hash >= 0 ? trimmed.slice(0, hash) : trimmed;
  const variant = hash >= 0 ? trimmed.slice(hash + 1).trim() : '';
  const slash = base.indexOf('/');

  if (slash <= 0 || slash === base.length - 1) {
    throw new Error(
      `Modelo opencode v2 inválido: "${trimmed}". Use provider/model ou provider/model#variant ` +
        `(ex.: ${DEFAULT_OPENCODE_V2_MODEL}).`,
    );
  }

  const providerID = base.slice(0, slash);
  const modelID = base.slice(slash + 1);

  if (!providerID.trim() || !modelID.trim()) {
    throw new Error(
      `Modelo opencode v2 inválido: "${trimmed}". Use provider/model ou provider/model#variant ` +
        `(ex.: ${DEFAULT_OPENCODE_V2_MODEL}).`,
    );
  }

  return {
    providerID,
    modelID,
    ...(variant ? { variant } : {}),
    composite: base,
  };
}

export function assertOpencodeV2Model(model: string): string {
  resolveOpencodeV2ModelSelection(model);
  return model.trim();
}

/**
 * Model capability behind the shared engine contract: shape-only validation
 * (`provider/model#variant`). Async for parity with `cursor-sdk`.
 */
export async function validateOpencodeV2Model(model: string): Promise<string> {
  return assertOpencodeV2Model(model);
}
