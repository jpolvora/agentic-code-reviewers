import { validateOpencodeV2Model } from './model.js';
import { runOpencodeV2Stream } from './stream.js';
export class OpencodeV2Engine {
    engineName = 'opencode-v2';
    validateModel(model) {
        return validateOpencodeV2Model(model);
    }
    async run(config, options, logger) {
        return runOpencodeV2Stream(config, {
            name: options.name,
            prompt: options.prompt,
            resumeSessionId: options.resumeSessionId,
        }, logger);
    }
}
//# sourceMappingURL=engine.js.map