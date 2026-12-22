import {setTimeout as delay} from 'node:timers/promises';
import {Inject, Injectable, Optional} from '@nestjs/common';
import type {McpToolContext} from '@sprout/sdk';
import {DataSource} from 'typeorm';
import type {ApprovalPolicyConfig} from '../../approvals/approval-policy';
import {intersectApprovalPolicies} from '../../approvals/approval-policy';
import type {BoundIntegrationCredentials} from '../../identity/auth/user-context';
import type {
    WorkflowEngineIntegrationCredentialBinding,
} from '../../workflows/engine/action-admission';
import {
    WorkflowEngineIntegrationCredentialBindingSchema,
    workflowIntegrationBindingRef,
} from '../../workflows/engine/action-admission';
import {
    WorkflowEngineApprovalAdmissionSchema,
    type WorkflowEngineApprovalAdmission,
    type WorkflowEngineLaunchService,
} from '../../workflows/engine/workflow-engine-launch.service';
import type {
    WorkflowActionSetExecutionResult,
} from '../../workflows/engine/actions/action-contracts';
import {
    WorkflowActionProtocolError,
    WorkflowActionSetService,
} from '../../workflows/engine/actions/workflow-action-set.service';
import {
    WorkflowActionSetExecutionResultSchema,
} from '../../workflows/engine/actions/action-contracts';
import {stableJson, stableSha256} from '../../workflows/engine/common';
import {
    WorkflowResultEnvelopeSchema,
    type WorkflowResultEnvelope,
} from '../../workflows/engine/result-envelope';
import type {
    WorkflowEngineExecutorService,
} from '../../workflows/engine/runtime/workflow-engine-executor.service';
import {
    WORKFLOW_ENGINE_STANDALONE_ACTION_EXECUTOR,
    WORKFLOW_ENGINE_STANDALONE_ACTION_LAUNCH,
} from '../../workflows/engine/standalone-package-action.tokens';
import {WorkflowRunEntity} from '../../workflows/entities/workflow-run.entity';
import {
    WorkflowDurableActionOutcomeError,
} from '../../workflows/runtime/workflow-recovery-required.error';
import type {
    PackageMcpToolMutationRuntime,
    PackageMcpToolRuntime,
} from '../contracts/mcp-tool.types';

const PACKAGE_MUTATION_TIMEOUT_MS = 120_000;
const PACKAGE_MUTATION_POLL_INITIAL_MS = 200;
const PACKAGE_MUTATION_POLL_MAX_MS = 1_000;

export type PackageMcpMutationDispatchInput = Readonly<{
    runtime: PackageMcpToolRuntime;
    input: unknown;
    context: McpToolContext;
    policy: ApprovalPolicyConfig;
    requiredApproval: 'none' | 'normal' | 'critical';
    boundIntegrationCredentials?: BoundIntegrationCredentials;
    signal?: AbortSignal;
}>;

export type PackageMcpMutationDispatcher = Pick<
    PackageMcpMutationDispatcherService,
    'dispatch'
>;

export class PackageMcpMutationDispatchError extends Error {
    override readonly name = 'PackageMcpMutationDispatchError';
}

@Injectable()
export class PackageMcpMutationDispatcherRegistry implements PackageMcpMutationDispatcher {
    private dispatcher: PackageMcpMutationDispatcher | null = null;

    register(dispatcher: PackageMcpMutationDispatcher): void {
        if (this.dispatcher !== null && this.dispatcher !== dispatcher) {
            throw new Error('Package MCP mutation dispatcher is already registered.');
        }
        this.dispatcher = dispatcher;
    }

    dispatch(request: PackageMcpMutationDispatchInput): Promise<unknown> {
        if (this.dispatcher === null) {
            throw new PackageMcpMutationDispatchError(
                'Package mutation dispatch is unavailable before workflow runtime initialization.',
            );
        }
        return this.dispatcher.dispatch(request);
    }
}

@Injectable()
export class PackageMcpMutationDispatcherService {
    public constructor(
        private readonly actionSets: WorkflowActionSetService,
        @Optional()
        @Inject(WORKFLOW_ENGINE_STANDALONE_ACTION_LAUNCH)
        private readonly launches?: WorkflowEngineLaunchService,
        @Optional()
        @Inject(WORKFLOW_ENGINE_STANDALONE_ACTION_EXECUTOR)
        private readonly executor?: WorkflowEngineExecutorService,
        @Optional() private readonly dataSource?: DataSource,
    ) {}

    async dispatch(request: PackageMcpMutationDispatchInput): Promise<unknown> {
        const mutation = requireExactMutationRuntime(request.runtime);
        const bindings = resolveExactBindings(
            mutation,
            request.boundIntegrationCredentials,
        );
        const durable = tryRequireDurableContext(request.context);
        if (durable === null) {
            return this.dispatchStandalone({
                request,
                mutation,
                bindings,
            });
        }
        return this.dispatchOnWorkflowLease({
            request,
            mutation,
            bindings,
            durable,
        });
    }

    private async dispatchOnWorkflowLease(input: {
        request: PackageMcpMutationDispatchInput;
        mutation: PackageMcpToolMutationRuntime;
        bindings: readonly WorkflowEngineIntegrationCredentialBinding[];
        durable: DurablePackageMcpContext;
    }): Promise<unknown> {
        const {request, mutation, bindings, durable} = input;
        const requestBytes = Uint8Array.from(Buffer.from(stableJson(request.input), 'utf8'));
        const identityDigest = stableSha256({
            kind: 'package_mcp_mutation',
            workflowRunId: durable.workflowRunId,
            workflowName: durable.workflowName,
            nodeId: durable.nodeId,
            actionInstanceId: durable.actionInstanceId,
            idempotencyKey: durable.idempotencyKey,
            toolBinding: mutation.toolBinding,
        });
        const journalActionId = `M${identityDigest.slice('sha256:'.length, 64)}`;
        const stepId = `M${stableSha256({
            kind: 'package_mcp_mutation_step',
            nodeId: durable.nodeId,
            actionInstanceId: durable.actionInstanceId,
        }).slice('sha256:'.length, 64)}`;
        const prepared = await this.actionSets.prepareOrAdoptExact({
            workflowRunId: durable.workflowRunId,
            executionEpoch: durable.executionEpoch,
            leaseToken: durable.leaseToken,
            stepId,
            stepAttemptId: durable.stepAttemptId,
            ownerKey: `package-mcp-mutation:${identityDigest}`,
            approvalLevel: maxApproval(mutation.requiredApproval, request.requiredApproval),
            workflowDigest: durable.workflowDigest,
            capabilityDigest: durable.capabilityDigest,
            policyDigest: durable.policyDigest,
            maxApprovalSetStages: 1,
            maxKnownContinuationAttemptsPerStage: 1,
            mutationRetries: 0,
            actions: [{
                id: journalActionId,
                operation: mutation.toolId,
                capabilityDigest: mutation.capabilityDigest,
                bindingRefs: bindings.map(({bindingRef}) => bindingRef),
                selectedBindingRef: bindings.length === 1
                    ? bindings[0]?.bindingRef ?? null
                    : null,
                packageRuntimeBinding: mutation.toolBinding,
                requestBytes,
                guards: [],
            }],
        }, {
            signal: request.signal ?? new AbortController().signal,
            timeoutMs: PACKAGE_MUTATION_TIMEOUT_MS,
            bindings,
            packageInvocationConfigs: request.context.workflowRun?.packageInvocationConfigs ?? [],
        });

        if (prepared.status === 'ambiguous') {
            throw recoveryRequired(mutation.toolId, null);
        }
        if (prepared.status === 'cancelled') {
            throw new PackageMcpMutationDispatchError(
                `Package mutation tool "${mutation.toolId}" was cancelled before dispatch.`,
            );
        }
        if (
            prepared.status === 'prepared'
            || prepared.status === 'waiting'
            || prepared.status === 'approved'
        ) {
            const authorization = await this.actionSets.requestApproval({
                workflowRunId: durable.workflowRunId,
                executionEpoch: durable.executionEpoch,
                leaseToken: durable.leaseToken,
                actionSetId: prepared.id,
                policy: intersectApprovalPolicies(
                    durable.approvalAdmission.policy,
                    request.policy,
                ),
                requester: durable.approvalAdmission.requester,
                approverConstraints:
                    durable.approvalAdmission.approverConstraints,
                ...(durable.approvalAdmission.deliveryReference === null
                    ? {}
                    : {
                        deliveryReference:
                            durable.approvalAdmission.deliveryReference,
                    }),
            });
            if (!authorization.authorized) {
                if (authorization.terminal === true) {
                    throw new PackageMcpMutationDispatchError(
                        `Package mutation tool "${mutation.toolId}" approval was denied.`,
                    );
                }
                throw new WorkflowDurableActionOutcomeError({
                    status: 'waiting_approval',
                    actionSetId: prepared.id,
                    waitRequestId: authorization.waitRequestId,
                }, `Package mutation tool "${mutation.toolId}" is waiting for `
                    + 'durable approval.');
            }
            await this.actionSets.consumeApproval({
                workflowRunId: durable.workflowRunId,
                executionEpoch: durable.executionEpoch,
                leaseToken: durable.leaseToken,
                actionSetId: prepared.id,
                approvalId: authorization.grantId,
            });
        }

        const result = await this.actionSets.execute({
            workflowRunId: durable.workflowRunId,
            executionEpoch: durable.executionEpoch,
            leaseToken: durable.leaseToken,
            actionSetId: prepared.id,
        }, {
            signal: request.signal ?? new AbortController().signal,
            timeoutMs: PACKAGE_MUTATION_TIMEOUT_MS,
            bindings,
            packageInvocationConfigs: request.context.workflowRun?.packageInvocationConfigs ?? [],
        });
        if (result.status === 'recovery_required') {
            const ambiguous = result.actions.find((candidate) =>
                candidate.outcome === 'ambiguous'
            );
            throw recoveryRequired(
                ambiguous?.actionId ?? mutation.toolId,
                ambiguous?.authoritativeLookup ?? null,
            );
        }
        if (result.status === 'waiting') {
            if (result.pollAfterMs === null) {
                throw new WorkflowActionProtocolError(
                    `Package mutation action set "${result.actionSetId}" is waiting `
                    + 'without a poll interval.',
                );
            }
            throw new WorkflowDurableActionOutcomeError({
                status: 'waiting_execution',
                actionSetId: result.actionSetId,
                pollAfterMs: result.pollAfterMs,
            }, `Package mutation tool "${mutation.toolId}" is waiting for `
                + 'an authoritative outcome.');
        }
        return request.runtime.parseOutput(packageMutationResult(result));
    }

    private async dispatchStandalone(input: {
        request: PackageMcpMutationDispatchInput;
        mutation: PackageMcpToolMutationRuntime;
        bindings: readonly WorkflowEngineIntegrationCredentialBinding[];
    }): Promise<unknown> {
        if (
            this.launches === undefined
            || this.executor === undefined
            || this.dataSource === undefined
        ) {
            throw new PackageMcpMutationDispatchError(
                'Standalone package mutation dispatch requires workflow launch/runtime services.',
            );
        }
        const {request, mutation, bindings} = input;
        const userId = request.context.userId?.trim();
        if (!userId) {
            throw new PackageMcpMutationDispatchError(
                `Package mutation tool "${mutation.toolId}" requires a `
                + 'user-scoped standalone caller.',
            );
        }
        const standaloneOccurrenceId = request.context.idempotencyKey?.trim()
            || request.context.actionInstanceId?.trim()
            || null;
        if (standaloneOccurrenceId === null) {
            throw new PackageMcpMutationDispatchError(
                `Package mutation tool "${mutation.toolId}" requires actionInstanceId `
                + 'or idempotencyKey for standalone durability.',
            );
        }
        const identityDigest = stableSha256({
            kind: 'package_mcp_mutation_standalone',
            userId,
            teamId: request.context.teamId ?? null,
            occurrenceId: standaloneOccurrenceId,
            toolBinding: mutation.toolBinding,
            input: request.input,
        });
        const launch = await this.launches.launchStandalonePackageMutation({
            userId,
            teamId: request.context.teamId ?? null,
            input: request.input,
            context: {
                agentName: request.context.agentName,
                ...(request.context.workflowName === undefined
                    ? {}
                    : {workflowName: request.context.workflowName}),
            },
            toolBinding: mutation.toolBinding,
            toolCapabilityDigest: mutation.capabilityDigest,
            requiredApproval: maxApproval(mutation.requiredApproval, request.requiredApproval),
            integrationBindings: [...bindings],
            connectionBindings: request.context.credentials ?? {},
            approvalAdmission: buildStandaloneApprovalAdmission(
                request.context,
                request.policy,
            ),
            idempotencyScope: 'package_mcp_mutation',
            idempotencyKey: identityDigest,
        });
        if (isTerminalOrWaitingEnvelope(launch.envelope)) {
            return this.resolveStandaloneRunOutcome(
                launch.envelope.runId,
                launch.envelope,
                request.runtime,
                mutation.toolId,
            );
        }
        const acquired = await this.executor.acquireById(
            launch.envelope.runId,
            standaloneWorkerId(identityDigest),
        );
        if (acquired === null) {
            return this.resolveStandaloneRunOutcome(
                launch.envelope.runId,
                await this.awaitStandaloneRunOutcome(
                    launch.envelope.runId,
                    userId,
                    request.signal,
                ),
                request.runtime,
                mutation.toolId,
            );
        }
        const envelope = await this.executor.execute(acquired);
        return this.resolveStandaloneRunOutcome(
            launch.envelope.runId,
            envelope,
            request.runtime,
            mutation.toolId,
        );
    }

    private async resolveStandaloneRunOutcome(
        runId: string,
        envelope: WorkflowResultEnvelope<unknown>,
        runtime: PackageMcpToolRuntime,
        toolId: string,
    ): Promise<unknown> {
        if (envelope.status === 'completed') {
            return runtime.parseOutput(packageMutationResult(
                WorkflowActionSetExecutionResultSchema.parse(envelope.output),
            ));
        }
        if (envelope.status === 'recovery_required') {
            throw recoveryRequired(
                envelope.recovery.actionId ?? toolId,
                envelope.recovery.authoritativeLookup,
            );
        }
        if (envelope.status === 'failed' || envelope.status === 'cancelled') {
            throw new PackageMcpMutationDispatchError(
                envelope.error.message,
            );
        }
        if (envelope.status === 'queued' || envelope.status === 'running' || envelope.status === 'cancelling') {
            throw new PackageMcpMutationDispatchError(
                `Package mutation tool "${toolId}" is already executing under an `
                + 'active durable lease.',
            );
        }
        const run = await this.dataSource?.getRepository(WorkflowRunEntity).findOneBy({id: runId});
        const pendingPrompt = run?.pendingPromptJson === null || run?.pendingPromptJson === undefined
            ? null
            : JSON.parse(run.pendingPromptJson) as unknown;
        if (
            isRecord(pendingPrompt)
            && pendingPrompt.kind === 'action_set_approval'
            && typeof pendingPrompt.actionSetId === 'string'
            && typeof pendingPrompt.waitRequestId === 'string'
        ) {
            throw new WorkflowDurableActionOutcomeError({
                status: 'waiting_approval',
                actionSetId: pendingPrompt.actionSetId,
                waitRequestId: pendingPrompt.waitRequestId,
            }, `Package mutation tool "${toolId}" is waiting for durable approval.`);
        }
        if (
            isRecord(pendingPrompt)
            && pendingPrompt.kind === 'action_set_pending'
            && typeof pendingPrompt.actionSetId === 'string'
            && typeof pendingPrompt.pollAfterMs === 'number'
        ) {
            throw new WorkflowDurableActionOutcomeError({
                status: 'waiting_execution',
                actionSetId: pendingPrompt.actionSetId,
                pollAfterMs: pendingPrompt.pollAfterMs,
            }, `Package mutation tool "${toolId}" is waiting for an `
                + 'authoritative outcome.');
        }
        throw new PackageMcpMutationDispatchError(
            `Package mutation tool "${toolId}" is waiting without a recognized `
            + 'durable package prompt.',
        );
    }

    private async awaitStandaloneRunOutcome(
        runId: string,
        userId: string,
        signal: AbortSignal | undefined,
    ): Promise<WorkflowResultEnvelope<unknown>> {
        const deadline = Date.now() + PACKAGE_MUTATION_TIMEOUT_MS;
        let pollAfterMs = PACKAGE_MUTATION_POLL_INITIAL_MS;
        for (;;) {
            signal?.throwIfAborted();
            const envelope = await this.launches?.getResultEnvelope(runId, userId) ?? null;
            if (envelope === null) {
                throw new PackageMcpMutationDispatchError(
                    `Standalone package mutation run "${runId}" is missing.`,
                );
            }
            const parsed = WorkflowResultEnvelopeSchema.parse(envelope) as WorkflowResultEnvelope<unknown>;
            if (!isExecutionInFlightEnvelope(parsed)) {
                return parsed;
            }
            if (Date.now() >= deadline) {
                throw new PackageMcpMutationDispatchError(
                    `Standalone package mutation run "${runId}" did not settle within `
                    + `${PACKAGE_MUTATION_TIMEOUT_MS}ms.`,
                );
            }
            await delay(pollAfterMs, undefined, {signal});
            pollAfterMs = Math.min(PACKAGE_MUTATION_POLL_MAX_MS, pollAfterMs * 2);
        }
    }
}

type DurablePackageMcpContext = Readonly<{
    workflowRunId: string;
    workflowName: string;
    nodeId: string;
    executionEpoch: number;
    leaseToken: string;
    stepAttemptId: number;
    workflowDigest: string;
    capabilityDigest: string;
    policyDigest: string;
    approvalAdmission: WorkflowEngineApprovalAdmission;
    actionInstanceId: string;
    idempotencyKey: string;
}>;

function tryRequireDurableContext(
    context: McpToolContext,
): DurablePackageMcpContext | null {
    if (context.workflowRun === undefined) return null;
    const workflow = context.workflowRun as
        NonNullable<McpToolContext['workflowRun']> & {
        stepAttemptId?: unknown;
        workflowDigest?: unknown;
        capabilityDigest?: unknown;
        policyDigest?: unknown;
        approvalAdmission?: unknown;
        };
    const approvalAdmission = WorkflowEngineApprovalAdmissionSchema.safeParse(
        workflow.approvalAdmission,
    );
    if (
        workflow.rootWorkflowSource !== 'catalog-v1'
        && workflow.rootWorkflowSource !== 'dynamic-v1'
    ) {
        return null;
    }
    if (
        typeof workflow.nodeId !== 'string'
        || !Number.isInteger(workflow.executionEpoch)
        || typeof workflow.leaseToken !== 'string'
        || !Number.isInteger(workflow.stepAttemptId)
        || !isSha256(workflow.workflowDigest)
        || !isSha256(workflow.capabilityDigest)
        || !isSha256(workflow.policyDigest)
        || !approvalAdmission.success
        || approvalAdmission.data.policyDigest !== workflow.policyDigest
        || stableSha256(approvalAdmission.data.policy)
            !== approvalAdmission.data.policyDigest
        || stableSha256({
            requester: approvalAdmission.data.requester,
            approverConstraints: approvalAdmission.data.approverConstraints,
            deliveryReference: approvalAdmission.data.deliveryReference,
        }) !== approvalAdmission.data.contextDigest
        || typeof context.actionInstanceId !== 'string'
    ) {
        throw new PackageMcpMutationDispatchError(
            'Mutating package tools require an exact durable workflow lease, '
            + 'step attempt, capability envelope, and mutation occurrence.',
        );
    }
    return {
        workflowRunId: workflow.id,
        workflowName: workflow.workflowName,
        nodeId: workflow.nodeId,
        executionEpoch: workflow.executionEpoch as number,
        leaseToken: workflow.leaseToken,
        stepAttemptId: workflow.stepAttemptId as number,
        workflowDigest: workflow.workflowDigest,
        capabilityDigest: workflow.capabilityDigest,
        policyDigest: workflow.policyDigest,
        approvalAdmission: approvalAdmission.data,
        actionInstanceId: context.actionInstanceId,
        idempotencyKey: context.idempotencyKey ?? context.actionInstanceId,
    };
}

function requireExactMutationRuntime(
    runtime: PackageMcpToolRuntime,
): PackageMcpToolMutationRuntime {
    const mutation = runtime.mutation;
    if (
        runtime.toolBinding.kind !== 'tool'
        || mutation === undefined
        || mutation.toolId !== mutation.toolBinding.id
        || mutation.capabilityDigest !== mutation.toolBinding.descriptorDigest
        || stableJson(runtime.toolBinding) !== stableJson(mutation.toolBinding)
    ) {
        throw new PackageMcpMutationDispatchError(
            'Mutating package tool has no exact same-artifact mutation tool binding.',
        );
    }
    return mutation;
}

function resolveExactBindings(
    mutation: PackageMcpToolMutationRuntime,
    credentials: BoundIntegrationCredentials | undefined,
): WorkflowEngineIntegrationCredentialBinding[] {
    return mutation.requiredIntegrations.map((provider) => {
        const credential = credentials?.get(provider);
        if (credential === undefined) {
            throw new PackageMcpMutationDispatchError(
                `Package mutation tool "${mutation.toolId}" is missing an admitted `
                + 'integration binding.',
            );
        }
        const identity = {
            ...(credential.admittedWorkflowAlias === undefined
                ? {}
                : {workflowAlias: credential.admittedWorkflowAlias}),
            provider: credential.provider,
            connectionId: credential.connectionId,
            connectionReference: credential.connectionReference,
            packageBinding: credential.packageBinding,
            credentialRevision: credential.credentialRevision,
            credentialDigest: credential.credentialDigest,
            credentialOwnerUserId: credential.credentialOwnerUserId,
            audit: credential.audit,
            authType: credential.authType,
            accountId: credential.accountId,
            scopes: credential.scopes,
        };
        return WorkflowEngineIntegrationCredentialBindingSchema.parse({
            ...identity,
            bindingRef: credential.admittedBindingRef
                ?? workflowIntegrationBindingRef(identity),
        });
    });
}

function packageMutationResult(result: WorkflowActionSetExecutionResult): unknown {
    const action = result.actions[0];
    const evidence = action.evidence;
    if (
        typeof evidence !== 'object'
        || evidence === null
        || Array.isArray(evidence)
    ) {
        throw new WorkflowActionProtocolError(
            'Package mutation action set returned no validated tool result.',
        );
    }
    const record = evidence as Readonly<Record<string, unknown>>;
    if (Object.prototype.hasOwnProperty.call(record, 'packageToolResult')) {
        return record.packageToolResult;
    }
    if (Object.prototype.hasOwnProperty.call(record, 'packageFunctionResult')) {
        return record.packageFunctionResult;
    }
    throw new WorkflowActionProtocolError(
        'Package mutation action set returned no validated tool result.',
    );
}

function maxApproval(
    intrinsic: 'none' | 'normal' | 'critical',
    requested: 'none' | 'normal' | 'critical',
): 'none' | 'normal' | 'critical' {
    const rank = {none: 0, normal: 1, critical: 2} as const;
    return rank[intrinsic] >= rank[requested] ? intrinsic : requested;
}

function recoveryRequired(
    toolId: string | null,
    authoritativeLookup: string | null,
): WorkflowDurableActionOutcomeError {
    return new WorkflowDurableActionOutcomeError({
        status: 'recovery_required',
        actionId: toolId,
        authoritativeLookup,
    }, `Package mutation tool "${toolId ?? 'unknown'}" has an uncertain `
        + 'durable outcome.');
}

function isSha256(value: unknown): value is string {
    return typeof value === 'string' && /^sha256:[a-f0-9]{64}$/u.test(value);
}

function buildStandaloneApprovalAdmission(
    context: McpToolContext,
    policy: ApprovalPolicyConfig,
): WorkflowEngineApprovalAdmission {
    const requester = {
        userId: context.userId ?? '',
        ...(context.chat?.externalUserId === undefined
            ? {}
            : {externalUserId: context.chat.externalUserId}),
        ...(context.chat === undefined
            ? {}
            : {channel: context.chat.channel}),
        ...(context.teamId === undefined
            ? {}
            : {teamId: context.teamId}),
        roles: [],
    };
    const deliveryReference = context.chat === undefined
        ? null
        : {
            channel: context.chat.channel,
            context: {
                channel: context.chat.channel,
                channelId: context.chat.channelId,
                threadId: context.chat.threadId ?? null,
                externalUserId: context.chat.externalUserId ?? context.userId ?? '',
                userId: context.userId ?? context.chat.externalUserId ?? '',
                tenantId: context.chat.tenantId ?? null,
                isDirectMessage: context.chat.isDirectMessage ?? false,
            },
        };
    const approverConstraints = context.chat === undefined
        ? {
            userIds: [],
            externalUserIds: [],
            channels: [],
            teamIds: [],
            roles: [],
            requireRequesterMatch: false,
        }
        : {
            userIds: [],
            externalUserIds: [context.chat.externalUserId ?? context.userId ?? ''],
            channels: [context.chat.channel],
            teamIds: [],
            roles: [],
            requireRequesterMatch: true,
        };
    const approvalContext = {
        requester,
        approverConstraints,
        deliveryReference,
    };
    return WorkflowEngineApprovalAdmissionSchema.parse({
        policy,
        policyDigest: stableSha256(policy),
        ...approvalContext,
        contextDigest: stableSha256(approvalContext),
    });
}

function standaloneWorkerId(identityDigest: string): string {
    return `package-mcp-mutation:${identityDigest.slice('sha256:'.length, 32)}`;
}

function isTerminalOrWaitingEnvelope(
    envelope: WorkflowResultEnvelope<unknown>,
): boolean {
    return ['waiting', 'completed', 'failed', 'cancelled', 'recovery_required']
        .includes(envelope.status);
}

function isExecutionInFlightEnvelope(
    envelope: WorkflowResultEnvelope<unknown>,
): boolean {
    return envelope.status === 'queued'
        || envelope.status === 'running'
        || envelope.status === 'cancelling';
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
