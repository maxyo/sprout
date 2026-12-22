import {z} from 'zod';
import {IanaTimeZoneSchema} from '../../../shared/contracts/iana-time-zone';
import {MemoryHistoryEventSchema, MemoryHistoryOperationSchema, MemoryHistoryStageSchema} from '../../memory/history/memory-history.contracts';
import {definePanelOperation} from '../panel-http-contract';

const IdSchema = z.string().min(1).max(1024);
export const PanelMemoryHistoryQuerySchema = z.strictObject({
    teamId: IdSchema, conversationKey: IdSchema.optional(), runId: z.coerce.number().int().positive().optional(),
    operation: MemoryHistoryOperationSchema.optional(), stage: MemoryHistoryStageSchema.optional(),
    source: IdSchema.optional(), workflowRunId: IdSchema.optional(), workflowStepId: IdSchema.optional(),
    entity: IdSchema.optional(), agentId: IdSchema.optional(), messageId: IdSchema.optional(),
    offset: z.coerce.number().int().min(0).max(100_000).default(0),
    limit: z.coerce.number().int().min(1).max(200).default(50),
});
const CoverageSchema = z.strictObject({startedAt: z.string().nullable(), retentionDays: z.literal(365)});
export const PanelMemoryHistorySchema = z.strictObject({items: z.array(MemoryHistoryEventSchema), total: z.number().int().nonnegative(), coverage: CoverageSchema});
export const PanelMemorySnapshotQuerySchema = z.strictObject({teamId: IdSchema});
export const PanelMemorySnapshotPathSchema = z.strictObject({snapshotId: IdSchema});
export const PanelMemorySnapshotSchema = z.discriminatedUnion('status', [
    z.strictObject({status: z.literal('available'), payload: z.json(), expiresAt: z.iso.datetime()}),
    z.strictObject({status: z.literal('unavailable')}),
]);
export const PanelMemoryDailyQuerySchema = z.strictObject({teamId: IdSchema, from: z.iso.date(), to: z.iso.date(), timezone: IanaTimeZoneSchema.default('UTC'), entity: IdSchema.optional()})
    .refine(value => Date.parse(value.to) >= Date.parse(value.from) && Date.parse(value.to) - Date.parse(value.from) <= 365 * 86_400_000,
        {message: 'Период памяти должен содержать от 1 до 366 дней.', path: ['to']});
export const PanelMemoryDailySchema = z.strictObject({coverage: CoverageSchema, days: z.array(z.object({
    date: z.iso.date(), available: z.boolean(), partial: z.boolean(), created: z.number().int().nonnegative().nullable(),
    changed: z.number().int().nonnegative().nullable(), usageHits: z.number().int().nonnegative().nullable(),
    distinctUsed: z.number().int().nonnegative().nullable(), sources: z.record(z.string(), z.number().int().nonnegative()),
}))});

export const PanelMemoryFormationQuerySchema = PanelMemoryHistoryQuerySchema.pick({teamId: true, conversationKey: true, runId: true, offset: true, limit: true});
export const PanelMemoryFormationSchema = z.strictObject({items: z.array(z.strictObject({
    jobId: z.string(), jobKind: z.string(), status: z.enum(['pending', 'completed', 'failed', 'unavailable']),
    sourceRunIds: z.array(z.number().int()), conversationKey: z.string().nullable(), agentId: z.string(),
    workflowRunId: z.string().nullable(), workflowStepId: z.string().nullable(),
    createdAt: z.string(), updatedAt: z.string(), finishedAt: z.string().nullable(),
    historyStatus: z.enum(['available', 'unavailable']), phases: z.array(z.strictObject({phase: z.string(), status: z.string()})),
})), total: z.number().int().nonnegative()});

export const panelMemoryHistoryOperations = [
    definePanelOperation({method: 'get', path: '/api/panel/memory/formation-history', operationId: 'getPanelMemoryFormationHistory', summary: 'Read background memory processing state for a conversation', query: PanelMemoryFormationQuerySchema, response: PanelMemoryFormationSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/memory/history', operationId: 'getPanelMemoryHistory', summary: 'Read committed memory changes and actual deliveries', query: PanelMemoryHistoryQuerySchema, response: PanelMemoryHistorySchema}),
    definePanelOperation({method: 'get', path: '/api/panel/memory/snapshots/{snapshotId}', operationId: 'getPanelMemorySnapshot', summary: 'Read exact retained historical memory payload', query: PanelMemorySnapshotQuerySchema, params: PanelMemorySnapshotPathSchema, response: PanelMemorySnapshotSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/analytics/memory/daily', operationId: 'getPanelMemoryDaily', summary: 'Daily committed memory changes and actual deliveries', query: PanelMemoryDailyQuerySchema, response: PanelMemoryDailySchema}),
] as const;
