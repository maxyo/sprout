import {createHash} from 'node:crypto';
import {gzipSync, gunzipSync} from 'node:zlib';
import {z} from 'zod';

const MAX_DECODED_BYTES = 1_048_576;
const CompressedPlanSchema = z.object({
    encoding: z.literal('gzip-base64'),
    digest: z.string().regex(/^[0-9a-f]{64}$/u),
    data: z.string().max(32_768).regex(/^[A-Za-z0-9+/]+={0,2}$/u),
}).strict();

export function encodeStoredPlan(serialized: string, limit: number): unknown {
    const bytes = Buffer.byteLength(serialized, 'utf8');
    if (bytes <= limit) return JSON.parse(serialized) as unknown;
    if (bytes > MAX_DECODED_BYTES) return null;
    const value = {
        encoding: 'gzip-base64',
        digest: createHash('sha256').update(serialized).digest('hex'),
        data: gzipSync(serialized).toString('base64'),
    };
    return Buffer.byteLength(JSON.stringify(value), 'utf8') <= limit ? value : null;
}

export function decodeStoredPlan(value: unknown): unknown {
    const compressed = CompressedPlanSchema.safeParse(value);
    if (!compressed.success) return value;
    try {
        const bytes = gunzipSync(Buffer.from(compressed.data.data, 'base64'), {
            maxOutputLength: MAX_DECODED_BYTES,
        });
        if (createHash('sha256').update(bytes).digest('hex') !== compressed.data.digest) return null;
        return JSON.parse(bytes.toString('utf8')) as unknown;
    } catch {
        return null;
    }
}
