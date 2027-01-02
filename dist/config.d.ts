import type { ReviewerEngineName } from './engine/types.js';
import { ProjectValidationError } from './project.js';
import { type ReviewPolicyRefMode } from './project/review-policy.js';
export interface StackConfig {
    name: string;
    includePatterns: string[];
    promptFileName: string;
}
export declare const STACKS: Record<string, StackConfig>;
export declare function getStackConfig(stackName: string): StackConfig | undefined;
export declare function detectStack(repoRoot: string): string | undefined;
export interface ReviewerConfig {
    repoRoot: string;
    runnerRoot: string;
    cursorApiKey: string;
    /** Engine de execução LLM (default: cursor-sdk). */
    engine: ReviewerEngineName;
    model: string;
    /** Variante do modelo / reasoning effort (ex.: low, medium, high, max — opencode). */
    variant?: string;
    /** Tag nos comentários — derivada da engine (`buildBotTag`). */
    botTag: string;
    verbose: boolean;
    dryRun: boolean;
    includeUncommitted: boolean;
    seedTest: boolean;
    sourceBranch: string;
    targetBranch: string;
    provider: 'azuredevops' | 'github';
    organization: string;
    project: string;
    repositoryName: string;
    pullRequestId: number;
    /** Origem do ID da PR: `--pr-id`, `SYSTEM_PULLREQUEST_PULLREQUESTID`, etc. */
    pullRequestIdSource: string;
    adoAccessToken: string;
    includePatterns: string[];
    excludePatterns: string[];
    skillPath: string;
    systemPromptPath: string;
    projectName: string;
    version: string;
    /** Orçamento de rodadas fix→review antes de escalar para revisão humana (0 desabilita). */
    maxRounds: number;
    /** Score mínimo (inclusive) para publicar issue como thread na PR. */
    scoreMin: number;
    stack: string;
    stackPromptPath: string | null;
    stackSource: 'cli' | 'env' | 'detected' | 'fallback';
    customPromptContent?: string;
    /** Repo-relative POSIX path when `--custom-prompt` names a repo-local file (undefined for inline strings). */
    customPromptPath?: string;
    /** Ref mode for `REVIEW.md` / repo-local `--custom-prompt` loading (`base` default when unset). */
    reviewPolicyRef?: ReviewPolicyRefMode;
    /** Safe Outputs gate — deterministic post-LLM validation. */
    safeOutputs: boolean;
    requireDiffLine: boolean;
    maxCommentChars: number;
    protectedPatterns: string[];
    /** Task-specific prompt modules (auto or forced via env). */
    promptModules: string[];
    /** MCP review tools (read-only context gathering). */
    mcpEnabled: boolean;
    mcpTools: string[];
    mcpLintCmd: string;
    mcpTestCmd: string;
    /** In-process parallel chunk count (1 = single agent). */
    parallelChunks: number;
    /** Opt-in verification pass over net-new findings before posting (default false). */
    verifyFindings: boolean;
    /** Artifact generation modes (stdout only). */
    generateCommitMessage: boolean;
    generatePrDescription: boolean;
    artifactsOnly: boolean;
    autoFix: boolean;
    /** Comando de build pós-commit no auto-fix; null = ignorar (sem script ou env vazio). */
    autoFixBuildCommand: string | null;
    /** Limite máximo em bytes do diff embutido no prompt do reviewer. */
    diffMaxBytes: number;
    /** Preset de intensidade resolvido (`quick`/`standard`/`deep`); ausente = defaults legados. */
    reviewLevel?: ReviewLevel;
    /** Timeout dos engines em ms — resolvido por `loadConfig` (preset ou override explícito). */
    timeoutMs?: number;
    /** Orçamento de tokens por run (0 = desligado); consumido pelas tarefas de guardrail. */
    maxTokensPerRun?: number;
    /** Cap on net-new minor findings per run (0 = unlimited, default). */
    maxMinor?: number;
    /** Caminho do relatório JSON do run (opcional; `""` = desligado). */
    reportPath: string;
}
export declare const REVIEW_LEVELS: readonly ["quick", "standard", "deep"];
export type ReviewLevel = (typeof REVIEW_LEVELS)[number];
/** Resolved preset for a review level (undefined when no level is configured); unknown levels throw. */
export declare function getReviewLevelPreset(level: string | undefined): {
    scoreMin: number;
    timeoutMs: number;
    maxRounds: number;
    diffMaxBytes: number;
} | undefined;
/** Effective scoreMin for a level: explicit scoreMin wins, then the level preset, then the default (6). */
export declare function resolveScoreMinForReviewLevel(level: string | undefined, explicitScoreMin?: number): number;
export interface CliArgs {
    dryRun?: boolean;
    verbose?: boolean;
    sourceBranch?: string;
    targetBranch?: string;
    organization?: string;
    project?: string;
    repository?: string;
    pullRequestId?: number;
    model?: string;
    repoRoot?: string;
    includeUncommitted?: boolean;
    seedTest?: boolean;
    help?: boolean;
    ado?: boolean;
    gh?: boolean;
    stack?: string;
    customPrompt?: string;
    reviewPolicyRef?: string;
    includePatterns?: string;
    excludePatterns?: string;
    scoreMin?: number;
    diffMaxBytes?: number;
    reviewLevel?: string;
    timeoutMs?: number;
    maxRounds?: number;
    maxTokensPerRun?: number;
    maxMinor?: number;
    engine?: string;
    variant?: string;
    generateCommitMessage?: boolean;
    generatePrDescription?: boolean;
    artifactsOnly?: boolean;
    autoFix?: boolean;
    verifyFindings?: boolean;
    reportPath?: string;
}
/** Globs extras no diff quando REVIEW_SELF=true (CI, scripts) — mesclados à stack se INCLUDE_PATTERNS não for explícito. */
export declare const SELF_REVIEW_INCLUDE_EXTRA: readonly ["**/*.yml", "**/*.yaml", "**/*.sh"];
export declare const DEFAULT_DIFF_MAX_BYTES = 100000;
/** Lê um inteiro 0–10 de env/CLI; usa fallback se ausente, inválido ou macro ADO. */
export declare function parseScoreMin(value: string | number | undefined, fallback?: number): number;
/** Lê limite de bytes do diff de env/CLI; usa fallback se ausente, inválido ou macro ADO. */
export declare function parseDiffMaxBytes(value: string | number | undefined, fallback?: number): number;
/** Mescla padrões da stack com CI/scripts quando o runner revisa a si mesmo. */
export declare function mergeIncludePatternsForSelfReview(base: string[], reviewSelf: boolean): string[];
/** Macro ADO literal quando a variável não existe no variable group / pipeline. */
export declare function isUnexpandedPipelineMacro(value: string): boolean;
/** Indica de onde veio o ID da PR (pipeline ADO, CLI ou env local). */
export declare function resolvePullRequestIdSource(cli: CliArgs, pullRequestId: number): string;
/** Normaliza ref git: `master` → `refs/heads/master`. */
export declare function normalizeBranchRef(ref: string): string;
export declare function loadConfig(argv?: string[]): ReviewerConfig;
export { ProjectValidationError };
//# sourceMappingURL=config.d.ts.map