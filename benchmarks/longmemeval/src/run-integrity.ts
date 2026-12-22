import {z} from 'zod';
import {AdapterBundleContractSchema} from './adapter-integrity';
import {canonicalSha256} from './canonical-json';
import {DatasetNameSchema} from './contracts';
import {
    LongMemRetrievalContractSchema,
    ModelBindingsSchema,
    modelContractFingerprint,
} from './models';

const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const IMAGE_ID_PATTERN = /^sha256:[a-f0-9]{64}$/u;

export const BenchmarkRunContractMaterialSchema = z.object({
    version: z.literal(1),
    schemaVersion: z.number().int().positive(),
    kind: z.enum(['run', 'campaign']),
    dataset: z.object({
        name: DatasetNameSchema,
        sha256: z.string().regex(SHA256_PATTERN),
        selectedQuestionIds: z.array(z.string().min(1).max(256)).min(1),
        selectionStrategy: z.enum(['deterministic_stratified', 'per_stratum']),
    }).strict(),
    upstreamCommit: z.string().min(1).nullable(),
    runtime: z.object({
        serverMode: z.literal('managed'),
        image: z.string().trim().min(1).max(256),
        imageId: z.string().regex(IMAGE_ID_PATTERN),
        judgeBundleSha256: z.string().regex(SHA256_PATTERN),
        requestTimeoutMs: z.number().int().min(1_000).max(3_600_000),
    }).strict(),
    sprout: z.object({
        agentName: z.literal('assistant'),
        provider: z.enum(['codex', 'claude']),
        runtimeMode: z.enum(['configured', 'agent']),
        credentialKind: z.enum(['openai_api_key', 'anthropic_api_key']),
    }).strict(),
    formation: z.object({
        mode: z.literal('auto'),
        sourceAgentName: z.literal('assistant'),
        consolidationInactivityMs: z.number().int().positive(),
    }).strict(),
    models: ModelBindingsSchema,
    modelContractFingerprint: z.string().regex(SHA256_PATTERN),
    retrieval: LongMemRetrievalContractSchema,
    subjectAdapter: AdapterBundleContractSchema,
    campaignInputSha256: z.string().regex(SHA256_PATTERN).nullable(),
    campaignShards: z.array(z.object({
        output: z.string().min(1),
        runFingerprint: z.string().regex(SHA256_PATTERN),
        selectedQuestionIds: z.array(z.string().min(1).max(256)).min(1),
    }).strict()).min(1).nullable(),
}).strict().superRefine((value, context) => {
    if ((value.kind === 'run') !== (value.campaignShards === null)) {
        context.addIssue({
            code: 'custom',
            path: ['campaignShards'],
            message: 'run contracts cannot have shards and campaign contracts must have shards',
        });
    }
    if (value.modelContractFingerprint !== modelContractFingerprint(value.models)) {
        context.addIssue({
            code: 'custom',
            path: ['modelContractFingerprint'],
            message: 'model contract fingerprint is stale',
        });
    }
    const selected = new Set<string>();
    for (const questionId of value.dataset.selectedQuestionIds) {
        if (selected.has(questionId)) {
            context.addIssue({
                code: 'custom',
                path: ['dataset', 'selectedQuestionIds'],
                message: `duplicate selected question id: ${questionId}`,
            });
        }
        selected.add(questionId);
    }
    if (value.campaignShards !== null) {
        const fromShards = value.campaignShards.flatMap((shard) => shard.selectedQuestionIds);
        if (JSON.stringify(fromShards) !== JSON.stringify(value.dataset.selectedQuestionIds)) {
            context.addIssue({
                code: 'custom',
                path: ['campaignShards'],
                message: 'campaign shard questions must exactly project the selected question order',
            });
        }
    }
});

export const BenchmarkRunContractSchema = z.object({
    material: BenchmarkRunContractMaterialSchema,
    fingerprint: z.string().regex(SHA256_PATTERN),
}).strict().superRefine((value, context) => {
    const expected = canonicalSha256(value.material);
    if (value.fingerprint !== expected) {
        context.addIssue({
            code: 'custom',
            path: ['fingerprint'],
            message: `stale run contract fingerprint: expected ${expected}`,
        });
    }
});

export type BenchmarkRunContractMaterial = z.infer<typeof BenchmarkRunContractMaterialSchema>;
export type BenchmarkRunContract = z.infer<typeof BenchmarkRunContractSchema>;

export function sealBenchmarkRunContract(
    material: BenchmarkRunContractMaterial,
): BenchmarkRunContract {
    const parsed = BenchmarkRunContractMaterialSchema.parse(material);
    return BenchmarkRunContractSchema.parse({
        material: parsed,
        fingerprint: canonicalSha256(parsed),
    });
}
