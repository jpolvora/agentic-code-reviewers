/** Default quando `AGENTIC_CODE_REVIEWERS_ENGINE=opencode-v2` e modelo omitido. */
export declare const DEFAULT_OPENCODE_V2_MODEL = "anthropic/claude-sonnet-4-6";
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
export declare function resolveOpencodeV2ModelSelection(model: string): OpencodeV2ModelSelection;
export declare function assertOpencodeV2Model(model: string): string;
/**
 * Model capability behind the shared engine contract: shape-only validation
 * (`provider/model#variant`). Async for parity with `cursor-sdk`.
 */
export declare function validateOpencodeV2Model(model: string): Promise<string>;
//# sourceMappingURL=model.d.ts.map