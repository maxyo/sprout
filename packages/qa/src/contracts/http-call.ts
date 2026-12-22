import {z} from '@sprout/sdk/package';
import {OpenApiContractDigestSchema} from './openapi';

export const RESERVED_HEADER_NAMES: ReadonlySet<string> = new Set([
    'authorization',
    'proxy-authorization',
    'cookie',
    'host',
    'content-length',
    'connection',
    'transfer-encoding',
    'expect',
    'upgrade',
    'idempotency-key',
]);

export const REQUEST_MAX_SERIALIZED_BYTES = 32_768;

const QueryRecordSchema = z.record(z.string(), z.array(z.string()).max(256));
const HeaderRecordSchema = z.record(z.string(), z.string());

export const CallOutcomeSchema = z.enum([
    'responded',
    'transport_error',
    'timeout',
    'response_too_large',
    'blocked_by_policy',
]);

export const AuthSchemeSchema = z.literal('bearer');

export const CallResultSchema = z.object({
    operationKey: z.string().trim().min(1).max(2_304),
    operationId: z.string().trim().min(1).max(512).nullable(),
    contractDigest: OpenApiContractDigestSchema,
    requestDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/u),
    request: z.object({
        method: z.string(),
        url: z.string(),
        query: QueryRecordSchema,
        headers: HeaderRecordSchema,
        body: z.string(),
        intent: z.string(),
        authHeaderName: z.literal('Authorization'),
        authScheme: AuthSchemeSchema,
        queryKeys: z.array(z.string()).max(256),
        headerNames: z.array(z.string()).max(256),
        bodyBytes: z.number().int().nonnegative(),
        bodySha256: z.string(),
        idempotencyKeyHeaderSent: z.boolean(),
    }).strict(),
    response: z.object({
        status: z.number().int().min(100).max(599),
        headers: z.record(z.string(), z.string()),
        setCookieCount: z.number().int().nonnegative(),
        bodyBytes: z.number().int().nonnegative(),
        bodySha256: z.string(),
        bodySnippet: z.string(),
        bodyTruncated: z.boolean(),
    }).strict().nullable(),
    outcome: CallOutcomeSchema,
    detail: z.string().max(2_000).nullable(),
    durationMs: z.number().int().nonnegative(),
}).strict();

export type CallResult = z.infer<typeof CallResultSchema>;
