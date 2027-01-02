import { type CorpusScore, type EvalCapture, type EvalManifest, type EvalScenario, type EvalTokenMetrics } from './score.js';
export interface EvalManifestFile {
    path: string;
    content: string;
}
export interface ReviewRunnerContext {
    cwd: string;
    argv: string[];
    scenario: EvalScenario;
}
export type ReviewRunner = (context: ReviewRunnerContext) => Promise<{
    output: string;
} | string | {
    text?: string;
    fullText?: string;
    output?: string;
    metrics?: Record<string, number>;
    tokens?: Partial<EvalTokenMetrics> | number;
    tokenUsage?: Partial<EvalTokenMetrics>;
    usage?: Partial<EvalTokenMetrics>;
    wallTimeMs?: number;
    durationMs?: number;
}>;
export interface EvalConfigurationInput {
    engine?: string;
    model?: string;
    variant?: string;
    reviewLevel?: string;
    scoreMin?: number;
    promptHash?: string;
    policyHash?: string;
}
export interface RunEvalOptions extends EvalConfigurationInput {
    cwd?: string;
    output?: string;
    outputText?: string;
    captures?: Record<string, EvalCapture> | Map<string, EvalCapture>;
    manifestPath?: string;
    manifest?: EvalManifest;
    live?: boolean;
    reviewRunner?: ReviewRunner;
    scoreMin?: number;
    safeOutputs?: boolean;
    reportPath?: string;
    configurations?: EvalConfigurationInput[];
}
export interface EvalScenarioRunMetrics {
    scenarioId: string;
    engine: string;
    model: string;
    variant: string;
    reviewLevel: string;
    scoreMin: number;
    wallTimeMs: number;
    durationMs: number;
    tokens: EvalTokenMetrics;
    metrics: Record<string, number>;
}
export interface EvalConfigurationReport extends CorpusScore {
    engine: string;
    model: string;
    variant: string;
    reviewLevel: string;
    scoreMin: number;
    promptHash: string;
    policyHash?: string;
    tokens: EvalTokenMetrics;
    metrics: Record<string, number>;
    wallTimeMs: number;
    totalWallTimeMs: number;
    scenarios: EvalScenarioRunMetrics[];
    byClass: CorpusScore['byClass'];
    classes: CorpusScore['byClass'];
    perClass: CorpusScore['byClass'];
}
export interface EvalReport extends CorpusScore {
    engine: string;
    model: string;
    variant: string;
    reviewLevel: string;
    scoreMin: number;
    promptHash: string;
    policyHash?: string;
    tokens: EvalTokenMetrics;
    metrics: Record<string, number>;
    wallTimeMs: number;
    totalWallTimeMs: number;
    scenarios: EvalScenarioRunMetrics[];
    summaryTable: string;
    configurations: EvalConfigurationReport[];
    byClass: CorpusScore['byClass'];
    classes: CorpusScore['byClass'];
    perClass: CorpusScore['byClass'];
    mode: 'offline' | 'live';
}
export declare function validateEvalManifest(manifest: EvalManifest, source: string): void;
/** Unified diff reconstructed from a scenario's baseFiles/headFiles via `git diff --no-index` (exact parity with live `git diff HEAD~1 HEAD`). */
export declare function buildScenarioDiffText(scenario: EvalScenario): string;
export declare function sanitizedLiveEnv(): NodeJS.ProcessEnv;
export declare const EMPTY_TOKEN_METRICS: EvalTokenMetrics;
/**
 * Flat capture key for one scenario under one measured configuration:
 * `<engine>|<model>|<variant>|<reviewLevel>|<scoreMin>|<promptHash>|<policyHash>::<scenarioId>`.
 * scoreMin resolves through the review-level preset (explicit > preset > 6)
 * exactly as in resolveConfigurations, so keys built from raw inputs match
 * keys built from resolved configurations; promptHash/policyHash default to
 * '' when the caller did not supply them.
 */
export declare function evalConfigurationCaptureKey(config: EvalConfigurationInput, scenarioId: string): string;
/** Human-readable calibration summary table (one row per measured configuration). */
export declare function formatEvalReportSummary(report: EvalReport): string;
export declare const renderEvalSummaryTable: typeof formatEvalReportSummary;
export declare function runEval(options?: RunEvalOptions): Promise<EvalReport>;
//# sourceMappingURL=run-eval.d.ts.map