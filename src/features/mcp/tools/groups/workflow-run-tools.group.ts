import {Injectable} from '@nestjs/common';
import {z} from 'zod';
import type {McpToolContext} from '@sprout/sdk';
import type {ToolCallLogEntity} from '../../../../platform/persistence/entities/tool-call-log.entity';
import {ToolCallLogService} from '../../../../platform/persistence/tool-call-log.service';
import {serializeIsoTimestamp} from '../../../../shared/utils/iso-timestamp';
import {
    AgentActionEventService,
    type AgentActionEventSnapshot,
} from '../../../agents/llm/actions/agent-action-event.service';
import {RunLifecycleService, type ChildRunRow} from '../../../agents/llm/run-lifecycle.service';
import {ApiTokenCostAttributionSchema} from '../../../agents/llm/internal/api-token-pricing';
import {RunPromptMetadataV1Schema} from '../../../agents/llm/run-prompt-metadata';
import {UserService} from '../../../identity/users/user.service';
import {
    WorkflowEngineLaunchService,
    type WorkflowEngineRunInspection,
} from '../../../workflows/engine/workflow-engine-launch.service';
import type {WorkflowStepStateSnapshot} from '../../../workflows/runtime/workflow-step-state.service';
import {WorkflowStepStateService} from '../../../workflows/runtime/workflow-step-state.service';
import {redactWorkflowSensitive, redactWorkflowSensitiveString} from '../../../workflows/runtime/workflow-redaction';
import {WorkflowRunService} from '../../../workflows/runtime/workflow-run.service';
import {
    WorkflowValueSchema,
} from '../../../workflows/engine/common';
import {
    WorkflowRecoveryDescriptorSchema,
    WorkflowRunStatusSchema,
    WorkflowRuntimeErrorSchema,
} from '../../../workflows/engine/result-envelope';
import {Tool, ToolGroup} from '../tool-group';

const WorkflowRunInput = z.object({
    workflowRunId: z.string().min(1),
}).strict();

const GetWorkflowRunStepInput = z.object({
    workflowRunId: z.string().min(1),
    stepId: z.string().min(1),
}).strict();

const CancelWorkflowRunInput = z.object({
    workflowRunId: z.string().min(1),
}).strict();

const AgentActionKindInput = z.enum([
    'session_started',
    'turn_started',
    'turn_completed',
    'agent_message',
    'tool_call_started',
    'tool_call_completed',
    'tool_result',
    'result_envelope',
]);

const ListWorkflowRunActionsInput = z.object({
    workflowRunId: z.string().min(1),
    agentRunId: z.number().int().positive().optional(),
    agentName: z.string().min(1).optional(),
    kind: AgentActionKindInput.optional(),
    includePayload: z.boolean()
        .default(true)
        .describe('Include input, output, text and metadata fields; use false for a bounded metadata-only projection.'),
    limit: z.number().int().min(1).max(200).default(100),
    offset: z.number().int().min(0).default(0),
}).strict();

const ToolCallStatusInput = z.enum(['success', 'failure', 'denied', 'commented', 'unavailable']);

const ListWorkflowRunToolCallsInput = z.object({
    workflowRunId: z.string().min(1),
    runId: z.number().int().positive().optional(),
    agentName: z.string().min(1).optional(),
    toolName: z.string().min(1).optional(),
    status: ToolCallStatusInput.optional(),
    limit: z.number().int().min(1).max(200).default(100),
    offset: z.number().int().min(0).default(0),
}).strict();

const GetWorkflowRunAgentExchangeInput = z.object({
    workflowRunId: z.string().min(1),
    agentRunId: z.number().int().positive()
        .describe('Agent run id from list_workflow_run_agent_runs agentRuns[].id.'),
    maxCharsPerField: z.number().int().min(1_000).max(64_000).default(16_000)
        .describe('Per-field character cap for prompt and response; longer values are truncated with metadata.'),
}).strict();

const WorkflowRunAccessErrorOutputSchema = z.strictObject({
    success: z.literal(false),
    error: z.string(),
});

const WorkflowRunSuccessOutputBase = {
    success: z.literal(true),
    workflowRunId: z.string(),
    createdAt: z.iso.datetime({offset: true}),
    startedAt: z.iso.datetime({offset: true}).nullable(),
    finishedAt: z.iso.datetime({offset: true}).nullable(),
};

function getWorkflowRunNonTerminalOutputSchema<
    TStatus extends 'queued' | 'running' | 'waiting' | 'cancelling',
>(status: TStatus) {
    return z.strictObject({
        ...WorkflowRunSuccessOutputBase,
        status: z.literal(status),
        output: z.null(),
        error: z.null(),
        recovery: z.null(),
    });
}

const GetWorkflowRunSuccessOutputSchema = z.discriminatedUnion('status', [
    getWorkflowRunNonTerminalOutputSchema('queued'),
    getWorkflowRunNonTerminalOutputSchema('running'),
    getWorkflowRunNonTerminalOutputSchema('waiting'),
    getWorkflowRunNonTerminalOutputSchema('cancelling'),
    z.strictObject({
        ...WorkflowRunSuccessOutputBase,
        status: z.literal('completed'),
        output: WorkflowValueSchema,
        error: z.null(),
        recovery: z.null(),
    }),
    z.strictObject({
        ...WorkflowRunSuccessOutputBase,
        status: z.literal('failed'),
        output: z.null(),
        error: WorkflowRuntimeErrorSchema,
        recovery: z.null(),
    }),
    z.strictObject({
        ...WorkflowRunSuccessOutputBase,
        status: z.literal('cancelled'),
        output: z.null(),
        error: WorkflowRuntimeErrorSchema.extend({category: z.literal('cancelled')}),
        recovery: z.null(),
    }),
    z.strictObject({
        ...WorkflowRunSuccessOutputBase,
        status: z.literal('recovery_required'),
        output: z.null(),
        error: WorkflowRuntimeErrorSchema.extend({
            category: z.enum(['provider', 'recovery']),
        }),
        recovery: WorkflowRecoveryDescriptorSchema,
    }),
]);

const GetWorkflowRunOutputSchema = z.union([
    WorkflowRunAccessErrorOutputSchema,
    GetWorkflowRunSuccessOutputSchema,
]);

/**
 * A `completed` step may still be a skip or a mutation that did not apply: the engine hands that
 * outcome to the workflow instead of failing the run, so the status alone cannot be read as success.
 */
const WorkflowStepOutcomeSchema = z.enum([
    'applied',
    'not_applied',
    'recovery_required',
    'skipped',
]);

const WorkflowStepSummaryOutputSchema = z.strictObject({
    stepId: z.string(),
    stepType: z.string(),
    attempt: z.number().int().positive(),
    status: z.enum(['started', 'waiting', 'completed', 'failed']),
    outcome: WorkflowStepOutcomeSchema.nullable(),
    error: z.string().nullable(),
    durationMs: z.number().int().nonnegative().nullable(),
    startedAt: z.iso.datetime({offset: true}),
    completedAt: z.iso.datetime({offset: true}).nullable(),
    finishedAt: z.iso.datetime({offset: true}).nullable(),
});

const WorkflowStepDetailOutputSchema = z.strictObject({
    stepAttemptId: z.number().int().positive(),
    stepId: z.string(),
    stepType: z.string(),
    attempt: z.number().int().positive(),
    status: z.enum(['started', 'waiting', 'completed', 'failed']),
    outcome: WorkflowStepOutcomeSchema.nullable(),
    input: WorkflowValueSchema.optional(),
    output: WorkflowValueSchema.optional(),
    error: z.string().nullable(),
    durationMs: z.number().int().nonnegative().nullable(),
    startedAt: z.iso.datetime({offset: true}),
    completedAt: z.iso.datetime({offset: true}).nullable(),
    finishedAt: z.iso.datetime({offset: true}).nullable(),
    idempotencyKey: z.string(),
    metadata: WorkflowValueSchema,
});

const ListWorkflowRunStepsOutputSchema = z.union([
    WorkflowRunAccessErrorOutputSchema,
    z.strictObject({
        success: z.literal(true),
        workflowRunId: z.string(),
        workflowName: z.string(),
        status: WorkflowRunStatusSchema,
        steps: z.array(WorkflowStepSummaryOutputSchema),
        totalCount: z.number().int().nonnegative(),
        truncated: z.boolean(),
    }),
]);

const GetWorkflowRunStepOutputSchema = z.union([
    WorkflowRunAccessErrorOutputSchema,
    z.strictObject({
        success: z.literal(true),
        workflowRunId: z.string(),
        workflowName: z.string(),
        step: WorkflowStepDetailOutputSchema,
    }),
]);

const CancelWorkflowRunOutputSchema = z.union([
    WorkflowRunAccessErrorOutputSchema,
    z.strictObject({
        success: z.literal(true),
        workflowRunId: z.string(),
        status: z.enum(['cancelling', 'cancelled']),
    }),
]);

const RunTokenUsageOutputSchema = z.strictObject({
    inputTokens: z.number().int().nonnegative().nullable(),
    cachedInputTokens: z.number().int().nonnegative().nullable(),
    outputTokens: z.number().int().nonnegative().nullable(),
    totalTokens: z.number().int().nonnegative().nullable(),
    cachedInputStatus: z.enum([
        'unavailable',
        'unsupported',
        'zero',
        'actual',
    ]),
    cachedInputSource: z.string().nullable(),
    rawUsage: WorkflowValueSchema,
});

const WorkflowExecutionPhaseOutputSchema = z.enum([
    'source',
    'recovery_supervisor',
    'recovery_replay',
    'recovery_continuation',
    'recovery_verification',
]);

const AgentRunOverviewOutputSchema = z.strictObject({
    id: z.number().int().positive(),
    agent: z.string(),
    provider: z.string().nullable(),
    model: z.string().nullable(),
    reasoningEffort: z.string().nullable(),
    mode: z.enum(['direct', 'agent']),
    llmCredentialSource: z.enum(['personal', 'team']).nullable(),
    status: z.enum(['running', 'completed', 'failed']),
    tokenUsage: RunTokenUsageOutputSchema,
    pricingAttribution: ApiTokenCostAttributionSchema.nullable(),
    promptMetadata: RunPromptMetadataV1Schema.nullable(),
    createdAt: z.iso.datetime({offset: true}),
    workflowRunId: z.string().nullable(),
    workflowName: z.string().nullable(),
    workflowNodeId: z.string().nullable(),
    executionPhase: WorkflowExecutionPhaseOutputSchema,
    rootWorkflowName: z.string().nullable(),
    executingWorkflowName: z.string().nullable(),
});

const ListWorkflowRunAgentRunsOutputSchema = z.union([
    WorkflowRunAccessErrorOutputSchema,
    z.strictObject({
        success: z.literal(true),
        workflowRunId: z.string(),
        agentRuns: z.array(AgentRunOverviewOutputSchema),
        sampleCount: z.number().int().nonnegative(),
        truncated: z.boolean(),
    }),
]);

const AgentActionEventBaseOutputShape = {
    id: z.number().int().positive(),
    workflowRunId: z.string(),
    runId: z.number().int().positive(),
    agentName: z.string(),
    provider: z.enum(['codex', 'claude']).nullable(),
    executionPhase: WorkflowExecutionPhaseOutputSchema,
    rootWorkflowName: z.string().nullable(),
    executingWorkflowName: z.string().nullable(),
    kind: AgentActionKindInput,
    sequence: z.number().int().nonnegative(),
    toolKind: z.enum([
        'command_execution',
        'mcp_tool_call',
        'tool_use',
        'unknown',
    ]).nullable(),
    toolName: z.string().nullable(),
    toolId: z.string().nullable(),
    status: z.string().nullable(),
    isError: z.boolean().nullable(),
    exitCode: z.number().int().nullable(),
    tokenUsage: z.strictObject({
        inputTokens: z.number().int().nonnegative().nullable(),
        cachedInputTokens: z.number().int().nonnegative().nullable(),
        outputTokens: z.number().int().nonnegative().nullable(),
    }).nullable(),
    eventTimestamp: z.iso.datetime({offset: true}).nullable(),
    createdAt: z.iso.datetime({offset: true}),
};

const AgentActionEventOutputSchema = z.union([
    z.strictObject({
        ...AgentActionEventBaseOutputShape,
        input: WorkflowValueSchema,
        output: WorkflowValueSchema,
        text: z.string().nullable(),
        metadata: WorkflowValueSchema,
    }),
    z.strictObject({
        ...AgentActionEventBaseOutputShape,
        payloadOmitted: z.literal(true),
    }),
]);

const ListWorkflowRunActionsOutputSchema = z.union([
    WorkflowRunAccessErrorOutputSchema,
    z.strictObject({
        success: z.literal(true),
        workflowRunId: z.string(),
        events: z.array(AgentActionEventOutputSchema),
        totalCount: z.number().int().nonnegative(),
        limit: z.number().int().positive(),
        offset: z.number().int().nonnegative(),
        hasNextPage: z.boolean(),
    }),
]);

const ToolCallOutputSchema = z.strictObject({
    id: z.number().int().positive(),
    runId: z.number().int().positive().nullable(),
    workflowRunId: z.string(),
    executionPhase: WorkflowExecutionPhaseOutputSchema,
    rootWorkflowName: z.string().nullable(),
    executingWorkflowName: z.string().nullable(),
    agentName: z.string(),
    toolName: z.string(),
    params: WorkflowValueSchema,
    response: WorkflowValueSchema,
    status: ToolCallStatusInput,
    errorType: z.string().nullable(),
    durationMs: z.number().int().nonnegative().nullable(),
    createdAt: z.iso.datetime({offset: true}),
});

const ListWorkflowRunToolCallsOutputSchema = z.union([
    WorkflowRunAccessErrorOutputSchema,
    z.strictObject({
        success: z.literal(true),
        workflowRunId: z.string(),
        toolCalls: z.array(ToolCallOutputSchema),
        totalCount: z.number().int().nonnegative(),
        limit: z.number().int().positive(),
        offset: z.number().int().nonnegative(),
        hasNextPage: z.boolean(),
    }),
]);

const BoundedExchangeFieldOutputSchema = z.strictObject({
    text: z.string().nullable(),
    totalChars: z.number().int().nonnegative(),
    truncated: z.boolean(),
});

const GetWorkflowRunAgentExchangeOutputSchema = z.union([
    WorkflowRunAccessErrorOutputSchema,
    z.strictObject({
        success: z.literal(true),
        workflowRunId: z.string(),
        agentRun: AgentRunOverviewOutputSchema,
        prompt: BoundedExchangeFieldOutputSchema,
        response: BoundedExchangeFieldOutputSchema,
    }),
]);

@ToolGroup()
@Injectable()
export class WorkflowRunToolGroup {
    constructor(
        private readonly users: UserService,
        private readonly engineLauncher: WorkflowEngineLaunchService,
        private readonly stepStates: WorkflowStepStateService,
        private readonly runs: RunLifecycleService,
        private readonly actionEvents: AgentActionEventService,
        private readonly toolCallLogs: ToolCallLogService,
        private readonly workflowRuns: WorkflowRunService,
    ) {}

    @Tool({
        name: 'get_workflow_run',
        description: 'Get the current status and output of one workflow run, including a typed terminal error or recovery descriptor when present.',
        input: WorkflowRunInput,
        output: GetWorkflowRunOutputSchema,
        effect: 'read',
        idempotent: true,
        surfaces: ['agent'],
        annotations: {readOnlyHint: true},
        visibility: {requiresUserContext: true, requiresAdmin: true},
    })
    async getWorkflowRun(input: z.infer<typeof WorkflowRunInput>, ctx: McpToolContext): Promise<unknown> {
        const user = await this.requireAdminUser(ctx);
        if (user === null) return {success: false, error: 'Workflow run not found.'};
        const resultEnvelope = await this.engineLauncher.getResultEnvelope(input.workflowRunId, user.userId);
        if (resultEnvelope === null) return {success: false, error: 'Workflow run not found.'};
        return {
            success: true,
            workflowRunId: resultEnvelope.runId,
            status: resultEnvelope.status,
            output: redactWorkflowSensitive(resultEnvelope.output),
            error: redactWorkflowSensitive(resultEnvelope.error),
            recovery: redactWorkflowSensitive(resultEnvelope.recovery),
            createdAt: resultEnvelope.runtimeMetadata.createdAt,
            startedAt: resultEnvelope.runtimeMetadata.startedAt,
            finishedAt: resultEnvelope.runtimeMetadata.finishedAt,
        };
    }

    @Tool({
        name: 'list_workflow_run_steps',
        description: 'List the latest attempt of every step in one workflow run with status, timing and error metadata. Step input and output are intentionally omitted.',
        input: WorkflowRunInput,
        output: ListWorkflowRunStepsOutputSchema,
        effect: 'read',
        idempotent: true,
        surfaces: ['agent'],
        annotations: {readOnlyHint: true},
        visibility: {requiresUserContext: true, requiresAdmin: true},
    })
    async listWorkflowRunSteps(input: z.infer<typeof WorkflowRunInput>, ctx: McpToolContext): Promise<unknown> {
        const access = await this.requireRunAccess(ctx, input.workflowRunId);
        if (!access.ok) return access.error;
        const allSteps = await this.stepStates.listLatestForRun(
            access.run.runId,
            access.run.workflowName,
            {includeInput: false, includeOutput: false},
        );
        const steps = allSteps.slice(0, 200);
        return {
            success: true,
            workflowRunId: access.run.runId,
            workflowName: access.run.workflowName,
            status: access.run.status,
            steps: steps.map(stepSummary),
            totalCount: allSteps.length,
            truncated: steps.length < allSteps.length,
        };
    }

    @Tool({
        name: 'get_workflow_run_step',
        description: 'Get the latest attempt of one workflow step with its redacted input, output, error, metadata and timing.',
        input: GetWorkflowRunStepInput,
        output: GetWorkflowRunStepOutputSchema,
        effect: 'read',
        idempotent: true,
        surfaces: ['agent'],
        annotations: {readOnlyHint: true},
        visibility: {requiresUserContext: true, requiresAdmin: true},
    })
    async getWorkflowRunStep(input: z.infer<typeof GetWorkflowRunStepInput>, ctx: McpToolContext): Promise<unknown> {
        const access = await this.requireRunAccess(ctx, input.workflowRunId);
        if (!access.ok) return access.error;
        const step = await this.stepStates.getLatestForStep(
            access.run.runId,
            access.run.workflowName,
            input.stepId,
            {includeInput: true, includeOutput: true},
        );
        if (step === null) return {success: false, error: 'Workflow step not found.'};
        return {
            success: true,
            workflowRunId: access.run.runId,
            workflowName: access.run.workflowName,
            step: stepExport(step),
        };
    }

    @Tool({
        name: 'cancel_workflow_run',
        description: 'Request cooperative cancellation of one accessible active workflow run and its active child runs.',
        input: CancelWorkflowRunInput,
        output: CancelWorkflowRunOutputSchema,
        effect: 'mutation',
        idempotent: true,
        approvalFloor: 'normal',
        surfaces: ['agent'],
        annotations: {readOnlyHint: false},
        visibility: {requiresUserContext: true},
    })
    async cancelWorkflowRun(input: z.infer<typeof CancelWorkflowRunInput>, ctx: McpToolContext): Promise<unknown> {
        const user = await this.users.getOrCreateCanonical(requireUserId(ctx));
        const result = await this.workflowRuns.cancelAccessibleRun(user, input.workflowRunId);
        if (!result.ok) {
            return {
                success: false,
                error: result.error === 'not_found'
                    ? 'Workflow run not found.'
                    : 'Workflow run is not active.',
            };
        }
        return {
            success: true,
            workflowRunId: result.run.id,
            status: result.run.status,
        };
    }

    @Tool({
        name: 'list_workflow_run_agent_runs',
        description: 'List agent runs belonging to one workflow run with model, status and token metadata, without prompts or responses.',
        input: WorkflowRunInput,
        output: ListWorkflowRunAgentRunsOutputSchema,
        effect: 'read',
        idempotent: true,
        surfaces: ['agent'],
        annotations: {readOnlyHint: true},
        visibility: {requiresUserContext: true, requiresAdmin: true},
    })
    async listWorkflowRunAgentRuns(input: z.infer<typeof WorkflowRunInput>, ctx: McpToolContext): Promise<unknown> {
        const access = await this.requireRunAccess(ctx, input.workflowRunId);
        if (!access.ok) return access.error;
        const persistedRuns = await this.runs.findRunsByWorkflowRunId(access.run.runId, 201);
        const agentRuns = persistedRuns.slice(0, 200);
        return {
            success: true,
            workflowRunId: access.run.runId,
            agentRuns: agentRuns.map(agentRunOverview),
            sampleCount: agentRuns.length,
            truncated: persistedRuns.length > agentRuns.length,
        };
    }

    @Tool({
        name: 'list_workflow_run_actions',
        description: 'List reasoning-free persisted agent action events for a workflow run.',
        input: ListWorkflowRunActionsInput,
        output: ListWorkflowRunActionsOutputSchema,
        effect: 'read',
        idempotent: true,
        surfaces: ['agent'],
        annotations: {readOnlyHint: true},
        visibility: {requiresUserContext: true, requiresAdmin: true},
    })
    async listWorkflowRunActions(input: z.infer<typeof ListWorkflowRunActionsInput>, ctx: McpToolContext): Promise<unknown> {
        const access = await this.requireRunAccess(ctx, input.workflowRunId);
        if (!access.ok) return access.error;
        const page = await this.actionEvents.list({
            workflowRunId: access.run.runId,
            agentRunId: input.agentRunId,
            agentName: input.agentName,
            kind: input.kind,
            limit: input.limit,
            offset: input.offset,
        });
        return {
            success: true,
            workflowRunId: access.run.runId,
            ...page,
            events: page.events.map((event) => actionExport(event, input.includePayload)),
        };
    }

    @Tool({
        name: 'list_workflow_run_tool_calls',
        description: 'List persisted MCP tool call logs for a workflow run with redacted params and responses.',
        input: ListWorkflowRunToolCallsInput,
        output: ListWorkflowRunToolCallsOutputSchema,
        effect: 'read',
        idempotent: true,
        surfaces: ['agent'],
        annotations: {readOnlyHint: true},
        visibility: {requiresUserContext: true, requiresAdmin: true},
    })
    async listWorkflowRunToolCalls(input: z.infer<typeof ListWorkflowRunToolCallsInput>, ctx: McpToolContext): Promise<unknown> {
        const access = await this.requireRunAccess(ctx, input.workflowRunId);
        if (!access.ok) return access.error;
        const page = await this.toolCallLogs.listByWorkflowRunId({
            workflowRunId: access.run.runId,
            runId: input.runId,
            agentName: input.agentName,
            toolName: input.toolName,
            status: input.status,
            limit: input.limit,
            offset: input.offset,
        });
        const {toolCalls, ...pageInfo} = page;
        return {
            success: true,
            workflowRunId: access.run.runId,
            ...pageInfo,
            toolCalls: toolCalls.map(toolCallExport),
        };
    }

    @Tool({
        name: 'get_workflow_run_agent_exchange',
        description: 'Get one agent run\'s redacted prompt and response. Use list_workflow_run_agent_runs to select an agent run id.',
        input: GetWorkflowRunAgentExchangeInput,
        output: GetWorkflowRunAgentExchangeOutputSchema,
        effect: 'read',
        idempotent: true,
        surfaces: ['agent'],
        annotations: {readOnlyHint: true},
        visibility: {requiresUserContext: true, requiresAdmin: true},
    })
    async getWorkflowRunAgentExchange(input: z.infer<typeof GetWorkflowRunAgentExchangeInput>, ctx: McpToolContext): Promise<unknown> {
        const access = await this.requireRunAccess(ctx, input.workflowRunId);
        if (!access.ok) return access.error;
        const run = await this.runs.findWorkflowAgentRun(access.run.runId, input.agentRunId);
        if (!run) return {success: false, error: 'Agent run not found for this workflow run.'};
        return {
            success: true,
            workflowRunId: access.run.runId,
            agentRun: agentRunOverview(run),
            prompt: boundedExchangeField(run.prompt, input.maxCharsPerField),
            response: boundedExchangeField(run.response, input.maxCharsPerField),
        };
    }

    private async requireRunAccess(
        ctx: McpToolContext,
        workflowRunId: string,
    ): Promise<{ok: true; run: WorkflowEngineRunInspection} | {ok: false; error: {success: false; error: string}}> {
        const user = await this.requireAdminUser(ctx);
        if (user === null) {
            return {ok: false, error: {success: false, error: 'Workflow run not found.'}};
        }
        const run = await this.engineLauncher.getRunInspection(workflowRunId, user.userId);
        if (!run) return {ok: false, error: {success: false, error: 'Workflow run not found.'}};
        return {ok: true, run};
    }

    private async requireAdminUser(ctx: McpToolContext) {
        const user = await this.users.findByUserId(requireUserId(ctx));
        return user !== null && this.users.isAdmin(user) ? user : null;
    }
}

function stepSummary(step: WorkflowStepStateSnapshot): Record<string, unknown> {
    return {
        stepId: step.stepId,
        stepType: step.stepType,
        attempt: step.attempt,
        status: step.status,
        outcome: step.outcome,
        error: step.error === null ? null : redactWorkflowSensitiveString(step.error),
        durationMs: step.durationMs,
        startedAt: serializeIsoTimestamp(step.startedAt),
        completedAt: serializeIsoTimestamp(step.completedAt),
        finishedAt: serializeIsoTimestamp(step.finishedAt),
    };
}

function stepExport(step: WorkflowStepStateSnapshot): Record<string, unknown> {
    return {
        ...step,
        ...(Object.prototype.hasOwnProperty.call(step, 'input')
            ? {input: redactWorkflowSensitive(step.input)}
            : {}),
        ...(Object.prototype.hasOwnProperty.call(step, 'output')
            ? {output: redactWorkflowSensitive(step.output)}
            : {}),
        error: step.error === null ? null : redactWorkflowSensitiveString(step.error),
        metadata: redactWorkflowSensitive(step.metadata),
        startedAt: serializeIsoTimestamp(step.startedAt),
        completedAt: serializeIsoTimestamp(step.completedAt),
        finishedAt: serializeIsoTimestamp(step.finishedAt),
    };
}

function agentRunOverview(run: ChildRunRow): Record<string, unknown> {
    return {
        id: run.id,
        agent: run.agent,
        provider: run.provider,
        model: run.model,
        reasoningEffort: run.reasoningEffort,
        mode: run.mode,
        llmCredentialSource: run.llmCredentialSource,
        status: run.status,
        tokenUsage: runTokenUsage(run),
        pricingAttribution: run.pricingAttribution,
        promptMetadata: redactWorkflowSensitive(run.promptMetadata),
        createdAt: serializeIsoTimestamp(run.createdAt),
        workflowRunId: run.workflowRunId,
        workflowName: run.workflowName,
        workflowNodeId: run.workflowNodeId,
        executionPhase: run.executionPhase,
        rootWorkflowName: run.rootWorkflowName,
        executingWorkflowName: run.executingWorkflowName,
    };
}

function boundedExchangeField(value: string | null, maxChars: number): Record<string, unknown> {
    if (value === null || value === '') return {text: null, totalChars: 0, truncated: false};
    const redacted = redactWorkflowSensitiveString(value);
    return {
        text: redacted.slice(0, maxChars),
        totalChars: redacted.length,
        truncated: redacted.length > maxChars,
    };
}

function actionExport(action: AgentActionEventSnapshot, includePayload = true): Record<string, unknown> {
    const {input, output, text, metadata, ...eventMetadata} = action;
    return {
        ...eventMetadata,
        ...(includePayload
            ? {
                input: redactWorkflowSensitive(input),
                output: redactWorkflowSensitive(output),
                text: typeof text === 'string' ? redactWorkflowSensitiveString(text) : text,
                metadata: redactWorkflowSensitive(metadata),
            }
            : {payloadOmitted: true}),
        eventTimestamp: serializeIsoTimestamp(action.eventTimestamp),
        createdAt: serializeIsoTimestamp(action.createdAt),
    };
}

function toolCallExport(row: ToolCallLogEntity): Record<string, unknown> {
    return {
        id: row.id,
        runId: row.runId,
        workflowRunId: row.workflowRunId,
        executionPhase: row.executionPhase,
        rootWorkflowName: row.rootWorkflowName,
        executingWorkflowName: row.executingWorkflowName,
        agentName: row.agentName,
        toolName: row.toolName,
        params: redactWorkflowSensitive(parseLogPayload(row.params)),
        response: redactWorkflowSensitive(parseLogPayload(row.response)),
        status: row.status,
        errorType: row.errorType,
        durationMs: row.durationMs,
        createdAt: serializeIsoTimestamp(row.createdAt),
    };
}

function runTokenUsage(run: ChildRunRow): Record<string, unknown> {
    const cachedInputStatus = run.cachedInputStatus
        ?? (run.cachedInputTokens === null
            ? cachedUsageSupported(run.provider) ? 'unavailable' : 'unsupported'
            : run.cachedInputTokens === 0 ? 'zero' : 'actual');
    return {
        inputTokens: run.inputTokens,
        cachedInputTokens: run.cachedInputTokens,
        outputTokens: run.outputTokens,
        totalTokens: run.totalTokens,
        cachedInputStatus,
        cachedInputSource: run.cachedInputSource,
        rawUsage: redactWorkflowSensitive(parseLogPayload(run.tokenUsageRawJson)),
    };
}

function cachedUsageSupported(provider: string | null): boolean {
    return provider === 'codex' || provider === 'openai' || provider === 'claude' || provider === 'anthropic';
}

function parseLogPayload(value: string | null): unknown {
    if (value === null) return null;
    try {
        return JSON.parse(value) as unknown;
    } catch {
        return value;
    }
}

function requireUserId(ctx: McpToolContext): string {
    if (!ctx.userId) throw new Error('Workflow run tools require a user context.');
    return ctx.userId;
}
