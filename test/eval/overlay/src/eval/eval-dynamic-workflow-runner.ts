import {randomUUID} from 'node:crypto';
import {Injectable} from '@nestjs/common';
import {InjectRepository} from '@nestjs/typeorm';
import {Repository} from 'typeorm';
import {z} from 'zod';
import {toLlmProvider} from '../features/identity/auth/auth-provider.utils';
import {WorkflowValueSchema} from '../features/workflows/engine/common';
import {ApprovalService} from '../features/approvals/approval.service';
import {
    AgentActionEventService,
    type AgentActionEventSnapshot,
} from '../features/agents/llm/actions/agent-action-event.service';
import {UserIdentityEntity} from '../features/identity/users/entities/user-identity.entity';
import {WorkflowEngineLaunchService} from '../features/workflows/engine/workflow-engine-launch.service';
import type {WorkflowResultEnvelope} from '../features/workflows/engine/result-envelope';
import {WaitRequestEntity} from '../features/workflows/entities/wait-request.entity';
import {RunEntity} from '../platform/persistence/entities/run.entity';
import {ToolCallLogEntity} from '../platform/persistence/entities/tool-call-log.entity';
import {EvalAgentRunner} from './eval-agent-runner';
import {
    EvalApprovalScriptSchema,
    EvalApprovalScriptService,
} from './eval-approval.gateway';
import {
    EvalCredentialReferenceFields,
    type EvalRuntimeMode,
    validateEvalCredentialReferenceCompatibility,
} from './eval-request-contracts';
import {EvalTraceRepository, type EvalTraceToolCall} from './eval-trace.repository';
import {UserService} from '../features/identity/users/user.service';
import {
    EvalBusinessControlPayloadSchema,
    EvalBusinessStubPayloadSchema,
    EvalBusinessStubService,
} from './eval-business-stub.service';
import {
    EvalGitLabStubPayloadSchema,
    EvalGitLabStubService,
} from './eval-gitlab-stub.service';
import {EVAL_WORKFLOW_TEAM_ID} from './eval-workflow-runner';

const POLL_MS = 100;
const MAX_TREE_RUNS = 128;
const MAX_ERROR_RELEVANT_CALLS = 16;
const MAX_ERROR_TOOL_RESPONSE_CHARS = 512;
const MAX_AGENT_ACTION_EVENTS_PER_KIND = 200;
const MAX_AGENT_MCP_CALLS = 64;
const MAX_AGENT_MCP_INPUT_BYTES = 8 * 1024;
const MAX_AGENT_MCP_OUTPUT_BYTES = 16 * 1024;
const AGENT_MCP_ACTION_KINDS = [
    'tool_call_started',
    'tool_call_completed',
    'tool_result',
] as const;
const ORCHESTRATION_TOOL_NAMES = new Set([
    'delegate_run',
    'list_workflows',
    'get_workflow_info',
    'search_workflow_capabilities',
    'get_workflow_capability',
    'validate_dynamic_workflow',
    'create_dynamic_workflow',
    'run_workflow',
]);

const EvalDynamicControlSchema = z.object({
    id: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u),
    inputs: z.record(z.string(), WorkflowValueSchema).optional(),
    business: EvalBusinessControlPayloadSchema.optional(),
}).strict();

export const EvalDynamicWorkflowRunRequestSchema = z.object({
    prompt: z.string().min(1).max(100_000),
    ...EvalCredentialReferenceFields,
    approvals: EvalApprovalScriptSchema.optional(),
    business: EvalBusinessStubPayloadSchema.optional(),
    gitlab: EvalGitLabStubPayloadSchema.optional(),
    controls: z.array(EvalDynamicControlSchema).max(4).optional(),
}).strict().superRefine(validateEvalCredentialReferenceCompatibility).superRefine((request, context) => {
    if (new Set(request.controls?.map(({id}) => id)).size !== (request.controls?.length ?? 0)) {
        context.addIssue({code: 'custom', path: ['controls'], message: 'Control ids must be unique.'});
    }
    if (request.business === undefined && request.controls?.some(({business}) => business !== undefined)) {
        context.addIssue({code: 'custom', path: ['controls'], message: 'Business controls require a base business fixture.'});
    }
});

export type EvalDynamicWorkflowRunRequest = z.infer<typeof EvalDynamicWorkflowRunRequestSchema>;

type EvalDynamicWorkflowRunCommonResponse = {
    requestedRuntimeMode: EvalRuntimeMode;
    userId: string;
    assistant: {
        success: boolean;
        result: string;
        runId: number;
        continuationId: string;
        actualRuntimeMode: 'direct' | 'agent' | null;
    };
    runTree: Array<{
        runId: number;
        parentRunId: number | null;
        agent: string;
        toolCalls: EvalTraceToolCall[];
    }>;
    businessState: unknown | null;
    approvalSubjects: Array<{kind: string; level: string | null; status: string}>;
    agentMcpCalls: EvalAgentMcpCall[];
    agentMcpCallsTruncated: boolean;
    controls?: EvalDynamicWorkflowControlResult[];
};

export type EvalDynamicWorkflowControlResult = {
    id: string;
    dynamicWorkflowDefinitionId: string | null;
    inputs: Record<string, z.infer<typeof WorkflowValueSchema>> | null;
    workflowRunId: string | null;
    workflow: WorkflowResultEnvelope<unknown> | null;
    runTree: EvalDynamicWorkflowRunCommonResponse['runTree'];
    businessState: unknown | null;
    approvalSubjects: EvalDynamicWorkflowRunCommonResponse['approvalSubjects'];
    agentMcpCalls: EvalAgentMcpCall[];
    agentMcpCallsTruncated: boolean;
    error: string | null;
};

type EvalAgentMcpCall = {
    runId: number;
    agentName: string;
    provider: string | null;
    server: string;
    operation: string;
    input: unknown;
    output: unknown;
    status: 'success';
};

export type EvalDynamicWorkflowRunResponse =
    | EvalDynamicWorkflowRunCommonResponse & {
        kind: 'orchestration_failed';
        workflowRunId: null;
        workflow: null;
        error: string;
    }
    | EvalDynamicWorkflowRunCommonResponse & {
        kind: 'terminal';
        workflowRunId: string;
        workflow: WorkflowResultEnvelope<unknown>;
        error: null;
    };

@Injectable()
export class EvalDynamicWorkflowRunner {
    constructor(
        private readonly agents: EvalAgentRunner,
        private readonly scripts: EvalApprovalScriptService,
        private readonly approvals: ApprovalService,
        private readonly launches: WorkflowEngineLaunchService,
        private readonly traces: EvalTraceRepository,
        private readonly users: UserService,
        private readonly businessStubs: EvalBusinessStubService,
        private readonly gitlabStubs: EvalGitLabStubService,
        private readonly actionEvents: AgentActionEventService,
        @InjectRepository(RunEntity)
        private readonly runs: Repository<RunEntity>,
        @InjectRepository(ToolCallLogEntity)
        private readonly toolCalls: Repository<ToolCallLogEntity>,
        @InjectRepository(WaitRequestEntity)
        private readonly waits: Repository<WaitRequestEntity>,
        @InjectRepository(UserIdentityEntity)
        private readonly identities: Repository<UserIdentityEntity>,
    ) {}

    async run(
        request: EvalDynamicWorkflowRunRequest,
        signal?: AbortSignal,
    ): Promise<EvalDynamicWorkflowRunResponse> {
        const userId = `eval:dynamic:${randomUUID()}`;
        await this.users.getOrCreateCanonical(userId, undefined, EVAL_WORKFLOW_TEAM_ID);
        await this.ensureChatIdentity(userId);
        let pumping = false;
        let pump = Promise.resolve();
        try {
            if (request.business !== undefined) {
                await this.businessStubs.provision({...request.business, userId});
            }
            if (request.gitlab !== undefined) {
                await this.gitlabStubs.provision({...request.gitlab, userId});
            }
            const scriptId = request.approvals === undefined
                ? null
                : this.scripts.register(request.approvals);
            pumping = true;
            pump = this.pumpApprovals(userId, scriptId, () => pumping, signal);
            const assistant = await this.agents.runEval({
                userId,
                teamId: EVAL_WORKFLOW_TEAM_ID,
                agentName: 'assistant',
                prompt: request.prompt,
                provider: request.provider,
                runtimeMode: request.runtimeMode,
                credentialKind: request.credentialKind,
                approvalScriptId: scriptId,
                signal,
            });
            if (assistant.runId === null) throw new Error('Dynamic eval assistant produced no run id.');
            if (assistant.continuationId === null) {
                throw new Error('Dynamic eval assistant produced no continuation id.');
            }
            const assistantTrace = await this.traces.getTrace(assistant.runId);
            const initialRunTree = await this.readRunTree(assistant.runId);
            const workflowRunId = findWorkflowRunId(initialRunTree);
            if (workflowRunId === null) {
                return {
                    kind: 'orchestration_failed',
                    requestedRuntimeMode: request.runtimeMode,
                    userId,
                    assistant: {
                        success: assistant.success,
                        result: assistant.result,
                        runId: assistant.runId,
                        continuationId: assistant.continuationId,
                        actualRuntimeMode: assistantTrace?.run.mode ?? null,
                    },
                    runTree: initialRunTree,
                    workflowRunId: null,
                    workflow: null,
                    businessState: this.businessStubs.state(userId),
                    approvalSubjects: [],
                    agentMcpCalls: [],
                    agentMcpCallsTruncated: false,
                    controls: [],
                    error: formatOrchestrationFailure(assistant.result, initialRunTree),
                };
            }
            const workflow = await this.waitForTerminal(workflowRunId, userId, signal);
            const agentMcpActivity = await this.readAgentMcpCalls(workflowRunId);
            const runTree = await this.readRunTree(assistant.runId, workflowRunId);
            const approvalSubjects = await this.readApprovalSubjects(workflowRunId);
            const businessState = structuredClone(this.businessStubs.state(userId));
            const controls: EvalDynamicWorkflowControlResult[] = [];
            for (const control of request.controls ?? []) {
                controls.push(await this.runControl({
                    control, request, userId, scriptId, workflowRunId, runTree, signal,
                }));
            }
            return {
                kind: 'terminal',
                requestedRuntimeMode: request.runtimeMode,
                userId,
                assistant: {
                    success: assistant.success,
                    result: assistant.result,
                    runId: assistant.runId,
                    continuationId: assistant.continuationId,
                    actualRuntimeMode: assistantTrace?.run.mode ?? null,
                },
                runTree,
                workflowRunId,
                workflow,
                businessState,
                controls,
                approvalSubjects,
                agentMcpCalls: agentMcpActivity.calls,
                agentMcpCallsTruncated: agentMcpActivity.truncated,
                error: null,
            };
        } finally {
            pumping = false;
            try {
                await pump;
            } finally {
                try {
                    await this.businessStubs.release(userId);
                } finally {
                    await this.gitlabStubs.release(userId);
                }
            }
        }
    }

    private async runControl(context: {
        control: z.infer<typeof EvalDynamicControlSchema>;
        request: EvalDynamicWorkflowRunRequest;
        userId: string;
        scriptId: string | null;
        workflowRunId: string;
        runTree: EvalDynamicWorkflowRunCommonResponse['runTree'];
        signal?: AbortSignal;
    }): Promise<EvalDynamicWorkflowControlResult> {
        const {control, request, userId, scriptId, signal} = context;
        const result: EvalDynamicWorkflowControlResult = {
            id: control.id,
            dynamicWorkflowDefinitionId: null,
            inputs: null,
            workflowRunId: null,
            workflow: null,
            runTree: [],
            businessState: null,
            approvalSubjects: [],
            agentMcpCalls: [],
            agentMcpCallsTruncated: false,
            error: null,
        };
        try {
            throwIfAborted(signal);
            const original = findDynamicLaunch(context.runTree, context.workflowRunId);
            result.dynamicWorkflowDefinitionId = original.ref.id;
            result.inputs = control.inputs ?? original.inputs;
            if (request.business !== undefined) this.businessStubs.resetFixture(userId, control.business);
            const launch = await this.launches.launchDynamic({
                dynamicWorkflowDefinitionId: original.ref.id,
                userId,
                teamId: EVAL_WORKFLOW_TEAM_ID,
                inputs: result.inputs,
                ...(original.integrationConnections === undefined
                    ? {} : {integrationConnections: original.integrationConnections}),
                ...(scriptId === null ? {} : {destination: {
                    channel: 'telegram' as const,
                    context: {
                        channel: 'telegram' as const,
                        channelId: 'eval',
                        threadId: scriptId,
                        externalUserId: userId,
                        userId,
                        tenantId: null,
                        isDirectMessage: true,
                    },
                }}),
            }, {
                requiredModelProvider: toLlmProvider(request.provider),
                ...(request.runtimeMode === 'agent' ? {requiredRuntimeMode: 'agent' as const} : {}),
                signal,
            });
            result.workflowRunId = launch.envelope.runId;
            result.workflow = await this.waitForTerminal(launch.envelope.runId, userId, signal);
        } catch (error) {
            result.error = error instanceof Error ? error.message : String(error);
        }
        if (result.workflowRunId !== null) {
            result.runTree = await this.readRunTree(undefined, result.workflowRunId);
            result.approvalSubjects = await this.readApprovalSubjects(result.workflowRunId);
            const activity = await this.readAgentMcpCalls(result.workflowRunId);
            result.agentMcpCalls = activity.calls;
            result.agentMcpCallsTruncated = activity.truncated;
        }
        result.businessState = this.businessStubs.state(userId);
        return result;
    }

    private async readApprovalSubjects(workflowRunId: string): Promise<EvalDynamicWorkflowRunCommonResponse['approvalSubjects']> {
        return (await this.waits.find({
            where: [{rootWorkflowRunId: workflowRunId}, {workflowRunId}],
            order: {createdAt: 'ASC'},
        })).filter(({type}) => type === 'approval').map((wait) => ({
            kind: wait.subjectKind,
            level: wait.approvalLevel,
            status: wait.status,
        }));
    }

    private async readAgentMcpCalls(
        workflowRunId: string,
    ): Promise<{calls: EvalAgentMcpCall[]; truncated: boolean}> {
        const pages = await Promise.all(AGENT_MCP_ACTION_KINDS.map((kind) =>
            this.actionEvents.list({
            workflowRunId,
            kind,
            limit: MAX_AGENT_ACTION_EVENTS_PER_KIND,
            offset: 0,
        })));
        const events = pages.flatMap(({events: pageEvents}) => pageEvents)
            .sort((left, right) => left.id - right.id);
        const startsByTool = new Map<string, AgentActionEventSnapshot>();
        const calls: EvalAgentMcpCall[] = [];
        for (const event of events) {
            const identity = readMcpIdentity(event.metadata);
            const key = event.toolId === null ? null : `${event.runId}\0${event.toolId}`;
            if (event.kind === 'tool_call_started') {
                if (key !== null && identity?.server === 'mcpls') startsByTool.set(key, event);
                continue;
            }
            if (event.isError !== false) continue;
            const start = key === null ? undefined : startsByTool.get(key);
            const terminalIdentity = identity ?? readMcpIdentity(start?.metadata);
            if (terminalIdentity?.server !== 'mcpls') continue;
            calls.push({
                runId: event.runId,
                agentName: event.agentName,
                provider: event.provider,
                server: terminalIdentity.server,
                operation: terminalIdentity.operation,
                input: boundAgentMcpPayload(start?.input ?? null, MAX_AGENT_MCP_INPUT_BYTES),
                output: boundAgentMcpPayload(event.output, MAX_AGENT_MCP_OUTPUT_BYTES),
                status: 'success',
            });
        }
        return {
            calls: calls.slice(0, MAX_AGENT_MCP_CALLS),
            truncated: pages.some(({hasNextPage}) => hasNextPage)
                || calls.length > MAX_AGENT_MCP_CALLS,
        };
    }

    private async readRunTree(
        rootRunId: number | undefined,
        workflowRunId?: string,
    ): Promise<EvalDynamicWorkflowRunResponse['runTree']> {
        const collected: RunEntity[] = [];
        const seen = new Set<number>();
        let frontier = rootRunId === undefined ? [] : [rootRunId];
        while (frontier.length > 0 && collected.length < MAX_TREE_RUNS) {
            const rows = await this.runs.find({where: frontier.map((id) => ({id}))});
            for (const row of rows) {
                if (seen.has(row.id)) continue;
                seen.add(row.id);
                collected.push(row);
            }
            const children = await this.runs.find({
                where: frontier.map((parentRunId) => ({parentRunId})),
                order: {id: 'ASC'},
            });
            frontier = children.filter(({id}) => !seen.has(id)).map(({id}) => id);
        }
        if (workflowRunId !== undefined) {
            const workflowRuns = await this.runs.find({
                where: {workflowRunId},
                order: {id: 'ASC'},
                take: MAX_TREE_RUNS,
            });
            for (const row of workflowRuns) {
                if (seen.has(row.id)) continue;
                seen.add(row.id);
                collected.push(row);
            }
        }
        const calls = collected.length === 0 ? [] : await this.toolCalls.find({
            where: collected.map(({id}) => ({runId: id})),
            order: {id: 'ASC'},
        });
        return collected
            .sort((left, right) => left.id - right.id)
            .map((run) => ({
                runId: run.id,
                parentRunId: run.parentRunId,
                agent: run.agent,
                toolCalls: calls
                    .filter(({runId}) => runId === run.id)
                    .map((call) => this.traces.toTraceToolCall(call)),
            }));
    }

    private async waitForTerminal(
        runId: string,
        userId: string,
        signal?: AbortSignal,
    ): Promise<WorkflowResultEnvelope<unknown>> {
        for (;;) {
            throwIfAborted(signal);
            const envelope = await this.launches.getResultEnvelope(runId, userId);
            if (envelope === null) throw new Error(`Dynamic workflow run "${runId}" is inaccessible.`);
            if (['completed', 'failed', 'cancelled', 'recovery_required'].includes(envelope.status)) {
                return envelope;
            }
            await waitForPoll(signal);
        }
    }

    private async pumpApprovals(
        userId: string,
        scriptId: string | null,
        active: () => boolean,
        signal?: AbortSignal,
    ): Promise<void> {
        if (scriptId === null) return;
        const handled = new Set<string>();
        while (active()) {
            throwIfAborted(signal);
            const waits = await this.waits.find({where: {status: 'active'}, order: {createdAt: 'ASC'}});
            for (const wait of waits) {
                if (handled.has(wait.id) || !wait.deliveryReferenceJson?.includes(scriptId)) continue;
                const decision = this.scripts.consume(scriptId);
                await this.approvals.resolve(
                    wait.id,
                    decision.action === 'approved' ? 'approve' : 'reject',
                    userId,
                    `eval-dynamic-approval-${wait.id}`,
                );
                handled.add(wait.id);
            }
            await waitForPoll(signal);
        }
    }

    private async ensureChatIdentity(userId: string): Promise<void> {
        await this.identities.createQueryBuilder().insert().into(UserIdentityEntity)
            .values({channel: 'telegram', externalId: userId, userId})
            .orIgnore().execute();
    }
}

function findWorkflowRunId(
    tree: EvalDynamicWorkflowRunResponse['runTree'],
): string | null {
    const calls = tree.flatMap(({toolCalls}) => toolCalls)
        .filter(({toolName, status}) => toolName === 'run_workflow' && status === 'success');
    for (const call of calls.reverse()) {
        const runId = findStringProperty(call.response, 'runId');
        if (runId !== null) return runId;
    }
    return null;
}

const DynamicLaunchParamsSchema = z.object({
    ref: z.object({type: z.literal('dynamic'), id: z.string().min(1)}),
    inputs: z.record(z.string(), WorkflowValueSchema).default({}),
    integrationConnections: z.record(z.string(), z.string()).optional(),
});

function findDynamicLaunch(tree: EvalDynamicWorkflowRunCommonResponse['runTree'], workflowRunId: string): z.infer<typeof DynamicLaunchParamsSchema> {
    const launch = tree.flatMap(({toolCalls}) => toolCalls).reverse().find((call) =>
        call.toolName === 'run_workflow'
        && call.status === 'success'
        && findStringProperty(call.response, 'runId') === workflowRunId,
    );
    const parsed = DynamicLaunchParamsSchema.safeParse(launch?.params);
    if (!parsed.success) throw new Error('Control requires the successful dynamic run_workflow launch parameters.');
    return parsed.data;
}

function formatOrchestrationFailure(
    assistantResult: string,
    tree: EvalDynamicWorkflowRunResponse['runTree'],
): string {
    const allRelevantCalls = tree.flatMap(({agent, toolCalls}) => toolCalls
        .filter(({toolName}) => ORCHESTRATION_TOOL_NAMES.has(toolName))
        .map(({toolName, status, errorType, response}) => ({
            agent,
            toolName,
            status,
            errorType,
            response: summarizeToolResponse(response),
        })));
    const relevantCalls = allRelevantCalls.slice(-MAX_ERROR_RELEVANT_CALLS);
    return 'Assistant run tree contains no successful run_workflow acknowledgement: '
        + JSON.stringify({
            assistantResult: assistantResult.slice(0, 4_096),
            relevantCalls,
            omittedRelevantCallCount: allRelevantCalls.length - relevantCalls.length,
        });
}

function summarizeToolResponse(response: unknown): string | null {
    try {
        const serialized = JSON.stringify(response, (key, value: unknown) =>
            key === '$defs' || /(?:schema|definition)s?$/iu.test(key) ? '[omitted]' : value
        );
        if (serialized === undefined) return null;
        return serialized.length <= MAX_ERROR_TOOL_RESPONSE_CHARS
            ? serialized
            : `${serialized.slice(0, MAX_ERROR_TOOL_RESPONSE_CHARS - 1)}\u2026`;
    } catch {
        return '[unserializable]';
    }
}

function findStringProperty(value: unknown, key: string): string | null {
    if (value === null || typeof value !== 'object') return null;
    if (Array.isArray(value)) {
        for (const item of value) {
            const found = findStringProperty(item, key);
            if (found !== null) return found;
        }
        return null;
    }
    const record = value as Record<string, unknown>;
    if (typeof record[key] === 'string' && record[key].length > 0) return record[key];
    for (const item of Object.values(record)) {
        const found = findStringProperty(item, key);
        if (found !== null) return found;
    }
    return null;
}

function readMcpIdentity(
    value: unknown,
): {server: string; operation: string} | null {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    return typeof record.server === 'string'
        && record.server.length > 0
        && typeof record.operation === 'string'
        && record.operation.length > 0
        ? {server: record.server, operation: record.operation}
        : null;
}

function boundAgentMcpPayload(value: unknown, maxBytes: number): unknown {
    let serialized: string;
    try {
        serialized = JSON.stringify(value) ?? 'null';
    } catch {
        return {truncated: true, originalBytes: null, jsonPreview: '[unserializable]'};
    }
    const buffer = Buffer.from(serialized, 'utf8');
    if (buffer.byteLength <= maxBytes) return value;
    const marker = {truncated: true, originalBytes: buffer.byteLength, jsonPreview: ''};
    let previewBytes = Math.max(0, maxBytes - Buffer.byteLength(JSON.stringify(marker), 'utf8'));
    for (;;) {
        const candidate = {
            ...marker,
            jsonPreview: buffer.subarray(0, previewBytes).toString('utf8'),
        };
        if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= maxBytes) return candidate;
        previewBytes = Math.max(0, previewBytes - 16);
    }
}

async function waitForPoll(signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    await new Promise<void>((resolve) => setTimeout(resolve, POLL_MS));
}

function throwIfAborted(signal?: AbortSignal): void {
    if (!signal?.aborted) return;
    throw signal.reason instanceof Error ? signal.reason : new Error('Dynamic eval was aborted.');
}
