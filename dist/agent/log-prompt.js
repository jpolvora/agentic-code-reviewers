import { isAzurePipeline } from '../ado/pipeline-logging.js';
import { env } from '../env.js';
export const PROMPT_START_MARKER = 'Inicio Prompt:';
export const PROMPT_END_MARKER = 'Fim do prompt';
const ANSI = {
    reset: '\u001b[0m',
    bold: '\u001b[1m',
    dim: '\u001b[2m',
    cyan: '\u001b[36m',
    green: '\u001b[32m',
    yellow: '\u001b[33m',
    magenta: '\u001b[35m',
};
/** True quando cores ANSI podem ser emitidas (terminal local ou pipeline ADO). */
export function useAnsiColors() {
    if (process.env.NO_COLOR?.trim()) {
        return false;
    }
    if (process.env.FORCE_COLOR?.trim()) {
        return true;
    }
    if (isAzurePipeline()) {
        // Agentes ADO recentes renderizam ANSI; desligável via env.
        return env.promptColor()?.trim().toLowerCase() !== 'false';
    }
    return process.stdout.isTTY === true;
}
/** Destaca cabeçalhos markdown e separadores do prompt para leitura humana. */
export function colorizePromptForDisplay(prompt, color) {
    if (!color) {
        return prompt;
    }
    return prompt
        .split('\n')
        .map((line) => {
        if (/^#{1,3} /.test(line)) {
            return `${ANSI.bold}${ANSI.cyan}${line}${ANSI.reset}`;
        }
        if (/^---+$/.test(line.trim())) {
            return `${ANSI.dim}${line}${ANSI.reset}`;
        }
        if (/^> /.test(line)) {
            return `${ANSI.dim}${line}${ANSI.reset}`;
        }
        if (/^\*\*[^*]+\*\*/.test(line)) {
            return `${ANSI.yellow}${line}${ANSI.reset}`;
        }
        return line;
    })
        .join('\n');
}
function formatMeta(prompt, english = false) {
    const chars = prompt.length;
    const lines = prompt.split('\n').length;
    const locale = english ? 'en-US' : 'pt-BR';
    return english
        ? `${chars.toLocaleString(locale)} chars · ${lines.toLocaleString(locale)} lines`
        : `${chars.toLocaleString(locale)} caracteres · ${lines.toLocaleString(locale)} linhas`;
}
function formatBanner(label, meta, color) {
    const title = `${label} ${meta}`;
    const border = '═'.repeat(Math.min(Math.max(title.length + 4, 48), 80));
    if (!color) {
        return `${border}\n  ${title}\n${border}`;
    }
    return (`${ANSI.bold}${ANSI.magenta}${border}${ANSI.reset}\n` +
        `${ANSI.bold}${ANSI.green}  ${label}${ANSI.reset} ${ANSI.dim}${meta}${ANSI.reset}\n` +
        `${ANSI.bold}${ANSI.magenta}${border}${ANSI.reset}`);
}
function formatPromptFooter(color, endMarker = PROMPT_END_MARKER) {
    const line = '─'.repeat(48);
    if (!color) {
        return `\n${line}\n  ${endMarker}\n${line}`;
    }
    return (`\n${ANSI.dim}${line}${ANSI.reset}\n` +
        `${ANSI.bold}${ANSI.green}  ${endMarker}${ANSI.reset}\n` +
        `${ANSI.dim}${line}${ANSI.reset}`);
}
/**
 * Emite o prompt completo imediatamente antes do envio ao Cursor SDK.
 *
 * - **Azure Pipelines:** seção colapsável `##[group]` / `##[endgroup]` + ANSI opcional.
 * - **GitHub Actions:** seção colapsável `::group::` / `::endgroup::` com rótulos em inglês.
 * - **Terminal local:** banners coloridos + corpo com destaque de seções markdown.
 */
export function logAgentPromptBeforeSend(logger, prompt) {
    const meta = formatMeta(prompt);
    const color = useAnsiColors();
    const body = colorizePromptForDisplay(prompt, color);
    if (isAzurePipeline()) {
        console.log(`##[group]${PROMPT_START_MARKER} ${meta}`);
        console.log(body);
        console.log(formatPromptFooter(color));
        console.log('##[endgroup]');
        logger.info(`${PROMPT_END_MARKER} (${meta}) — prompt completo no grupo colapsável acima`);
        return;
    }
    if (process.env.GITHUB_ACTIONS === 'true') {
        const englishMeta = formatMeta(prompt, true);
        console.log(`::group::Prompt start: ${englishMeta}`);
        console.log(body);
        console.log(formatPromptFooter(color, 'Prompt end'));
        console.log('::endgroup::');
        logger.info(`Prompt end (${englishMeta}) — full prompt in the collapsible group above`);
        return;
    }
    logger.info(formatBanner(PROMPT_START_MARKER, meta, color));
    console.log(body);
    logger.info(formatBanner(PROMPT_END_MARKER, meta, color));
}
//# sourceMappingURL=log-prompt.js.map