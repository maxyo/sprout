import {z} from 'zod';
import {PanelFormationDiagnosticSchema} from './panel-formation-diagnostics';
import {definePanelOperation} from '../panel-http-contract';

export const PanelAnalyticsDimensionSchema = z.enum([
    'workflow', 'executingWorkflow', 'step', 'user', 'team', 'payer',
    'agent', 'provider', 'model', 'session', 'thread', 'kind', 'status',
]);
export const PanelAnalyticsQuerySchema = z.object({
    from: z.iso.datetime({offset: true}).optional(),
    to: z.iso.datetime({offset: true}).optional(),
    userId: z.string().min(1).max(256).optional(),
    teamId: z.string().min(1).max(256).optional(),
    payerId: z.string().min(1).max(256).optional(),
    workflowName: z.string().min(1).max(256).optional(),
    workflowRunId: z.string().min(1).max(256).optional(),
    definitionDigest: z.string().min(1).max(256).optional(),
    stepId: z.string().min(1).max(512).optional(),
    agent: z.string().min(1).max(256).optional(),
    provider: z.string().min(1).max(256).optional(),
    model: z.string().min(1).max(256).optional(),
    sessionId: z.string().min(1).max(512).optional(),
    conversationId: z.string().min(1).max(1024).optional(),
    kind: z.enum(['workflow', 'agent', 'formation', 'embedding']).optional(),
    includeChildren: z.enum(['true', 'false']).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    offset: z.coerce.number().int().min(0).max(100_000).default(0),
});
export type PanelAnalyticsQuery = z.infer<typeof PanelAnalyticsQuerySchema>;
export const PanelUsageTotalsSchema = z.object({
    records: z.number().int().nonnegative(),
    calls: z.number().int().nonnegative(),
    inputTokens: z.number().nonnegative(),
    cachedInputTokens: z.number().nonnegative(),
    outputTokens: z.number().nonnegative(),
    totalTokens: z.number().nonnegative(),
    estimatedCostUsd: z.number().nonnegative().nullable(),
    completeRecords: z.number().int().nonnegative(),
    unknownRecords: z.number().int().nonnegative(),
    unpricedRecords: z.number().int().nonnegative(),
    unattributedRecords: z.number().int().nonnegative(),
    pendingRecords: z.number().int().nonnegative(),
});
export type PanelUsageTotals = z.infer<typeof PanelUsageTotalsSchema>;
const CoverageSchema = z.object({
    retainedDays: z.literal(365),
    earliestRecordAt: z.string().nullable(),
    generatedAt: z.iso.datetime(),
    historicalEmbeddingUsageAvailable: z.literal(false),
    costBasis: z.literal('estimated_api_equivalent'),
    warnings: z.array(z.string()),
});
const WorkflowCountsSchema = z.object({
    total: z.number().int().nonnegative(),
    completed: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    cancelled: z.number().int().nonnegative(),
    active: z.number().int().nonnegative(),
    waiting: z.number().int().nonnegative(),
    recoveryRequired: z.number().int().nonnegative(),
    durationP50Ms: z.number().nonnegative().nullable(),
    durationP95Ms: z.number().nonnegative().nullable(),
});
export const PanelAnalyticsSummarySchema = z.object({
    usage: PanelUsageTotalsSchema,
    workflows: WorkflowCountsSchema,
    coverage: CoverageSchema,
});
export const PanelAnalyticsTimeseriesQuerySchema = PanelAnalyticsQuerySchema.extend({
    bucket: z.enum(['hour', 'day', 'week']).default('day'),
    timezone: z.string().min(1).max(128).default('UTC'),
});
export const PanelAnalyticsTimeseriesSchema = z.object({
    items: z.array(z.object({bucket: z.string(), usage: PanelUsageTotalsSchema})),
    timezone: z.string(),
    coverage: CoverageSchema,
});
export const PanelWorkflowDailyQuerySchema = PanelAnalyticsQuerySchema.extend({timezone: z.string().min(1).max(128).default('UTC')});
export const PanelWorkflowDailySchema = z.object({
    timezone: z.string(), includeChildren: z.boolean(), basis: z.literal('createdAt'),
    items: z.array(z.object({day: z.string(), from: z.iso.datetime(), to: z.iso.datetime(),
        total: z.number().int().nonnegative(), completed: z.number().int().nonnegative(),
        failed: z.number().int().nonnegative(), cancelled: z.number().int().nonnegative(),
        active: z.number().int().nonnegative(), waiting: z.number().int().nonnegative(),
        recoveryRequired: z.number().int().nonnegative(), failureRate: z.number().min(0).max(1),
    })),
});
export const PanelAnalyticsBreakdownQuerySchema = PanelAnalyticsQuerySchema.extend({
    dimension: PanelAnalyticsDimensionSchema.default('workflow'),
});
export const PanelAnalyticsBreakdownSchema = z.object({
    dimension: PanelAnalyticsDimensionSchema,
    items: z.array(z.object({key: z.string().nullable(), usage: PanelUsageTotalsSchema})),
    total: z.number().int().nonnegative(),
    coverage: CoverageSchema,
});
export const PanelUsageFactSchema = z.object({
    id: z.string(),
    sourceType: z.string(),
    sourceId: z.string(),
    kind: z.enum(['workflow', 'agent', 'formation', 'embedding']),
    occurredAt: z.string(),
    status: z.string(),
    provider: z.string().nullable(),
    model: z.string().nullable(),
    userId: z.string().nullable(),
    teamId: z.string().nullable(),
    payerId: z.string().nullable(),
    credentialSource: z.string().nullable(),
    agent: z.string().nullable(),
    agentRunId: z.number().int().nullable(),
    workflowRunId: z.string().nullable(),
    workflowName: z.string().nullable(),
    executingWorkflowName: z.string().nullable(),
    definitionDigest: z.string().nullable(),
    stepId: z.string().nullable(),
    sessionId: z.string().nullable(),
    conversationId: z.string().nullable(),
    inputTokens: z.number().nullable(),
    cachedInputTokens: z.number().nullable(),
    outputTokens: z.number().nullable(),
    totalTokens: z.number().nullable(),
    estimatedCostUsd: z.number().nullable(),
    complete: z.boolean(),
    pricingStatus: z.string(),
    calls: z.number().int().nonnegative(),
    errorCode: z.string().nullable(),
    formation: PanelFormationDiagnosticSchema.nullable().optional(),
});
export const PanelUsageListSchema = z.object({
    items: z.array(PanelUsageFactSchema), total: z.number().int().nonnegative(), coverage: CoverageSchema,
});
export const PanelWorkflowStepAnalyticsSchema = z.object({
    items: z.array(z.object({
        workflowName: z.string(), stepId: z.string(), stepType: z.string(),
        attempts: z.number().int(), completed: z.number().int(), failed: z.number().int(),
        waiting: z.number().int(), retries: z.number().int(),
        averageDurationMs: z.number().nullable(), maxDurationMs: z.number().nullable(),
        usage: PanelUsageTotalsSchema,
    })),
});
export const PanelWorkflowErrorsSchema = z.object({
    items: z.array(z.object({
        code: z.string(), count: z.number().int(), lastSeenAt: z.string(),
        exampleRunId: z.string(), message: z.string().nullable(),
    })),
});
export const PanelThreadSchema = z.object({
    teamIds: z.array(z.string()).default([]),
    id: z.string(), channel: z.string(), channelId: z.string(), threadId: z.string().nullable(),
    tenantId: z.string().nullable(), firstSeenAt: z.string(), lastSeenAt: z.string(),
    turns: z.number().int(), users: z.number().int(), failures: z.number().int(),
});
export const PanelThreadListSchema = z.object({items: z.array(PanelThreadSchema), total: z.number().int()});
export const PanelSessionSchema = z.object({
    id: z.string(), parentId: z.string().nullable(), provider: z.string(), model: z.string(),
    runtimeMode: z.string(), usage: z.string(), agent: z.string(), userId: z.string().nullable(),
    teamId: z.string().nullable(), payerId: z.string().nullable(), scopeId: z.string().nullable(),
    createdAt: z.string(), expiresAt: z.string(), available: z.boolean(),
});
export const PanelSessionListSchema = z.object({items: z.array(PanelSessionSchema), total: z.number().int()});
export const PanelConversationMessageSchema = z.object({
    id: z.string(), role: z.enum(['user', 'assistant', 'system']), text: z.string(),
    createdAt: z.string(), userId: z.string().nullable(), agentRunId: z.number().int().nullable(),
    status: z.string(), errorCode: z.string().nullable(), errorMessage: z.string().nullable(), truncated: z.boolean(),
});
export type PanelConversationMessage = z.infer<typeof PanelConversationMessageSchema>;
export const PanelThreadDetailSchema = z.object({
    thread: PanelThreadSchema, messages: z.array(PanelConversationMessageSchema),
    usage: PanelUsageTotalsSchema, total: z.number().int(),
});
export const PanelSessionDetailSchema = z.object({
    session: PanelSessionSchema, messages: z.array(PanelConversationMessageSchema),
    usage: PanelUsageTotalsSchema, total: z.number().int(),
});

const workflowParams = z.object({workflowName: z.string().min(1).max(256)});
const identityParams = z.object({id: z.string().min(1).max(1024)});
export const panelAnalyticsOperations = [
    definePanelOperation({method: 'get', path: '/api/panel/analytics/workflows/daily', operationId: 'getPanelWorkflowDaily', summary: 'Daily workflow outcomes assigned to creation day', query: PanelWorkflowDailyQuerySchema, response: PanelWorkflowDailySchema}),
    definePanelOperation({method: 'get', path: '/api/panel/analytics/summary', operationId: 'getPanelAnalyticsSummary', summary: 'Сводка расхода и запусков', query: PanelAnalyticsQuerySchema, response: PanelAnalyticsSummarySchema}),
    definePanelOperation({method: 'get', path: '/api/panel/analytics/timeseries', operationId: 'getPanelAnalyticsTimeseries', summary: 'Расход во времени', query: PanelAnalyticsTimeseriesQuerySchema, response: PanelAnalyticsTimeseriesSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/analytics/breakdown', operationId: 'getPanelAnalyticsBreakdown', summary: 'Распределение расхода', query: PanelAnalyticsBreakdownQuerySchema, response: PanelAnalyticsBreakdownSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/analytics/usage', operationId: 'listPanelUsage', summary: 'Журнал использования моделей', query: PanelAnalyticsQuerySchema, response: PanelUsageListSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/analytics/workflows/{workflowName}/stats', operationId: 'getPanelWorkflowStats', summary: 'Статистика workflow', params: workflowParams, query: PanelAnalyticsQuerySchema, response: PanelAnalyticsSummarySchema}),
    definePanelOperation({method: 'get', path: '/api/panel/analytics/workflows/{workflowName}/steps', operationId: 'getPanelWorkflowStepStats', summary: 'Статистика шагов workflow', params: workflowParams, query: PanelAnalyticsQuerySchema, response: PanelWorkflowStepAnalyticsSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/analytics/workflows/{workflowName}/errors', operationId: 'getPanelWorkflowErrors', summary: 'Ошибки workflow', params: workflowParams, query: PanelAnalyticsQuerySchema, response: PanelWorkflowErrorsSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/analytics/errors', operationId: 'getPanelAnalyticsErrors', summary: 'Ошибки выполнения workflow по выбранным фильтрам', query: PanelAnalyticsQuerySchema, response: PanelWorkflowErrorsSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/analytics/threads', operationId: 'listPanelThreads', summary: 'Разговоры и треды', query: PanelAnalyticsQuerySchema, response: PanelThreadListSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/analytics/threads/{id}', operationId: 'getPanelThread', summary: 'Сообщения и расход треда', params: identityParams, query: PanelAnalyticsQuerySchema, response: PanelThreadDetailSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/analytics/sessions', operationId: 'listPanelLlmSessions', summary: 'Сессии моделей', query: PanelAnalyticsQuerySchema, response: PanelSessionListSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/analytics/sessions/{id}', operationId: 'getPanelLlmSession', summary: 'История сессии модели', params: identityParams, query: PanelAnalyticsQuerySchema, response: PanelSessionDetailSchema}),
] as const;
