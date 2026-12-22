import {createHash} from 'node:crypto';
import {z} from 'zod';

export class JsonPayloadInspectionLimitError extends Error {
    readonly limitBytes = 16_777_216;
    constructor(readonly totalBytes: number) {
        super('Saved payload exceeds the 16 MiB inspection limit.');
    }
    summary() { return {$sproutPayloadUnavailable: {reason: 'size_limit', totalBytes: this.totalBytes, limitBytes: this.limitBytes}}; }
}

export const JsonTextRangeSchema = z.object({
    offset: z.coerce.number().int().min(0).max(1_073_741_824).default(0),
    limitBytes: z.coerce.number().int().min(256).max(16_000).default(8_000),
    pointer: z.string().max(2_048).default(''),
    digest: z.string().regex(/^sha256:[a-f0-9]{64}$/u).optional(),
}).strict();

export const JsonTextPageSchema = z.object({
    encoding: z.literal('utf-8'),
    pointer: z.string(),
    text: z.string(),
    offset: z.number().int().nonnegative(),
    nextOffset: z.number().int().nonnegative().nullable(),
    totalBytes: z.number().int().nonnegative(),
    digest: z.string(),
    complete: z.boolean(),
});

export function jsonTextPage(value: unknown, input: Partial<z.input<typeof JsonTextRangeSchema>> = {}) {
    const range = JsonTextRangeSchema.parse(input);
    const selected = jsonPointer(value, range.pointer);
    const bytes = Buffer.from(JSON.stringify(selected === undefined ? null : selected, null, 2));
    const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    if (range.digest !== undefined && range.digest !== digest) throw new Error('JSON result changed; restart from offset 0.');
    if (range.offset > bytes.length || (range.offset < bytes.length && (bytes[range.offset] & 0xc0) === 0x80)) {
        throw new Error('JSON offset must be an existing UTF-8 character boundary.');
    }
    let end = Math.min(bytes.length, range.offset + range.limitBytes);
    while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end -= 1;
    return JsonTextPageSchema.parse({encoding: 'utf-8', pointer: range.pointer,
        text: bytes.subarray(range.offset, end).toString('utf8'), offset: range.offset,
        nextOffset: end < bytes.length ? end : null, totalBytes: bytes.length, digest,
        complete: range.offset === 0 && end === bytes.length});
}

export function jsonPointer(value: unknown, pointer: string): unknown {
    if (pointer === '') return value;
    if (!pointer.startsWith('/')) throw new Error('Use an RFC 6901 JSON pointer starting with /.');
    let current = value;
    for (const encoded of pointer.slice(1).split('/')) {
        if (/~(?![01])/u.test(encoded)) throw new Error('Invalid JSON pointer escape.');
        const key = encoded.replace(/~1/gu, '/').replace(/~0/gu, '~');
        if (typeof current !== 'object' || current === null || !Object.prototype.hasOwnProperty.call(current, key)) {
            throw new Error('JSON pointer does not identify an existing value.');
        }
        current = (current as Readonly<Record<string, unknown>>)[key];
    }
    return current;
}

export function boundedJsonText(value: unknown, limitBytes = 8_000): string {
    const page = jsonTextPage(value, {limitBytes});
    return page.complete ? page.text : JSON.stringify({$sproutJsonPage: page});
}
