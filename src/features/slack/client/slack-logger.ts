import type {Logger as NestLogger} from '@nestjs/common';
import {LogLevel, type Logger as SlackLogger} from '@slack/logger';
import {ACTION_IDS} from '../ui/block-kit/ids';
import {classifySlackError} from './slack-error';

// Socket Mode prints every raw frame at debug level, including a submitted API key form.
const API_KEY_INPUT_VALUE = new RegExp(
    `("${ACTION_IDS.llmApiKeyInput}"\\s*:\\s*\\{[^{}]*"value"\\s*:\\s*)"(?:[^"\\\\]|\\\\.)*"`,
    'gu',
);

/**
 * Decorate the @slack/bolt logger with extra forensic context. Bolt's default
 * log lines for transport failures are too terse — e.g. "WebSocket error: 408"
 * with no underlying cause. This wrapper:
 *
 *  - Pulls fields off Error objects (code, statusCode, cause, address, target)
 *    so the log line carries actual diagnostic value.
 *  - Redacts the submitted LLM API key.
 *  - Suppresses bursts of identical messages (Slack reconnect loops can emit
 *    the same line every few seconds) — keeps the first occurrence, then
 *    folds the repeats into one summary every 30s.
 */
export function createSlackLogger(
    base: NestLogger,
): SlackLogger {
    let level: LogLevel = LogLevel.INFO;
    let name = 'slack';

    const dedup = new MessageDeduper({
        windowMs: 30_000,
        emit: (line, repeats) => {
            base.warn(`${tagged(line)} — repeated ${repeats}× in last 30s`);
        },
    });

    const format = (msg: unknown[]): string => msg.map(stringifyForLog).join(' ')
        .replace(API_KEY_INPUT_VALUE, '$1"[redacted]"');
    const tagged = (text: string): string => `${name}: ${text}`;

    const enrich = (text: string): string => tagged(text);

    const logger: SlackLogger = {
        debug: (...msg) => {
            base.debug(tagged(format(msg)));
        },
        info: (...msg) => {
            base.log(tagged(format(msg)));
        },
        warn: (...msg) => {
            const text = format(msg);
            if (dedup.shouldSuppress(text)) return;
            base.warn(enrich(text));
        },
        error: (...msg) => {
            const text = format(msg);
            if (dedup.shouldSuppress(text)) return;
            base.error(enrich(text));
        },
        setLevel: (next: LogLevel) => {
            level = next;
        },
        getLevel: () => level,
        setName: (next: string) => {
            name = next;
        },
    };

    return logger;
}

function stringifyForLog(value: unknown): string {
    if (value instanceof Error) return describeError(value);
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    try {
        return JSON.stringify(value);
    } catch {
        return String(value);
    }
}

/**
 * Squeeze every diagnostic field off an Error into a single line. Different
 * subsystems put different things on the error: undici/ws use `code`, Web API
 * errors may use `response.status`, dns failures put `address`+`port`. Take whatever
 * is present and append it after the message.
 */
function describeError(error: Error): string {
    const classified = classifySlackError(error);
    const parts: string[] = [classified.message];
    const fields: Array<[string, unknown]> = [];
    const erec = error as unknown as Record<string, unknown>;
    if (typeof erec.code === 'string') fields.push(['code', erec.code]);
    if (typeof erec.errno === 'number') fields.push(['errno', erec.errno]);
    if (typeof erec.syscall === 'string') fields.push(['syscall', erec.syscall]);
    if (typeof erec.address === 'string') fields.push(['address', erec.address]);
    if (typeof erec.port === 'number') fields.push(['port', erec.port]);
    if (typeof erec.statusCode === 'number') fields.push(['statusCode', erec.statusCode]);
    if (typeof erec.target === 'string') fields.push(['target', erec.target]);
    const response = erec.response as Record<string, unknown> | undefined;
    if (response && typeof response.status === 'number') fields.push(['response.status', response.status]);
    if (response && response.headers && typeof response.headers === 'object') {
        const headers = response.headers as Record<string, unknown>;
        const retryAfter = headers['retry-after'] ?? headers['Retry-After'];
        if (retryAfter !== undefined) fields.push(['retryAfter', retryAfter]);
    }
    if (fields.length > 0) {
        parts.push(`[${fields.map(([k, v]) => `${k}=${formatField(v)}`).join(' ')}]`);
    }
    const cause = (error as unknown as {cause?: unknown}).cause;
    if (cause instanceof Error) {
        parts.push(`← caused by: ${describeError(cause)}`);
    } else if (typeof cause === 'string') {
        parts.push(`← caused by: ${cause}`);
    }
    return parts.join(' ');
}

function formatField(value: unknown): string {
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    try {
        return JSON.stringify(value);
    } catch {
        return String(value);
    }
}

/**
 * Collapse bursts of identical log lines. The first occurrence of a message
 * passes through immediately; subsequent identical lines within `windowMs`
 * are counted, and one summary line is emitted at window close.
 *
 * This is intentionally a cheap in-memory tracker (single string key, no
 * sliding window) — Slack's reconnect loops cycle the same error every few
 * seconds, and we just want to stop spamming. A different message resets
 * the suppression immediately.
 */
class MessageDeduper {
    private lastKey: string | null = null;
    private lastSeenAt = 0;
    private repeats = 0;
    private flushTimer: NodeJS.Timeout | null = null;

    constructor(private readonly opts: {windowMs: number; emit: (line: string, repeats: number) => void}) {}

    shouldSuppress(text: string): boolean {
        const now = Date.now();
        if (this.lastKey === text && now - this.lastSeenAt < this.opts.windowMs) {
            this.repeats++;
            this.lastSeenAt = now;
            this.scheduleFlush(text);
            return true;
        }
        // Different message OR window expired. Flush any pending counter for
        // the previous key, then accept this one as the new "first".
        this.flush();
        this.lastKey = text;
        this.lastSeenAt = now;
        this.repeats = 0;
        return false;
    }

    private scheduleFlush(text: string): void {
        if (this.flushTimer !== null) return;
        const timer = setTimeout(() => {
            this.flushTimer = null;
            if (this.lastKey === text) this.flush();
        }, this.opts.windowMs);
        if (typeof timer.unref === 'function') timer.unref();
        this.flushTimer = timer;
    }

    private flush(): void {
        if (this.repeats > 0 && this.lastKey !== null) {
            this.opts.emit(this.lastKey, this.repeats);
        }
        this.repeats = 0;
        if (this.flushTimer !== null) {
            clearTimeout(this.flushTimer);
            this.flushTimer = null;
        }
    }
}
