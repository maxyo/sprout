import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
    SproutRepositoryAuthRequestSchema,
    SproutRepositoryAuthResultSchema,
    type SproutIntegration,
} from '@sprout/sdk';
import {z} from 'zod';

import type {IntegrationCredentialService} from '../../../src/features/identity/auth/integration-credential.service';
import type {
    LoadedPackageDescriptor,
    LoadedPackageModule,
} from '../../../src/features/workflows/catalog/package-module-loader';
import type {
    PackageRuntimeRegistryService,
} from '../../../src/features/workflows/catalog/package-runtime-registry.service';
import {
    workflowIntegrationBindingRef,
    WorkflowEngineIntegrationCredentialBindingSchema,
} from '../../../src/features/workflows/engine/action-admission';
import {stableSha256} from '../../../src/features/workflows/engine/common';
import {
    PackageRuntimeBridgeService,
} from '../../../src/features/workflows/runtime/package-runtime-bridge.service';

const ZERO_DIGEST = `sha256:${'0'.repeat(64)}`;
const CONFIG = {baseUrl: 'https://gitlab.example.test'};
const CONFIG_SCHEMA = z.object({baseUrl: z.url()}).strict();
const CREDENTIAL_SCHEMA = z.object({
    authType: z.string(),
    accessToken: z.string(),
    refreshToken: z.null(),
    expiresAt: z.null(),
    accountId: z.string().nullable(),
    scopes: z.string().nullable(),
}).strict();
// The binding revision is the config schema digest; a connection's config value
// no longer takes part in it.
const PACKAGE_BINDING = {
    packageName: '@sprout/scm',
    packageVersion: '1.0.0',
    credentialSchemaVersion: 1,
    configRevision: ZERO_DIGEST,
} as const;

void test('repository auth request accepts only credential-free exact HTTPS URLs', () => {
    assert.equal(SproutRepositoryAuthRequestSchema.safeParse({
        repositoryUrl: 'https://gitlab.example.test/group/project.git',
    }).success, true);
    for (const repositoryUrl of [
        'http://gitlab.example.test/group/project.git',
        'https://oauth2:secret@gitlab.example.test/group/project.git',
        'https://gitlab.example.test/group/project.git?token=secret',
        'https://gitlab.example.test/group/project.git#secret',
    ]) {
        assert.equal(
            SproutRepositoryAuthRequestSchema.safeParse({repositoryUrl}).success,
            false,
        );
    }
});

void test('repository auth invokes the exact retained package connector with bound credential', async () => {
    const observed: unknown[] = [];
    const loaded = integrationDescriptor(observed);
    const module = integrationModule(loaded);
    const binding = workflowBinding();
    const runtime = {
        retainedIntegrationCandidates(
            packageName: string,
            packageVersion: string,
            provider: string,
        ) {
            observed.push({packageName, packageVersion, provider});
            return [loaded];
        },
        integration() {
            throw new Error('Active integration fallback must not be used.');
        },
        resolveExactModule() {
            return module;
        },
    } as unknown as PackageRuntimeRegistryService;
    const credentials = {
        resolveBoundCredential: (request: {binding: unknown}) => {
            assert.deepEqual(request.binding, binding);
            return Promise.resolve({
                ...binding,
                accessToken: 'ephemeral-secret',
                isUserOwned: true,
                integrationConfig: CONFIG,
            });
        },
    } as unknown as IntegrationCredentialService;
    const bridge = packageBridge(runtime, credentials);

    const result = await bridge.resolveRepositoryAuth({
        binding,
        callerUserId: 'user-1',
        workflowName: 'storage-auth-test',
        repositoryUrl: 'https://gitlab.example.test/group/project.git',
        signal: new AbortController().signal,
    });

    assert.deepEqual(result, {
        kind: 'git_http',
        username: 'oauth2',
        password: 'ephemeral-secret',
    });
    assert.deepEqual(observed[0], {
        packageName: '@sprout/scm',
        packageVersion: '1.0.0',
        provider: 'gitlab',
    });
    assert.deepEqual(observed.at(-1), {
        repositoryUrl: 'https://gitlab.example.test/group/project.git',
        provider: 'gitlab',
        connectionRef: binding.bindingRef,
        credential: 'ephemeral-secret',
    });
});

void test('repository auth rejects a stale retained config binding before credential resolution', async () => {
    let credentialCalls = 0;
    const loaded = integrationDescriptor([]);
    const runtime = {
        retainedIntegrationCandidates() {
            return [loaded];
        },
        integration() {
            throw new Error('Active integration fallback must not be used.');
        },
    } as unknown as PackageRuntimeRegistryService;
    const credentials = {
        resolveBoundCredential() {
            credentialCalls += 1;
            return Promise.reject(new Error('Credential resolution must not be reached.'));
        },
    } as unknown as IntegrationCredentialService;
    const bridge = packageBridge(runtime, credentials);
    const exact = workflowBinding();
    const staleIdentity = {
        ...exact,
        packageBinding: {
            ...exact.packageBinding,
            configRevision: stableSha256('stale-config'),
        },
    };
    const stale = WorkflowEngineIntegrationCredentialBindingSchema.parse({
        ...staleIdentity,
        bindingRef: workflowIntegrationBindingRef(staleIdentity),
    });

    await assert.rejects(
        bridge.resolveRepositoryAuth({
            binding: stale,
            callerUserId: 'user-1',
            workflowName: 'storage-auth-test',
            repositoryUrl: 'https://gitlab.example.test/group/project.git',
            signal: new AbortController().signal,
        }),
        /exact retained integration package binding/iu,
    );
    assert.equal(credentialCalls, 0);
});

function integrationDescriptor(
    observed: unknown[],
): LoadedPackageDescriptor<SproutIntegration> {
    const descriptor = {
        kind: 'integration',
        id: 'gitlab',
        label: 'GitLab',
        capabilities: {repositoryAuth: true},
        config: CONFIG_SCHEMA,
        credential: CREDENTIAL_SCHEMA,
        credentialSchemaVersion: 1,
        configSecretFields: [],
        credentialSecretFields: ['accessToken'],
        connector: {
            resolveRepositoryAuth(rawRequest: unknown, context: {
                integration: {
                    provider: string;
                    credential: {accessToken: string};
                    connection: {ref: string};
                };
            }) {
                const request = SproutRepositoryAuthRequestSchema.parse(rawRequest);
                observed.push({
                    repositoryUrl: request.repositoryUrl,
                    provider: context.integration.provider,
                    connectionRef: context.integration.connection.ref,
                    credential: context.integration.credential.accessToken,
                });
                return SproutRepositoryAuthResultSchema.parse({
                    kind: 'git_http',
                    username: 'oauth2',
                    password: context.integration.credential.accessToken,
                });
            },
        },
    } as unknown as SproutIntegration;
    return {
        packageName: '@sprout/scm',
        packageVersion: '1.0.0',
        artifactDigest: ZERO_DIGEST,
        descriptorDigest: ZERO_DIGEST,
        handlerDigest: ZERO_DIGEST,
        binding: {
            packageName: '@sprout/scm',
            packageVersion: '1.0.0',
            artifactDigest: ZERO_DIGEST,
            kind: 'integration',
            id: 'gitlab',
            descriptorDigest: ZERO_DIGEST,
            handlerDigest: ZERO_DIGEST,
        },
        descriptor,
        schemas: {},
        connectionPackageBinding: {
            packageName: '@sprout/scm',
            packageVersion: '1.0.0',
            credentialSchemaVersion: 1,
            configRevision: ZERO_DIGEST,
        },
    } as unknown as LoadedPackageDescriptor<SproutIntegration>;
}

function integrationModule(
    loaded: LoadedPackageDescriptor<SproutIntegration>,
): LoadedPackageModule {
    return {
        packageName: '@sprout/scm',
        packageVersion: '1.0.0',
        dependencies: [],
        artifactDigest: ZERO_DIGEST,
        artifactBase64: '',
        descriptorDigest: ZERO_DIGEST,
        handlerDigest: ZERO_DIGEST,
        handlerRuntime: 'live_nest',
        definition: {
            sdk: '*',
            integrations: [loaded.descriptor],
        },
        descriptors: [loaded],
    } as unknown as LoadedPackageModule;
}

// The read-only Tool path resolves its integration through the bound-credential
// context rather than through an explicit ref, and it must still hand the package
// the binding digest — a later mutation is checked against exactly that value.
void test('a read-only integration invocation carries the same binding digest as a mutation', async () => {
    const observed: unknown[] = [];
    const loaded = integrationDescriptor(observed);
    const module = integrationModule(loaded);
    const binding = workflowBinding();
    const runtime = {
        retainedIntegrationCandidates: () => [loaded],
        integration: () => {
            throw new Error('Active integration fallback must not be used.');
        },
        resolveExactModule: () => module,
    } as unknown as PackageRuntimeRegistryService;
    const credentials = {
        resolveBoundCredential: () => Promise.resolve({
            // The real service returns a resolved credential, which carries no
            // workflow alias — so the ref cannot be recomputed from it here.
            ...resolvedCredentialOf(binding),
            accessToken: 'ephemeral-secret',
            isUserOwned: true,
            integrationConfig: CONFIG,
        }),
    } as unknown as IntegrationCredentialService;
    const bridge = packageBridge(runtime, credentials) as unknown as {
        resolveBoundIntegration(
            binding: unknown,
            callerUserId: string,
            workflowName: string,
        ): Promise<{connection: {ref: string}}>;
    };

    const invocation = await bridge.resolveBoundIntegration(
        binding,
        'user-1',
        'review',
    );

    assert.equal(invocation.connection.ref, binding.bindingRef);
    assert.match(invocation.connection.ref, /^sha256:[a-f0-9]{64}$/u);
    assert.notEqual(invocation.connection.ref, binding.connectionReference.connectionRef);
});

function resolvedCredentialOf(
    binding: ReturnType<typeof workflowBinding>,
): Omit<ReturnType<typeof workflowBinding>, 'workflowAlias' | 'bindingRef'> {
    const {workflowAlias: _alias, bindingRef: _ref, ...resolved} = binding;
    return resolved;
}

function workflowBinding() {
    const identity = {
        // A workflow alias distinct from the provider is what makes the digest
        // unreproducible from the resolved credential alone.
        workflowAlias: 'source',
        provider: 'gitlab',
        connectionId: 'connection-1',
        connectionReference: {
            provider: 'gitlab',
            scope: {kind: 'user', id: 'user-1'},
            connectionRef: 'gitlab-primary',
        },
        packageBinding: PACKAGE_BINDING,
        credentialRevision: '2026-07-29T10:00:00.000Z',
        credentialDigest: stableSha256('credential'),
        credentialOwnerUserId: 'user-1',
        audit: {
            source: 'user',
            provider: 'gitlab',
            ownerUserId: 'user-1',
        },
        authType: 'oauth',
        accountId: 'oauth2',
        scopes: null,
    } as const;
    return WorkflowEngineIntegrationCredentialBindingSchema.parse({
        ...identity,
        bindingRef: workflowIntegrationBindingRef(identity),
    });
}

function packageBridge(
    runtime: PackageRuntimeRegistryService,
    credentials: IntegrationCredentialService,
): PackageRuntimeBridgeService {
    const unused = {} as never;
    return new PackageRuntimeBridgeService(
        runtime,
        unused,
        credentials,
        unused,
        unused,
        unused,
        unused,
        unused,
        unused,
    );
}
