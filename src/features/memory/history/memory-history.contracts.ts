import {AsyncLocalStorage} from 'node:async_hooks';
import {z} from 'zod';
import {MemoryEdgeSchema, MemoryNodeSchema} from '../memory.contracts';

export const MEMORY_HISTORY_RETENTION_MS = 365 * 24 * 60 * 60 * 1_000;
export const MemoryHistoryAttributionSchema = z.strictObject({
    runId: z.number().int().positive().nullable().default(null),
    conversationKey: z.string().nullable().default(null),
    messageId: z.string().nullable().default(null),
    userId: z.string().nullable().default(null),
    agentId: z.string().nullable().default(null),
    workflowRunId: z.string().nullable().default(null),
    workflowStepId: z.string().nullable().default(null),
    channel: z.string().nullable().default(null),
    threadId: z.string().nullable().default(null),
    formationJobId: z.string().nullable().default(null),
});
export type MemoryHistoryAttribution = z.infer<typeof MemoryHistoryAttributionSchema>;
export const MemoryHistoryOperationSchema = z.enum(['created', 'changed', 'used', 'deleted', 'relation_added', 'relation_changed', 'relation_removed']);
export const MemoryHistoryStageSchema = z.enum(['context_preparation', 'tool_delivery', 'workflow_step', 'subagent', 'extraction', 'reconciliation', 'consolidation', 'publication', 'human', 'projection']);
export const MemoryHistoryEventSchema = z.strictObject({
    eventId: z.string(), teamId: z.string(), occurredAt: z.iso.datetime(),
    operation: MemoryHistoryOperationSchema, source: z.string(), stage: MemoryHistoryStageSchema,
    entity: z.string(), recordId: z.string(), snapshotId: z.string().nullable(),
    snapshotStatus: z.enum(['available', 'unavailable']),
    originInvocationId: z.string().nullable(),
    attributions: z.array(MemoryHistoryAttributionSchema).max(64),
});
export type MemoryHistoryEvent = z.infer<typeof MemoryHistoryEventSchema>;
export const MemoryHistoryChangeSnapshotSchema = z.strictObject({
    version: z.literal(2), kind: z.literal('memory_change'),
    before: MemoryNodeSchema.nullable(), after: MemoryNodeSchema.nullable(),
}).refine((value) => value.before !== null || value.after !== null, 'A memory change must retain at least one side.');
export type MemoryHistoryChangeSnapshot = z.infer<typeof MemoryHistoryChangeSnapshotSchema>;
export const MemoryHistoryEdgeSnapshotSchema = MemoryEdgeSchema.extend({
    revision: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    createdAt: z.string(), updatedAt: z.string(),
    validFrom: z.string().nullable(), validTo: z.string().nullable(), deletedAt: z.string().nullable(),
}).strict();
export const MemoryHistoryRelationSnapshotSchema = z.strictObject({
    version: z.literal(3), kind: z.literal('memory_relation_change'),
    before: MemoryHistoryEdgeSnapshotSchema.nullable(), after: MemoryHistoryEdgeSnapshotSchema.nullable(),
}).refine((value) => value.before !== null || value.after !== null, 'A relation change must retain at least one side.');
export type MemoryHistoryRelationSnapshot = z.infer<typeof MemoryHistoryRelationSnapshotSchema>;
export const MemoryHistoryLegacyNodeSnapshotSchema = MemoryNodeSchema;
export const MemoryHistoryEnvelopeSchema = z.strictObject({
    version: z.literal(1), event: MemoryHistoryEventSchema,
    snapshot: z.strictObject({snapshotId: z.string(), ciphertext: z.string(), expiresAt: z.iso.datetime()}).nullable(),
});
export type MemoryHistoryEnvelope = z.infer<typeof MemoryHistoryEnvelopeSchema>;
export const MemoryHistoryListSchema = z.strictObject({
    teamId: z.string().min(1), conversationKey: z.string().optional(), runId: z.number().int().positive().optional(),
    operation: MemoryHistoryOperationSchema.optional(), stage: MemoryHistoryStageSchema.optional(),
    source: z.string().optional(), workflowRunId: z.string().optional(), workflowStepId: z.string().optional(),
    entity: z.string().optional(), agentId: z.string().optional(), messageId: z.string().optional(),
    offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(200).default(50),
});
export type MemoryHistoryContext = Readonly<{
    attributions: readonly MemoryHistoryAttribution[];
    stage?: z.infer<typeof MemoryHistoryStageSchema>;
    source?: string;
}>;
const attribution = new AsyncLocalStorage<MemoryHistoryContext>();
export function withMemoryHistoryContext<T>(context: MemoryHistoryContext, work: () => Promise<T>): Promise<T> {
    return attribution.run(context, work);
}
export function currentMemoryHistoryContext(): MemoryHistoryContext | undefined { return attribution.getStore(); }
