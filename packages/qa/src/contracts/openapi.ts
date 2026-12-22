import {z} from '@sprout/sdk/package';

export const OpenApiHttpMethodSchema = z.enum([
    'GET',
    'HEAD',
    'OPTIONS',
    'POST',
    'PUT',
    'PATCH',
    'DELETE',
]);

export const OpenApiContractDigestSchema = z.string()
    .regex(/^sha256:[0-9a-f]{64}$/u);

export const OpenApiJsonSchema = z.record(z.string(), z.unknown());

export const OpenApiParameterSchema = z.object({
    name: z.string().trim().min(1).max(256),
    in: z.enum(['path', 'query', 'header', 'cookie']),
    required: z.boolean(),
    description: z.string().max(2_000),
    style: z.string().max(64),
    explode: z.boolean(),
    schema: OpenApiJsonSchema,
}).strict();

export const OpenApiRequestBodySchema = z.object({
    required: z.boolean(),
    content: z.record(z.string(), OpenApiJsonSchema),
}).strict().nullable();

export const OpenApiOperationSummarySchema = z.object({
    operationKey: z.string().trim().min(1).max(2_304),
    operationId: z.string().trim().min(1).max(512).nullable(),
    method: OpenApiHttpMethodSchema,
    path: z.string().trim().min(1).max(2_048),
    summary: z.string().max(1_000),
    tags: z.array(z.string().max(128)).max(64),
    stateChanging: z.boolean(),
}).strict();

export const OpenApiOperationSchema = OpenApiOperationSummarySchema.extend({
    description: z.string().max(8_000),
    parameters: z.array(OpenApiParameterSchema).max(256),
    requestBody: OpenApiRequestBodySchema,
    responseStatuses: z.array(z.string().max(32)).max(128),
}).strict();

export const OpenApiSearchInputSchema = z.object({
    query: z.string().trim().max(500).default(''),
    limit: z.number().int().min(1).max(100).default(25),
}).strict();

export const OpenApiSearchResultSchema = z.object({
    contractDigest: OpenApiContractDigestSchema,
    title: z.string().max(500),
    version: z.string().max(128),
    totalOperations: z.number().int().nonnegative(),
    matches: z.array(OpenApiOperationSummarySchema).max(100),
}).strict();

export const OpenApiGetOperationInputSchema = z.object({
    operationKey: z.string().trim().min(1).max(2_304),
    contractDigest: OpenApiContractDigestSchema,
}).strict();

export const OpenApiGetOperationResultSchema = z.object({
    contractDigest: OpenApiContractDigestSchema,
    operation: OpenApiOperationSchema,
}).strict();

const OpenApiArgumentRecordSchema = z.record(z.string(), z.json());

const OpenApiInvocationBaseShape = {
    operationKey: z.string().trim().min(1).max(2_304),
    contractDigest: OpenApiContractDigestSchema,
    path: OpenApiArgumentRecordSchema.default({}),
    query: OpenApiArgumentRecordSchema.default({}),
    headers: OpenApiArgumentRecordSchema.default({}),
    body: z.json().nullable().default(null),
    contentType: z.string().trim().min(1).max(256).nullable().default(null),
    intent: z.string().trim().min(1).max(500),
    maxResponseBytes: z.number().int().min(512).max(16_384).default(8_192),
    timeoutMs: z.number().int().min(500).max(30_000).default(15_000),
} as const;

export const OpenApiProbeInputSchema = z.object(OpenApiInvocationBaseShape)
    .strict();

export const OpenApiRequestInputSchema = z.object(OpenApiInvocationBaseShape)
    .strict();

export type OpenApiOperation = z.infer<typeof OpenApiOperationSchema>;
export type OpenApiInvocation = z.infer<typeof OpenApiProbeInputSchema>;
