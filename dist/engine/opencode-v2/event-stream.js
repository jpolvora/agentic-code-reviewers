import { env } from '../../env.js';
import { directoriesMatch, formatSessionStatus } from '../opencode/event-stream.js';
import { OpencodeV2StreamInactivityError, createOpencodeStreamGoneError, formatOpencodeStreamBusyLog, resolveStreamInactivityMs, resolveStreamProbeMs, } from '../stream-watchdog.js';
export { OpencodeV2StreamInactivityError } from '../stream-watchdog.js';
const TERMINAL_EVENT_TYPES = new Set([
    'session.idle',
    'session.execution.succeeded',
    'session.execution.failed',
    'session.execution.interrupted',
]);
/** The SSE iterator ended after `ready` without a terminal event. */
export class OpencodeV2StreamEndedError extends Error {
    constructor(message = 'OpenCode v2 event stream ended before a terminal event') {
        super(message);
        this.name = 'OpencodeV2StreamEndedError';
    }
}
function readEvent(raw) {
    if (!raw || typeof raw !== 'object')
        return undefined;
    const event = raw;
    if (typeof event.type !== 'string')
        return undefined;
    const data = event.data && typeof event.data === 'object'
        ? event.data
        : undefined;
    const location = event.location && typeof event.location === 'object'
        ? event.location
        : undefined;
    return {
        type: event.type,
        ...(location
            ? { location: { directory: typeof location.directory === 'string' ? location.directory : undefined } }
            : {}),
        ...(data ? { data } : {}),
    };
}
/** Extrai o reply de auto-reject de um `permission.asked` válido. */
export function buildOpencodeV2PermissionReply(event) {
    const parsed = readEvent(event);
    if (!parsed || parsed.type !== 'permission.asked')
        return undefined;
    const requestID = parsed.data?.id;
    const sessionID = parsed.data?.sessionID;
    if (typeof requestID !== 'string' || !requestID)
        return undefined;
    if (typeof sessionID !== 'string' || !sessionID)
        return undefined;
    return { sessionID, requestID, decision: 'reject' };
}
/** Mapeia o evento v2 para a linha de log (`tag`, `message`) usada pelo adapter v1. */
export function mapOpencodeV2Event(event) {
    const parsed = readEvent(event);
    if (!parsed)
        return undefined;
    const data = parsed.data ?? {};
    switch (parsed.type) {
        case 'session.status': {
            const status = data.status;
            if (!status || typeof status !== 'object')
                return undefined;
            return {
                tag: '[status]',
                message: formatSessionStatus(status),
            };
        }
        case 'session.idle':
            return { tag: '[status]', message: 'idle' };
        case 'session.tool.called':
        case 'session.tool.success':
        case 'session.tool.failed': {
            const callID = typeof data.id === 'string' ? data.id : 'unknown';
            return {
                tag: '[tool]',
                message: `${parsed.type.slice('session.tool.'.length)} — ${callID}`,
            };
        }
        case 'session.reasoning.delta': {
            if (typeof data.delta !== 'string')
                return undefined;
            return { tag: '[reasoning]', message: data.delta };
        }
        case 'session.text.delta': {
            if (typeof data.delta !== 'string')
                return undefined;
            return { tag: '[assistant]', message: data.delta };
        }
        default:
            return undefined;
    }
}
function resolveStreamReasoning(value) {
    if (value !== undefined)
        return value;
    const raw = env.opencodeStreamReasoning()?.trim().toLowerCase();
    if (!raw)
        return true;
    return !['false', '0', 'off', 'no'].includes(raw);
}
function belongsToSession(event, sessionID) {
    return event.data?.sessionID === sessionID;
}
function writeStreamDelta(state, tag, message) {
    const stream = tag === '[assistant]' ? 'assistant' : 'reasoning';
    if (state.last !== stream) {
        if (state.last !== 'other')
            process.stdout.write('\n');
        process.stdout.write(`[${new Date().toISOString()}] [INFO] ${tag} `);
        state.last = stream;
    }
    process.stdout.write(message);
}
function finishStreamLine(state) {
    if (state.last !== 'other') {
        process.stdout.write('\n');
        state.last = 'other';
    }
}
function createWatchdog(options, abort, signal) {
    const inactivityMs = resolveStreamInactivityMs(options.streamInactivityMs);
    const probeMs = resolveStreamProbeMs(options.probeMs);
    let timer;
    let probing = false;
    const clear = () => {
        if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
        }
    };
    const failServerGone = () => {
        const error = createOpencodeStreamGoneError(inactivityMs);
        options.fatalAbort?.abort(error);
        abort.abort(error);
    };
    const schedule = () => {
        clear();
        if (signal.aborted)
            return;
        timer = setTimeout(() => void probe(), inactivityMs);
    };
    const probe = async () => {
        if (signal.aborted || probing)
            return;
        probing = true;
        try {
            const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(probeMs)]);
            let healthy = true;
            try {
                await options.client.location.get({ location: { directory: options.directory } }, { signal: probeSignal });
            }
            catch {
                healthy = false;
            }
            if (signal.aborted)
                return;
            if (healthy) {
                options.logger.info(formatOpencodeStreamBusyLog(inactivityMs));
                schedule();
                return;
            }
            options.logger.error(`OpenCode v2: server gone — no response after ${Math.round(inactivityMs / 1000)}s ` +
                'without stream events');
            failServerGone();
        }
        finally {
            probing = false;
        }
    };
    schedule();
    return { touch: schedule, dispose: clear };
}
async function rejectPermission(options, event) {
    const reply = buildOpencodeV2PermissionReply(event);
    if (!reply) {
        options.logger.warn('[permission] evento sem requestID/sessionID; ignorado');
        return;
    }
    const action = typeof event.data?.action === 'string' ? event.data.action : 'unknown';
    options.logger.info(`[permission] ${action} — auto-${reply.decision}`);
    try {
        await options.client.permission.reply(reply);
    }
    catch (error) {
        options.logger.warn(`[permission] falha ao rejeitar: ${error instanceof Error ? error.message : String(error)}`);
    }
}
export async function consumeOpencodeV2EventStream(options) {
    const abort = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, abort.signal]) : abort.signal;
    const watchdog = createWatchdog(options, abort, signal);
    const streamState = { last: 'other' };
    let ready = false;
    let terminalSeen = false;
    try {
        const events = options.client.event.subscribe({
            signal,
            onActivity: () => watchdog.touch(),
        });
        for await (const raw of events) {
            if (signal.aborted)
                break;
            watchdog.touch();
            if (!ready) {
                ready = true;
                options.onReady?.();
            }
            const event = readEvent(raw);
            if (!event)
                continue;
            if (event.location?.directory && !directoriesMatch(event.location.directory, options.directory)) {
                continue;
            }
            if (event.type === 'permission.asked') {
                if (belongsToSession(event, options.sessionID)) {
                    void rejectPermission(options, event);
                }
                continue;
            }
            if (!belongsToSession(event, options.sessionID))
                continue;
            if (TERMINAL_EVENT_TYPES.has(event.type)) {
                terminalSeen = true;
                options.onTerminal?.(event);
            }
            const entry = mapOpencodeV2Event(event);
            if (!entry)
                continue;
            if (entry.tag === '[reasoning]' && !resolveStreamReasoning(options.streamReasoning))
                continue;
            if (entry.tag === '[assistant]' && !options.verbose)
                continue;
            if (entry.tag === '[reasoning]' || entry.tag === '[assistant]') {
                writeStreamDelta(streamState, entry.tag, entry.message);
                continue;
            }
            finishStreamLine(streamState);
            options.logger.info(`${entry.tag} ${entry.message}`);
        }
        if (!signal.aborted && ready && !terminalSeen) {
            const error = new OpencodeV2StreamEndedError();
            options.logger.error(error.message);
            options.fatalAbort?.abort(error);
            throw error;
        }
        if (!ready) {
            options.onStartupError?.(new Error('OpenCode v2 event stream ended before the first event'));
        }
        const reason = abort.signal.reason;
        if (reason instanceof OpencodeV2StreamInactivityError) {
            throw reason;
        }
    }
    catch (error) {
        if (!ready) {
            options.onStartupError?.(error);
        }
        throw error;
    }
    finally {
        watchdog.dispose();
        finishStreamLine(streamState);
    }
}
export function startOpencodeV2EventStream(options) {
    const controller = new AbortController();
    const linkedSignal = options.signal
        ? AbortSignal.any([options.signal, controller.signal])
        : controller.signal;
    let settled = false;
    let readySeen = false;
    let resolveReady;
    let rejectReady;
    const ready = new Promise((resolve, reject) => {
        resolveReady = resolve;
        rejectReady = reject;
    });
    ready.catch(() => { });
    const settle = (error) => {
        if (settled)
            return;
        settled = true;
        if (error === undefined) {
            resolveReady();
        }
        else {
            rejectReady(error);
        }
    };
    const task = consumeOpencodeV2EventStream({
        ...options,
        signal: linkedSignal,
        onReady: () => {
            readySeen = true;
            settle();
        },
        onStartupError: (error) => settle(error),
        onTerminal: options.onTerminal,
    }).catch((error) => {
        settle(error);
        if (controller.signal.aborted)
            return;
        const message = error instanceof Error ? error.message : String(error);
        if (error instanceof OpencodeV2StreamInactivityError) {
            options.logger.error(message);
            options.fatalAbort?.abort(error);
            return;
        }
        if (linkedSignal.aborted || !readySeen)
            return;
        options.logger.error(`OpenCode v2 event stream ended: ${message}`);
        options.fatalAbort?.abort(error);
    });
    return {
        ready,
        stop() {
            controller.abort();
            void task;
        },
    };
}
//# sourceMappingURL=event-stream.js.map