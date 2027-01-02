export interface EvalExpectation {
    file: string;
    line?: number;
    lineNumber?: number;
    lineTolerance?: number;
    mustPost?: boolean;
    mustNotPost?: boolean;
}
export interface EvalScenario {
    id: string;
    class: string;
    stack?: string;
    baseFiles?: unknown;
    headFiles?: unknown;
    lineTolerance?: number;
    expectations: EvalExpectation[];
    [key: string]: unknown;
}
export interface EvalManifest {
    version?: number;
    scenarios: EvalScenario[];
    [key: string]: unknown;
}
export interface ScoreOptions {
    output?: string;
    text?: string;
    content?: string;
    diffText?: string;
    diff?: string;
    scoreMin?: number;
    reviewLevel?: string;
    safeOutputs?: boolean;
    requireDiffLine?: boolean;
    maxCommentChars?: number;
    protectedPatterns?: string[];
}
export interface EvalTokenMetrics {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    totalTokens: number;
}
export interface ScenarioScore {
    scenarioId: string;
    class: string;
    posted: number;
    missed: number;
    falsePositives: number;
    tokens?: EvalTokenMetrics;
    wallTimeMs?: number;
}
export interface ClassScore {
    posted: number;
    missed: number;
    falsePositives: number;
    precision: number;
    recall: number;
}
export interface CorpusScore {
    byClass: Record<string, ClassScore>;
    results: ScenarioScore[];
    totals: ClassScore;
}
export type EvalCapture = string | {
    output?: string;
    text?: string;
    content?: string;
    fullText?: string;
    diffText?: string;
    diff?: string;
    scoreMin?: number;
    reviewLevel?: string;
    safeOutputs?: boolean;
    requireDiffLine?: boolean;
    maxCommentChars?: number;
    protectedPatterns?: string[];
    metrics?: Record<string, number>;
    tokens?: Partial<EvalTokenMetrics> | number;
    [key: string]: unknown;
} | undefined;
type Capture = EvalCapture;
export declare function scoreScenario(scenario: EvalScenario, capture?: Capture, options?: ScoreOptions): ScenarioScore;
export declare function scoreCorpus(manifest: EvalManifest, captures?: Record<string, Capture> | Map<string, Capture> | Array<Record<string, unknown>>, options?: ScoreOptions): CorpusScore;
export {};
//# sourceMappingURL=score.d.ts.map