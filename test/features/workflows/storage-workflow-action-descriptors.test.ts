import assert from 'node:assert/strict';
import {test} from 'node:test';

import {stableSha256} from '../../../src/features/workflows/engine/common';
import {
    ENGINE_STORAGE_ACTION_DESCRIPTORS,
    ENGINE_STORAGE_ACTION_DESCRIPTOR_VERSION,
    STORAGE_ACTION_OPERATIONS,
    STORAGE_MUTATION_TOOL_METADATA,
    resolveEngineStorageActionDescriptor,
} from '../../../src/features/workflows/tools/storage-workflow-action-descriptors';

void test('all durable host mutations resolve to exact engine action descriptors', () => {
    const operations = Object.values(STORAGE_ACTION_OPERATIONS).sort();
    assert.equal(operations.length, 7);
    assert.equal(new Set(operations).size, operations.length);

    for (const operation of operations) {
        const runtime = resolveEngineStorageActionDescriptor(operation);
        assert.ok(runtime);
        assert.equal(runtime, ENGINE_STORAGE_ACTION_DESCRIPTORS[operation]);
        const metadata = STORAGE_MUTATION_TOOL_METADATA[operation];
        assert.equal(runtime.descriptor.namespace, 'storage');
        assert.equal(
            runtime.descriptor.descriptorVersion,
            ENGINE_STORAGE_ACTION_DESCRIPTOR_VERSION,
        );
        assert.equal(runtime.descriptor.operation, operation);
        assert.equal(metadata.name, operation);
        assert.equal(metadata.effect, 'mutation');
        assert.equal(metadata.idempotent, false);
        assert.deepEqual(metadata.surfaces, ['workflow']);
        assert.equal(metadata.approvalFloor, runtime.descriptor.requiredApproval);
        assert.equal(metadata.inputContractId, runtime.request.contractId);
        assert.equal(metadata.outputContractId, runtime.result.contractId);
        assert.equal(runtime.descriptor.requestContractId, runtime.request.contractId);
        assert.equal(runtime.descriptor.requestSchemaDigest, runtime.request.schemaDigest);
        assert.equal(runtime.descriptor.resultContractId, runtime.result.contractId);
        assert.equal(runtime.descriptor.resultSchemaDigest, runtime.result.schemaDigest);
        assert.equal(
            runtime.descriptor.descriptorDigest,
            stableSha256({
                namespace: runtime.descriptor.namespace,
                descriptorVersion: runtime.descriptor.descriptorVersion,
                operation: runtime.descriptor.operation,
                requestContractId: runtime.descriptor.requestContractId,
                requestSchemaDigest: runtime.descriptor.requestSchemaDigest,
                resultContractId: runtime.descriptor.resultContractId,
                resultSchemaDigest: runtime.descriptor.resultSchemaDigest,
                requiredApproval: runtime.descriptor.requiredApproval,
                requestBindingRef: runtime.descriptor.requestBindingRef,
            }),
        );
        assert.equal(
            runtime.admission.engineDescriptor?.descriptorDigest,
            runtime.descriptor.descriptorDigest,
        );
    }
});

void test('host mutation approval floors and binding refs stay fail-closed', () => {
    assert.equal(resolveEngineStorageActionDescriptor('storage.unknown'), null);
    assert.deepEqual(
        Object.fromEntries(Object.values(STORAGE_ACTION_OPERATIONS).map((operation) => [
            operation,
            resolveEngineStorageActionDescriptor(operation)?.descriptor.requiredApproval,
        ])),
        {
            [STORAGE_ACTION_OPERATIONS.create]: 'none',
            [STORAGE_ACTION_OPERATIONS.checkout]: 'none',
            [STORAGE_ACTION_OPERATIONS.installNpmDependencies]: 'none',
            [STORAGE_ACTION_OPERATIONS.runProjectCheck]: 'none',
            [STORAGE_ACTION_OPERATIONS.update]: 'none',
            [STORAGE_ACTION_OPERATIONS.commitAndPushRepository]: 'normal',
            [STORAGE_ACTION_OPERATIONS.delete]: 'critical',
        },
    );
    assert.deepEqual(
        resolveEngineStorageActionDescriptor(STORAGE_ACTION_OPERATIONS.checkout)?.descriptor
            .requestBindingRef,
        {path: ['source', 'connectionBindingRef'], required: false},
    );
    assert.deepEqual(
        resolveEngineStorageActionDescriptor(
            STORAGE_ACTION_OPERATIONS.commitAndPushRepository,
        )?.descriptor.requestBindingRef,
        {path: ['connectionBindingRef'], required: true},
    );
});
