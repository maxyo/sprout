import {z} from 'zod';
import {JsonTextPageSchema, JsonTextRangeSchema} from '../../../shared/contracts/json-text-page';
import {WorkflowRunReportViewSchema, WorkflowRunStepDetailsSchema} from '../../channels/core/workflow-run-report';
import {IanaTimeZoneSchema} from '../../../shared/contracts/iana-time-zone';
import {TriggerFilterSchema, TriggerInputMappingValueSchema, TriggerRetryPolicySchema} from '../../triggers/contracts/trigger-config.schema';
import {HealthResponseSchema} from '../../../platform/health/health.types';
import {ApplicationMetadataSchema} from '../../diagnostics/diagnostics.types';
import {PanelOkSchema} from '../auth/panel-auth.contracts';
import {definePanelOperation} from '../panel-http-contract';

const IdSchema = z.string().trim().min(1).max(256);
const JsonObjectSchema = z.record(z.string(), z.json());
export const PanelPaginationSchema = z.strictObject({limit: z.coerce.number().int().min(1).max(100).default(30), offset: z.coerce.number().int().min(0).max(100_000).default(0)});
export const PanelIdParamsSchema = z.strictObject({id: IdSchema});
export const PanelWorkflowParamsSchema = z.strictObject({name: IdSchema});
export const PanelRunStatusSchema = z.enum(['queued', 'running', 'waiting', 'cancelling', 'completed', 'failed', 'cancelled', 'recovery_required']);
export const PanelRunQuerySchema = PanelPaginationSchema.extend({includeChildren: z.enum(['true', 'false']).optional(), workflowName: IdSchema.optional(), status: PanelRunStatusSchema.optional(), teamId: IdSchema.optional(), userId: IdSchema.optional(), from: z.iso.datetime().optional(), to: z.iso.datetime().optional()});
export const PanelWorkflowQuerySchema = PanelPaginationSchema.extend({search: z.string().max(200).optional()});
export const PanelStepParamsSchema = z.strictObject({id: IdSchema, stepId: IdSchema});
export const PanelRunDetailQuerySchema = z.strictObject({projection: z.enum(['all', 'summary', 'report', 'graph']).default('all')});
export const PanelPayloadQuerySchema = JsonTextRangeSchema;
export const PanelStepPayloadQuerySchema = JsonTextRangeSchema.extend({stateScope: IdSchema, field: z.enum(['input', 'output'])});
export const PanelToolPayloadQuerySchema = JsonTextRangeSchema.extend({field: z.enum(['params', 'response'])});
export const PanelStepQuerySchema = z.strictObject({stateScope: IdSchema});
export const PanelToolCallQuerySchema = PanelPaginationSchema.extend({sessionId: IdSchema.optional(), conversationId: IdSchema.optional(), workflowRunId: IdSchema.optional(), agentRunId: z.coerce.number().int().positive().optional()});
export const PanelToolCallSchema = z.object({
    id: z.number().int().positive(), agentRunId: z.number().int().positive().nullable(), workflowRunId: z.string().nullable(),
    agentName: z.string(), toolName: z.string(), executionPhase: z.string(), rootWorkflowName: z.string().nullable(), executingWorkflowName: z.string().nullable(),
    status: z.string(), paramsJson: z.string().nullable(), responseJson: z.string().nullable(), errorType: z.string().nullable(), errorCode: z.string().nullable(), errorMessage: z.string().nullable(),
    paramsBytes: z.number().int().nonnegative().nullable(), responseBytes: z.number().int().nonnegative().nullable(),
    paramsOmitted: z.boolean(), responseOmitted: z.boolean(),
    durationMs: z.number().nonnegative().nullable(), createdAt: z.iso.datetime(),
});
export const PanelToolCallsResponseSchema = z.object({items: z.array(PanelToolCallSchema), total: z.number().int().nonnegative()});
export const PanelRunSchema = z.object({
    id: z.string(), workflowName: z.string(), displayName: z.string().nullable(), description: z.string().nullable(),
    status: PanelRunStatusSchema, scope: z.enum(['personal', 'team']), teamId: z.string().nullable(), createdByUserId: z.string(),
    source: z.enum(['catalog', 'dynamic']), channel: z.string().nullable(), createdAt: z.iso.datetime(), startedAt: z.iso.datetime().nullable(), finishedAt: z.iso.datetime().nullable(), durationMs: z.number().nonnegative().nullable(), error: z.string().nullable(),
});
export const PanelGraphStepSchema = z.object({id: z.string(), kind: z.string(), dependencies: z.array(z.string()), effectKinds: z.array(z.string())});
export const PanelRetainedRunGraphSchema = z.object({workflowName: z.string(), graphDigest: z.string(), catalogSnapshotId: z.string(), steps: z.array(PanelGraphStepSchema)});
export const PanelRunDetailsSchema = z.object({run: PanelRunSchema, report: WorkflowRunReportViewSchema.nullable(), outputJson: z.string().nullable(), graph: PanelRetainedRunGraphSchema.nullable()});
export const PanelWorkflowManagedRefSchema = z.object({id: z.uuid(), version: z.number().int().positive()});
export const PanelWorkflowSchema = z.object({name: z.string(), displayName: z.string().nullable(), managedRef: PanelWorkflowManagedRefSchema.nullable(), description: z.string().nullable(), goal: z.string().nullable(), packageName: z.string(), packageVersion: z.string(), graphDigest: z.string(), inputSchema: JsonObjectSchema, outputSchema: JsonObjectSchema, canRun: z.boolean(), unavailableReason: z.string().nullable()});
export const PanelWorkflowDetailsSchema = PanelWorkflowSchema.extend({steps: z.array(PanelGraphStepSchema)});
export const PanelLaunchBodySchema = z.strictObject({workflowName: IdSchema, inputs: JsonObjectSchema, integrationConnections: z.record(IdSchema, IdSchema).optional(), idempotencyKey: z.uuid()});
export const PanelLaunchResponseSchema = z.object({runId: z.string(), status: PanelRunStatusSchema});
export const PanelQuestionsResponseSchema = z.discriminatedUnion('status', [
    z.object({status: z.literal('ok'), tuple: z.object({workflowRunId: z.string(), questionSetId: z.string(), questionSetRevision: z.number().int().positive()}), questions: z.array(z.object({id: z.string(), prompt: z.string(), required: z.boolean()}))}),
    z.object({status: z.enum(['not_waiting', 'not_responder'])}),
]);
export const PanelAnswersBodySchema = z.strictObject({questionSetId: IdSchema, questionSetRevision: z.number().int().positive(), answers: z.record(IdSchema, z.string().max(10_000))});
export const PanelActionMessageSchema = z.object({ok: z.literal(true), message: z.string()});
export const PanelRecoveryResolutionSchema = z.strictObject({reason: z.string().trim().min(1).max(2_000),
    evidence: z.array(z.strictObject({source: z.string().trim().min(1).max(200), reference: z.string().trim().min(1).max(1_000), summary: z.string().trim().min(1).max(2_000)})).max(20).default([])});
export const PanelRunCancelBodySchema = z.strictObject({recoveryResolution: PanelRecoveryResolutionSchema.optional()}).default({});
export const PanelApprovalQuerySchema = PanelPaginationSchema.extend({status: z.enum(['active', 'resumed', 'rejected', 'expired', 'cancelled']).optional()});
export const PanelApprovalSchema = z.object({id: z.string(), workflowName: z.string().nullable(), workflowRunId: z.string().nullable(), status: z.string(), level: z.enum(['normal', 'critical']).nullable(), expiresAt: z.iso.datetime().nullable(), displayJson: z.string(), canResolve: z.boolean()});
export const PanelDecisionBodySchema = z.strictObject({decision: z.enum(['approve', 'reject', 'comment', 'cancel']), comment: z.string().trim().min(1).max(2_000).optional(), idempotencyKey: z.uuid()}).refine((value) => value.decision !== 'comment' || value.comment !== undefined, {message: 'A comment is required.', path: ['comment']});
export const PanelDecisionResponseSchema = z.object({outcome: z.enum(['resolved', 'duplicate'])});
export const PanelScheduleSchema = z.object({id: z.string(), name: z.string(), workflowName: z.string(), scope: z.enum(['personal', 'team']), status: z.enum(['active', 'paused', 'disabled']), scheduleKind: z.enum(['once', 'cron', 'interval', 'external_trigger', 'workflow_event']), cronExpression: z.string(), timezone: z.string(), intervalSeconds: z.number().nullable(), nextRunAt: z.iso.datetime().nullable(), lastRunAt: z.iso.datetime().nullable(), createdAt: z.iso.datetime(), failureCount: z.number().int(), disabledReason: z.string().nullable()});
export const PanelScheduleQuerySchema = PanelPaginationSchema.extend({status: z.enum(['active', 'paused', 'disabled']).optional(), name: z.string().max(200).optional(), workflowName: IdSchema.optional()});
const PanelScheduleCommon = {name: z.string().trim().min(1).max(200), workflowName: IdSchema, scope: z.enum(['personal', 'team']), timezone: IanaTimeZoneSchema, inputs: JsonObjectSchema};
const PanelScheduleTriggerSchema = z.strictObject({provider: IdSchema, type: IdSchema, filters: z.array(TriggerFilterSchema).max(100).optional(), inputMapping: z.record(z.string().min(1).max(120), TriggerInputMappingValueSchema).optional(), retryPolicy: TriggerRetryPolicySchema.optional(), dryRun: z.boolean().optional()});
export const PanelScheduleCreateBodySchema = z.discriminatedUnion('scheduleKind', [
    z.strictObject({...PanelScheduleCommon, scheduleKind: z.literal('cron').default('cron'), cronExpression: z.string().trim().min(1).max(200)}),
    z.strictObject({...PanelScheduleCommon, scheduleKind: z.literal('once'), runAt: z.iso.datetime()}),
    z.strictObject({...PanelScheduleCommon, scheduleKind: z.literal('interval'), intervalSeconds: z.number().int().min(1).max(31_536_000), startAt: z.iso.datetime().optional()}),
    z.strictObject({...PanelScheduleCommon, scheduleKind: z.literal('external_trigger'), trigger: PanelScheduleTriggerSchema}),
    z.strictObject({...PanelScheduleCommon, scheduleKind: z.literal('workflow_event'), trigger: PanelScheduleTriggerSchema.extend({provider: z.literal('workflow'), type: z.enum(['workflow.run.completed', 'workflow.run.failed', 'workflow.run.cancelled', 'workflow.run.recovery_required', 'workflow.run.waiting'])})}),
]);
export const PanelSchedulePatchBodySchema = z.strictObject({status: z.enum(['active', 'paused'])});
export const PanelScheduleDetailSchema = z.object({schedule: PanelScheduleSchema, definition: PanelScheduleCreateBodySchema.nullable(), copyUnavailableReason: z.string().nullable()});
export const PanelConnectionSchema = z.object({ref: z.string(), alias: z.string(), provider: z.string(), scope: z.enum(['user', 'team']), state: z.string(), declared: z.boolean(), canDisconnect: z.boolean()});
export const PanelConnectionRemoveBodySchema = z.strictObject({provider: IdSchema, connectionRef: IdSchema});
export const PanelProfileSchema = z.object({userId: z.string(), teamId: z.string(), name: z.string().nullable(), timezone: z.string().nullable(), customPrompt: z.string().nullable(), shareLlmApiKey: z.boolean(), useTeamLlmQuota: z.boolean()});
export const PanelProfilePatchBodySchema = z.strictObject({timezone: IanaTimeZoneSchema.nullable().optional(), customPrompt: z.string().trim().max(10_000).nullable().optional(), shareLlmApiKey: z.boolean().optional(), useTeamLlmQuota: z.boolean().optional()});
export const PanelUserDirectorySchema = z.object({userId: z.string(), name: z.string().nullable(), teamId: z.string(), role: z.enum(['admin', 'owner', 'user']), createdAt: z.iso.datetime()});
export const PanelTeamSchema = z.object({teamId: z.string(), name: z.string()});
export const PanelProviderParamsSchema = z.strictObject({provider: IdSchema});
const PanelSetupValueSchema = z.union([z.string().max(32_000), z.number(), z.boolean(), z.array(z.string().max(2_000)).max(100), z.null()]);
export const PanelSetupBodySchema = z.strictObject({values: z.record(z.string().min(1).max(128), PanelSetupValueSchema), preparationId: z.uuid().optional()});
export const PanelSetupFormSchema = z.object({provider: z.string(), label: z.string(), instructions: z.string().nullable(), stage: z.enum(['complete', 'bootstrap', 'prepared']), preparationId: z.string().optional(), fields: z.array(z.object({path: z.string(), label: z.string(), type: z.enum(['string', 'number', 'boolean', 'enum', 'stringArray']), required: z.boolean(), secret: z.boolean(), description: z.string().nullable(), options: z.array(z.string()), defaultValue: PanelSetupValueSchema}))});
export const PanelConnectionResultSchema = z.discriminatedUnion('kind', [z.object({kind: z.literal('connected'), accountId: z.string().nullable()}), z.object({kind: z.literal('oauth'), authUrl: z.url()})]);
export const PanelDiagnosticsSchema = z.object({application: ApplicationMetadataSchema, startup: HealthResponseSchema, readiness: HealthResponseSchema});

const page = <T extends z.ZodType>(schema: T) => z.object({items: z.array(schema), total: z.number().int().nonnegative()});
export const PanelWorkflowsResponseSchema = page(PanelWorkflowSchema);
export const PanelRunsResponseSchema = page(PanelRunSchema);
export const PanelApprovalsResponseSchema = page(PanelApprovalSchema);
export const PanelSchedulesResponseSchema = page(PanelScheduleSchema);
export const PanelConnectionsResponseSchema = page(PanelConnectionSchema);
export const PanelUsersResponseSchema = page(PanelUserDirectorySchema);
export const PanelTeamsResponseSchema = page(PanelTeamSchema);
export const PanelProvidersResponseSchema = page(z.object({provider: z.string(), label: z.string()}));

export const panelOperations = [
    definePanelOperation({method: 'get', path: '/api/panel/tool-calls', operationId: 'panelListToolCalls', summary: 'Read retained tool calls with run, session or conversation filters', query: PanelToolCallQuerySchema, response: PanelToolCallsResponseSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/workflows', operationId: 'panelListWorkflows', summary: 'List available workflow entrypoints', query: PanelWorkflowQuerySchema, response: PanelWorkflowsResponseSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/workflows/{name}', operationId: 'panelGetWorkflow', summary: 'Read workflow contracts and graph', params: PanelWorkflowParamsSchema, response: PanelWorkflowDetailsSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/runs', operationId: 'panelListRuns', summary: 'List workflow runs', query: PanelRunQuerySchema, response: PanelRunsResponseSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/runs/{id}', operationId: 'panelGetRun', summary: 'Inspect a workflow run and report', params: PanelIdParamsSchema, query: PanelRunDetailQuerySchema, response: PanelRunDetailsSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/runs/{id}/payload', operationId: 'panelGetRunPayload', summary: 'Read redacted workflow output as a resumable UTF-8 JSON text page', params: PanelIdParamsSchema, query: PanelPayloadQuerySchema, response: JsonTextPageSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/runs/{id}/steps/{stepId}/payload', operationId: 'panelGetStepPayload', summary: 'Read redacted step input or output as a resumable UTF-8 JSON text page', params: PanelStepParamsSchema, query: PanelStepPayloadQuerySchema, response: JsonTextPageSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/tool-calls/{id}/payload', operationId: 'panelGetToolPayload', summary: 'Read redacted tool input or output as a resumable UTF-8 JSON text page', params: PanelIdParamsSchema, query: PanelToolPayloadQuerySchema, response: JsonTextPageSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/runs/{id}/steps/{stepId}', operationId: 'panelGetRunStep', summary: 'Inspect a step execution', params: PanelStepParamsSchema, query: PanelStepQuerySchema, response: WorkflowRunStepDetailsSchema}),
    definePanelOperation({method: 'post', path: '/api/panel/runs', operationId: 'panelLaunchWorkflow', summary: 'Launch a workflow through your verified bot conversation', body: PanelLaunchBodySchema, response: PanelLaunchResponseSchema}),
    definePanelOperation({method: 'post', path: '/api/panel/runs/{id}/cancel', operationId: 'panelCancelRun', summary: 'Request durable cancellation or audit an administrator decision to stop unresolved recovery', params: PanelIdParamsSchema, body: PanelRunCancelBodySchema, response: PanelOkSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/runs/{id}/questions', operationId: 'panelGetRunQuestions', summary: 'Read questions you are authorized to answer', params: PanelIdParamsSchema, response: PanelQuestionsResponseSchema}),
    definePanelOperation({method: 'post', path: '/api/panel/runs/{id}/answers', operationId: 'panelAnswerRunQuestions', summary: 'Answer an exact question-set revision', params: PanelIdParamsSchema, body: PanelAnswersBodySchema, response: PanelActionMessageSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/approvals', operationId: 'panelListApprovals', summary: 'List workflow approval requests', query: PanelApprovalQuerySchema, response: PanelApprovalsResponseSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/approvals/{id}', operationId: 'panelGetApproval', summary: 'Read an authorized approval request', params: PanelIdParamsSchema, response: PanelApprovalSchema}),
    definePanelOperation({method: 'post', path: '/api/panel/approvals/{id}/decisions', operationId: 'panelResolveApproval', summary: 'Resolve an exact approval within its original authority', params: PanelIdParamsSchema, body: PanelDecisionBodySchema, response: PanelDecisionResponseSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/schedules', operationId: 'panelListSchedules', summary: 'List your and your team schedules', query: PanelScheduleQuerySchema, response: PanelSchedulesResponseSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/schedules/{id}', operationId: 'panelGetSchedule', summary: 'Read a schedule with a safe reusable definition', params: PanelIdParamsSchema, response: PanelScheduleDetailSchema}),
    definePanelOperation({method: 'post', path: '/api/panel/schedules', operationId: 'panelCreateSchedule', summary: 'Create a workflow schedule or event trigger', body: PanelScheduleCreateBodySchema, response: PanelScheduleSchema}),
    definePanelOperation({method: 'patch', path: '/api/panel/schedules/{id}', operationId: 'panelSetScheduleStatus', summary: 'Pause or resume a schedule you can manage', params: PanelIdParamsSchema, body: PanelSchedulePatchBodySchema, response: PanelScheduleSchema}),
    definePanelOperation({method: 'delete', path: '/api/panel/schedules/{id}', operationId: 'panelDeleteSchedule', summary: 'Delete a schedule you can manage', params: PanelIdParamsSchema, response: PanelOkSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/connections', operationId: 'panelListConnections', summary: 'Read safe connection metadata for your identity', response: PanelConnectionsResponseSchema}),
    definePanelOperation({method: 'post', path: '/api/panel/connections/disconnect', operationId: 'panelDisconnectConnection', summary: 'Disconnect a stored personal connection', body: PanelConnectionRemoveBodySchema, response: PanelOkSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/profile', operationId: 'panelGetProfile', summary: 'Read your profile and preferences', response: PanelProfileSchema}),
    definePanelOperation({method: 'patch', path: '/api/panel/profile', operationId: 'panelUpdateProfile', summary: 'Update your own preferences', body: PanelProfilePatchBodySchema, response: PanelProfileSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/users', operationId: 'panelListUsers', summary: 'Read the administrator user directory', query: PanelPaginationSchema, response: PanelUsersResponseSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/connection-providers', operationId: 'panelListConnectionProviders', summary: 'List providers with supported setup forms', response: PanelProvidersResponseSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/connection-providers/{provider}', operationId: 'panelGetConnectionForm', summary: 'Read the provider-owned connection schema', params: PanelProviderParamsSchema, response: PanelSetupFormSchema}),
    definePanelOperation({method: 'post', path: '/api/panel/connection-providers/{provider}/prepare', operationId: 'panelPrepareConnection', summary: 'Prepare a staged connection form for your session', params: PanelProviderParamsSchema, body: PanelSetupBodySchema, response: PanelSetupFormSchema}),
    definePanelOperation({method: 'post', path: '/api/panel/connection-providers/{provider}/connect', operationId: 'panelConnectProvider', summary: 'Connect or reconnect your own provider credential', params: PanelProviderParamsSchema, body: PanelSetupBodySchema, response: PanelConnectionResultSchema}),
    definePanelOperation({method: 'get', path: '/api/panel/diagnostics', operationId: 'panelGetDiagnostics', summary: 'Read bounded health diagnostics and build metadata', response: PanelDiagnosticsSchema}),
] as const;
