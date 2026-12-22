import {Injectable, Logger} from '@nestjs/common';
import {z} from 'zod';
import {AgentService, type AgentRunResult} from '../../../agents/runtime/agent.service';
import type {AgentProgressObserver} from '../../../agents/runtime/agent-run-lifecycle';
import {RunLifecycleService} from '../../../agents/llm/run-lifecycle.service';
import {AgentConfigService} from '../../../agent-configs/agent-config.service';
import type {AgentConfig} from '../../../agent-configs/schemas/agent-config.schema';
import {IntegrationRegistryService} from '../../../integrations/core';
import {IntegrationConnectionService} from '../../../identity/users/integration-connection.service';
import {
    IntegrationConnectionSelectionMapSchema,
    IntegrationProviderIdSchema,
    type IntegrationConnectionSelectionMap,
    type IntegrationProviderId as IntegrationProvider,
} from '@sprout/sdk';
import type {McpToolContext} from '../../contracts/mcp-tool.types';
import {
    IntegrationCredentialService,
    type ResolvedIntegrationCredentialBinding,
} from '../../../identity/auth/integration-credential.service';
import {McpApprovalService} from '../../approvals/mcp-approval.service';
import {subagentContext} from '../types';
import {Tool, ToolGroup} from '../tool-group';
import {BoundedCache} from '../../../../shared/utils/bounded-cache';
import {WorkflowTypedFailureError} from '../../../workflows/runtime/workflow-node.error';
import {ContinuationIdSchema} from '../../../agents/llm/continuations/continuation.contracts';
import {
    ASSISTANT_AGENT_NAME,
    AgentConversationSessionService,
    WORKFLOW_MASTER_AGENT_NAME,
    workflowMasterConversationKey,
} from '../../../agents/llm/sessions/agent-conversation-session.service';
import {isLikelyTransientError} from '../../../../shared/utils/retry.utils';

const RequiredTrimmedString = z.preprocess(trimRequiredString, z.string().min(1));
const OptionalContinuationId = z.preprocess(trimOptionalString, ContinuationIdSchema.optional());
const DELEGATE_RUN_FINGERPRINT_CACHE_SIZE = 500;
const DELEGATE_RUN_MAX_ATTEMPTS = 2;
export const DelegateRunInputSchema = z.object({
    agent: RequiredTrimmedString.describe(
        'Canonical agent name (e.g. "@sprout/jira/jira-master" or '
        + '"@sprout/scm/scm-master"). '
        + 'On unknown agent the error lists every available agent.',
    ),
    prompt: RequiredTrimmedString.describe('Task or question for the agent. Be concrete and self-contained.'),
    sessionId: OptionalContinuationId.describe(
        'Create an isolated continuation branch from a previous successful run of the selected agent. '
        + 'The returned child ID is distinct from this source ID. Omit when starting a new delegation. '
        + 'The host ignores this field for the assistant to workflow-master managed conversation. '
        + 'Never send an empty string placeholder.',
    ),
    integrationConnections: IntegrationConnectionSelectionMapSchema.optional().describe(
        'Exact authorized personal or team connections selected by provider from list_my_integrations. '
        + 'Every integration required by the selected agent must be present. '
        + 'Do not include providers the agent does not require.',
    ),
}).strict();

type DelegateRunInput = z.infer<typeof DelegateRunInputSchema>;

type DelegateRunExecution = Readonly<{
    cacheable: boolean;
    output: unknown;
}>;

const AvailableAgentSchema = z.strictObject({
    name: z.string(),
    description: z.string(),
});

const DelegateRunFailureSchema = z.union([
    z.strictObject({
        success: z.literal(false),
        error: z.string(),
        availableAgents: z.array(AvailableAgentSchema),
    }),
    z.strictObject({success: z.literal(false), error: z.string()}),
    z.strictObject({
        success: z.literal(false),
        error: z.string(),
        unexpectedIntegrations: z.array(IntegrationProviderIdSchema),
    }),
    z.strictObject({
        success: z.literal(false),
        error: z.string(),
        missingIntegrations: z.array(IntegrationProviderIdSchema),
    }),
    z.strictObject({
        success: z.literal(false),
        error: z.string(),
        unavailableIntegrationConnections: z.array(IntegrationProviderIdSchema),
    }),
    z.strictObject({
        success: z.literal(false),
        denied: z.literal(true),
        error: z.string(),
    }),
    z.strictObject({
        success: z.literal(false),
        denied: z.literal(true),
        error: z.string(),
        userComment: z.string(),
    }),
]);

const PullRequestOutputSchema = z.strictObject({
    repository: z.string().optional(),
    title: z.string(),
    description: z.string().optional(),
    sourceBranch: z.string(),
    targetBranch: z.string(),
    draft: z.boolean().optional(),
    squash: z.boolean().optional(),
    removeSourceBranch: z.boolean().optional(),
    labels: z.array(z.string()).optional(),
});

const DelegateRunSuccessSchema = z.strictObject({
    agent: z.string(),
    sessionId: z.string().nullable(),
    result: z.strictObject({
        status: z.enum(['completed', 'blocked', 'failed']),
        result: z.string().optional(),
        nextStatus: z.string().optional(),
        pullRequest: PullRequestOutputSchema.optional(),
        suggestedPrompts: z.array(z.strictObject({
            title: z.string(),
            message: z.string(),
        })).nullable().optional(),
    }),
});

const DelegateRunOutputSchema = z.union([
    DelegateRunSuccessSchema,
    DelegateRunFailureSchema,
]);

const ListAgentsOutputSchema = z.strictObject({
    agents: z.array(z.strictObject({
        name: z.string(),
        description: z.string(),
        requiredIntegrations: z.array(IntegrationProviderIdSchema),
        requiresApproval: z.boolean(),
        connected: z.boolean().nullable(),
        missingIntegrations: z.array(IntegrationProviderIdSchema),
    })),
});

const SubagentRunSchema = z.strictObject({
    runId: z.number().int().positive(),
    agent: z.string(),
    sessionId: z.string().nullable(),
    status: z.enum(['running', 'completed', 'failed']),
    llmCredentialOwnerUserId: z.string().nullable(),
    llmCredentialSource: z.enum(['personal', 'team']).nullable(),
    prompt: z.string().nullable(),
    response: z.string().nullable(),
    createdAt: z.iso.datetime({offset: true}),
});

const ListSubagentRunsOutputSchema = z.union([
    z.strictObject({runs: z.tuple([]), note: z.string()}),
    z.strictObject({runs: z.array(SubagentRunSchema)}),
]);

@ToolGroup()
@Injectable()
export class SubagentToolGroup {
    private readonly logger = new Logger(SubagentToolGroup.name);
    private readonly delegateRunFingerprints = new BoundedCache<string, Promise<DelegateRunExecution>>(
        DELEGATE_RUN_FINGERPRINT_CACHE_SIZE,
    );

    constructor(
        private readonly agent: AgentService,
        private readonly runs: RunLifecycleService,
        private readonly agentConfigs: AgentConfigService,
        private readonly connections: IntegrationConnectionService,
        private readonly integrationCredentials: IntegrationCredentialService,
        private readonly integrations: IntegrationRegistryService,
        private readonly approvals: McpApprovalService,
        private readonly agentConversations: AgentConversationSessionService,
    ) {}

    @Tool({
        name: 'delegate_run',
        description: 'Run a specialized agent and return its result.\n\n'
            + 'Agents cover domains like issue tracking, SCM/merge requests, documentation, calendar, '
            + 'and other integrations. Only direct-mode agents are available through this tool. '
            + 'Pass `sessionId` from a previous call to branch that agent\'s context into an isolated child. '
            + 'For an agent with required integrations, call `list_my_integrations` and pass an exact '
            + '`integrationConnections` mapping for every required provider. '
            + 'Mutating agents may require user approval before they start. '
            + 'Never fill optional fields with placeholders such as empty strings, `1`, or `x`.',
        input: DelegateRunInputSchema,
        output: DelegateRunOutputSchema,
        effect: 'mutation',
        idempotent: false,
        approvalFloor: 'none',
        surfaces: ['agent'],
        redaction: {input: ['sessionId']},
    })
    async delegateRun(input: DelegateRunInput, ctx: McpToolContext): Promise<unknown> {
        const target = this.agentConfigs.byName(input.agent);
        if (
            !target
            || !isDelegableBy(target, ctx.agentName)
            || !isDelegateAllowedByRun(target.name, ctx.delegates)
            || !this.hasAvailableIntegrations(target)
        ) {
            return {
                success: false,
                error: `Agent "${input.agent}" is not available for delegation.`,
                availableAgents: this.listDelegableAgents(ctx.agentName, ctx.delegates),
            };
        }
        const managedConversation = isManagedConversation(ctx.agentName, target.name);
        const managedPrincipalUserId = ctx.userId?.trim();
        if (managedConversation && !managedPrincipalUserId) {
            return {
                success: false,
                error: 'The managed workflow-master conversation requires a canonical user identity.',
            };
        }
        if (managedConversation && ctx.workflowRun !== undefined) {
            return {
                success: false,
                error: 'The managed workflow-master conversation is only available from an interactive assistant run.',
            };
        }
        const runInput = managedConversation ? managedConversationInput(input) : input;
        const requiredIntegrations = [...new Set(target.requiredIntegrations)].sort();
        const selectedIntegrations = input.integrationConnections ?? {};
        const unexpectedIntegrations = Object.keys(selectedIntegrations)
            .filter((provider) => !requiredIntegrations.includes(provider))
            .sort();
        if (unexpectedIntegrations.length > 0) {
            return {
                success: false,
                error: `Agent "${target.name}" does not require integration connection(s): `
                    + `${unexpectedIntegrations.join(', ')}.`,
                unexpectedIntegrations,
            };
        }
        const missingIntegrations = requiredIntegrations.filter(
            (provider) => !Object.prototype.hasOwnProperty.call(selectedIntegrations, provider),
        );
        if (missingIntegrations.length > 0) {
            return {
                success: false,
                error: `Agent "${target.name}" requires exact integration connection selection(s): `
                    + `${missingIntegrations.join(', ')}. Call list_my_integrations and retry with `
                    + 'integrationConnections.',
                missingIntegrations,
            };
        }
        const boundIntegrationCredentials = await this.resolveIntegrationConnections(
            target,
            selectedIntegrations,
            ctx.userId,
        );
        if (!boundIntegrationCredentials.ok) return boundIntegrationCredentials.output;

        const fingerprint = target.delegation?.dedupePerParentRun
            ? buildDelegateRunFingerprint(target.name, runInput, ctx)
            : null;
        const existing = fingerprint === null
            ? undefined
            : this.delegateRunFingerprints.get(fingerprint);
        if (existing !== undefined) {
            this.logger.log(
                `Duplicate delegate_run reused for agent="${target.name}" parentRunId=${ctx.parentRunId ?? 'none'}`,
            );
            return (await existing).output;
        }
        const execution = this.executeDelegateRun(
            target,
            runInput,
            ctx,
            managedConversation,
            managedPrincipalUserId,
            boundIntegrationCredentials.credentials,
        );
        if (fingerprint) this.delegateRunFingerprints.set(fingerprint, execution);
        try {
            const completed = await execution;
            if (fingerprint && !completed.cacheable) this.delegateRunFingerprints.delete(fingerprint);
            return completed.output;
        } catch (error) {
            if (fingerprint) this.delegateRunFingerprints.delete(fingerprint);
            throw error;
        }
    }

    private async executeDelegateRun(
        target: AgentConfig,
        runInput: DelegateRunInput,
        ctx: McpToolContext,
        managedConversation: boolean,
        managedPrincipalUserId: string | undefined,
        boundIntegrationCredentials: ReadonlyMap<IntegrationProvider, ResolvedIntegrationCredentialBinding>,
    ): Promise<DelegateRunExecution> {
        const approval = target.delegation?.approval;
        if (approval) {
            const decision = await this.approvals.requestApproval({
                toolName: 'delegate_run',
                args: runInput,
                level: approval,
                context: ctx,
            });
            if (decision.action === 'denied') {
                return {
                    cacheable: false,
                    output: {success: false, denied: true, error: 'Пользователь отклонил запуск агента.'},
                };
            }
            if (decision.action === 'commented') {
                return {
                    cacheable: false,
                    output: {
                        success: false,
                        denied: true,
                        error: `Пользователь отклонил запуск и оставил комментарий: ${decision.comment}`,
                        userComment: decision.comment,
                    },
                };
            }
        }
        const workflowName = ctx.workflowName
            ?? ctx.workflowRun?.executingWorkflowName
            ?? ctx.workflowRun?.workflowName;
        const workflowStepPath = ctx.workflowRun?.stepPath ?? [];
        if (ctx.workflowRun && workflowStepPath.length >= 64) {
            throw new WorkflowTypedFailureError(
                'Delegated workflow action cannot extend the bounded durable step path.',
                {kind: 'runtime_resource', code: 'delegate_step_path_exhausted', retryable: false, sideEffectState: 'none'},
            );
        }
        const delegateWorkflowRun = ctx.workflowRun ? {
            ...ctx.workflowRun,
            rootWorkflowRunId: ctx.workflowRun.rootWorkflowRunId ?? ctx.workflowRun.id,
            nodeId: `delegate:${target.name}`,
            stepPath: [...workflowStepPath, `delegate:${target.name}:${ctx.actionInstanceId?.slice(0, 64) ?? 'single'}`],
        } : undefined;
        const inheritedToolMode = ctx.toolMode === 'read_only' ? 'read_only' as const : undefined;
        const baseRun = {
            prompt: runInput.prompt,
            agentName: target.name,
            scopeSource: 'mcp' as const,
            parentRunId: ctx.parentRunId ?? null,
            userId: ctx.userId ?? null,
            // A read-only child is a nested agent run, not a durable workflow
            // step: it owns no attempt fence, action journal or tool budget, so
            // it must not attest a durable workflow runtime context.
            workflowRun: inheritedToolMode === undefined ? delegateWorkflowRun : undefined,
            workflowName,
            ...(inheritedToolMode === undefined ? {} : {toolMode: inheritedToolMode}),
            ...(ctx.delegates === undefined ? {} : {delegates: ctx.delegates}),
            ...(managedConversation
                ? {externalMcpServerPolicy: 'none' as const}
                : boundIntegrationCredentials.size > 0
                    ? {boundIntegrationCredentials}
                    : {integrationCredentials: ctx.credentials}),
            ...subagentContext(ctx),
        };
        const result = await this.runDelegateWithRetry(
            target.name,
            target.runtime.mode === 'direct',
            async (progress) =>
            managedConversation
                ? await this.agentConversations.run(workflowMasterConversationKey(
                    managedPrincipalUserId ?? '',
                    ctx.teamId ?? null,
                ), async (conversation) => this.agent.run({
                    ...baseRun,
                    scopeId: conversation.scopeId,
                    continuation: conversation.headContinuationId === null
                        ? {kind: 'fresh', policy: 'required'}
                        : {
                            kind: 'branch',
                            sourceContinuationId: conversation.headContinuationId,
                            policy: 'required',
                        },
                    continuationExpiryPolicy: conversation.expiryPolicy,
                    progress,
                }))
                : await this.agent.run({
                    ...baseRun,
                    sessionId: resolveDelegateSessionId(runInput),
                    progress,
                }),
        );
        if (result.status !== 'completed') {
            this.logger.warn(
                `delegate_run agent="${target.name}" returned failure: ${truncate(result.result ?? 'no result', 500)}`,
            );
        }
        return {
            cacheable: result.status === 'completed',
            output: {
                agent: target.name,
                sessionId: result.sessionId,
                result: {
                    status: result.status,
                    result: result.result,
                    nextStatus: result.nextStatus,
                    pullRequest: result.pullRequest,
                    suggestedPrompts: result.suggestedPrompts,
                },
            },
        };
    }

    private async runDelegateWithRetry(
        agentName: string,
        retryEligibleRuntime: boolean,
        runAttempt: (progress: AgentProgressObserver) => Promise<AgentRunResult>,
    ): Promise<AgentRunResult> {
        for (let attempt = 1; attempt <= DELEGATE_RUN_MAX_ATTEMPTS; attempt += 1) {
            const observation: {failure: unknown; toolActivityObserved: boolean} = {
                failure: undefined,
                toolActivityObserved: false,
            };
            const result = await runAttempt({
                onEvent: ({event}) => {
                    if (
                        event.kind === 'tool_call_started'
                        || event.kind === 'tool_call_completed'
                        || event.kind === 'tool_result'
                    ) {
                        observation.toolActivityObserved = true;
                    }
                },
                onFailed: ({error}) => {
                    observation.failure = error;
                },
            });
            const retryable = attempt < DELEGATE_RUN_MAX_ATTEMPTS
                && retryEligibleRuntime
                && result.status === 'failed'
                && result.failureKind === undefined
                && !observation.toolActivityObserved
                && isRetryableDelegateRuntimeFailure(observation.failure);
            if (!retryable) return result;
            this.logger.warn(
                `delegate_run retrying agent="${agentName}" after transient pre-tool runtime failure `
                + `(attempt ${String(attempt + 1)}/${String(DELEGATE_RUN_MAX_ATTEMPTS)})`,
            );
        }
        throw new Error('Delegated agent retry loop terminated unexpectedly.');
    }

    @Tool({
        name: 'list_agents',
        description: 'List the specialized agents available for delegation via delegate_run, with their '
            + 'descriptions and which integrations each one requires. Use this to discover what you can '
            + 'delegate before calling delegate_run, or when a request does not obviously map to a known agent. '
            + 'The `connected` flag reflects whether the current user has the required integrations.',
        input: z.object({}).strict(),
        output: ListAgentsOutputSchema,
        effect: 'read',
        idempotent: true,
        surfaces: ['agent'],
    })
    async listAgents(_input: Record<string, never>, ctx: McpToolContext): Promise<unknown> {
        const connected = ctx.userId
            ? new Set(await this.listConnectedProviders(ctx.userId, ctx.teamId))
            : new Set<IntegrationProvider>();
        const agents = this.agentConfigs.listAll()
            .filter((agent) =>
                isDelegableBy(agent, ctx.agentName)
                && isDelegateAllowedByRun(agent.name, ctx.delegates)
                && this.hasAvailableIntegrations(agent)
            )
            .map((agent) => {
                const requiredIntegrations = [...agent.requiredIntegrations];
                const missing = requiredIntegrations.filter((provider) => !connected.has(provider));
                return {
                    name: agent.name,
                    description: agent.identity.description,
                    requiredIntegrations,
                    requiresApproval: Boolean(agent.delegation?.approval),
                    connected: ctx.userId ? missing.length === 0 : null,
                    missingIntegrations: missing,
                };
            });
        return {agents};
    }

    @Tool({
        name: 'list_subagent_runs',
        description: 'List agents you have delegated to in this session — their names, sessionIds, prompts, and responses. Use a returned sessionId as the source of an isolated continuation branch.',
        input: z.object({
            limit: z.number().int().min(1).max(50).optional().describe('Max results (default: 20)'),
            agent: z.string().optional().describe(
                'Filter by canonical agent name (e.g. "@sprout/jira/jira-master").',
            ),
        }),
        output: ListSubagentRunsOutputSchema,
        effect: 'read',
        idempotent: true,
        surfaces: ['agent'],
    })
    async listSubagentRuns(
        input: {limit?: number; agent?: string},
        ctx: McpToolContext,
    ): Promise<unknown> {
        if (!ctx.parentRunId) return {runs: [], note: 'No parent run context available.'};
        const runs = await this.runs.findChildRuns(ctx.parentRunId, input.limit ?? 20);
        const filtered = input.agent ? runs.filter((r) => r.agent === input.agent) : runs;
        return {
            runs: filtered.map((r) => ({
                runId: r.id,
                agent: r.agent,
                sessionId: r.sessionId,
                status: r.status,
                llmCredentialOwnerUserId: r.llmCredentialOwnerUserId,
                llmCredentialSource: r.llmCredentialSource,
                prompt: r.prompt ? truncate(r.prompt, 500) : null,
                response: r.response ? truncate(r.response, 1000) : null,
                createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt),
            })),
        };
    }

    private listDelegableAgents(
        callerAgent: string | undefined,
        delegates: readonly string[] | undefined,
    ): Array<{name: string; description: string}> {
        return this.agentConfigs.listAll()
            .filter((agent) =>
                isDelegableBy(agent, callerAgent)
                && isDelegateAllowedByRun(agent.name, delegates)
                && this.hasAvailableIntegrations(agent)
            )
            .map((agent) => ({name: agent.name, description: agent.identity.description}));
    }

    private hasAvailableIntegrations(agent: AgentConfig): boolean {
        return agent.requiredIntegrations.every(
            (provider) => this.integrations.isKnownProvider(provider),
        );
    }

    private async resolveIntegrationConnections(
        target: AgentConfig,
        selections: IntegrationConnectionSelectionMap,
        userId: string | undefined,
    ): Promise<
        | Readonly<{
            ok: true;
            credentials: ReadonlyMap<IntegrationProvider, ResolvedIntegrationCredentialBinding>;
        }>
        | Readonly<{ok: false; output: unknown}>
    > {
        const requiredIntegrations = [...new Set(target.requiredIntegrations)].sort();
        if (requiredIntegrations.length === 0) {
            return {ok: true, credentials: new Map()};
        }
        if (!userId) {
            return {
                ok: false,
                output: {
                    success: false,
                    error: `Agent "${target.name}" requires a canonical user identity to select integrations.`,
                    unavailableIntegrationConnections: requiredIntegrations,
                },
            };
        }
        const credentials = new Map<IntegrationProvider, ResolvedIntegrationCredentialBinding>();
        for (const provider of requiredIntegrations) {
            const connectionRef = selections[provider];
            let credential: ResolvedIntegrationCredentialBinding | null;
            try {
                credential = await this.integrationCredentials.resolveCredentialBindingByRef(
                    userId,
                    provider,
                    connectionRef,
                );
            } catch {
                credential = null;
            }
            if (credential === null) {
                return {
                    ok: false,
                    output: {
                        success: false,
                        error: `Integration connection "${provider}" is unavailable for agent "${target.name}".`,
                        unavailableIntegrationConnections: [provider],
                    },
                };
            }
            credentials.set(provider, credential);
        }
        return {ok: true, credentials};
    }

    private async listConnectedProviders(userId: string, teamId?: string): Promise<string[]> {
        return this.connections.listConnectedProvidersForUser(userId, {
            callerUserId: userId,
            callerTeamId: teamId ?? null,
            workflowName: null,
            allowedCapabilities: [],
            isGlobalAdmin: false,
        });
    }

}

function isDelegable(agent: AgentConfig): boolean {
    return agent.delegation?.delegable ?? true;
}

function isDelegateAllowedByRun(
    agentName: string,
    delegates: readonly string[] | undefined,
): boolean {
    if (delegates === undefined) return true;
    return delegates.includes(agentName);
}

function isDelegableBy(agent: AgentConfig, callerAgent: string | undefined): boolean {
    if (agent.runtime.mode !== 'direct' || !isDelegable(agent) || agent.name === callerAgent) return false;
    if (agent.name === WORKFLOW_MASTER_AGENT_NAME) {
        return callerAgent === ASSISTANT_AGENT_NAME;
    }
    return callerAgent !== 'assistant' || agent.name !== '@sprout/scm/developer';
}

function resolveDelegateSessionId(input: DelegateRunInput): string | null {
    return input.sessionId ?? null;
}

function isManagedConversation(callerAgent: string | undefined, targetAgent: string): boolean {
    return callerAgent === ASSISTANT_AGENT_NAME && targetAgent === WORKFLOW_MASTER_AGENT_NAME;
}

function managedConversationInput(input: DelegateRunInput): DelegateRunInput {
    return {
        agent: input.agent,
        prompt: input.prompt,
    };
}

function truncate(value: string, max: number): string {
    if (value.length <= max) return value;
    return `${value.slice(0, max)}…`;
}

function buildDelegateRunFingerprint(
    targetAgent: string,
    input: DelegateRunInput,
    ctx: McpToolContext,
): string | null {
    if (ctx.parentRunId === null || ctx.parentRunId === undefined) return null;
    return JSON.stringify({
        parentRunId: ctx.parentRunId,
        callerAgent: ctx.agentName,
        targetAgent,
        prompt: normalizeFingerprintText(input.prompt),
        sessionId: normalizeOptionalFingerprintText(input.sessionId),
        integrationConnections: normalizeIntegrationConnections(input.integrationConnections),
    });
}

function normalizeIntegrationConnections(
    connections: IntegrationConnectionSelectionMap | undefined,
): IntegrationConnectionSelectionMap | null {
    if (connections === undefined) return null;
    return Object.fromEntries(
        Object.entries(connections).sort(([left], [right]) => left.localeCompare(right)),
    );
}

function normalizeFingerprintText(value: string): string {
    return value.trim().replace(/\s+/g, ' ');
}

function normalizeOptionalFingerprintText(value: string | undefined): string | null {
    if (value === undefined) return null;
    const normalized = normalizeFingerprintText(value);
    return normalized.length > 0 ? normalized : null;
}

function trimRequiredString(value: unknown): unknown {
    if (typeof value !== 'string') return value;
    return value.trim();
}

function trimOptionalString(value: unknown): unknown {
    if (value === undefined) return undefined;
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

function isRetryableDelegateRuntimeFailure(error: unknown): boolean {
    if (error instanceof Error && (error.name === 'AbortError' || error.name === 'RunAbortedError')) {
        return false;
    }
    const status = typeof error === 'object'
        && error !== null
        && 'status' in error
        && typeof error.status === 'number'
        ? error.status
        : null;
    if (status !== null) return status === 408 || status === 429 || status >= 500;
    return isLikelyTransientError(error);
}
