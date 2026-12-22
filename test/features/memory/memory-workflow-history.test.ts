import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {ModuleRef} from '@nestjs/core';
import type {IntegrationCredentialService} from '../../../src/features/identity/auth/integration-credential.service';
import type {McpToolDefinition} from '../../../src/features/mcp/contracts/mcp-tool.types';
import type {ToolRegistryService} from '../../../src/features/mcp/tools/tool-registry.service';
import {MemoryToolGroup} from '../../../src/features/memory/memory-tools.group';
import {MEMORY_RECALL_TOOL_METADATA, MEMORY_REMEMBER_TOOL_METADATA} from '../../../src/features/memory/memory-tool-contracts';
import {MemoryHistoryEnvelopeSchema} from '../../../src/features/memory/history/memory-history.contracts';
import {MemoryProjectionWriterService} from '../../../src/features/memory/projection/memory-projection.writer';
import {MemoryProjectionMetricsService} from '../../../src/features/memory/projection/memory-projection.metrics';
import type {TeamModulePolicyService} from '../../../src/features/modules';
import {resolveWorkflowEngineTool} from '../../../src/features/workflows/catalog/workflow-engine-tool-catalog';
import {DefaultWorkflowEngineToolAdapter} from '../../../src/features/workflows/engine/runtime/adapters';
import type {WorkflowEngineToolAdapterInput} from '../../../src/features/workflows/engine/runtime/runtime-contracts';
import {HostMutationToolAdapterService} from '../../../src/features/workflows/engine/actions/host-mutation-tool-adapter.service';
import {WorkflowActionAdapterRegistry, type WorkflowActionAdapterContext} from '../../../src/features/workflows/engine/actions/workflow-action-adapter';
import {stableJson, stableSha256} from '../../../src/features/workflows/engine/common';
import {context, createHarness, nullMetricsSink} from './memory-harness';

const request = {candidates: [{ref: 'note', entity: 'Note', data: {title: 'Workflow memory', body: 'Only the delivered release text.'}, relations: []}]};

async function seedOrigin(harness: Awaited<ReturnType<typeof createHarness>>): Promise<void> {
    await harness.appDataSource.query('INSERT INTO runs(id,teamId,conversationTraceId,scopeId) VALUES (1,?,?,?)', ['T1', 'conversation-1', 'slack:C1:thread']);
    await harness.appDataSource.query('INSERT INTO panel_conversation_turns VALUES (?,1,?,?,?,?)', ['message-1', 'T1', 'conversation-1', 'slack', 'thread']);
    await harness.appDataSource.query('INSERT INTO workflow_runs VALUES (?,?,?,?,?)', ['workflow-1', 'T1', 'T1', 'conversation-1', 1]);
}

void test('real projection freezes workflow conversation and originating turn in durable graph outbox before application projection', async (t) => {
    const directory = mkdtempSync(join(tmpdir(), 'sprout-workflow-memory-'));
    t.after(() => rmSync(directory, {recursive: true, force: true}));
    const options = {databasePath: join(directory, 'graph.sqlite'), appDatabasePath: join(directory, 'app.sqlite')};
    const harness = await createHarness(undefined, options);
    await seedOrigin(harness);
    const writer = new MemoryProjectionWriterService(harness.memory, new MemoryProjectionMetricsService(nullMetricsSink()));
    const projected = {listener: 'workflow_runs' as const, source: {workflowName: 'review', runId: 'workflow-1', stepId: 'projection', userId: 'user-1', teamId: 'T1'}, candidates: request.candidates};
    assert.equal((await writer.write(projected)).length, 1);
    const database = harness.graph.historyDatabase(); assert.ok(database);
    const row = database.prepare<[], {payload: string}>('SELECT payload FROM sprout_memory_history_outbox').get(); assert.ok(row);
    const attribution = MemoryHistoryEnvelopeSchema.parse(JSON.parse(row.payload)).event.attributions[0];
    assert.equal(attribution.conversationKey, 'conversation-1');
    assert.equal(attribution.messageId, 'message-1');
    assert.equal(attribution.workflowStepId, 'projection');
    assert.equal((await harness.appDataSource.query('SELECT eventId FROM memory_history_events')).length, 0);
    await harness.appDataSource.query('DELETE FROM panel_conversation_turns');
    await harness.appDataSource.query('DELETE FROM runs');
    await harness.appDataSource.query('DELETE FROM workflow_runs');
    harness.close();
    const reopened = await createHarness(undefined, options); t.after(reopened.close);
    const history = await reopened.history.listEvents({teamId: 'T1', conversationKey: 'conversation-1'});
    assert.equal(history.total, 1);
    assert.equal(history.items[0].attributions[0].messageId, 'message-1');
    assert.equal((await reopened.history.listEvents({teamId: 'T2', conversationKey: 'conversation-1'})).total, 0);
    await new MemoryProjectionWriterService(reopened.memory, new MemoryProjectionMetricsService(nullMetricsSink())).write(projected);
    assert.equal((await reopened.history.listEvents({teamId: 'T1', conversationKey: 'conversation-1'})).total, 1);
});

void test('workflow conversation attribution rejects foreign teams and never invents standalone conversation from tool scope', async (t) => {
    const harness = await createHarness(); t.after(harness.close);
    await seedOrigin(harness);
    await harness.appDataSource.query('INSERT INTO workflow_runs VALUES (?,?,?,?,?)', ['standalone', 'T1', null, null, null]);
    const writer = new MemoryProjectionWriterService(harness.memory, new MemoryProjectionMetricsService(nullMetricsSink()));
    await writer.write({listener: 'workflow_runs', source: {workflowName: 'review', runId: 'workflow-1', stepId: 'projection', userId: 'user-2', teamId: 'T2'}, candidates: request.candidates});
    const foreign = await harness.history.listEvents({teamId: 'T2'});
    assert.equal(foreign.total, 1);
    assert.equal(foreign.items[0].attributions[0].conversationKey, null);
    assert.equal(foreign.items[0].attributions[0].messageId, null);
    await harness.history.recordDelivery(context({scopeSource: 'workflow', scopeId: 'workflow:standalone:read', workflowRun: {id: 'standalone', workflowName: 'review', nodeId: 'read'}}), 'exact', [{entity: 'Note', id: 'standalone-note'}], 'standalone', 'workflow_step');
    const standalone = await harness.history.listEvents({teamId: 'T1', workflowRunId: 'standalone'});
    assert.equal(standalone.total, 1);
    assert.equal(standalone.items[0].attributions[0].conversationKey, null);
});

void test('workflow agent delivery resolves its original source turn and direct workflow retains trace without inventing a message', async (t) => {
    const harness = await createHarness(); t.after(harness.close);
    await seedOrigin(harness);
    await harness.appDataSource.query('INSERT INTO runs(id,teamId,scopeId) VALUES (2,?,?)', ['T1', 'workflow:workflow-1:agent']);
    const workflowContext = context({parentRunId: 2, scopeSource: 'workflow', scopeId: 'workflow:workflow-1:agent',
        workflowRun: {id: 'workflow-1', workflowName: 'review', nodeId: 'agent'}});
    await harness.history.recordDelivery(workflowContext, 'agent prompt', [{entity: 'Note', id: 'one'}], 'agent', 'context_preparation');
    const fromAgent = await harness.history.listEvents({teamId: 'T1', conversationKey: 'conversation-1'});
    assert.equal(fromAgent.total, 1);
    assert.equal(fromAgent.items[0].attributions[0].messageId, 'message-1');
    assert.equal(fromAgent.items[0].attributions[0].runId, 2);
    await harness.appDataSource.query('INSERT INTO panel_conversation_turns VALUES (?,2,?,?,?,?)', ['actual-message', 'T1', 'actual-conversation', 'slack', 'actual-thread']);
    await harness.history.recordDelivery(workflowContext, 'actual agent prompt', [{entity: 'Note', id: 'one'}], 'actual-agent', 'context_preparation');
    const actual = await harness.history.listEvents({teamId: 'T1', conversationKey: 'actual-conversation'});
    assert.equal(actual.total, 1);
    assert.equal(actual.items[0].attributions[0].messageId, 'actual-message');
    await harness.appDataSource.query('INSERT INTO workflow_runs VALUES (?,?,?,?,?)', ['direct', 'T1', 'T1', 'direct-conversation', null]);
    await harness.history.recordDelivery({...workflowContext, parentRunId: undefined,
        workflowRun: {id: 'direct', workflowName: 'review', nodeId: 'read'}}, 'direct output', [{entity: 'Note', id: 'two'}], 'direct', 'workflow_step');
    const direct = await harness.history.listEvents({teamId: 'T1', conversationKey: 'direct-conversation'});
    assert.equal(direct.total, 1);
    assert.equal(direct.items[0].attributions[0].messageId, null);
});

void test('actual readonly workflow memory adapter records only final bounded output, exact step, conversation and idempotent delivery', async (t) => {
    const harness = await createHarness(); t.after(harness.close);
    await seedOrigin(harness);
    const remembered = await harness.memory.remember(request, context());
    const group = new MemoryToolGroup(harness.memory, harness.config);
    const definition = toolDefinition(MEMORY_RECALL_TOOL_METADATA, (value, ctx) => group.recall(MEMORY_RECALL_TOOL_METADATA.input.parse(value), ctx));
    const adapter = new DefaultWorkflowEngineToolAdapter(toolRegistry(definition), {} as IntegrationCredentialService,
        {assertAccess: () => undefined} as unknown as TeamModulePolicyService, {} as ModuleRef, harness.history);
    const input = readInput(definition.name, {anchor: {entity: 'Note', id: remembered.entries[0].id}, fields: ['data.title']});
    const output = await adapter.execute(input);
    assert.equal(JSON.stringify(output).includes('Only the delivered release text'), false);
    await adapter.execute(input);
    const events = await harness.history.listEvents({teamId: 'T1', conversationKey: 'conversation-1', operation: 'used'});
    assert.equal(events.total, 1);
    assert.equal(events.items[0].stage, 'workflow_step');
    assert.equal(events.items[0].originInvocationId, 'workflow-tool:workflow-1:read:1');
    assert.equal(events.items[0].attributions[0].messageId, 'message-1');
    assert.equal(events.items[0].attributions[0].workflowStepId, 'read');
    const snapshot = await harness.history.getSnapshot('T1', events.items[0].snapshotId ?? '');
    assert.equal(snapshot.status, 'available');
    if (snapshot.status === 'available') assert.deepEqual(snapshot.payload, output);
    await adapter.execute({...input, stepAttemptId: 2});
    assert.equal((await harness.history.listEvents({teamId: 'T1', operation: 'used'})).total, 2);
    const invalid = {...definition, handler: () => Promise.resolve({hits: [{entity: 'Note', id: 'never-delivered'}]})};
    const failing = new DefaultWorkflowEngineToolAdapter(toolRegistry(invalid), {} as IntegrationCredentialService,
        {assertAccess: () => undefined} as unknown as TeamModulePolicyService, {} as ModuleRef, harness.history);
    await assert.rejects(failing.execute({...input, stepAttemptId: 3}));
    assert.equal((await harness.history.listEvents({teamId: 'T1', operation: 'used'})).total, 2);
});

void test('actual host mutation workflow memory adapter publishes committed result delivery once on action replay', async (t) => {
    const harness = await createHarness(); t.after(harness.close);
    await seedOrigin(harness);
    const group = new MemoryToolGroup(harness.memory, harness.config);
    const definition = toolDefinition(MEMORY_REMEMBER_TOOL_METADATA, (value, ctx) => group.remember(MEMORY_REMEMBER_TOOL_METADATA.input.parse(value), ctx));
    const registry = new WorkflowActionAdapterRegistry();
    new HostMutationToolAdapterService(toolRegistry(definition), registry, harness.history).onModuleInit();
    const input = MEMORY_REMEMBER_TOOL_METADATA.input.parse(request);
    const base = readInput(definition.name, {});
    const action: WorkflowActionAdapterContext = {actionSetId: 'action-set', approvalLevel: 'none', workflowRunId: base.runId,
        rootWorkflowRunId: base.runId, workflowName: base.workflowName, catalogSnapshotId: base.catalogSnapshotId,
        executionEpoch: base.executionEpoch, leaseToken: base.leaseToken, stepId: 'remember', stepAttemptId: 1,
        runStartedAt: null, actionId: 'remember', operation: definition.name, requestBytes: Buffer.from(stableJson(input)),
        requestDigest: stableSha256(input), guards: [], principal: {userId: 'user-1', teamId: 'T1'},
        bindingAuthority: {capabilityDigest: base.capabilityDigest, bindings: [], selectedBinding: null, packageRuntimeBinding: null},
        signal: base.signal, phase: 'before_dispatch', dispatchError: null, originInspection: null};
    const output = await registry.get(definition.name).dispatch(action);
    await registry.get(definition.name).dispatch(action);
    const events = await harness.history.listEvents({teamId: 'T1', conversationKey: 'conversation-1'});
    assert.deepEqual(events.items.map((event) => event.operation).sort(), ['created', 'used']);
    const used = events.items.find((event) => event.operation === 'used'); assert.ok(used);
    const snapshot = await harness.history.getSnapshot('T1', used.snapshotId ?? '');
    assert.equal(snapshot.status, 'available');
    if (snapshot.status === 'available') assert.deepEqual(snapshot.payload, output?.evidence);
    assert.equal(used.stage, 'workflow_step');
    assert.equal(used.attributions[0].workflowStepId, 'remember');
    assert.equal(used.attributions[0].messageId, 'message-1');
});

function toolDefinition(metadata: typeof MEMORY_RECALL_TOOL_METADATA | typeof MEMORY_REMEMBER_TOOL_METADATA,
    handler: McpToolDefinition['handler']): McpToolDefinition {
    return {...metadata, parameters: metadata.input, requiredIntegrations: [], surfaces: [...metadata.surfaces], handler};
}

function toolRegistry(definition: McpToolDefinition): ToolRegistryService {
    return {byName: (name: string) => name === definition.name ? definition : undefined,
        listAllNames: () => [definition.name]} as unknown as ToolRegistryService;
}

function readInput(name: string, data: Record<string, unknown>): WorkflowEngineToolAdapterInput {
    const runtime = resolveWorkflowEngineTool(name); assert.ok(runtime);
    const digest = stableSha256('workflow-test');
    return {runId: 'workflow-1', workflowName: 'review', stepId: 'read', userId: 'user-1', teamId: 'T1', context: {},
        connectionBindings: {}, integrationAliases: {}, executionEpoch: 1, leaseToken: 'lease', stepAttemptId: 1,
        runStartedAt: null, catalogSnapshotId: 'catalog', packageModuleArtifacts: [], packageInvocationConfigs: [],
        workflowDigest: digest, capabilityDigest: digest, policyDigest: digest,
        approvalAdmission: {policy: {mode: 'full_auto', allowedModes: ['full_auto']}, policyDigest: digest,
            requester: {userId: 'user-1', roles: []}, approverConstraints: {userIds: [], externalUserIds: [], channels: [], teamIds: [], roles: [], requireRequesterMatch: false},
            deliveryReference: null, contextDigest: digest},
        rootWorkflowSource: 'catalog-v1', signal: new AbortController().signal, toolName: name, data,
        descriptor: {toolId: name, effect: runtime.descriptor.effect, idempotent: runtime.descriptor.idempotent,
            descriptorDigest: runtime.descriptor.descriptorDigest, requiredApproval: null, surfaces: ['workflow'], integrationIds: [],
            packageRuntimeBinding: null, input: runtime.input, inspection: null, output: runtime.output}};
}
