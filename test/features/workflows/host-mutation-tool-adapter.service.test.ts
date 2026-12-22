import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {McpToolContext} from '@sprout/sdk';

import type {McpToolDefinition} from '../../../src/features/mcp/contracts/mcp-tool.types';
import type {ToolRegistryService} from '../../../src/features/mcp/tools/tool-registry.service';
import {EMPTY_MEMORY_ENTRY_SYSTEM} from '../../../src/features/memory/memory.contracts';
import {
    MEMORY_REMEMBER_TOOL_METADATA,
} from '../../../src/features/memory/memory-tool-contracts';
import {
    resolveWorkflowEngineTool,
} from '../../../src/features/workflows/catalog/workflow-engine-tool-catalog';
import {
    HostMutationToolAdapterService,
} from '../../../src/features/workflows/engine/actions/host-mutation-tool-adapter.service';
import {
    WorkflowActionAdapterRegistry,
    type WorkflowActionAdapterContext,
} from '../../../src/features/workflows/engine/actions/workflow-action-adapter';
import {stableJson} from '../../../src/features/workflows/engine/common';

const MEMORY_DEFINITION_DIGEST = `sha256:${'1'.repeat(64)}`;

void test(
    'generic host mutation adapter dispatches the canonical Tool with exact workflow identity',
    async () => {
        const calls: Array<Readonly<{
            input: unknown;
            context: McpToolContext;
        }>> = [];
        const output = {
            memoryDefinitionDigest: MEMORY_DEFINITION_DIGEST,
            entries: [{
                entity: 'Note',
                id: 'note-1',
                version: 1,
                system: EMPTY_MEMORY_ENTRY_SYSTEM,
                data: {body: 'remember this'},
                createdAt: '2026-08-13T10:00:00.000Z',
                updatedAt: '2026-08-13T10:00:00.000Z',
                action: 'created' as const,
            }],
            relations: [],
        };
        const definition: McpToolDefinition = {
            name: MEMORY_REMEMBER_TOOL_METADATA.name,
            description: MEMORY_REMEMBER_TOOL_METADATA.description,
            parameters: MEMORY_REMEMBER_TOOL_METADATA.input,
            inputContractId: MEMORY_REMEMBER_TOOL_METADATA.inputContractId,
            output: MEMORY_REMEMBER_TOOL_METADATA.output,
            outputContractId: MEMORY_REMEMBER_TOOL_METADATA.outputContractId,
            requiredIntegrations: [],
            effect: MEMORY_REMEMBER_TOOL_METADATA.effect,
            idempotent: MEMORY_REMEMBER_TOOL_METADATA.idempotent,
            approvalFloor: MEMORY_REMEMBER_TOOL_METADATA.approvalFloor,
            surfaces: [...MEMORY_REMEMBER_TOOL_METADATA.surfaces],
            visibility: MEMORY_REMEMBER_TOOL_METADATA.visibility,
            redaction: MEMORY_REMEMBER_TOOL_METADATA.redaction,
            annotations: MEMORY_REMEMBER_TOOL_METADATA.annotations,
            handler: (input, context) => {
                calls.push({input, context});
                return Promise.resolve(output);
            },
        };
        const tools = {
            listAllNames: () => [definition.name],
            byName: (name: string) => name === definition.name ? definition : undefined,
        } as unknown as ToolRegistryService;
        const registry = new WorkflowActionAdapterRegistry();
        const delegate = new HostMutationToolAdapterService(tools, registry);
        delegate.onModuleInit();

        const runtime = resolveWorkflowEngineTool(definition.name);
        assert.ok(runtime);
        assert.deepEqual(registry.getAdmission(definition.name), {
            capabilityDigest: runtime.descriptor.descriptorDigest,
            requiredIntegrations: [],
            requiredApproval: 'none',
            requestBindingRef: null,
            hostToolBinding: {
                kind: 'host_tool',
                id: definition.name,
                descriptorDigest: runtime.descriptor.descriptorDigest,
            },
        });

        const input = MEMORY_REMEMBER_TOOL_METADATA.input.parse({
            candidates: [{
                ref: 'note',
                entity: 'Note',
                data: {body: 'remember this'},
            }],
        });
        const context = actionContext(Buffer.from(stableJson(input), 'utf8'));
        const adapter = registry.get(definition.name);
        assert.deepEqual(await adapter.inspect(context), {
            decision: 'dispatch',
            evidence: {hostToolRequest: input},
            authoritativeLookup: null,
            pollAfterMs: null,
        });
        assert.deepEqual(await adapter.dispatch(context), {
            decision: 'applied',
            evidence: output,
            authoritativeLookup: null,
            pollAfterMs: null,
        });
        assert.equal(calls.length, 1);
        assert.deepEqual(calls[0]?.input, input);
        assert.deepEqual(calls[0]?.context.origin, {
            kind: 'workflow',
            workflowName: 'remember-child',
            runId: 'child-run-1',
            stepId: 'remember',
        });
        assert.equal(calls[0]?.context.workflowRun?.rootWorkflowRunId, 'root-run-1');
        assert.equal(calls[0]?.context.workflowRun?.id, 'child-run-1');
        assert.equal(calls[0]?.context.userId, 'user-1');
        assert.equal(calls[0]?.context.teamId, 'team-1');
        assert.equal(calls[0]?.context.signal, context.signal);
        assert.equal(calls[0]?.context.actionInstanceId, 'invoke');
        assert.equal(
            calls[0]?.context.idempotencyKey,
            `action-set-1:invoke:${context.requestDigest}`,
        );
    },
);

function actionContext(requestBytes: Uint8Array): WorkflowActionAdapterContext {
    return {
        actionSetId: 'action-set-1',
        approvalLevel: 'normal',
        workflowRunId: 'child-run-1',
        rootWorkflowRunId: 'root-run-1',
        workflowName: 'remember-child',
        catalogSnapshotId: 'catalog-snapshot-1',
        executionEpoch: 2,
        leaseToken: 'lease-token-1',
        stepId: 'remember',
        stepAttemptId: 3,
        runStartedAt: '2026-08-13T09:59:00.000Z',
        actionId: 'invoke',
        operation: MEMORY_REMEMBER_TOOL_METADATA.name,
        requestBytes,
        requestDigest: `sha256:${'2'.repeat(64)}`,
        guards: [],
        principal: {userId: 'user-1', teamId: 'team-1'},
        bindingAuthority: {
            capabilityDigest: `sha256:${'3'.repeat(64)}`,
            bindings: [],
            selectedBinding: null,
            packageRuntimeBinding: null,
        },
        signal: new AbortController().signal,
        phase: 'before_dispatch',
        dispatchError: null,
        originInspection: null,
    };
}
