import type { ReviewerConfig } from '../../config.js';
import type { Logger } from '../../logger.js';
import type { EngineRunOptions, EngineRunResult, ExecutionEngine } from '../types.js';
import { validateOpencodeV2Model } from './model.js';
import { runOpencodeV2Stream } from './stream.js';

export class OpencodeV2Engine implements ExecutionEngine {
  readonly engineName = 'opencode-v2' as const;

  validateModel(model: string): Promise<string> {
    return validateOpencodeV2Model(model);
  }

  async run(
    config: ReviewerConfig,
    options: EngineRunOptions,
    logger: Logger,
  ): Promise<EngineRunResult> {
    return runOpencodeV2Stream(
      config,
      {
        name: options.name,
        prompt: options.prompt,
        resumeSessionId: options.resumeSessionId,
      },
      logger,
    );
  }
}
