import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    compileDynamicWorkflowDsl,
    compileWorkflowDsl,
    type WorkflowResolvedToolDescriptor,
} from '../../../src/features/workflows/engine/compiler';
import {
    parseDynamicWorkflowDsl,
    WorkflowDslSourceSchema,
} from '../../../src/features/workflows/engine/dsl';
import {
    createDynamicWorkflowLaunchApprovalAttestation,
    createDynamicWorkflowLaunchApprovalSubject,
    assertDynamicWorkflowActionSetLaunchAuthorization,
    DynamicWorkflowApprovalError,
    resolveDynamicWorkflowApproval,
    resolveWorkflowActionSetExecutionApproval,
    type DynamicWorkflowApprovalResolution,
} from '../../../src/features/workflows/engine/dynamic-action-approval';
import type {CompiledWorkflowGraph} from '../../../src/features/workflows/engine/compiled-workflow';
import {stableSha256} from '../../../src/features/workflows/engine/common';
import type {WorkflowActionApprovalLevel} from '../../../src/features/workflows/engine/action-admission';

void test('DSL v2 accepts canonical Tool steps and rejects legacy actionSet syntax', () => {
    const inherited = dynamicWorkflow({
        mutate: toolStep('mutate', 'inherited', 'fixture_write'),
    });
    assert.equal(WorkflowDslSourceSchema.safeParse(inherited).success, true);
    const parsed = parseDynamicWorkflowDsl(inherited);
    assert.equal(parsed.actionApprovalModes.mutate, 'inherited');
    const step = parsed.workflow.steps[0];
    assert.ok(step && 'tool' in step);
    assert.equal(step.tool, 'fixture_write');

    assert.equal(WorkflowDslSourceSchema.safeParse({
        ...dynamicWorkflow({result: {value: {status: 'ready'}}}),
        dslVersion: 1,
    }).success, false);
    assert.equal(WorkflowDslSourceSchema.safeParse(dynamicWorkflow({
        mutate: {
            actionSet: {ownerKey: 'legacy', approval: 'normal', actions: []},
        },
    })).success, false);
    assert.equal(WorkflowDslSourceSchema.safeParse(dynamicWorkflow({
        mutate: toolStep('mutate', 'normal', 'fixture.write'),
    })).success, false);
    assert.equal(WorkflowDslSourceSchema.safeParse(dynamicWorkflow({
        mutate: {
            id: 'mutate',
            tool: 'fixture_write',
            approval: 'normal',
        },
    })).success, false);
});

void test('dynamic compilation preserves inherited approval in an immutable manifest', () => {
    const graph = compileDynamic(
        dynamicWorkflow({mutate: toolStep('mutate', 'inherited', 'fixture_critical')}),
        {fixture_critical: 'critical'},
    );
    assert.deepEqual(graph.dynamicApproval, {
        source: 'dynamic-v1',
        actionSets: [{
            stepId: 'mutate',
            mode: 'inherited',
            executionApproval: 'none',
        }],
    });
    const node = graph.nodes[0];
    assert.ok('tool' in node.definition);
    assert.equal(node.definition.mutation?.executionApproval, 'none');

    assert.throws(
        () => compileWorkflowDsl(
            dynamicWorkflow({mutate: toolStep('mutate', 'none', 'fixture_critical')}),
            compilationOptions({fixture_critical: 'critical'}),
        ),
        /below required floor "critical"/u,
    );
    assert.throws(
        () => compileWorkflowDsl(
            dynamicWorkflow({mutate: toolStep('mutate', 'none', 'fixture_write')}),
            compilationOptions({fixture_write: 'normal'}),
        ),
        /below required floor "normal"/u,
    );
});

void test('approval-free mutations execute exactly without a launch grant', () => {
    const withoutManifest = compileWorkflowDsl(
        dynamicWorkflow({free: {tool: 'fixture_free', with: {id: 'free'}}}),
        compilationOptions({fixture_free: 'none'}),
    );
    assert.equal(withoutManifest.dynamicApproval, undefined);
    assert.deepEqual(resolveWorkflowActionSetExecutionApproval({
        compiledWorkflow: withoutManifest,
        stepId: 'free',
        rootWorkflowSource: 'catalog-v1',
    }), {
        approvalLevel: 'none',
        authorization: 'exact_action',
    });

    const graph = compileWorkflowDsl(
        dynamicWorkflow({
            free: {tool: 'fixture_free', with: {id: 'free'}},
            guarded: toolStep('guarded', 'inherited', 'fixture_guarded'),
        }),
        compilationOptions({fixture_free: 'none', fixture_guarded: 'normal'}),
    );
    assert.deepEqual(graph.dynamicApproval, {
        source: 'catalog-v1',
        actionSets: [
            {stepId: 'free', mode: 'none', executionApproval: 'none'},
            {stepId: 'guarded', mode: 'inherited', executionApproval: 'none'},
        ],
    });
    const resolution = resolveDynamicWorkflowApproval({
        compiledWorkflow: graph,
        effectiveFloor: ({capabilityFloor}) => capabilityFloor,
    });
    assert.equal(resolution.requiredApproval, 'normal');
    assert.deepEqual(
        resolution.inheritedActions.map(({stepId}) => stepId),
        ['guarded'],
    );
    assert.deepEqual(resolution.exactActionSets, []);

    const launchApproval = authorizedLaunchApproval(graph, resolution);
    assert.deepEqual(resolveWorkflowActionSetExecutionApproval({
        compiledWorkflow: graph,
        stepId: 'free',
        rootWorkflowSource: 'catalog-v1',
        dynamicApproval: resolution,
        ...launchApproval,
    }), {
        approvalLevel: 'none',
        authorization: 'exact_action',
    });
    assert.deepEqual(resolveWorkflowActionSetExecutionApproval({
        compiledWorkflow: graph,
        stepId: 'guarded',
        rootWorkflowSource: 'catalog-v1',
        dynamicApproval: resolution,
        ...launchApproval,
    }), {
        approvalLevel: 'none',
        authorization: 'dynamic_launch',
    });
});

void test('a raised host floor fails an approval-free mutation closed', () => {
    const graph = compileWorkflowDsl(
        dynamicWorkflow({
            free: {tool: 'fixture_free', with: {id: 'free'}},
            guarded: toolStep('guarded', 'inherited', 'fixture_guarded'),
        }),
        compilationOptions({fixture_free: 'none', fixture_guarded: 'normal'}),
    );
    assert.throws(
        () => resolveDynamicWorkflowApproval({
            compiledWorkflow: graph,
            effectiveFloor: ({operation, capabilityFloor}) =>
                operation === 'fixture_free' ? 'normal' : capabilityFloor,
        }),
        (error: unknown) =>
            error instanceof DynamicWorkflowApprovalError
            && /declares exact approval "none" below effective floor "normal"/u
                .test(error.message),
    );
});

void test('inherited actions contribute only their host effective floor to launch approval', () => {
    const graph = compileDynamic(dynamicWorkflow({
        free: toolStep('free', 'inherited', 'fixture_free'),
        guarded: toolStep('guarded', 'inherited', 'fixture_guarded'),
        explicit: toolStep('explicit', 'normal', 'fixture_explicit'),
    }), {
        fixture_free: 'none',
        fixture_guarded: 'normal',
        fixture_explicit: 'normal',
    });
    const resolution = resolveDynamicWorkflowApproval({
        compiledWorkflow: graph,
        effectiveFloor: ({operation, capabilityFloor}) =>
            operation === 'fixture_guarded' ? 'critical' : capabilityFloor,
    });
    assert.equal(resolution.requiredApproval, 'critical');
    assert.deepEqual(
        resolution.inheritedActions.map(({operation, effectiveFloor}) => ({
            operation,
            effectiveFloor,
        })),
        [
            {operation: 'fixture_free', effectiveFloor: 'none'},
            {operation: 'fixture_guarded', effectiveFloor: 'critical'},
        ],
    );
    assert.deepEqual(
        resolution.exactActionSets.map(({stepId, approval}) => ({stepId, approval})),
        [{stepId: 'explicit', approval: 'normal'}],
    );
    const launchApproval = authorizedLaunchApproval(graph, resolution);
    assert.deepEqual(resolveWorkflowActionSetExecutionApproval({
        compiledWorkflow: graph,
        stepId: 'free',
        rootWorkflowSource: 'dynamic-v1',
        dynamicApproval: resolution,
        ...launchApproval,
    }), {
        approvalLevel: 'none',
        authorization: 'dynamic_launch',
    });
    assert.deepEqual(resolveWorkflowActionSetExecutionApproval({
        compiledWorkflow: graph,
        stepId: 'explicit',
        rootWorkflowSource: 'dynamic-v1',
        dynamicApproval: resolution,
        ...launchApproval,
    }), {
        approvalLevel: 'normal',
        authorization: 'exact_action',
    });
});

void test('an inherited none floor and a mutation-free dynamic workflow need no launch approval', () => {
    const inherited = compileDynamic(dynamicWorkflow({
        free: toolStep('free', 'inherited', 'fixture_free'),
    }), {fixture_free: 'none'});
    assert.equal(resolveDynamicWorkflowApproval({
        compiledWorkflow: inherited,
        effectiveFloor: ({capabilityFloor}) => capabilityFloor,
    }).requiredApproval, 'none');

    const mutationFree = compileDynamic(dynamicWorkflow({
        result: {value: {status: 'ready'}},
    }));
    const resolution = resolveDynamicWorkflowApproval({
        compiledWorkflow: mutationFree,
        effectiveFloor: ({capabilityFloor}) => capabilityFloor,
    });
    assert.equal(resolution.requiredApproval, 'none');
    assert.deepEqual(resolution.inheritedActions, []);
    assert.deepEqual(resolution.exactActionSets, []);
});

void test('model and host cannot lower immutable action approval floors', () => {
    const explicit = compileDynamic(dynamicWorkflow({
        mutate: toolStep('mutate', 'normal', 'fixture_write'),
    }), {fixture_write: 'normal'});
    assert.throws(
        () => resolveDynamicWorkflowApproval({
            compiledWorkflow: explicit,
            effectiveFloor: () => 'critical',
        }),
        /declares exact approval "normal" below effective floor "critical"/u,
    );

    const inherited = compileDynamic(dynamicWorkflow({
        mutate: toolStep('mutate', 'inherited', 'fixture_critical'),
    }), {fixture_critical: 'critical'});
    assert.throws(
        () => resolveDynamicWorkflowApproval({
            compiledWorkflow: inherited,
            effectiveFloor: () => 'none',
        }),
        /below immutable capability floor "critical"/u,
    );
});

void test('dynamic authorization requires dynamic source while catalog child semantics stay exact', () => {
    const dynamic = compileDynamic(dynamicWorkflow({
        mutate: toolStep('mutate', 'inherited', 'fixture_write'),
    }), {fixture_write: 'normal'});
    const resolution = resolveDynamicWorkflowApproval({
        compiledWorkflow: dynamic,
        effectiveFloor: ({capabilityFloor}) => capabilityFloor,
    });
    assert.throws(
        () => resolveWorkflowActionSetExecutionApproval({
            compiledWorkflow: dynamic,
            stepId: 'mutate',
            rootWorkflowSource: 'catalog-v1',
            dynamicApproval: resolution,
            ...authorizedLaunchApproval(dynamic, resolution),
        }),
        /requires a dynamic-v1 root workflow/u,
    );

    const catalog = compileWorkflowDsl(
        dynamicWorkflow({mutate: toolStep('mutate', 'normal', 'fixture_write')}),
        compilationOptions({fixture_write: 'normal'}),
    );
    assert.deepEqual(resolveWorkflowActionSetExecutionApproval({
        compiledWorkflow: catalog,
        stepId: 'mutate',
        rootWorkflowSource: 'dynamic-v1',
    }), {
        approvalLevel: 'normal',
        authorization: 'exact_action',
    });
});

void test('catalog inherited action sets execute through their exact launch authorization', () => {
    const graph = compileWorkflowDsl(
        dynamicWorkflow({
            storage: toolStep('storage', 'inherited', 'fixture_create'),
            checkout: toolStep('checkout', 'inherited', 'fixture_checkout'),
            install: toolStep('install', 'inherited', 'fixture_install'),
        }),
        compilationOptions({
            fixture_create: 'normal',
            fixture_checkout: 'normal',
            fixture_install: 'normal',
        }),
    );
    const resolution = resolveDynamicWorkflowApproval({
        compiledWorkflow: graph,
        effectiveFloor: ({capabilityFloor}) => capabilityFloor,
    });
    assert.equal(resolution.source, 'catalog-v1');
    assert.equal(resolution.requiredApproval, 'normal');
    assert.equal(resolution.inheritedActions.length, 3);
    const launchApproval = authorizedLaunchApproval(graph, resolution);
    for (const stepId of ['storage', 'checkout', 'install']) {
        assert.deepEqual(resolveWorkflowActionSetExecutionApproval({
            compiledWorkflow: graph,
            stepId,
            rootWorkflowSource: 'catalog-v1',
            dynamicApproval: resolution,
            ...launchApproval,
        }), {
            approvalLevel: 'none',
            authorization: 'dynamic_launch',
        });
    }
});

void test('dynamic launch attestation rejects authorization_required and grant_required when no prompt is configured', () => {
    const graph = compileDynamic(dynamicWorkflow({
        mutate: toolStep('mutate', 'inherited', 'fixture_write'),
    }), {fixture_write: 'normal'});
    const resolution = resolveDynamicWorkflowApproval({
        compiledWorkflow: graph,
        effectiveFloor: ({capabilityFloor}) => capabilityFloor,
    });
    const subject = createDynamicWorkflowLaunchApprovalSubject({
        compiledWorkflow: graph,
        approvalResolution: resolution,
        rootWorkflowRunId: 'dynamic-run-1',
        definitionId: '11111111-1111-4111-8111-111111111111',
        definitionDigest: stableSha256({definition: graph.name}),
        inputDigest: stableSha256({inputs: {}}),
        launchCapabilityDigest: stableSha256({capabilities: graph.graphDigest}),
        policyDigest: stableSha256({policy: 'test'}),
        ownerUserId: 'user-1',
        ownerTeamId: 'team-1',
        requiresApproval: false,
    });

    assert.throws(
        () => createDynamicWorkflowLaunchApprovalAttestation({
            subject,
            authorization: {outcome: 'authorization_required'},
        }),
        /cannot await authorization/u,
    );
    assert.throws(
        () => createDynamicWorkflowLaunchApprovalAttestation({
            subject,
            authorization: {outcome: 'grant_required', grantId: 'grant-1'},
        }),
        /cannot reference a durable grant/u,
    );
});

void test('dynamic launch attestation can mark not_required for inherited non-none floor when policy says no prompt', () => {
    const graph = compileDynamic(dynamicWorkflow({
        mutate: toolStep('mutate', 'inherited', 'fixture_write'),
    }), {fixture_write: 'normal'});
    const resolution = resolveDynamicWorkflowApproval({
        compiledWorkflow: graph,
        effectiveFloor: ({capabilityFloor}) => capabilityFloor,
    });
    const subject = createDynamicWorkflowLaunchApprovalSubject({
        compiledWorkflow: graph,
        approvalResolution: resolution,
        rootWorkflowRunId: 'dynamic-run-1',
        definitionId: '11111111-1111-4111-8111-111111111111',
        definitionDigest: stableSha256({definition: graph.name}),
        inputDigest: stableSha256({inputs: {}}),
        launchCapabilityDigest: stableSha256({capabilities: graph.graphDigest}),
        policyDigest: stableSha256({policy: 'test'}),
        ownerUserId: 'user-1',
        ownerTeamId: 'team-1',
        requiresApproval: false,
    });
    const attestation = createDynamicWorkflowLaunchApprovalAttestation({
        subject,
        authorization: {outcome: 'not_required'},
    });

    assert.deepEqual(resolveWorkflowActionSetExecutionApproval({
        compiledWorkflow: graph,
        stepId: 'mutate',
        rootWorkflowSource: 'dynamic-v1',
        dynamicApproval: resolution,
        dynamicLaunchApprovalSubject: subject,
        dynamicLaunchApprovalAttestation: attestation,
    }), {
        approvalLevel: 'none',
        authorization: 'dynamic_launch',
    });
});

void test('dynamic action-set launch authorization rejects tampered compiled step and descriptor bindings', () => {
    const graph = compileDynamic(dynamicWorkflow({
        mutate: toolStep('mutate', 'inherited', 'fixture_write'),
    }), {fixture_write: 'normal'});
    const resolution = resolveDynamicWorkflowApproval({
        compiledWorkflow: graph,
        effectiveFloor: ({capabilityFloor}) => capabilityFloor,
    });
    const subject = createDynamicWorkflowLaunchApprovalSubject({
        compiledWorkflow: graph,
        approvalResolution: resolution,
        rootWorkflowRunId: 'dynamic-run-1',
        definitionId: '11111111-1111-4111-8111-111111111111',
        definitionDigest: stableSha256({definition: graph.name}),
        inputDigest: stableSha256({inputs: {}}),
        launchCapabilityDigest: stableSha256({capabilities: graph.graphDigest}),
        policyDigest: stableSha256({policy: 'test'}),
        ownerUserId: 'user-1',
        ownerTeamId: 'team-1',
        requiresApproval: false,
    });
    const attestation = createDynamicWorkflowLaunchApprovalAttestation({
        subject,
        authorization: {outcome: 'not_required'},
    });
    const baseAuthorization = {
        kind: 'dynamic_launch' as const,
        compiledStepId: 'mutate',
        approvalResolution: resolution,
        launchApprovalSubject: subject,
        launchApprovalAttestation: attestation,
    };
    const inheritedAction = resolution.inheritedActions[0];
    assert.ok(inheritedAction);
    const baseActionBinding = {
        actionId: inheritedAction.actionId,
        operation: inheritedAction.operation,
        descriptorDigest: inheritedAction.descriptorDigest,
        requiredApproval: inheritedAction.capabilityFloor,
    };
    assert.deepEqual(
        baseActionBinding,
        {
            actionId: 'invoke',
            operation: 'fixture_write',
            descriptorDigest: stableSha256({toolId: 'fixture_write'}),
            requiredApproval: 'normal',
        },
    );
    const launchContext = {
        workflowRunId: 'dynamic-run-1',
        workflowDigest: graph.graphDigest,
        capabilityDigest: stableSha256({capabilities: graph.graphDigest}),
        policyDigest: stableSha256({policy: 'test'}),
    };
    assert.doesNotThrow(() => assertDynamicWorkflowActionSetLaunchAuthorization({
        ...launchContext,
        actions: [baseActionBinding],
        authorization: baseAuthorization,
    }));
    assert.throws(
        () => assertDynamicWorkflowActionSetLaunchAuthorization({
            ...launchContext,
            actions: [baseActionBinding],
            authorization: {
                ...baseAuthorization,
                compiledStepId: 'tampered-step',
            },
        }),
        /incomplete launch bindings/u,
    );
    assert.throws(
        () => assertDynamicWorkflowActionSetLaunchAuthorization({
            ...launchContext,
            actions: [{
                ...baseActionBinding,
                descriptorDigest: stableSha256({toolId: 'fixture_mismatch'}),
            }],
            authorization: baseAuthorization,
        }),
        /does not bind inherited action/u,
    );
});

function authorizedLaunchApproval(
    graph: CompiledWorkflowGraph,
    resolution: DynamicWorkflowApprovalResolution,
) {
    const requiresApproval = resolution.requiredApproval !== 'none';
    const dynamicLaunchApprovalSubject = createDynamicWorkflowLaunchApprovalSubject({
        compiledWorkflow: graph,
        approvalResolution: resolution,
        rootWorkflowRunId: 'dynamic-run-1',
        definitionId: '11111111-1111-4111-8111-111111111111',
        definitionDigest: stableSha256({definition: graph.name}),
        inputDigest: stableSha256({inputs: {}}),
        launchCapabilityDigest: stableSha256({capabilities: graph.graphDigest}),
        policyDigest: stableSha256({policy: 'test'}),
        ownerUserId: 'user-1',
        ownerTeamId: 'team-1',
        requiresApproval,
    });
    const dynamicLaunchApprovalAttestation =
        createDynamicWorkflowLaunchApprovalAttestation({
            subject: dynamicLaunchApprovalSubject,
            authorization: requiresApproval
                ? {
                    outcome: 'grant_consumed',
                    grantId: 'grant-1',
                    consumptionIdempotencyKey: 'dynamic-run-1:launch',
                }
                : {outcome: 'not_required'},
        });
    return {
        dynamicLaunchApprovalSubject,
        dynamicLaunchApprovalAttestation,
    };
}

function compileDynamic(
    workflow: unknown,
    approvalByOperation: Readonly<Record<string, WorkflowActionApprovalLevel>> = {},
) {
    return compileDynamicWorkflowDsl(workflow, compilationOptions(approvalByOperation));
}

function compilationOptions(
    approvalByOperation: Readonly<Record<string, WorkflowActionApprovalLevel>>,
) {
    return {
        resolveToolDescriptor: ({toolId}: {toolId: string}) =>
            toolDescriptor(toolId, approvalByOperation[toolId] ?? 'normal'),
    };
}

function toolDescriptor(
    toolId: string,
    requiredApproval: WorkflowActionApprovalLevel,
): WorkflowResolvedToolDescriptor {
    const contract = (usage: 'input' | 'inspection' | 'output') => {
        const contractId = `sprout://contracts/${toolId}-${usage}`;
        const schemaDigest = stableSha256({toolId, usage});
        return {
            contractId,
            schemaDigest,
            effectiveSchemaId:
                `${contractId}#sha256=${schemaDigest.slice('sha256:'.length)}`,
        };
    };
    return {
        effect: 'mutation',
        idempotent: false,
        surfaces: ['workflow'],
        integrationIds: [],
        descriptorDigest: stableSha256({toolId}),
        requiredApproval,
        packageRuntimeBinding: null,
        input: contract('input'),
        inspection: contract('inspection'),
        output: contract('output'),
    };
}

function dynamicWorkflow(steps: Readonly<Record<string, unknown>>) {
    return {
        dslVersion: 3,
        name: 'dynamic-approval-test',
        entrypoint: true,
        agents: {},
        inputSchema: 'sprout://contracts/dynamic-approval-input',
        outputSchema: 'sprout://contracts/dynamic-approval-output',
        steps,
        returns: {status: 'ready'},
    };
}

function toolStep(
    id: string,
    approval: 'none' | 'inherited' | 'normal' | 'critical',
    tool: string,
) {
    return {
        tool,
        with: {id},
        approval,
    };
}
