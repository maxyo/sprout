import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    compileWorkflowDsl,
    type CompiledWorkflowGraph,
} from '../../../src/features/workflows/engine/compiler';
import {
    executableSnapshotCapabilityDigest,
    WorkflowEngineAgentSnapshotSchema,
    WorkflowEngineModelDecisionSchema,
    type WorkflowEngineExecutableSnapshotCapabilityInput,
} from '../../../src/features/workflows/engine/workflow-engine-launch.service';
import {stableSha256} from '../../../src/features/workflows/engine/common';

const EMPTY_DIGEST = stableSha256([]);

function graph(name: string, status: string): CompiledWorkflowGraph {
    return compileWorkflowDsl({
        dslVersion: 3,
        name,
        inputSchema: `sprout://contracts/${name}-input`,
        outputSchema: `sprout://contracts/${name}-output`,
        steps: {
            result: {value: {status}},
        },
        returns: {status},
    });
}

function definition(compiled: CompiledWorkflowGraph) {
    const packageRuntimePolicy = {};
    return {
        workflowConfigId: `config-${compiled.name}`,
        catalogSnapshotId: 'catalog-snapshot',
        name: compiled.name,
        packageName: '@sprout/test',
        packageVersion: '1.0.0',
        sourcePath: `workflows/${compiled.name}.yaml`,
        yamlDigest: stableSha256({name: compiled.name}),
        graphDigest: compiled.graphDigest,
        graph: compiled,
        integrationAliasRouting: {},
        inputSchema: {},
        outputSchema: {},
        packageRuntimePolicy,
        packagePolicyDigest: stableSha256(packageRuntimePolicy),
        agentBindings: [],
        agentBindingsDigest: EMPTY_DIGEST,
        runtimePolicy: {},
    };
}

function capabilitySnapshot(
    persistedCredentialFields: {expiresAt?: string | null} = {},
): WorkflowEngineExecutableSnapshotCapabilityInput {
    const agent = WorkflowEngineAgentSnapshotSchema.parse({
        workflowName: 'capability-root',
        name: 'reviewer',
        config: {temperature: 0},
        configDigest: stableSha256({temperature: 0}),
        requiredIntegrations: [],
        tools: [],
        toolCapabilityDigest: EMPTY_DIGEST,
    });
    const model = WorkflowEngineModelDecisionSchema.parse({
        workflowName: 'capability-root',
        stepId: 'review',
        agentName: 'reviewer',
        agentConfigDigest: agent.configDigest,
        toolCapabilityDigest: agent.toolCapabilityDigest,
        allowedToolNames: [],
        integrationBindingRefs: [],
        provider: 'openai',
        model: 'test-model',
        runtimeMode: 'agent',
        reasoningEffort: null,
        parameters: null,
        independenceGroupId: null,
        credential: {
            ownerUserId: 'user-1',
            source: 'personal',
            ...persistedCredentialFields,
        },
    });
    return {
        definitions: [
            definition(graph('capability-root', 'root')),
            definition(graph('capability-dependency', 'dependency')),
        ],
        agentSnapshots: [agent],
        modelDecisions: [model],
        actionBindings: [],
        inputValidatorBindings: [],
        questionResponderBindings: [],
    };
}

void test('capability digest is stable and fences definitions and model bindings', () => {
    const snapshot = capabilitySnapshot();
    const digest = executableSnapshotCapabilityDigest(snapshot);
    assert.equal(executableSnapshotCapabilityDigest(snapshot), digest);

    const changedDependency = definition(graph('capability-dependency', 'changed'));
    assert.notEqual(
        executableSnapshotCapabilityDigest({
            ...snapshot,
            definitions: [snapshot.definitions[0]!, changedDependency],
        }),
        digest,
    );

    const changedAgent = WorkflowEngineAgentSnapshotSchema.parse({
        ...snapshot.agentSnapshots[0],
        config: {temperature: 1},
        configDigest: stableSha256({temperature: 1}),
    });
    assert.notEqual(
        executableSnapshotCapabilityDigest({
            ...snapshot,
            agentSnapshots: [changedAgent],
        }),
        digest,
    );

    const changedModel = WorkflowEngineModelDecisionSchema.parse({
        ...snapshot.modelDecisions[0],
        model: 'test-model-v2',
    });
    assert.notEqual(
        executableSnapshotCapabilityDigest({
            ...snapshot,
            modelDecisions: [changedModel],
        }),
        digest,
    );
});

void test('runs persisted with a credential expiry keep the digest they were admitted with', () => {
    assert.equal(
        executableSnapshotCapabilityDigest(capabilitySnapshot({expiresAt: null})),
        'sha256:33d2836a863288a7d971bd0c1fd97e68a9bfd1c48c1af4c0b5017529a25dd989',
    );
    assert.equal(
        executableSnapshotCapabilityDigest(capabilitySnapshot({expiresAt: '2026-07-28T10:00:00.000Z'})),
        'sha256:4c76c50353b65671a78dead1a15d97ba1400998629c25b2a792628d958be0cd3',
    );
});
