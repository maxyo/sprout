import {createHash, randomUUID} from 'node:crypto';
import {Injectable, Logger, Optional} from '@nestjs/common';
import {z} from 'zod';
import type {
    WorkflowChannelDeliveryDestination,
} from '../../../channels/core/workflow-question-delivery';
import {UserService} from '../../../identity/users/user.service';
import {
    AgentConversationBindingUnavailableError,
    AgentConversationSessionService,
    workflowMasterConversationKey,
} from '../../../agents/llm/sessions/agent-conversation-session.service';
import {WorkflowCatalogRegistryService} from '../../../workflows/catalog';
import {
    DynamicWorkflowDefinitionUnavailableError,
    DynamicWorkflowDefinitionService,
    type DynamicWorkflowDefinition,
    type DynamicWorkflowDefinitionAvailability,
    type DynamicWorkflowUnavailableReason,
    type DynamicWorkflowUnavailableSummary,
} from '../../../workflows/dynamic';
import {
    type WorkflowValue,
    WorkflowValueSchema,
    stableSha256,
} from '../../../workflows/engine/common';
import {
    WorkflowEngineLaunchService,
    type WorkflowEngineAvailability,
    type WorkflowEngineLaunchRecord,
} from '../../../workflows/engine/workflow-engine-launch.service';
import type {WorkflowResultEnvelope} from '../../../workflows/engine/result-envelope';
import {
    createWorkflowResultEnvelopeSchema,
} from '../../../workflows/engine/result-envelope';
import {
    WorkflowQuestionSetService,
    type WorkflowQuestionSetState,
} from '../../../workflows/engine/state/workflow-question-set.service';
import {WorkflowEngineStateNotFoundError} from '../../../workflows/engine/state/state-common';
import {
    ScheduledWorkflowService,
    type WorkflowCompletionSubscription,
} from '../../../schedules/scheduled-workflow.service';
import {type McpToolContext} from '@sprout/sdk';
import {WorkflowIntegrationAliasSchema} from '../../../workflows/engine/dsl';
import {Tool, ToolGroup} from '../tool-group';
import {
    projectToolResultFields,
    ToolResultFieldsSchema,
} from '../tool-result-field-projection';
import {clearToolTurnDirective, withToolTurnDirective} from '../../server/tool-turn-directive';

const WORKFLOW_AVAILABILITY_CONCURRENCY = 4;
const WORKFLOW_SCHEMA_SUMMARY_MAX_FIELDS = 32;
const WORKFLOW_SCHEMA_SUMMARY_MAX_DESCRIPTION_CHARS = 200;
const WORKFLOW_SYNC_POLL_INTERVAL_MS = 250;

export const WorkflowRefSchema = z.discriminatedUnion('type', [
    z.object({
        type: z.literal('catalog'),
        name: z.string().min(1),
    }).strict(),
    z.object({
        type: z.literal('dynamic'),
        id: z.uuid(),
    }).strict(),
]);

export type WorkflowRef = z.infer<typeof WorkflowRefSchema>;

const WorkflowIntegrationConnectionsSchema = z.record(
    WorkflowIntegrationAliasSchema,
    z.string().trim().min(1).max(1_024),
);

const RunWorkflowInput = z.object({
    ref: WorkflowRefSchema.describe('Exact catalog or active dynamic workflow reference'),
    inputs: z.record(z.string().min(1), WorkflowValueSchema).default({})
        .describe('Declared workflow inputs as a JSON object'),
    mode: z.enum(['async', 'sync']).default('async').describe(
        'async returns after launch; sync waits until the workflow returns a terminal or waiting response.',
    ),
    notifyOnCompletion: z.boolean().optional().describe(
        'Async only. Defaults to true and resumes the assistant in this conversation when the run finishes.',
    ),
    realtimeReport: z.boolean().default(false).describe(
        'Post one live status message for this run into the current channel and keep editing it in '
        + 'place: progress across steps, failure reason, a button to answer questions the run is '
        + 'waiting on, and a step-by-step breakdown. Prefer it for long runs.',
    ),
    idempotencyKey: z.string().trim().min(1).max(200).optional().describe(
        'Caller-scoped key used to dedupe accepted launches for the same workflow request hash.',
    ),
    integrationConnections: WorkflowIntegrationConnectionsSchema.optional().describe(
        'Optional exact personal connections keyed by workflow integration alias from '
        + 'get_workflow_info. Omit only when every provider has one declared alias.',
    ),
}).strict().superRefine((value, context) => {
    if (value.mode === 'sync' && value.notifyOnCompletion === true) {
        context.addIssue({
            code: 'custom',
            path: ['notifyOnCompletion'],
            message: 'sync mode returns the workflow response directly and cannot also notify on completion',
        });
    }
});

type RunWorkflowRequest = {
    ref: WorkflowRef;
    inputs: Record<string, WorkflowValue>;
    mode?: 'async' | 'sync';
    notifyOnCompletion?: boolean;
    realtimeReport?: boolean;
    idempotencyKey?: string;
    integrationConnections?: Readonly<Record<string, string>>;
};

const WorkflowInfoSectionSchema = z.enum([
    'assistantGuide',
    'inputSchema',
    'outputSchema',
]);

const ListWorkflowsInput = z.object({
    fields: ToolResultFieldsSchema.optional(),
}).strict();

const GetWorkflowInfoInput = z.object({
    ref: WorkflowRefSchema.describe('Exact workflow reference from list_workflows'),
    integrationConnections: WorkflowIntegrationConnectionsSchema.optional().describe(
        'Optional exact personal connections keyed by workflow integration alias.',
    ),
    include: z.array(WorkflowInfoSectionSchema).min(1).max(3).optional().describe(
        'Optional detail projection. Omit for compact metadata only. Use ["inputSchema"] '
        + 'before run_workflow when only the launch contract is needed.',
    ),
    fields: ToolResultFieldsSchema.optional(),
}).strict();

const AnswerWorkflowQuestionsInput = z.object({
    workflowRunId: z.string().min(1),
    questionSetId: z.string().min(1),
    questionSetRevision: z.number().int().positive(),
    answers: z.array(z.object({
        waitRequestId: z.string().min(1),
        response: WorkflowValueSchema,
    }).strict()).min(1).max(1_000),
}).strict().superRefine((value, context) => {
    const waitRequestIds = value.answers.map(({waitRequestId}) => waitRequestId);
    if (new Set(waitRequestIds).size !== waitRequestIds.length) {
        context.addIssue({
            code: 'custom',
            message: 'answers must contain unique waitRequestId values',
            path: ['answers'],
        });
    }
});

const ProjectedWorkflowRefOutputSchema = z.union([
    z.strictObject({
        type: z.literal('catalog').optional(),
        name: z.string().optional(),
    }),
    z.strictObject({
        type: z.literal('dynamic').optional(),
        id: z.string().optional(),
    }),
]);

const ProjectedWorkflowSchemaFieldOutputSchema = z.strictObject({
    name: z.string().optional(),
    type: z.string().optional(),
    required: z.boolean().optional(),
    description: z.string().optional(),
    descriptionTruncated: z.literal(true).optional(),
});

const ProjectedWorkflowSchemaSummaryOutputSchema = z.strictObject({
    type: z.string().optional(),
    fieldCount: z.number().int().nonnegative().optional(),
    fields: z.array(ProjectedWorkflowSchemaFieldOutputSchema).optional(),
    fieldsTruncated: z.boolean().optional(),
});

const ProjectedWorkflowSummaryOutputSchema = z.strictObject({
    ref: ProjectedWorkflowRefOutputSchema.optional(),
    id: z.string().optional(),
    name: z.string().optional(),
    description: z.string().optional(),
    goal: z.string().optional(),
    integrations: z.record(WorkflowIntegrationAliasSchema, z.string()).optional(),
    packageName: z.string().optional(),
    packageVersion: z.string().optional(),
    source: z.literal('dynamic').optional(),
    sourceDslVersion: z.number().int().nullable().optional(),
    catalogSnapshotHash: z.string().optional(),
    yamlDigest: z.string().optional(),
    sourceDigest: z.string().optional(),
    definitionDigest: z.string().optional(),
    graphDigest: z.string().optional(),
    inputSchemaDigest: z.string().optional(),
    outputSchemaDigest: z.string().optional(),
    inputSummary: ProjectedWorkflowSchemaSummaryOutputSchema.optional(),
    outputSummary: ProjectedWorkflowSchemaSummaryOutputSchema.optional(),
    canRun: z.boolean().optional(),
    unavailableReason: z.string().optional(),
    unavailableMessage: z.string().optional(),
});

const ListWorkflowsOutputSchema = z.strictObject({
    workflows: z.array(ProjectedWorkflowSummaryOutputSchema).optional(),
});

const ProjectedWorkflowInfoOutputSchema = ProjectedWorkflowSummaryOutputSchema.extend({
    catalogSnapshotId: z.string().optional(),
    packageActivationDigest: z.string().optional(),
    capabilityDigest: z.string().optional(),
    assistantGuide: z.strictObject({
        summary: z.string().optional(),
        useWhen: z.array(z.string()).optional(),
        doNotUseWhen: z.array(z.string()).optional(),
        sideEffects: z.array(z.string()).optional(),
        launchConditions: z.array(z.string()).optional(),
    }).optional(),
    sourcePath: z.string().optional(),
    inputSchema: WorkflowValueSchema.optional(),
    outputSchema: WorkflowValueSchema.optional(),
});

const GetWorkflowInfoOutputSchema = z.union([
    z.strictObject({
        success: z.literal(false).optional(),
        error: z.string().optional(),
    }),
    z.strictObject({
        success: z.literal(true).optional(),
        workflow: ProjectedWorkflowInfoOutputSchema.optional(),
    }),
]);

const RunWorkflowOutputSchema = createWorkflowResultEnvelopeSchema(WorkflowValueSchema);

const AnswerWorkflowQuestionsOutputSchema = z.union([
    z.strictObject({success: z.literal(false), error: z.string()}),
    z.strictObject({
        success: z.literal(true),
        workflowRunId: z.string(),
        questionSetId: z.string(),
        questionSetRevision: z.number().int().positive(),
        status: z.enum(['open', 'answered', 'expired', 'cancelled', 'superseded']),
        answeredWaitRequestIds: z.array(z.string()),
    }),
]);

@ToolGroup()
@Injectable()
export class WorkflowToolGroup {
    private readonly logger = new Logger(WorkflowToolGroup.name);

    constructor(
        private readonly users: UserService,
        private readonly catalog: WorkflowCatalogRegistryService,
        private readonly engineLauncher: WorkflowEngineLaunchService,
        private readonly questionSets: WorkflowQuestionSetService,
        @Optional()
        private readonly dynamicDefinitions?: DynamicWorkflowDefinitionService,
        @Optional()
        private readonly agentConversations?: AgentConversationSessionService,
        @Optional()
        private readonly scheduledWorkflows?: ScheduledWorkflowService,
    ) {}

    @Tool({
        name: 'list_workflows',
        description: 'List catalog and active session dynamic workflows visible to the current user. Use fields for a bounded result projection, for example fields=["workflows.*.ref","workflows.*.name","workflows.*.description","workflows.*.canRun"]. Use get_workflow_info when the launch contract needs drill-down.',
        input: ListWorkflowsInput,
        output: ListWorkflowsOutputSchema,
        effect: 'read',
        idempotent: true,
        surfaces: ['agent'],
        annotations: {readOnlyHint: true},
        visibility: {requiresUserContext: true},
    })
    async listWorkflows(input: z.infer<typeof ListWorkflowsInput>, ctx: McpToolContext): Promise<unknown> {
        const userId = requireUserId(ctx);
        const user = await this.users.getOrCreateCanonical(userId);
        const workflows = await this.catalog.listActiveWorkflows();
        const visibleWorkflows: Array<Record<string, unknown>> = [];
        for (let offset = 0; offset < workflows.length; offset += WORKFLOW_AVAILABILITY_CONCURRENCY) {
            const batch = workflows.slice(offset, offset + WORKFLOW_AVAILABILITY_CONCURRENCY);
            const checked = await Promise.all(batch.map(async (workflow) => {
                const access = await this.engineLauncher.checkWorkflowAccess({
                    workflowName: workflow.name,
                    userId,
                    teamId: user.teamId,
                });
                if (access.status !== 'allowed') return null;
                return {
                    workflow,
                    availability: await this.engineLauncher.checkAvailability({
                        workflowName: workflow.name,
                        userId,
                        teamId: user.teamId,
                    }),
                };
            }));
            for (const checkedWorkflow of checked) {
                if (checkedWorkflow === null) continue;
                const {workflow, availability} = checkedWorkflow;
                visibleWorkflows.push({
                    ref: {type: 'catalog', name: workflow.name},
                    id: workflow.id,
                    name: workflow.name,
                    ...(workflow.description == null
                        ? {}
                        : {description: workflow.description}),
                    ...(workflow.goal == null
                        ? {}
                        : {goal: workflow.goal}),
                    integrations: workflow.integrations ?? {},
                    packageName: workflow.packageName,
                    packageVersion: workflow.packageVersion,
                    catalogSnapshotHash: workflow.catalogSnapshotHash,
                    yamlDigest: workflow.yamlDigest,
                    graphDigest: workflow.graphDigest,
                    inputSchemaDigest: stableSha256(workflow.inputSchema),
                    outputSchemaDigest: stableSha256(workflow.outputSchema),
                    inputSummary: workflowSchemaSummary(workflow.inputSchema),
                    outputSummary: workflowSchemaSummary(workflow.outputSchema),
                    canRun: availability.canRun,
                    ...(availability.canRun
                        ? {}
                        : {unavailableReason: availability.reasonCode}),
                });
            }
        }
        const dynamic = await this.listActiveDynamicDefinitions(
            userId,
            user.teamId,
        );
        for (let offset = 0; offset < dynamic.length; offset += WORKFLOW_AVAILABILITY_CONCURRENCY) {
            const batch = dynamic.slice(offset, offset + WORKFLOW_AVAILABILITY_CONCURRENCY);
            const checked = await Promise.all(batch.map(async (candidate) => {
                if (candidate.availability === 'unavailable') return candidate;
                return {
                    availability: 'available' as const,
                    definition: candidate.definition,
                    launchAvailability: await this.engineLauncher.checkDynamicAvailability({
                        dynamicWorkflowDefinitionId: candidate.definition.id,
                        userId,
                        teamId: user.teamId,
                    }),
                };
            }));
            for (const candidate of checked) {
                if (candidate.availability === 'unavailable') {
                    visibleWorkflows.push(dynamicUnavailableWorkflowSummary(
                        candidate.summary,
                        candidate.reason,
                    ));
                    continue;
                }
                const {definition, launchAvailability} = candidate;
                if (
                    !launchAvailability.canRun
                    && launchAvailability.reasonCode === 'workflow_not_found'
                ) continue;
                visibleWorkflows.push(dynamicWorkflowSummary(
                    definition,
                    launchAvailability,
                ));
            }
        }
        return projectToolResultFields({workflows: visibleWorkflows}, input.fields);
    }

    @Tool({
        name: 'get_workflow_info',
        description: 'Get metadata for a visible catalog or active session dynamic workflow. Use include to request assistantGuide, inputSchema, or outputSchema, then fields to keep only the needed result paths, for example fields=["success","workflow.name","workflow.inputSchema"]. Workflow steps and execution policy are never exposed.',
        input: GetWorkflowInfoInput,
        output: GetWorkflowInfoOutputSchema,
        effect: 'read',
        idempotent: true,
        surfaces: ['agent'],
        annotations: {readOnlyHint: true},
        visibility: {requiresUserContext: true},
    })
    async getWorkflowInfo(input: z.infer<typeof GetWorkflowInfoInput>, ctx: McpToolContext): Promise<unknown> {
        const userId = requireUserId(ctx);
        const user = await this.users.getOrCreateCanonical(userId);
        if (input.ref.type === 'dynamic') {
            let workflow: DynamicWorkflowDefinition | null;
            try {
                workflow = await this.getActiveDynamicDefinition(
                    input.ref.id,
                    userId,
                    user.teamId,
                );
            } catch (error) {
                if (error instanceof DynamicWorkflowDefinitionUnavailableError) {
                    return projectToolResultFields({
                        success: true,
                        workflow: dynamicUnavailableWorkflowSummary(
                            error.summary,
                            error.reason,
                        ),
                    }, input.fields);
                }
                throw error;
            }
            if (workflow === null) {
                return projectToolResultFields(
                    {success: false, error: `Workflow "${input.ref.id}" not found.`},
                    input.fields,
                );
            }
            const availability = await this.engineLauncher.checkDynamicAvailability({
                dynamicWorkflowDefinitionId: workflow.id,
                userId,
                teamId: user.teamId,
                ...(input.integrationConnections === undefined
                    ? {}
                    : {integrationConnections: input.integrationConnections}),
            });
            if (!availability.canRun && availability.reasonCode === 'workflow_not_found') {
                return projectToolResultFields(
                    {success: false, error: `Workflow "${input.ref.id}" not found.`},
                    input.fields,
                );
            }
            return projectToolResultFields({
                success: true,
                workflow: projectWorkflowInfo(
                    dynamicWorkflowInfo(workflow, availability),
                    input.include,
                ),
            }, input.fields);
        }
        const access = await this.engineLauncher.checkWorkflowAccess({
            workflowName: input.ref.name,
            userId,
            teamId: user.teamId,
        });
        if (access.status !== 'allowed') {
            return projectToolResultFields(
                {success: false, error: `Workflow "${input.ref.name}" not found.`},
                input.fields,
            );
        }
        const workflow = await this.catalog.getActiveWorkflow(input.ref.name);
        if (!workflow) {
            return projectToolResultFields(
                {success: false, error: `Workflow "${input.ref.name}" not found.`},
                input.fields,
            );
        }
        const availability = await this.engineLauncher.checkAvailability({
            workflowName: workflow.name,
            userId,
            teamId: user.teamId,
            ...(input.integrationConnections === undefined
                ? {}
                : {integrationConnections: input.integrationConnections}),
        });
        const info = {
            ref: {type: 'catalog', name: workflow.name},
            id: workflow.id,
            name: workflow.name,
            ...(workflow.description == null
                ? {}
                : {description: workflow.description}),
            ...(workflow.goal == null
                ? {}
                : {goal: workflow.goal}),
            integrations: workflow.compiledGraph.integrations,
            ...(workflow.assistantGuide == null
                ? {}
                : {assistantGuide: workflow.assistantGuide}),
            packageName: workflow.packageName,
            packageVersion: workflow.packageVersion,
            catalogSnapshotHash: workflow.catalogSnapshotHash,
            sourcePath: workflow.sourcePath,
            yamlDigest: workflow.yamlDigest,
            graphDigest: workflow.graphDigest,
            canRun: availability.canRun,
            ...(availability.canRun
                ? {}
                : {unavailableReason: availability.reasonCode}),
            inputSchema: workflow.inputSchema,
            outputSchema: workflow.outputSchema,
            inputSummary: workflowSchemaSummary(workflow.inputSchema),
            outputSummary: workflowSchemaSummary(workflow.outputSchema),
        } satisfies Record<string, unknown>;
        return projectToolResultFields({
            success: true,
            workflow: projectWorkflowInfo(info, input.include),
        }, input.fields);
    }

    @Tool({
        name: 'run_workflow',
        description: 'Run a catalog or active session dynamic workflow in async or sync mode.',
        input: RunWorkflowInput,
        output: RunWorkflowOutputSchema,
        effect: 'mutation',
        idempotent: false,
        approvalFloor: 'none',
        surfaces: ['agent'],
        annotations: {readOnlyHint: false},
        visibility: {requiresUserContext: true, requiresChatContext: true},
    })
    async runWorkflow(
        input: RunWorkflowRequest,
        ctx: McpToolContext,
    ): Promise<WorkflowResultEnvelope<unknown>> {
        const userId = requireUserId(ctx);
        const user = await this.users.getOrCreateCanonical(userId);
        const idempotencyKey = input.idempotencyKey?.trim() || undefined;
        const mode = input.mode ?? 'async';
        const notifyOnCompletion = mode === 'async' && (input.notifyOnCompletion ?? true);
        const destination = catalogLaunchDestinationFromMcp(ctx, userId);
        const presetRunId = notifyOnCompletion ? randomUUID() : undefined;
        let completionSubscription: WorkflowCompletionSubscription | null = null;
        if (presetRunId) {
            completionSubscription = await this.requireScheduledWorkflows()
                .subscribeToWorkflowCompletion({
                    actorUserId: userId,
                    workflowRunId: presetRunId,
                    destination,
                });
        }
        const launchRequest = {
            userId,
            teamId: user.teamId,
            inputs: WorkflowValueSchema.parse(input.inputs),
            context: {},
            ...(ctx.parentRunId == null ? {} : {sourceAgentRunId: ctx.parentRunId}),
            destination,
            resultDelivery: 'none' as const,
            realtimeReport: input.realtimeReport ?? false,
            ...(input.integrationConnections === undefined
                ? {}
                : {integrationConnections: input.integrationConnections}),
            ...(idempotencyKey === undefined ? {} : {
                idempotencyScope: `mcp:user:${sha256Hex(userId)}`,
                idempotencyKey,
            }),
        };
        let launch: WorkflowEngineLaunchRecord;
        try {
            const constraints = presetRunId ? {presetRunId} : undefined;
            launch = input.ref.type === 'dynamic'
                ? await this.engineLauncher.launchDynamic({
                    ...launchRequest,
                    dynamicWorkflowDefinitionId: input.ref.id,
                }, constraints)
                : await (async (workflowName: string) => {
                    const workflow = await this.catalog.getActiveWorkflow(workflowName);
                    if (!workflow) {
                        throw new Error(`Workflow "${workflowName}" not found.`);
                    }
                    return this.engineLauncher.launch({
                        ...launchRequest,
                        workflowName: workflow.name,
                    }, constraints);
                })(input.ref.name);
        } catch (error) {
            if (completionSubscription) {
                await this.scheduledWorkflows?.removeWorkflowCompletionSubscription(
                    completionSubscription,
                ).catch((cleanupError: unknown) => {
                    this.logger.warn(`Failed to remove orphan workflow completion subscription: ${String(cleanupError)}`);
                });
            }
            throw error;
        }
        if (completionSubscription && launch.envelope.runId !== completionSubscription.workflowRunId) {
            await this.requireScheduledWorkflows().removeWorkflowCompletionSubscription(
                completionSubscription,
            );
            await this.requireScheduledWorkflows().subscribeToWorkflowCompletion({
                actorUserId: userId,
                workflowRunId: launch.envelope.runId,
                destination,
            });
        }
        this.logger.log(
            `MCP workflow "${launch.workflowName}" run=${launch.envelope.runId} queued`,
        );
        if (mode === 'async') {
            if (notifyOnCompletion) {
                return withToolTurnDirective(launch.envelope, 'suppress_reply_on_success');
            }
            clearToolTurnDirective(launch.envelope);
            return launch.envelope;
        }
        clearToolTurnDirective(launch.envelope);
        return this.waitForWorkflowResponse(launch.envelope.runId, userId);
    }

    private async waitForWorkflowResponse(
        workflowRunId: string,
        userId: string,
    ): Promise<WorkflowResultEnvelope<unknown>> {
        let envelope = await this.engineLauncher.getResultEnvelope(workflowRunId, userId);
        while (
            envelope !== null
            && ['queued', 'running', 'cancelling'].includes(envelope.status)
        ) {
            await waitForWorkflowPoll();
            envelope = await this.engineLauncher.getResultEnvelope(workflowRunId, userId);
        }
        if (envelope === null) {
            throw new Error(`Workflow run "${workflowRunId}" is no longer accessible.`);
        }
        return envelope;
    }

    private requireScheduledWorkflows(): ScheduledWorkflowService {
        if (!this.scheduledWorkflows) {
            throw new Error('Workflow completion subscriptions are unavailable.');
        }
        return this.scheduledWorkflows;
    }

    @Tool({
        name: 'answer_workflow_questions',
        description: 'Submit authenticated answers for the exact question-set tuple exposed by a waiting workflow run.',
        input: AnswerWorkflowQuestionsInput,
        output: AnswerWorkflowQuestionsOutputSchema,
        effect: 'mutation',
        idempotent: false,
        approvalFloor: 'none',
        surfaces: ['agent'],
        annotations: {readOnlyHint: false},
        visibility: {requiresUserContext: true},
    })
    async answerWorkflowQuestions(
        input: z.infer<typeof AnswerWorkflowQuestionsInput>,
        ctx: McpToolContext,
    ): Promise<unknown> {
        const userId = requireUserId(ctx);
        const user = await this.users.getOrCreateCanonical(userId);
        let state: WorkflowQuestionSetState;
        try {
            state = await this.questionSets.get({
                questionSetId: input.questionSetId,
                ownerUserId: userId,
                teamId: user.teamId,
            });
        } catch (error) {
            if (error instanceof WorkflowEngineStateNotFoundError) {
                return {success: false, error: 'Workflow question set not found.'};
            }
            throw error;
        }
        if (
            state.workflowRunId !== input.workflowRunId
            || state.revision !== input.questionSetRevision
            || state.status !== 'open'
        ) {
            return {
                success: false,
                error: 'Workflow run is not waiting for the specified question set.',
            };
        }
        const allowedWaitRequestIds = new Set(state.waitRequestIds);
        if (input.answers.some(({waitRequestId}) => !allowedWaitRequestIds.has(waitRequestId))) {
            return {
                success: false,
                error: 'An answer does not match an active wait request from this question set.',
            };
        }

        for (const answer of input.answers) {
            if (state.status !== 'open') break;
            state = await this.questionSets.submitAnswer({
                answerId: stableSha256({
                    actorUserId: userId,
                    questionSetId: input.questionSetId,
                    questionSetRevision: input.questionSetRevision,
                    waitRequestId: answer.waitRequestId,
                    response: answer.response,
                }),
                questionSetId: input.questionSetId,
                questionSetRevision: input.questionSetRevision,
                waitRequestId: answer.waitRequestId,
                ownerUserId: userId,
                teamId: user.teamId,
                actorUserId: userId,
                response: answer.response,
            });
        }
        return {
            success: true,
            workflowRunId: state.workflowRunId,
            questionSetId: state.id,
            questionSetRevision: state.revision,
            status: state.status,
            answeredWaitRequestIds: state.answers
                .filter(({disposition}) => disposition === 'accepted')
                .map(({waitRequestId}) => waitRequestId),
        };
    }

    private async listActiveDynamicDefinitions(
        userId: string,
        teamId: string | null,
    ): Promise<readonly DynamicWorkflowDefinitionAvailability[]> {
        if (
            this.dynamicDefinitions === undefined
            || this.agentConversations === undefined
        ) return [];
        const binding = await this.agentConversations.resolveActiveBinding(
            workflowMasterConversationKey(userId, teamId),
        );
        if (binding === null) return [];
        try {
            return await this.dynamicDefinitions.listActiveOwned({
                ownerUserId: userId,
                ownerTeamId: teamId,
                conversationBindingId: binding.id,
            });
        } catch (error) {
            if (error instanceof AgentConversationBindingUnavailableError) return [];
            throw error;
        }
    }

    private async getActiveDynamicDefinition(
        id: string,
        userId: string,
        teamId: string | null,
    ): Promise<DynamicWorkflowDefinition | null> {
        if (
            this.dynamicDefinitions === undefined
            || this.agentConversations === undefined
        ) return null;
        const binding = await this.agentConversations.resolveActiveBinding(
            workflowMasterConversationKey(userId, teamId),
        );
        if (binding === null) return null;
        try {
            return await this.dynamicDefinitions.getActiveOwned({
                id,
                ownerUserId: userId,
                ownerTeamId: teamId,
                conversationBindingId: binding.id,
            });
        } catch (error) {
            if (error instanceof AgentConversationBindingUnavailableError) return null;
            throw error;
        }
    }

}

async function waitForWorkflowPoll(): Promise<void> {
    await new Promise<void>((resolve) => setTimeout(resolve, WORKFLOW_SYNC_POLL_INTERVAL_MS));
}

function dynamicWorkflowSummary(
    definition: DynamicWorkflowDefinition,
    availability: WorkflowEngineAvailability,
): Record<string, unknown> {
    const graph = definition.definition.compiledGraph;
    return {
        ref: {type: 'dynamic', id: definition.id},
        id: definition.id,
        name: definition.workflowName,
        ...(definition.description === null
            ? {}
            : {description: definition.description}),
        ...(graph.goal === null ? {} : {goal: graph.goal}),
        integrations: graph.integrations,
        source: 'dynamic',
        catalogSnapshotHash: definition.catalogSnapshotHash,
        sourceDigest: definition.sourceDigest,
        definitionDigest: definition.definitionDigest,
        graphDigest: definition.graphDigest,
        inputSchemaDigest: stableSha256(definition.inputSchema),
        outputSchemaDigest: stableSha256(definition.outputSchema),
        inputSummary: workflowSchemaSummary(definition.inputSchema),
        outputSummary: workflowSchemaSummary(definition.outputSchema),
        canRun: availability.canRun,
        ...(availability.canRun
            ? {}
            : {unavailableReason: availability.reasonCode}),
    };
}

function dynamicWorkflowInfo(
    definition: DynamicWorkflowDefinition,
    availability: WorkflowEngineAvailability,
): Record<string, unknown> {
    const graph = definition.definition.compiledGraph;
    return {
        ...dynamicWorkflowSummary(definition, availability),
        catalogSnapshotId: definition.catalogSnapshotId,
        packageActivationDigest: definition.packageActivationDigest,
        capabilityDigest: definition.capabilityDigest,
        ...(graph.assistantGuide === null
            ? {}
            : {assistantGuide: graph.assistantGuide}),
        sourcePath: `dynamic://${definition.id}`,
        inputSchema: definition.inputSchema,
        outputSchema: definition.outputSchema,
    };
}

function dynamicUnavailableWorkflowSummary(
    summary: DynamicWorkflowUnavailableSummary,
    reason: DynamicWorkflowUnavailableReason,
): Record<string, unknown> {
    return {
        ref: {type: 'dynamic', id: summary.id},
        id: summary.id,
        name: summary.name,
        ...(summary.description === null ? {} : {description: summary.description}),
        source: 'dynamic',
        sourceDslVersion: summary.sourceDslVersion,
        canRun: false,
        unavailableReason: reason.code,
        unavailableMessage: reason.message,
    };
}

function projectWorkflowInfo(
    info: Record<string, unknown>,
    include: readonly z.infer<typeof WorkflowInfoSectionSchema>[] | undefined,
): Record<string, unknown> {
    const sections = new Set(include ?? []);
    const projected = {...info};
    if (!sections.has('assistantGuide')) delete projected.assistantGuide;
    if (!sections.has('inputSchema')) delete projected.inputSchema;
    if (!sections.has('outputSchema')) delete projected.outputSchema;
    return projected;
}

function sha256Hex(value: string): string {
    return createHash('sha256').update(value).digest('hex');
}

function workflowSchemaSummary(schema: Readonly<Record<string, unknown>>): Record<string, unknown> {
    const properties = asRecord(schema.properties);
    const propertyEntries = properties === null ? [] : Object.entries(properties);
    const requiredFields = new Set(
        Array.isArray(schema.required)
            ? schema.required.filter((field): field is string => typeof field === 'string')
            : [],
    );
    return {
        type: workflowSchemaType(schema),
        fieldCount: propertyEntries.length,
        fields: propertyEntries.slice(0, WORKFLOW_SCHEMA_SUMMARY_MAX_FIELDS).map(([name, declaration]) => {
            const field = asRecord(declaration);
            const description = field && typeof field.description === 'string'
                ? field.description
                : null;
            return {
                name,
                type: workflowSchemaType(declaration),
                required: requiredFields.has(name),
                ...(description === null
                    ? {}
                    : {
                        description: description.slice(0, WORKFLOW_SCHEMA_SUMMARY_MAX_DESCRIPTION_CHARS),
                        ...(description.length > WORKFLOW_SCHEMA_SUMMARY_MAX_DESCRIPTION_CHARS
                            ? {descriptionTruncated: true}
                            : {}),
                    }),
            };
        }),
        fieldsTruncated: propertyEntries.length > WORKFLOW_SCHEMA_SUMMARY_MAX_FIELDS,
    };
}

function workflowSchemaType(schema: unknown): string {
    const objectSchema = asRecord(schema);
    if (objectSchema === null) {
        if (schema === true) return 'any';
        if (schema === false) return 'never';
        return 'unknown';
    }
    if (typeof objectSchema.type === 'string') return objectSchema.type;
    if (Array.isArray(objectSchema.type)) {
        const types = objectSchema.type.filter((type): type is string => typeof type === 'string');
        if (types.length > 0) return types.join('|');
    }
    if (Array.isArray(objectSchema.oneOf) || Array.isArray(objectSchema.anyOf)) return 'union';
    if (typeof objectSchema.$ref === 'string') return 'reference';
    return 'json';
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Readonly<Record<string, unknown>>
        : null;
}

function requireUserId(ctx: McpToolContext): string {
    if (!ctx.userId) {
        throw new Error('Workflow tools require a user context.');
    }
    return ctx.userId;
}

function catalogLaunchDestinationFromMcp(
    ctx: McpToolContext,
    userId: string,
): WorkflowChannelDeliveryDestination {
    const chat = ctx.chat;
    if (!chat) {
        throw new Error('Workflow launch requires a chat context.');
    }
    if (!chat.externalUserId) {
        throw new Error('Workflow launch requires an authenticated external user identity.');
    }
    return {
        channel: chat.channel,
        context: {
            channel: chat.channel,
            channelId: chat.channelId,
            threadId: chat.threadId ?? null,
            externalUserId: chat.externalUserId,
            userId,
            tenantId: chat.tenantId ?? null,
            isDirectMessage: chat.isDirectMessage ?? false,
        },
    };
}
