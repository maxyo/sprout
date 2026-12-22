import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Logger} from '@nestjs/common';
import type {DataSource} from 'typeorm';
import {z} from 'zod';
import {
    DEFAULT_APPROVAL_POLICY_CONFIG,
} from '../../../src/features/approvals/approval-policy';
import type {McpToolContext, McpToolDefinition} from '../../../src/features/mcp/contracts/mcp-tool.types';
import {
    dispatchTool,
    type ToolDispatchDeps,
} from '../../../src/features/mcp/server/mcp-tool-dispatch';
import {
    PackageMcpMutationDispatchError,
    PackageMcpMutationDispatcherService,
} from '../../../src/features/mcp/server/package-mcp-mutation-dispatcher.service';
import type {WorkflowActionSetService} from '../../../src/features/workflows/engine/actions/workflow-action-set.service';
import {
    stableSha256,
} from '../../../src/features/workflows/engine/common';
import type {
    WorkflowEngineLaunchRecord,
    WorkflowEngineLaunchService,
} from '../../../src/features/workflows/engine/workflow-engine-launch.service';
import type {WorkflowEngineExecutorService} from '../../../src/features/workflows/engine/runtime/workflow-engine-executor.service';
import {TeamModulePolicyService} from '../../../src/features/modules';
import {
    WorkflowDurableActionOutcomeError,
} from '../../../src/features/workflows/runtime/workflow-recovery-required.error';

const DIGEST_A = `sha256:${'a'.repeat(64)}`;
const DIGEST_B = `sha256:${'b'.repeat(64)}`;
const DIGEST_C = `sha256:${'c'.repeat(64)}`;
const ACTION_SET_ID = '10000000-0000-4000-8000-000000000001';
const APPROVAL_CONTEXT = {
    requester: {userId: 'user-1', teamId: 'team-1', roles: []},
    approverConstraints: {
        userIds: [],
        externalUserIds: [],
        channels: [],
        teamIds: [],
        roles: [],
        requireRequesterMatch: false,
    },
    deliveryReference: null,
};
const APPROVAL_ADMISSION = {
    policy: DEFAULT_APPROVAL_POLICY_CONFIG,
    policyDigest: stableSha256(DEFAULT_APPROVAL_POLICY_CONFIG),
    ...APPROVAL_CONTEXT,
    contextDigest: stableSha256(APPROVAL_CONTEXT),
};

const TOOL_BINDING = {
    packageName: '@sprout/test',
    packageVersion: '1.0.0',
    artifactDigest: DIGEST_A,
    kind: 'tool' as const,
    id: 'test_mutation',
    descriptorDigest: DIGEST_B,
    handlerDigest: DIGEST_C,
};

const DURABLE_CONTEXT: McpToolContext = {
    agentName: 'package-agent',
    userId: 'user-1',
    teamId: 'team-1',
    actionInstanceId: 'action-occurrence-1',
    idempotencyKey: 'idempotency-1',
    workflowRun: {
        id: 'workflow-run-1',
        workflowName: 'package-workflow',
        nodeId: 'agent_step',
        executionEpoch: 3,
        leaseToken: 'lease-3',
        catalogSnapshotId: 'catalog-snapshot-1',
        stepAttemptId: 2,
        workflowDigest: DIGEST_A,
        capabilityDigest: DIGEST_B,
        policyDigest: APPROVAL_ADMISSION.policyDigest,
        approvalAdmission: APPROVAL_ADMISSION,
        rootWorkflowSource: 'catalog-v1',
    },
};

void test('read-only exact package tool executes its handler directly', async () => {
    let calls = 0;
    const tool: McpToolDefinition = {
        name: 'test_read',
        description: 'read',
        parameters: z.object({value: z.string()}).strict(),
        annotations: {readOnlyHint: true},
        packageRuntime: {
            toolBinding: {...TOOL_BINDING, id: 'test_read'},
            surfaces: ['agent'],
            parseInput: (input) => input,
            parseOutput: (output) => output,
        },
        handler: async (input) => {
            calls += 1;
            return {input};
        },
    };
    const result = await dispatchTool({
        agentName: 'package-agent',
        config: {tools: [tool], mode: 'direct'},
        toolName: tool.name,
        args: {value: 'ok'},
        context: {agentName: 'package-agent'},
        deps: dispatchDeps(),
    });

    assert.equal(result.status, 'success');
    assert.equal(calls, 1);
    assert.deepEqual(JSON.parse(result.content), {input: {value: 'ok'}});
});

for (const rootWorkflowSource of ['catalog-v1', 'dynamic-v1'] as const) void test(
    `mutating package tool dispatches once through the ${rootWorkflowSource} durable mutation service`,
    async () => {
    let durableDispatches = 0;
    let directHandlerCalls = 0;
    let genericApprovalRequests = 0;
    const tool = {
        ...mutatingTool(async () => {
            directHandlerCalls += 1;
            throw new Error('must not execute');
        }),
        approvalFloor: 'critical' as const,
    };
    const deps = dispatchDeps();
    deps.approvalService = {
        requestApproval: async () => {
            genericApprovalRequests += 1;
            throw new Error('package mutation approval must be durable');
        },
    } as unknown as ToolDispatchDeps['approvalService'];
    deps.runtimeToolBudget = {
        reserve: async () => ({reservationId: 'reservation-1'}),
        settle: async () => {},
        chargeUnknown: async () => {},
    };
    deps.packageMutationDispatcher = {
        dispatch: async ({runtime, input}) => {
            durableDispatches += 1;
            assert.deepEqual(runtime.toolBinding, TOOL_BINDING);
            assert.deepEqual(runtime.mutation?.toolBinding, TOOL_BINDING);
            assert.deepEqual(input, {value: 'change'});
            return {status: 'applied'};
        },
    } as PackageMcpMutationDispatcherService;

    const result = await dispatchTool({
        agentName: 'package-agent',
        config: {
            tools: [tool],
            mode: 'direct',
        },
        toolName: tool.name,
        args: {value: 'change'},
        context: {
            ...DURABLE_CONTEXT,
            workflowRun: {
                ...DURABLE_CONTEXT.workflowRun!,
                rootWorkflowSource,
            },
        },
        deps,
    });

    assert.equal(result.status, 'success');
    assert.equal(durableDispatches, 1);
    assert.equal(directHandlerCalls, 0);
    assert.equal(genericApprovalRequests, 0);
    assert.deepEqual(JSON.parse(result.content), {status: 'applied'});
    },
);

void test('durable package mutation preserves critical approval and exact tool binding', async () => {
    const calls: Array<{name: string; input: unknown}> = [];
    const service = dispatcherWith({
        prepare: async (input) => {
            calls.push({name: 'prepare', input});
            return prepared('prepared');
        },
        requestApproval: async (input) => {
            calls.push({name: 'requestApproval', input});
            return {authorized: true, grantId: 'approval-1', persistedPolicyGrant: false};
        },
        consumeApproval: async (input) => {
            calls.push({name: 'consumeApproval', input});
            return {actionSetId: ACTION_SET_ID, approvalId: 'approval-1', useToken: 'use-1'};
        },
        execute: async (input) => {
            calls.push({name: 'execute', input});
            return completedResult();
        },
    });

    const output = await service.dispatch({
        runtime: mutationRuntime('critical'),
        input: {value: 'change'},
        context: DURABLE_CONTEXT,
        policy: DEFAULT_APPROVAL_POLICY_CONFIG,
        requiredApproval: 'none',
    });

    assert.deepEqual(output, {status: 'applied', value: 'done'});
    assert.deepEqual(calls.map(({name}) => name), [
        'prepare',
        'requestApproval',
        'consumeApproval',
        'execute',
    ]);
    const prepare = calls[0]?.input as {
        approvalLevel: string;
        actions: Array<{packageRuntimeBinding?: unknown; operation: string}>;
    };
    assert.equal(prepare.approvalLevel, 'critical');
    assert.equal(prepare.actions[0]?.operation, TOOL_BINDING.id);
    assert.deepEqual(prepare.actions[0]?.packageRuntimeBinding, TOOL_BINDING);
});

void test('durable package mutation preserves the admitted integration alias binding', async () => {
    const workflowAlias = 'delivery-tracker';
    const credential = {
        provider: 'jira' as const,
        authType: 'pat_bearer' as const,
        accessToken: 'secret-token',
        scopes: null,
        isUserOwned: true,
        accountId: 'account-1',
        integrationConfig: {},
        audit: {source: 'user' as const, provider: 'jira' as const, fallback: 'none' as const},
        connectionId: 'connection-jira',
        connectionReference: {
            provider: 'jira' as const,
            scope: {kind: 'user' as const, id: 'user-1'},
            connectionRef: 'jira-ref-1',
        },
        packageBinding: {
            packageName: '@sprout/jira',
            packageVersion: '1.0.0',
            credentialSchemaVersion: 1,
            configRevision: 'v1',
        },
        credentialOwnerUserId: 'user-1',
        credentialRevision: '2026-08-27T00:00:00.000Z',
        credentialDigest: DIGEST_A,
    };
    const admittedBindingRef = stableSha256({
        kind: 'workflow_integration_binding',
        workflowAlias,
        provider: credential.provider,
        connectionId: credential.connectionId,
        connectionReference: credential.connectionReference,
        packageBinding: credential.packageBinding,
        credentialOwnerUserId: credential.credentialOwnerUserId,
        credentialRevision: credential.credentialRevision,
        credentialDigest: credential.credentialDigest,
    });
    let preparedBindingRefs: readonly string[] = [];
    const service = dispatcherWith({
        prepare: async (input) => {
            preparedBindingRefs = input.actions[0]?.bindingRefs ?? [];
            return prepared('consumed');
        },
        execute: async () => completedResult(),
    });

    await service.dispatch({
        runtime: mutationRuntime('normal', ['jira']),
        input: {value: 'change'},
        context: DURABLE_CONTEXT,
        policy: DEFAULT_APPROVAL_POLICY_CONFIG,
        requiredApproval: 'none',
        boundIntegrationCredentials: new Map([[
            'jira',
            {
                ...credential,
                admittedBindingRef,
                admittedWorkflowAlias: workflowAlias,
            },
        ]]),
    });

    assert.deepEqual(preparedBindingRefs, [admittedBindingRef]);
});

void test('durable package mutation uses an agent approval raise without lowering its Tool floor', async () => {
    const approvalLevels: string[] = [];
    const service = dispatcherWith({
        prepare: async (input) => {
            approvalLevels.push(input.approvalLevel);
            return prepared('consumed');
        },
        execute: async () => completedResult(),
    });

    await service.dispatch({
        runtime: mutationRuntime('none'),
        input: {value: 'change'},
        context: DURABLE_CONTEXT,
        policy: DEFAULT_APPROVAL_POLICY_CONFIG,
        requiredApproval: 'normal',
    });
    await service.dispatch({
        runtime: mutationRuntime('critical'),
        input: {value: 'change'},
        context: DURABLE_CONTEXT,
        policy: DEFAULT_APPROVAL_POLICY_CONFIG,
        requiredApproval: 'normal',
    });

    assert.deepEqual(approvalLevels, ['normal', 'critical']);
});

void test('durable package mutation reads legacy persisted function result evidence', async () => {
    const service = dispatcherWith({
        prepare: async () => prepared('consumed'),
        execute: async () => ({
            ...completedResult(),
            actions: [{
                ...completedResult().actions[0],
                evidence: {
                    packageFunctionRequest: {value: 'change'},
                    packageFunctionResult: {status: 'applied', value: 'legacy'},
                },
            }],
        }),
    });

    const output = await service.dispatch({
        runtime: mutationRuntime('normal'),
        input: {value: 'change'},
        context: DURABLE_CONTEXT,
        policy: DEFAULT_APPROVAL_POLICY_CONFIG,
        requiredApproval: 'none',
    });

    assert.deepEqual(output, {status: 'applied', value: 'legacy'});
});

void test('uncertain package mutation becomes recovery_required', async () => {
    const service = dispatcherWith({
        prepare: async () => prepared('consumed'),
        execute: async () => ({
            actionSetId: ACTION_SET_ID,
            status: 'recovery_required',
            outcome: 'ambiguous',
            pollAfterMs: null,
            actions: [{
                actionId: 'Maction',
                operation: TOOL_BINDING.id,
                requestDigest: DIGEST_A,
                outcome: 'ambiguous',
                evidence: {
                    packageToolRequest: {value: 'change'},
                    packageToolResult: {status: 'recovery_required'},
                },
                authoritativeLookup: null,
                pollAfterMs: null,
            }],
        }),
    });

    await assert.rejects(
        () => service.dispatch({
            runtime: mutationRuntime('normal'),
            input: {value: 'change'},
            context: DURABLE_CONTEXT,
            policy: DEFAULT_APPROVAL_POLICY_CONFIG,
            requiredApproval: 'none',
        }),
        (error: unknown) =>
            error instanceof WorkflowDurableActionOutcomeError
            && error.outcome.status === 'recovery_required'
            && error.outcome.actionId === 'Maction',
    );
});

void test('approval and pending package mutation outcomes remain durable workflow waits', async () => {
    const approval = dispatcherWith({
        prepare: async () => prepared('prepared'),
        requestApproval: async () => ({
            authorized: false,
            terminal: false,
            reason: 'approval_required',
            waitRequestId: 'wait-1',
        }),
    });
    await assert.rejects(
        () => approval.dispatch({
            runtime: mutationRuntime('critical'),
            input: {value: 'change'},
            context: DURABLE_CONTEXT,
            policy: DEFAULT_APPROVAL_POLICY_CONFIG,
            requiredApproval: 'none',
        }),
        (error: unknown) =>
            error instanceof WorkflowDurableActionOutcomeError
            && error.outcome.status === 'waiting_approval'
            && error.outcome.actionSetId === ACTION_SET_ID
            && error.outcome.waitRequestId === 'wait-1',
    );

    const pending = dispatcherWith({
        prepare: async () => prepared('consumed'),
        execute: async () => ({
            actionSetId: ACTION_SET_ID,
            status: 'waiting',
            outcome: 'pending',
            pollAfterMs: 250,
            actions: [{
                actionId: 'Maction',
                operation: TOOL_BINDING.id,
                requestDigest: DIGEST_A,
                outcome: 'pending',
                evidence: {packageToolRequest: {value: 'change'}},
                authoritativeLookup: 'test.lookupMutation',
                pollAfterMs: 250,
            }],
        }),
    });
    await assert.rejects(
        () => pending.dispatch({
            runtime: mutationRuntime('normal'),
            input: {value: 'change'},
            context: DURABLE_CONTEXT,
            policy: DEFAULT_APPROVAL_POLICY_CONFIG,
            requiredApproval: 'none',
        }),
        (error: unknown) =>
            error instanceof WorkflowDurableActionOutcomeError
            && error.outcome.status === 'waiting_execution'
            && error.outcome.actionSetId === ACTION_SET_ID
            && error.outcome.pollAfterMs === 250,
    );
});

void test('standalone package mutation launches an exact durable run and returns its output', async () => {
    const launches: Array<unknown> = [];
    const service = dispatcherWith(
        {},
        {
            launches: {
                launchStandalonePackageMutation: async (input) => {
                    launches.push(input);
                    return {
                        workflowName: 'package-mutation-dispatch',
                        workflowConfigId: 'config-1',
                        catalogSnapshotId: 'catalog-1',
                        acceptedInputs: {value: 'change'},
                        runtimePolicy: {} as WorkflowEngineLaunchRecord['runtimePolicy'],
                        modelDecisions: [],
                        envelope: queuedEnvelope('run-standalone-1'),
                    };
                },
            },
            executor: {
                acquireById: async () => ({
                    run: {id: 'run-standalone-1'} as never,
                    lease: {
                        runId: 'run-standalone-1',
                        workerId: 'package-mcp-mutation-dispatcher',
                        executionEpoch: 1,
                        leaseToken: 'lease-token-1',
                        leaseExpiresAt: new Date('2026-07-31T00:00:00.000Z'),
                    },
                }),
                execute: async () => completedEnvelope('run-standalone-1'),
            },
            dataSource: waitingPromptDataSource({
                kind: 'action_set_pending',
                actionSetId: ACTION_SET_ID,
                pollAfterMs: 250,
            }),
        },
    );

    const output = await service.dispatch({
        runtime: mutationRuntime('normal'),
        input: {value: 'change'},
        context: {
            agentName: 'standalone',
            userId: 'user-1',
            teamId: 'team-1',
            actionInstanceId: 'action-1',
            credentials: {jira: {source: 'user'}},
        },
        policy: DEFAULT_APPROVAL_POLICY_CONFIG,
        requiredApproval: 'none',
    });

    assert.deepEqual(output, {status: 'applied', value: 'done'});
    assert.deepEqual(launches[0], {
        userId: 'user-1',
        teamId: 'team-1',
        input: {value: 'change'},
        context: {agentName: 'standalone'},
        toolBinding: TOOL_BINDING,
        toolCapabilityDigest: TOOL_BINDING.descriptorDigest,
        requiredApproval: 'normal',
        integrationBindings: [],
        connectionBindings: {jira: {source: 'user'}},
        approvalAdmission: APPROVAL_ADMISSION,
        idempotencyScope: 'package_mcp_mutation',
        idempotencyKey: stableSha256({
            kind: 'package_mcp_mutation_standalone',
            userId: 'user-1',
            teamId: 'team-1',
            occurrenceId: 'action-1',
            toolBinding: TOOL_BINDING,
            input: {value: 'change'},
        }),
    });
});

void test('standalone package mutation reuses an active durable run until it reaches waiting approval', async () => {
    let polls = 0;
    const service = dispatcherWith(
        {},
        {
            launches: {
                launchStandalonePackageMutation: async () => ({
                    workflowName: 'package-mutation-dispatch',
                    workflowConfigId: 'config-1',
                    catalogSnapshotId: 'catalog-1',
                    acceptedInputs: {value: 'change'},
                    runtimePolicy: {} as WorkflowEngineLaunchRecord['runtimePolicy'],
                    modelDecisions: [],
                    envelope: queuedEnvelope('run-standalone-2'),
                }),
                getResultEnvelope: async () => {
                    polls += 1;
                    return polls === 1
                        ? queuedEnvelope('run-standalone-2')
                        : waitingEnvelope('run-standalone-2');
                },
            },
            executor: {
                acquireById: async () => null,
            },
            dataSource: waitingPromptDataSource({
                kind: 'action_set_approval',
                actionSetId: ACTION_SET_ID,
                waitRequestId: 'wait-standalone-1',
            }),
        },
    );

    await assert.rejects(
        () => service.dispatch({
            runtime: mutationRuntime('critical'),
            input: {value: 'change'},
            context: {
                agentName: 'standalone',
                userId: 'user-1',
                actionInstanceId: 'action-2',
            },
            policy: DEFAULT_APPROVAL_POLICY_CONFIG,
            requiredApproval: 'none',
        }),
        (error: unknown) =>
            error instanceof WorkflowDurableActionOutcomeError
            && error.outcome.status === 'waiting_approval'
            && error.outcome.actionSetId === ACTION_SET_ID
            && error.outcome.waitRequestId === 'wait-standalone-1',
    );
    assert.equal(polls, 2);
});

void test('missing mutation tool binding still fails closed', async () => {
    const service = dispatcherWith({
        prepare: async () => {
            throw new Error('must not prepare');
        },
    });
    await assert.rejects(
        () => service.dispatch({
            runtime: {
                toolBinding: TOOL_BINDING,
                surfaces: ['agent'],
                parseInput: (input) => input,
                parseOutput: (output) => output,
            },
            input: {},
            context: DURABLE_CONTEXT,
            policy: DEFAULT_APPROVAL_POLICY_CONFIG,
            requiredApproval: 'none',
        }),
        PackageMcpMutationDispatchError,
    );
    await assert.rejects(
        () => service.dispatch({
            runtime: {
                ...mutationRuntime('normal'),
                toolBinding: {...TOOL_BINDING, handlerDigest: DIGEST_A},
            },
            input: {},
            context: DURABLE_CONTEXT,
            policy: DEFAULT_APPROVAL_POLICY_CONFIG,
            requiredApproval: 'none',
        }),
        PackageMcpMutationDispatchError,
    );
    await assert.rejects(
        () => service.dispatch({
            runtime: mutationRuntime('normal'),
            input: {},
            context: {agentName: 'standalone'},
            policy: DEFAULT_APPROVAL_POLICY_CONFIG,
            requiredApproval: 'none',
        }),
        PackageMcpMutationDispatchError,
    );
});

function mutatingTool(
    handler: McpToolDefinition['handler'],
): McpToolDefinition {
    return {
        name: TOOL_BINDING.id,
        description: 'mutation',
        parameters: z.object({value: z.string()}).strict(),
        effect: 'mutation',
        idempotent: true,
        approvalFloor: 'normal',
        surfaces: ['agent'],
        annotations: {readOnlyHint: false},
        packageRuntime: mutationRuntime('normal'),
        handler,
    };
}

function mutationRuntime(
    requiredApproval: 'none' | 'normal' | 'critical',
    requiredIntegrations: readonly ['jira'] | readonly [] = [],
) {
    return {
        toolBinding: TOOL_BINDING,
        surfaces: ['agent'],
        mutation: {
            toolId: TOOL_BINDING.id,
            toolBinding: TOOL_BINDING,
            capabilityDigest: TOOL_BINDING.descriptorDigest,
            requiredApproval,
            requiredIntegrations,
        },
        parseInput: (input: unknown) => input,
        parseOutput: (output: unknown) => output,
    } as const;
}

function dispatcherWith(
    methods: Partial<WorkflowActionSetService>,
    extras: {
        launches?: Partial<WorkflowEngineLaunchService>;
        executor?: Partial<WorkflowEngineExecutorService>;
        dataSource?: DataSource;
    } = {},
): PackageMcpMutationDispatcherService {
    return new PackageMcpMutationDispatcherService(
        {
            ...methods,
            prepareOrAdoptExact: methods.prepareOrAdoptExact ?? methods.prepare,
        } as WorkflowActionSetService,
        extras.launches as WorkflowEngineLaunchService | undefined,
        extras.executor as WorkflowEngineExecutorService | undefined,
        extras.dataSource,
    );
}

function prepared(status: 'prepared' | 'consumed') {
    return {
        id: ACTION_SET_ID,
        workflowRunId: 'workflow-run-1',
        stepId: 'Mstep',
        ownerKey: 'owner',
        actionDigest: DIGEST_A,
        approvalLevel: 'normal' as const,
        status,
        executionEpoch: 3,
        leaseToken: 'lease-3',
        maxApprovalSetStages: 1,
        maxKnownContinuationAttemptsPerStage: 1,
        approvalStage: 1,
        knownContinuationAttempts: 0,
    };
}

function completedResult() {
    return {
        actionSetId: ACTION_SET_ID,
        status: 'completed' as const,
        outcome: 'applied' as const,
        pollAfterMs: null,
        actions: [{
            actionId: 'Maction',
            operation: TOOL_BINDING.id,
            requestDigest: DIGEST_A,
            outcome: 'applied' as const,
            evidence: {
                packageToolRequest: {value: 'change'},
                packageToolResult: {status: 'applied', value: 'done'},
            },
            authoritativeLookup: null,
            pollAfterMs: null,
        }],
    };
}

function queuedEnvelope(runId: string) {
    return {
        runId,
        status: 'queued' as const,
        output: null,
        error: null,
        recovery: null,
        runtimeMetadata: {
            catalogSnapshotHash: DIGEST_A,
            workflowGraphHash: DIGEST_B,
            executionEpoch: 0,
            createdAt: new Date(0).toISOString(),
            startedAt: null,
            finishedAt: null,
            durationMs: null,
        },
    };
}

function waitingEnvelope(runId: string) {
    return {
        runId,
        status: 'waiting' as const,
        output: null,
        error: null,
        recovery: null,
        runtimeMetadata: {
            catalogSnapshotHash: DIGEST_A,
            workflowGraphHash: DIGEST_B,
            executionEpoch: 1,
            createdAt: new Date(0).toISOString(),
            startedAt: new Date(1).toISOString(),
            finishedAt: null,
            durationMs: null,
        },
    };
}

function completedEnvelope(runId: string) {
    return {
        runId,
        status: 'completed' as const,
        output: completedResult(),
        error: null,
        recovery: null,
        runtimeMetadata: {
            catalogSnapshotHash: DIGEST_A,
            workflowGraphHash: DIGEST_B,
            executionEpoch: 1,
            createdAt: new Date(0).toISOString(),
            startedAt: new Date(1).toISOString(),
            finishedAt: new Date(2).toISOString(),
            durationMs: 1,
        },
    };
}

function waitingPromptDataSource(prompt: Record<string, unknown>): DataSource {
    return {
        getRepository() {
            return {
                findOneBy: async () => ({
                    id: 'run-standalone-2',
                    pendingPromptJson: JSON.stringify(prompt),
                }),
            };
        },
    } as unknown as DataSource;
}

function dispatchDeps(): ToolDispatchDeps {
    return {
        logger: {
            log() {},
            warn() {},
            error() {},
            debug() {},
            verbose() {},
            fatal() {},
            setContext() {},
        } as unknown as Logger,
        approvalService: {
            requestApproval: async () => ({action: 'approved'}),
        } as unknown as ToolDispatchDeps['approvalService'],
        modules: new TeamModulePolicyService(),
        metrics: {
            recordToolCall() {},
            recordWorkflowOperational() {},
        } as unknown as ToolDispatchDeps['metrics'],
        resolveTeamId: async () => null,
        toolResultMaxBytes: 64 * 1024,
        callLog: {
            logToolCalls: false,
            maxBytes: 64 * 1024,
            service: {
                record: async () => {},
            } as unknown as ToolDispatchDeps['callLog']['service'],
        },
        rawTraceEvents: {
            append: async () => ({}),
        } as unknown as ToolDispatchDeps['rawTraceEvents'],
        approvalPolicy: DEFAULT_APPROVAL_POLICY_CONFIG,
    };
}
