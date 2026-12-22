import {defineContract, z} from '@sprout/sdk/package';
import {
    assertUnique,
    assertValidUnicode,
    sha256Utf8Digest,
} from './schema-refinements';

const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TASK_KEY_PATTERN = /^[^:\s]+:[^\s]+$/;
const SHA256_PATTERN = /^sha256:[0-9a-f]{64}$/;
const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,255}$/;
const MIME_TYPE_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i;

export const SemanticIdentifierSchema = z.string()
    .trim()
    .min(1)
    .max(256)
    .regex(IDENTIFIER_PATTERN);

export const Rfc3339Schema = z.iso.datetime({offset: true});

export const UuidSchema = z.string()
    .regex(UUID_V4_PATTERN, 'must be a canonical lowercase RFC 4122 UUID v4')
    .describe('Canonical lowercase RFC 4122 UUID v4.');

export const TaskKeySchema = z.string()
    .min(1)
    .max(512)
    .regex(TASK_KEY_PATTERN, 'must contain a non-empty namespace and opaque key')
    .describe('Stable namespaced task key including its source scope.');

export const IdentifierContractSchema = defineContract(
    'sprout://contracts/identifier',
    z.union([UuidSchema, TaskKeySchema]),
);

export type JsonValue =
    | null
    | boolean
    | number
    | string
    | JsonValue[]
    | {[key: string]: JsonValue};

export const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
    z.union([
        z.null(),
        z.boolean(),
        z.number(),
        z.string().superRefine(assertValidUnicode),
        z.array(JsonValueSchema).max(100_000),
        z.record(z.string().min(1).superRefine(assertValidUnicode), JsonValueSchema),
    ])
);

export const HashValueSchema = z.object({
    algorithm: z.literal('sha256'),
    canonicalization: z.enum(['rfc8785', 'utf8']),
    digest: z.string().regex(SHA256_PATTERN),
    valueType: z.enum(['null', 'boolean', 'number', 'string', 'array', 'object']),
    normalization: z.enum(['raw_json', 'contract_normalized']),
    effectiveSchemaId: z.string().trim().min(1).max(1_024).nullable(),
}).strict().superRefine((hash, context) => {
    if (hash.canonicalization === 'utf8' && hash.valueType !== 'string') {
        context.addIssue({
            code: 'custom',
            message: 'utf8 canonicalization is valid only for string values',
            path: ['valueType'],
        });
    }
    if (hash.normalization === 'contract_normalized' && hash.effectiveSchemaId === null) {
        context.addIssue({
            code: 'custom',
            message: 'contract_normalized hashes require effectiveSchemaId',
            path: ['effectiveSchemaId'],
        });
    }
    if (hash.normalization === 'raw_json' && hash.effectiveSchemaId !== null) {
        context.addIssue({
            code: 'custom',
            message: 'raw_json hashes must not declare effectiveSchemaId',
            path: ['effectiveSchemaId'],
        });
    }
});

export type HashValue = z.infer<typeof HashValueSchema>;

export const UuidBatchSchema = z.object({
    ids: z.array(UuidSchema).min(1).max(256),
}).strict().superRefine((batch, context) => {
    assertUnique(batch.ids, context, ['ids']);
});

export const WorkflowValueToolsContractSchema = defineContract(
    'sprout://contracts/workflow-value-tools',
    z.union([
        JsonValueSchema,
        UuidBatchSchema,
        HashValueSchema,
    ]),
);

export const PrincipalRefSchema = defineContract('sprout://contracts/principal-ref', z.object({
    kind: z.literal('sprout_user'),
    userId: UuidSchema,
}).strict());

export const BlobDigestSchema = z.string().regex(SHA256_PATTERN);

export const BlobRefSchema = defineContract('sprout://contracts/blob-ref', z.object({
    kind: z.literal('sprout_blob'),
    blobId: UuidSchema,
    mediaType: z.string().trim().min(3).max(255).regex(MIME_TYPE_PATTERN),
    sizeBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    digest: BlobDigestSchema,
}).strict());

export const ArtifactPayloadSchema = z.discriminatedUnion('kind', [
    z.object({
        kind: z.literal('inline_text'),
        mediaType: z.string().trim().min(3).max(255).regex(MIME_TYPE_PATTERN),
        charset: z.literal('utf-8'),
        content: z.string().max(524_288),
        digest: BlobDigestSchema,
    }).strict().superRefine((payload, context) => {
        const digest = sha256Utf8Digest(payload.content);
        if (payload.digest !== digest) {
            context.addIssue({
                code: 'custom',
                message: 'digest must match the exact UTF-8 content bytes',
                path: ['digest'],
            });
        }
    }),
    z.object({
        kind: z.literal('blob'),
        blob: BlobRefSchema,
    }).strict(),
]);

export const ArtifactKindSchema = z.enum([
    'specification',
    'technical_plan',
    'audit_report',
    'review_report',
    'delivery_report',
    'other',
]);

export const ArtifactSchema = defineContract('sprout://contracts/artifact', z.object({
    id: UuidSchema,
    kind: ArtifactKindSchema,
    title: z.string().trim().min(1).max(300),
    payload: ArtifactPayloadSchema,
    sourceRunId: UuidSchema,
    createdAt: Rfc3339Schema,
}).strict());
