import {z} from 'zod';

const EvalIdentitySchema = z.string().min(6).max(256).regex(/^eval:/u);
const NameSchema = z.string().trim().min(1).max(128);
const JsonObjectSchema = z.record(z.string(), z.json());

export const EvalWorkflowMemorySeedSchema = z.object({
    candidates: z.array(z.object({
        ref: NameSchema,
        entity: z.string().trim().min(1).max(64),
        data: JsonObjectSchema,
        relations: z.array(z.object({
            relation: z.string().trim().min(1).max(64),
            direction: z.enum(['out', 'in']),
            target: z.object({candidateRef: NameSchema}).strict(),
            data: JsonObjectSchema.optional(),
        }).strict()).max(16).default([]),
    }).strict()).min(1).max(5),
    intent: z.object({
        importance: z.number().min(0).max(1).optional(),
        confidence: z.number().min(0).max(1).optional(),
        observedAt: z.iso.datetime({offset: true}).optional(),
    }).strict().optional(),
}).strict().superRefine((value, context) => {
    const refs = new Set(value.candidates.map(({ref}) => ref));
    if (refs.size !== value.candidates.length) {
        context.addIssue({code: 'custom', path: ['candidates'], message: 'Memory fixture candidate refs must be unique.'});
    }
    for (const [index, candidate] of value.candidates.entries()) {
        for (const [relationIndex, relation] of candidate.relations.entries()) {
            if (!refs.has(relation.target.candidateRef)) {
                context.addIssue({code: 'custom', path: ['candidates', index, 'relations', relationIndex, 'target'],
                    message: 'Memory fixtures may link only candidates from the same seed batch.'});
            }
        }
    }
    if (new TextEncoder().encode(JSON.stringify(value)).byteLength > 32 * 1024) {
        context.addIssue({code: 'custom', message: 'Memory fixture exceeds the 32 KiB seed limit.'});
    }
});

export const EvalWorkflowMemoryFixtureRequestSchema = z.object({
    runId: z.uuid(), userId: EvalIdentitySchema, teamId: EvalIdentitySchema,
    seed: EvalWorkflowMemorySeedSchema,
}).strict();

export const EvalWorkflowMemoryFixtureResponseSchema = z.object({
    kind: z.literal('workflow_memory_fixture'),
    runId: z.uuid(), userId: EvalIdentitySchema, teamId: EvalIdentitySchema,
    memoryDefinitionDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    entries: z.array(z.object({
        entity: z.string().min(1).max(64), id: z.string().min(1).max(256),
        action: z.enum(['created', 'found', 'updated', 'resurrected']),
    }).strict()).max(5),
}).strict();

export type EvalWorkflowMemorySeed = z.infer<typeof EvalWorkflowMemorySeedSchema>;
export type EvalWorkflowMemoryFixtureRequest = z.infer<typeof EvalWorkflowMemoryFixtureRequestSchema>;
export type EvalWorkflowMemoryFixtureResponse = z.infer<typeof EvalWorkflowMemoryFixtureResponseSchema>;
