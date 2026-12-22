import assert from 'node:assert/strict';
import path from 'node:path';
import {test} from 'node:test';
import {
    materializePackageModuleRegistries,
    selectExecutablePackageModuleArtifacts,
    snapshotPackageModuleArtifact,
} from '../../../src/features/workflows/catalog/package-module-loader';
import {
    loadWorkflowPackage,
} from '../../../src/features/workflows/catalog/workflow-package-discovery';
import {buildMcpToolInputSchema} from '../../../src/features/mcp/server/mcp-tool-input-schema';

const CORE_PACKAGE_ROOT = path.resolve('packages/core');
const SCM_PACKAGE_ROOT = path.resolve('packages/scm');

void test('@sprout/scm materializes through the generic host catalog', () => {
    const core = loadWorkflowPackage(CORE_PACKAGE_ROOT);
    const scm = loadWorkflowPackage(SCM_PACKAGE_ROOT);
    const registries = materializePackageModuleRegistries([core, scm]);
    const loaded = registries.modules.find(({packageName}) =>
        packageName === '@sprout/scm'
    );
    assert.ok(loaded);
    assert.deepEqual(loaded.definition.requiredHostCapabilities, [
        'integration.http',
    ]);
    assert.equal(loaded.definition.tools.length, 46);
    assert.equal(registries.integrations.has('gitlab'), true);
    const approve = registries.tools.get('approve_merge_request')?.descriptor;
    assert.ok(approve);
    assert.equal(approve.effect, 'mutation');
    assert.equal(approve.approvalFloor, 'critical');
    assert.deepEqual(approve.surfaces, ['agent', 'workflow']);
    assert.ok(approve.input);
    const approveInputSchema = buildMcpToolInputSchema({
        name: approve.id,
        description: approve.description ?? approve.id,
        parameters: approve.input,
        handler: async () => ({status: 'applied'}),
    }, undefined);
    assert.equal(approveInputSchema.type, 'object');
    assert.deepEqual(approveInputSchema.properties, {});
    assert.equal(Array.isArray(approveInputSchema.oneOf), true);
    assert.deepEqual(
        (approveInputSchema.oneOf as ReadonlyArray<Record<string, unknown>>)[1]?.required,
        ['repository', 'pullRequestNumber', 'mode', 'expectedHeadSha'],
    );

    const read = registries.tools.get('get_pull_request');
    assert.ok(read);
    assert.equal(read.descriptor.effect, 'read');
    assert.deepEqual(read.descriptor.surfaces, ['agent', 'workflow']);

    const executableArtifacts = selectExecutablePackageModuleArtifacts(
        registries.modules.map(snapshotPackageModuleArtifact),
        [read.binding],
        [],
    );
    assert.deepEqual(
        executableArtifacts.map(({packageName}) => packageName).sort(),
        ['@sprout/core', '@sprout/scm'],
    );
});
