import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {
    IntegrationConnectionPackageBinding,
    SproutIntegration,
} from '@sprout/sdk';
import {z} from 'zod';
import type {
    LoadedPackageDescriptor,
    PackageModuleRegistries,
} from '../../../src/features/workflows/catalog/package-module-loader';
import {
    createExactPackageModuleZodContractRegistry,
} from '../../../src/features/workflows/catalog/package-module-loader';
import {
    PackageRuntimeRegistryService,
} from '../../../src/features/workflows/catalog/package-runtime-registry.service';
import {
    PackageRuntimeBridgeService,
} from '../../../src/features/workflows/runtime/package-runtime-bridge.service';

const SHA256_ZERO = `sha256:${'0'.repeat(64)}`;

const EXAMPLE_CONFIG_SCHEMA = z.object({
    url: z.url(),
    httpTimeoutMs: z.number().int().positive(),
    readRetry: z.object({
        maxAttempts: z.number().int().positive(),
        initialDelayMs: z.number().int().nonnegative(),
        maxDelayMs: z.number().int().nonnegative(),
        backoffMultiplier: z.number().positive(),
        jitterRatio: z.number().min(0).max(1),
    }).strict(),
    webhookToken: z.string().min(1),
}).strict();

const registries = packageRegistries();

// What the package declared for its config schema, before the bridge sees it.
function declaredConfigRevision(): string {
    const descriptor = [...registries.integrations.values()].find(
        (candidate) => candidate.descriptor.id === 'example',
    );
    assert.ok(descriptor?.connectionPackageBinding);
    return descriptor.connectionPackageBinding.configRevision;
}

// The binding revision digests the integration's config *schema*. The host holds
// no config value at all any more — a connection owns it — so the revision only
// moves when the config shape changes, which is what forces a reconnect.
void test(
    'package integration binding revision is the digest of the config schema',
    () => {
        const binding = packageBinding();

        assert.match(binding.configRevision, /^sha256:[a-f0-9]{64}$/u);
        assert.equal(binding.configRevision, declaredConfigRevision());
        assert.equal(packageBinding().configRevision, binding.configRevision);
    },
);

void test(
    'package integration binding carries no config value and no secret',
    () => {
        const serialized = JSON.stringify(packageBinding());

        assert.doesNotMatch(serialized, /example-webhook-secret/u);
        assert.doesNotMatch(serialized, /example\.example\.test/u);
    },
);

function packageBinding(): IntegrationConnectionPackageBinding {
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
    const registration = bridge.integrationRegistrations()
        .find(({id}) => id === 'example');
    assert.ok(registration);
    assert.ok(registration.packageBinding);
    return registration.packageBinding;
}

function packageRegistries(): PackageModuleRegistries {
    const descriptor = Object.freeze({
        kind: 'integration',
        id: 'example',
        label: 'Example',
        config: EXAMPLE_CONFIG_SCHEMA,
        credential: z.object({accessToken: z.string().min(1)}).strict(),
        credentialSchemaVersion: 1,
        configSecretFields: Object.freeze(['webhookToken']),
        credentialSecretFields: Object.freeze(['accessToken']),
        entities: Object.freeze([]),
        relations: Object.freeze([]),
        connector: Object.freeze({}),
    }) satisfies SproutIntegration;
    const binding = Object.freeze({
        packageName: '@sprout/example',
        packageVersion: '1.0.0',
        artifactDigest: SHA256_ZERO,
        kind: 'integration',
        id: 'example',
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
        schemas: Object.freeze({}),
        connectionPackageBinding: Object.freeze({
            packageName: binding.packageName,
            packageVersion: binding.packageVersion,
            credentialSchemaVersion: descriptor.credentialSchemaVersion,
            configRevision: SHA256_ZERO,
        }),
    }) as unknown as LoadedPackageDescriptor<SproutIntegration>;
    return Object.freeze({
        modules: Object.freeze([]),
        contracts: new Map(),
        entities: new Map(),
        relations: new Map(),
        validators: new Map(),
        integrations: new Map([[descriptor.id, loaded]]),
        tools: new Map(),
        webhooks: new Map(),
        triggers: new Map(),
        zodContracts: createExactPackageModuleZodContractRegistry([]),
        activationDigest: SHA256_ZERO,
    });
}
