import assert from 'node:assert/strict';
import {test} from 'node:test';
import {MODULE_METADATA} from '@nestjs/common/constants';
import {DiscoveryModule, MetadataScanner, type DiscoveryService} from '@nestjs/core';
import {SproutWorkflowFailureError} from '@sprout/sdk/package';
import {
    WorkflowInputValidator,
    WorkflowInputValidatorFailureError,
    WorkflowInputValidatorUnavailableError,
} from '../../../src/features/workflows/validators/workflow-input-validator.decorator';
import {
    WorkflowInputValidatorRegistryService,
} from '../../../src/features/workflows/validators/workflow-input-validator-registry.service';
import type {WorkflowValue} from '../../../src/features/workflows/engine/common';
import type {PackageRuntimeBinding} from '../../../src/features/workflows/catalog/package-module-loader';
import {WorkflowHostToolsModule} from '../../../src/features/workflows/tools/workflow-host-tools.module';

class NormalizingInputValidators {
    @WorkflowInputValidator({name: 'example.normalize'})
    normalize(input: WorkflowValue): WorkflowValue {
        assert.equal(
            input !== null && typeof input === 'object' && !Array.isArray(input),
            true,
        );
        return {...input as Record<string, WorkflowValue>, normalized: true};
    }
}

class ObservingInputValidators {
    @WorkflowInputValidator({name: 'example.observe'})
    observe(): void {}
}

class DuplicateInputValidators {
    @WorkflowInputValidator({name: 'example.normalize'})
    normalize(input: WorkflowValue): WorkflowValue {
        return input;
    }
}

function registryWith(
    instances: object[],
): WorkflowInputValidatorRegistryService {
    const wrappers = instances.map((instance) => ({instance}));
    const discovery = {getProviders: () => wrappers} as unknown as DiscoveryService;
    const registry = new WorkflowInputValidatorRegistryService(
        discovery,
        new MetadataScanner(),
    );
    registry.reload();
    return registry;
}

void test('workflow host tools module provides Nest discovery dependencies', () => {
    const imports = Reflect.getMetadata(
        MODULE_METADATA.IMPORTS,
        WorkflowHostToolsModule,
    ) as readonly unknown[] | undefined;

    assert.equal(imports?.includes(DiscoveryModule), true);
});

void test('workflow input validator registry discovers validators and returns normalized JSON', async () => {
    const registry = registryWith([
        new ObservingInputValidators(),
        new NormalizingInputValidators(),
    ]);

    assert.deepEqual(registry.listNames(), [
        'example.normalize',
        'example.observe',
    ]);
    assert.equal(registry.has('example.normalize'), true);
    assert.deepEqual(
        await registry.validate('example.normalize', {task: 'inspect'}),
        {task: 'inspect', normalized: true},
    );
    assert.deepEqual(
        await registry.validate('example.observe', {task: 'inspect'}),
        {task: 'inspect'},
    );
});

void test('workflow input validator registry fails closed on duplicate and unknown names', async () => {
    assert.throws(
        () => registryWith([
            new NormalizingInputValidators(),
            new DuplicateInputValidators(),
        ]),
        /Duplicate workflow input validator name "example\.normalize"/u,
    );

    const registry = registryWith([]);
    await assert.rejects(
        registry.validate('example.missing', null),
        (error: unknown) =>
            error instanceof WorkflowInputValidatorUnavailableError
            && error.validatorName === 'example.missing',
    );
});

void test('workflow input validator registry preserves typed package validator failures', async () => {
    const registry = registryWith([]);
    const binding: PackageRuntimeBinding = {
        packageName: '@sprout/core',
        packageVersion: '1.0.0',
        artifactDigest: 'sha256:artifact',
        kind: 'validator',
        id: 'classification.classifyTaskInputBinding',
        descriptorDigest: 'sha256:descriptor',
        handlerDigest: 'sha256:handler',
    };
    registry.setPackageDelegate({
        validatorNames: () => [binding.id],
        activeValidatorBinding: (name) => (name === binding.id ? binding : undefined),
        async validateInput(receivedBinding, input) {
            assert.deepEqual(receivedBinding, binding);
            assert.deepEqual(input, {task: 'inspect'});
            throw new SproutWorkflowFailureError(
                'Task classification input does not match its strict contract.',
                {
                    kind: 'input_validation',
                    code: 'classify_task.input_binding_invalid',
                    retryable: false,
                    sideEffectState: 'none',
                },
            );
        },
    });

    await assert.rejects(
        registry.validate(binding.id, {task: 'inspect'}),
        (error: unknown) =>
            error instanceof WorkflowInputValidatorFailureError
            && error.code === 'classify_task.input_binding_invalid'
            && error.message === 'Task classification input does not match its strict contract.',
    );
});
