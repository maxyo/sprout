import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    SproutWorkflowFailureError,
    type SproutMutationToolContext,
    type SproutTool,
    type SproutToolApprovalResolver,
} from '@sprout/sdk';
import {z} from 'zod';
import type {
    LoadedPackageDescriptor,
    LoadedPackageModule,
    PackageModuleRegistries,
} from '../../../src/features/workflows/catalog/package-module-loader';
import {
    materializePackageZodSchema,
    syntheticPackageSchemaId,
} from '../../../src/features/workflows/catalog/package-schema-materialization';
import {
    PackageRuntimeRegistryService,
} from '../../../src/features/workflows/catalog/package-runtime-registry.service';
import {
    WorkflowActionPackageRuntimeBindingSchema,
    type WorkflowActionPackageRuntimeBinding,
} from '../../../src/features/workflows/engine/action-admission';
import type {
    WorkflowActionInspection,
} from '../../../src/features/workflows/engine/actions/action-contracts';
import type {
    WorkflowActionAdapter,
    WorkflowActionAdapterContext,
} from '../../../src/features/workflows/engine/actions/workflow-action-adapter';
import {
    stableSha256,
    type WorkflowValue,
} from '../../../src/features/workflows/engine/common';
import {ZodContractRegistry} from '../../../src/features/workflows/engine/zod-contract-registry';
import {
    PackageRuntimeBridgeService,
} from '../../../src/features/workflows/runtime/package-runtime-bridge.service';

const SHA256_ZERO = `sha256:${'0'.repeat(64)}`;
const PACKAGE_NAME = '@sprout/test-mutation-tool';
const TOOL_ID = 'test.write';

type HandlerMode =
    | 'success'
    | 'invalid_output'
    | 'plain_failure'
    | 'typed_none'
    | 'typed_dispatching';

type HandlerCall = Readonly<{
    input: unknown;
    idempotencyKey: string;
    approvalLevel: 'none' | 'normal' | 'critical';
    workflowRunId: string;
}>;

type Subject = Readonly<{
    adapter: WorkflowActionAdapter;
    binding: WorkflowActionPackageRuntimeBinding;
    bridge: PackageRuntimeBridgeService;
    calls: HandlerCall[];
    context: WorkflowActionAdapterContext;
}>;

void test(
    'mutating package Tool persists exact input and returns an applied durable observation',
    async () => {
        const {adapter, binding, bridge, calls, context} = subject('success');

        assert.deepEqual(bridge.toolNames(), [TOOL_ID]);
        assert.deepEqual(bridge.activeToolBinding(TOOL_ID), binding);
        assert.deepEqual(bridge.mutationToolNames(), [TOOL_ID]);
        assert.deepEqual(bridge.activeMutationToolBinding(TOOL_ID), binding);
        assert.deepEqual(adapter.admission, {
            capabilityDigest: SHA256_ZERO,
            requiredIntegrations: [],
            requiredApproval: 'none',
            requestBindingRef: null,
            packageRuntimeBinding: binding,
        });
        assert.equal(context.approvalLevel, 'normal');
        assert.notEqual(context.workflowRunId, context.rootWorkflowRunId);

        const initial = await adapter.inspect(context);
        assert.deepEqual(initial, requestInspection({target: 'resource-1'}));

        const observed = await adapter.dispatch({
            ...context,
            originInspection: initial,
        });
        assert.deepEqual(observed, {
            decision: 'applied',
            evidence: {
                packageToolRequest: {target: 'resource-1'},
                packageToolResult: {
                    accepted: true,
                    target: 'resource-1',
                },
            },
            authoritativeLookup: null,
            pollAfterMs: null,
        });
        assert.deepEqual(
            JSON.parse(JSON.stringify(calls)) as unknown,
            [{
                input: {target: 'resource-1'},
                idempotencyKey: stableSha256({
                    actionSetId: context.actionSetId,
                    actionId: context.actionId,
                    requestDigest: context.requestDigest,
                }),
                approvalLevel: context.approvalLevel,
                workflowRunId: context.workflowRunId,
            }],
        );

        for (const phase of ['after_dispatch', 'poll', 'reconcile'] as const) {
            assert.deepEqual(
                await adapter.inspect({
                    ...context,
                    phase,
                    originInspection: initial,
                }),
                ambiguousInspection(),
            );
        }
        assert.equal(calls.length, 1);
    },
);

void test(
    'mutating package Tool rejects direct read execution at the runtime bridge',
    async () => {
        const {binding, bridge, calls} = subject('success');
        await assert.rejects(
            bridge.runReadTool(
                {...binding, kind: 'tool'},
                {target: 'resource-1'},
                {
                    runId: 'workflow-run-1',
                    context: {userId: 'user-1'},
                    signal: new AbortController().signal,
                    nodeId: 'mutate',
                    workflow: {
                        agents: {},
                        workflowName: 'test-workflow',
                        engineBinding: {
                            catalogSnapshotId: 'catalog-snapshot-1',
                            stepAttemptId: 1,
                            packageModuleArtifacts: [{
                                packageName: binding.packageName,
                                packageVersion: binding.packageVersion,
                                artifactDigest: binding.artifactDigest,
                            }] as never,
                        },
                    },
                },
                new Map(),
            ),
            /requires durable action dispatch/u,
        );
        assert.deepEqual(calls, []);
    },
);

void test(
    'mutating package Tool reads a legacy request inspection without emitting legacy evidence',
    async () => {
        const {adapter, context} = subject('success');
        const observed = await adapter.dispatch({
            ...context,
            originInspection: {
                decision: 'dispatch',
                evidence: {packageFunctionRequest: {target: 'resource-1'}},
                authoritativeLookup: null,
                pollAfterMs: null,
            },
        });
        assert.deepEqual(observed, {
            decision: 'applied',
            evidence: {
                packageToolRequest: {target: 'resource-1'},
                packageToolResult: {accepted: true, target: 'resource-1'},
            },
            authoritativeLookup: null,
            pollAfterMs: null,
        });
    },
);

void test(
    'mutating package Tool accepts only typed no-side-effect failure as not applied',
    async () => {
        const {adapter, calls, context} = subject('typed_none');
        const initial = await adapter.inspect(context);
        const observed = await adapter.dispatch({
            ...context,
            originInspection: initial,
        });

        assert.deepEqual(observed, {
            decision: 'not_applied',
            evidence: {
                packageToolRequest: {target: 'resource-1'},
                packageToolFailure: {
                    message: 'typed failure',
                    kind: 'external_terminal',
                    code: 'test.no_side_effect',
                    retryable: false,
                    sideEffectState: 'none',
                },
            },
            authoritativeLookup: null,
            pollAfterMs: null,
        });
        assert.equal(calls.length, 1);
    },
);

for (const mode of [
    'invalid_output',
    'plain_failure',
    'typed_dispatching',
] as const) {
    void test(
        `mutating package Tool ${mode} stays ambiguous without provider recall`,
        async () => {
            const {adapter, calls, context} = subject(mode);
            const initial = await adapter.inspect(context);
            await assert.rejects(adapter.dispatch({
                ...context,
                originInspection: initial,
            }));
            assert.equal(calls.length, 1);
            assert.deepEqual(
                await adapter.inspect({
                    ...context,
                    phase: 'after_dispatch',
                    dispatchError: mode,
                    originInspection: initial,
                }),
                ambiguousInspection(),
            );
            assert.equal(calls.length, 1);
        },
    );
}

void test(
    'mutating package Tool rejects malformed persisted request inspection without invocation',
    async () => {
        const {adapter, calls, context} = subject('success');
        const malformedOrigin = requestInspection({target: 42});
        await assert.rejects(adapter.dispatch({
            ...context,
            originInspection: malformedOrigin,
        }));
        assert.deepEqual(calls, []);
        assert.deepEqual(
            await adapter.inspect({
                ...context,
                phase: 'reconcile',
                originInspection: malformedOrigin,
            }),
            ambiguousInspection(),
        );
    },
);

function subject(mode: HandlerMode, resolveApproval?: SproutToolApprovalResolver<unknown>): Subject {
    const calls: HandlerCall[] = [];
    const registries = toolRegistries(calls, mode, resolveApproval);
    const runtime = new PackageRuntimeRegistryService();
    runtime.activate(registries);
    const unusedDependency = {} as never;
    const bridge = new PackageRuntimeBridgeService(
        runtime,
        unusedDependency,
        unusedDependency,
        unusedDependency,
        unusedDependency,
        unusedDependency,
        unusedDependency,
        unusedDependency,
        unusedDependency,
    );
    const loaded = registries.tools.get(TOOL_ID);
    assert.ok(loaded);
    const binding = WorkflowActionPackageRuntimeBindingSchema.parse({
        ...loaded.binding,
        kind: 'tool',
    });
    return {
        adapter: bridge.mutationToolAdapter(binding),
        binding,
        bridge,
        calls,
        context: actionContext(binding),
    };
}

function toolRegistries(
    calls: HandlerCall[],
    mode: HandlerMode,
    resolveApproval?: SproutToolApprovalResolver<unknown>,
): PackageModuleRegistries {
    const inputSchema = z.object({target: z.string().min(1)}).strict();
    const outputSchema = z.object({
        accepted: z.boolean(),
        target: z.string().min(1),
    }).strict();
    const descriptor = Object.freeze({
        kind: 'tool',
        id: TOOL_ID,
        effect: 'mutation',
        idempotent: true,
        surfaces: Object.freeze(['workflow'] as const),
        approvalFloor: 'none',
        ...(resolveApproval === undefined ? {} : {resolveApproval}),
        input: inputSchema,
        output: outputSchema,
        handler: (
            input: {target: string},
            context: SproutMutationToolContext,
        ) => {
            if (context.origin.kind !== 'workflow') {
                throw new Error('Mutation action dispatch requires workflow origin.');
            }
            calls.push({
                input,
                idempotencyKey: context.action.idempotencyKey,
                approvalLevel: context.action.approvalLevel,
                workflowRunId: context.origin.runId,
            });
            if (mode === 'plain_failure') throw new Error('plain failure');
            if (mode === 'typed_none' || mode === 'typed_dispatching') {
                throw new SproutWorkflowFailureError('typed failure', {
                    kind: 'external_terminal',
                    code: mode === 'typed_none'
                        ? 'test.no_side_effect'
                        : 'test.dispatching',
                    retryable: false,
                    sideEffectState: mode === 'typed_none' ? 'none' : 'dispatching',
                });
            }
            if (mode === 'invalid_output') {
                return {accepted: 'invalid', target: input.target};
            }
            return {accepted: true, target: input.target};
        },
    }) satisfies SproutTool;
    const binding = Object.freeze({
        packageName: PACKAGE_NAME,
        packageVersion: '1.0.0',
        artifactDigest: SHA256_ZERO,
        kind: 'tool',
        id: descriptor.id,
        descriptorDigest: SHA256_ZERO,
        handlerDigest: SHA256_ZERO,
    });
    const loaded = Object.freeze({
        packageName: binding.packageName,
        packageVersion: binding.packageVersion,
        artifactDigest: binding.artifactDigest,
        descriptorDigest: binding.descriptorDigest,
        handlerDigest: binding.handlerDigest,
        binding,
        descriptor,
        schemas: Object.freeze({
            input: materializePackageZodSchema(
                inputSchema,
                syntheticPackageSchemaId(
                    PACKAGE_NAME,
                    'tool',
                    TOOL_ID,
                    'input',
                ),
                'input',
            ),
            output: materializePackageZodSchema(
                outputSchema,
                syntheticPackageSchemaId(
                    PACKAGE_NAME,
                    'tool',
                    TOOL_ID,
                    'output',
                ),
                'output',
            ),
        }),
    }) as unknown as LoadedPackageDescriptor<SproutTool>;
    const module = Object.freeze({
        packageName: binding.packageName,
        packageVersion: binding.packageVersion,
        dependencies: Object.freeze([]),
        artifactDigest: binding.artifactDigest,
        artifactBase64: Buffer.from('test-tool-package', 'utf8').toString('base64'),
        descriptorDigest: binding.descriptorDigest,
        handlerDigest: binding.handlerDigest,
        handlerRuntime: 'live_nest',
        definition: Object.freeze({
            requiredHostCapabilities: Object.freeze([]),
        }),
        descriptors: Object.freeze([loaded]),
    }) as unknown as LoadedPackageModule;
    return Object.freeze({
        modules: Object.freeze([module]),
        contracts: new Map(),
        entities: new Map(),
        relations: new Map(),
        validators: new Map(),
        integrations: new Map(),
        tools: new Map([[descriptor.id, loaded]]),
        webhooks: new Map(),
        triggers: new Map(),
        zodContracts: new ZodContractRegistry(),
        activationDigest: SHA256_ZERO,
    });
}

function actionContext(
    packageRuntimeBinding: WorkflowActionPackageRuntimeBinding,
): WorkflowActionAdapterContext {
    return {
        actionSetId: 'action-set-1',
        approvalLevel: 'normal',
        workflowRunId: 'workflow-run-1',
        rootWorkflowRunId: 'root-workflow-run-1',
        workflowName: 'test-workflow',
        catalogSnapshotId: 'catalog-snapshot-1',
        executionEpoch: 1,
        leaseToken: 'lease-token-1',
        stepId: 'mutate',
        stepAttemptId: 1,
        runStartedAt: null,
        actionId: 'action-1',
        operation: TOOL_ID,
        requestBytes: Buffer.from(JSON.stringify({target: 'resource-1'}), 'utf8'),
        requestDigest: SHA256_ZERO,
        guards: [],
        principal: {
            userId: 'user-1',
            teamId: null,
        },
        bindingAuthority: {
            capabilityDigest: SHA256_ZERO,
            bindings: [],
            selectedBinding: null,
            packageRuntimeBinding,
        },
        signal: new AbortController().signal,
        phase: 'before_dispatch',
        dispatchError: null,
        originInspection: null,
    };
}

function requestInspection(request: WorkflowValue): WorkflowActionInspection {
    return {
        decision: 'dispatch',
        evidence: {packageToolRequest: request},
        authoritativeLookup: null,
        pollAfterMs: null,
    };
}

function ambiguousInspection(): WorkflowActionInspection {
    return {
        decision: 'ambiguous',
        evidence: {packageToolRecovery: 'unavailable'},
        authoritativeLookup: null,
        pollAfterMs: null,
    };
}

for (const level of ['none', 'normal', 'critical'] as const) {
    void test(`package mutation resolves ${level} approval before dispatch`, async () => {
        const observed: unknown[] = [];
        const {adapter, context, calls} = subject('success', (input, invocation) => {
            observed.push({input, origin: invocation.origin.kind, userId: invocation.caller.userId});
            return level;
        });
        assert.equal(await adapter.resolveApproval?.(context), level);
        const authorized = {...context, approvalLevel: level};
        const initial = await adapter.inspect(authorized);
        const result = await adapter.dispatch({...authorized, originInspection: initial});
        assert.equal(result?.decision, 'applied');
        assert.equal(calls.length, 1);
        assert.deepEqual(JSON.parse(JSON.stringify(observed)) as unknown, Array.from({length: 3}, () => ({
            input: {target: 'resource-1'}, origin: 'workflow', userId: context.principal.userId,
        })));
    });
}

void test('package mutation approval escalation fails before dispatch and remains not applied after inspection', async () => {
    let level: 'none' | 'critical' = 'none';
    const {adapter, context, calls} = subject('success', () => level);
    const unapproved = {...context, approvalLevel: 'none' as const};
    const initial = await adapter.inspect(unapproved);
    level = 'critical';
    await assert.rejects(adapter.inspect(unapproved), /approval could not be verified/);
    const result = await adapter.dispatch({...unapproved, originInspection: initial});
    assert.equal(result?.decision, 'not_applied');
    assert.deepEqual(calls, []);
});

void test('package mutation fails closed for malformed resolver result', async () => {
    const {adapter, context, calls} = subject('success', () => 'invalid' as never);
    await assert.rejects(adapter.resolveApproval?.(context) ?? Promise.resolve());
    await assert.rejects(adapter.inspect(context), /approval could not be verified/);
    assert.deepEqual(calls, []);
});
