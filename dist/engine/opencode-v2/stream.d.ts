import type { ReviewerConfig } from '../../config.js';
import type { Logger } from '../../logger.js';
import { type OpencodeV2Event } from './event-stream.js';
export interface OpencodeV2RunResult {
    sessionId: string;
    runId: string;
    status: string;
    fullText: string;
    metrics: Record<string, number>;
}
export interface RunOpencodeV2Options {
    name: string;
    prompt: string;
    resumeSessionId?: string;
}
export declare function formatTerminalFailure(event: OpencodeV2Event): string;
export declare function runOpencodeV2Stream(config: ReviewerConfig, options: RunOpencodeV2Options, logger: Logger): Promise<OpencodeV2RunResult>;
//# sourceMappingURL=stream.d.ts.map