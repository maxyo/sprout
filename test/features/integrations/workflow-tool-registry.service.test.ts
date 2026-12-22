import assert from 'node:assert/strict';
import {test} from 'node:test';

import {MetadataScanner, type DiscoveryService} from '@nestjs/core';
import type {InstanceWrapper} from '@nestjs/core/injector/instance-wrapper';
import {z} from 'zod';

import type {McpToolDefinition} from '../../../src/features/mcp/contracts/mcp-tool.types';
import {ToolRegistryService} from '../../../src/features/mcp/tools/tool-registry.service';
import {TeamModulePolicyService} from '../../../src/features/modules';
import type {StorageService} from '../../../src/features/storages/storage.service';
import type {PackageRuntimeBinding} from '../../../src/features/workflows/catalog/package-module-loader';
import type {
    StorageWorkflowProcessorService,
} from '../../../src/features/workflows/tools/storage-workflow-processor.service';
import type {
    StorageWorkflowMutationService,
} from '../../../src/features/workflows/tools/storage-workflow-mutation.service';
import {
    STORAGE_INSPECT_WORKSPACE_TOOL,
    STORAGE_READ_WORKSPACE_DIFF_TOOL,
    StorageWorkflowToolGroup,
} from '../../../src/features/workflows/tools/storage-workflow-tools.group';

const PACKAGE_TOOL_ID = 'package_echo';

void test('unified Tool registry exposes engine storage reads only on the workflow surface', async () => {
    const storageTools = new StorageWorkflowToolGroup(
        {} as StorageService,
        {} as StorageWorkflowProcessorService,
        {} as StorageWorkflowMutationService,
    );
    const registry = registryWith([storageTools]);

    await registry.onModuleInit();

    assert.deepEqual(registry.listAllNames(), [
        'storage_checkout',
        'storage_commit_and_push_repository',
        'storage_create',
        'storage_delete',
        STORAGE_INSPECT_WORKSPACE_TOOL,
        'storage_install_npm_dependencies',
        STORAGE_READ_WORKSPACE_DIFF_TOOL,
        'storage_run_project_check',
        'storage_update',
    ]);
    for (const name of registry.listAllNames()) {
        const tool = registry.byName(name);
        assert.ok(tool);
        assert.deepEqual(tool.surfaces, ['workflow']);
        assert.ok(tool.output);
        assert.throws(
            () => registry.byNames([name]),
            /not available on the agent surface/u,
        );
    }
});

void test('active package Tools resolve through their exact Tool binding', async () => {
    const registry = registryWith();
    await registry.onModuleInit();
    const binding = packageToolBinding();
    const definition = packageToolDefinition(['agent', 'workflow']);
    const receivedBindings: PackageRuntimeBinding[] = [];
    registry.setPackageDelegate({
        toolNames: () => [PACKAGE_TOOL_ID],
        activeToolBinding: (name) => name === PACKAGE_TOOL_ID ? binding : undefined,
        toolDefinition: (receivedBinding) => {
            receivedBindings.push(receivedBinding);
            return definition;
        },
    });

    const resolved = registry.byName(PACKAGE_TOOL_ID);
    assert.equal(resolved, definition);
    assert.deepEqual(receivedBindings, [binding]);
    assert.deepEqual(
        await resolved.handler({message: 'hello'}, {agentName: 'test'}),
        {echoed: 'hello'},
    );
    assert.deepEqual(registry.byNames([PACKAGE_TOOL_ID]), [definition]);
});

void test('retained package Tool bindings do not depend on the active catalog', async () => {
    const registry = registryWith();
    await registry.onModuleInit();
    const retainedBinding = packageToolBinding();
    const definition = packageToolDefinition(['workflow']);
    registry.setPackageDelegate({
        toolNames: () => [],
        activeToolBinding: () => undefined,
        toolDefinition: (receivedBinding) => {
            assert.equal(receivedBinding, retainedBinding);
            return definition;
        },
    });

    assert.equal(
        registry.byName(PACKAGE_TOOL_ID, retainedBinding),
        definition,
    );
    assert.equal(registry.byName(PACKAGE_TOOL_ID), undefined);
    assert.throws(
        () => registry.byNames([PACKAGE_TOOL_ID]),
        /is not registered/u,
    );
});

void test('package Tools cannot shadow a host Tool', async () => {
    const storageTools = new StorageWorkflowToolGroup(
        {} as StorageService,
        {} as StorageWorkflowProcessorService,
        {} as StorageWorkflowMutationService,
    );
    const registry = registryWith([storageTools]);
    await registry.onModuleInit();

    assert.throws(
        () => registry.setPackageDelegate({
            toolNames: () => [STORAGE_INSPECT_WORKSPACE_TOOL],
            activeToolBinding: () => undefined,
            toolDefinition: () => packageToolDefinition(['workflow']),
        }),
        /Duplicate MCP tool name "storage_inspect_workspace" across host and package runtime/u,
    );
});

function registryWith(groups: readonly object[] = []): ToolRegistryService {
    const wrappers = groups.map((instance) => (
        {instance} as unknown as InstanceWrapper
    ));
    const discovery = {
        getProviders: () => wrappers,
    } as unknown as DiscoveryService;
    return new ToolRegistryService(
        discovery,
        new MetadataScanner(),
        new TeamModulePolicyService(),
    );
}

function packageToolBinding(): PackageRuntimeBinding & Readonly<{kind: 'tool'}> {
    return Object.freeze({
        packageName: '@sprout/example',
        packageVersion: '2.0.0',
        artifactDigest: `sha256:${'a'.repeat(64)}`,
        kind: 'tool',
        id: PACKAGE_TOOL_ID,
        descriptorDigest: `sha256:${'b'.repeat(64)}`,
        handlerDigest: `sha256:${'c'.repeat(64)}`,
    });
}

function packageToolDefinition(
    surfaces: readonly ('agent' | 'workflow')[],
): McpToolDefinition {
    return {
        name: PACKAGE_TOOL_ID,
        description: 'Echo a value through a package Tool.',
        parameters: z.object({message: z.string()}).strict(),
        output: z.object({echoed: z.string()}).strict(),
        effect: 'read',
        idempotent: true,
        surfaces,
        annotations: {readOnlyHint: true},
        handler: async (input) => {
            const parsed = z.object({message: z.string()}).strict().parse(input);
            return {echoed: parsed.message};
        },
    };
}
