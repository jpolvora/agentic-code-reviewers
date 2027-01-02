import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildExecutionContext } from './prompt.js';
function loadArtifactsSkill(runnerRoot) {
    const path = resolve(runnerRoot, 'skills', 'GENERATE_ARTIFACTS.md');
    if (!existsSync(path)) {
        throw new Error(`GENERATE_ARTIFACTS.md not found: ${path}`);
    }
    return readFileSync(path, 'utf8');
}
function buildArtifactPrompt(config, context, skillContent, artifactType) {
    const execution = buildExecutionContext(config, context);
    const diffContent = context.diffSection.mode !== 'empty'
        ? context.diffSection.content
        : '(diff vazio — use contexto disponível)';
    const instruction = artifactType === 'commit'
        ? 'Gere **somente** uma mensagem de commit no formato Conventional Commits (markdown).'
        : 'Gere **somente** uma descrição de PR com seções Why / How / Risks / Rollback plan (markdown).';
    return [
        skillContent,
        '',
        '---',
        '',
        instruction,
        '',
        ...execution,
        '',
        '## Diff',
        '',
        diffContent,
        '',
        context.prDescriptionContext ? `\n${context.prDescriptionContext}` : '',
        context.workItemContext ? `\n${context.workItemContext}` : '',
    ]
        .filter(Boolean)
        .join('\n');
}
function accumulateEngineMetrics(target, source) {
    for (const [key, value] of Object.entries(source ?? {})) {
        target[key] = (target[key] ?? 0) + (value ?? 0);
    }
}
/** Returns the summed engine token metrics across every artifact engine.run call. */
export async function runReviewArtifacts(config, context, engine, logger, options) {
    const metrics = {};
    const skill = loadArtifactsSkill(config.runnerRoot);
    if (options.commitMessage) {
        logger.section('Gerando commit message');
        const prompt = buildArtifactPrompt(config, context, skill, 'commit');
        const result = await engine.run(config, { name: `${config.projectName} Commit Message`, prompt }, logger);
        accumulateEngineMetrics(metrics, result.metrics);
        console.log('\n--- COMMIT MESSAGE ---\n');
        console.log(result.fullText.trim());
        console.log('\n--- END COMMIT MESSAGE ---\n');
    }
    if (options.prDescription) {
        logger.section('Gerando PR description');
        const prompt = buildArtifactPrompt(config, context, skill, 'pr-description');
        const result = await engine.run(config, { name: `${config.projectName} PR Description`, prompt }, logger);
        accumulateEngineMetrics(metrics, result.metrics);
        console.log('\n--- PR DESCRIPTION ---\n');
        console.log(result.fullText.trim());
        console.log('\n--- END PR DESCRIPTION ---\n');
    }
    return metrics;
}
//# sourceMappingURL=artifact-runner.js.map