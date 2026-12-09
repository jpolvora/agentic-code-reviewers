import type { ReviewerConfig } from '../../config.js';
import type { Logger } from '../../logger.js';
import type { EngineRunOptions, EngineRunResult, ExecutionEngine } from '../types.js';
export declare class OpencodeV2Engine implements ExecutionEngine {
    readonly engineName: "opencode-v2";
    validateModel(model: string): Promise<string>;
    run(config: ReviewerConfig, options: EngineRunOptions, logger: Logger): Promise<EngineRunResult>;
}
//# sourceMappingURL=engine.d.ts.map