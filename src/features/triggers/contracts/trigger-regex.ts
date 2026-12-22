import {RE2JS} from 're2js';

const MAX_TRIGGER_PATTERN_LENGTH = 500;
const MAX_TRIGGER_MATCH_BYTES = 16 * 1024;
const MAX_CACHED_TRIGGER_REGEXES = 512;
const regexCache = new Map<string, RE2JS>();

export function validateTriggerRegex(pattern: string): void {
    compileTriggerRegex(pattern);
}

export function testTriggerRegex(pattern: string, value: string): boolean {
    return compileTriggerRegex(pattern).test(boundTriggerMatchValue(value));
}

export function boundTriggerMatchValue(value: string): string {
    if (Buffer.byteLength(value, 'utf8') <= MAX_TRIGGER_MATCH_BYTES) return value;
    return Buffer.from(value, 'utf8').subarray(0, MAX_TRIGGER_MATCH_BYTES).toString('utf8');
}

function compileTriggerRegex(pattern: string): RE2JS {
    if (pattern.length === 0 || pattern.length > MAX_TRIGGER_PATTERN_LENGTH) {
        throw new Error(`Trigger regex pattern must be between 1 and ${MAX_TRIGGER_PATTERN_LENGTH} characters.`);
    }
    const cached = regexCache.get(pattern);
    if (cached) return cached;
    let compiled: RE2JS;
    try {
        compiled = RE2JS.compile(pattern);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Unsupported trigger regex pattern: ${message}`);
    }
    if (regexCache.size >= MAX_CACHED_TRIGGER_REGEXES) {
        const oldestPattern = regexCache.keys().next().value;
        if (oldestPattern !== undefined) regexCache.delete(oldestPattern);
    }
    regexCache.set(pattern, compiled);
    return compiled;
}
