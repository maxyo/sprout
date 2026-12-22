import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {
    McpToolContext,
    SproutIntegration,
    SproutTool,
    SproutWebhook,
} from '@sprout/sdk';
import {z} from 'zod';
import {
    snapshotPackageModuleArtifact,
    type LoadedPackageDescriptor,
    type LoadedPackageModule,
    type PackageModuleRegistries,
} from '../../../src/features/workflows/catalog/package-module-loader';
import {
    PackageRuntimeRegistryService,
} from '../../../src/features/workflows/catalog/package-runtime-registry.service';
import {
    materializePackageZodSchema,
    syntheticPackageSchemaId,
} from '../../../src/features/workflows/catalog/package-schema-materialization';
import {ZodContractRegistry} from '../../../src/features/workflows/engine/zod-contract-registry';
import {
    PackageHostCapabilityRegistry,
    type PackageHostCapabilityInvocation,
} from '../../../src/features/workflows/runtime/package-host-capability-registry.service';
import {
    PackageRuntimeBridgeService,
    type ActivePackageModuleCapability,
} from '../../../src/features/workflows/runtime/package-runtime-bridge.service';

const SHA256_ZERO = `sha256:${'0'.repeat(64)}`;
const PACKAGE_SECRET = 'package-config-must-stay-private';
const INTEGRATION_SECRET = 'integration-config-must-stay-private';
const CREDENTIAL_SECRET = 'credential-must-stay-private';

void test('host capability registry exposes only adapter-declared invocation context', async () => {
    const registry = new PackageHostCapabilityRegistry();
    registry.register({
        capability: 'test.failure',
        contextAccess: {},
        async invoke(invocation) {
            throw new Error(JSON.stringify(invocation));
        },
    });
    const raw = {
        packageName: '@sprout/test',
        packageVersion: '1.0.0',
        capability: 'test.failure',
        operation: 'fail',
        input: {},
        signal: new AbortController().signal,
        principal: {userId: PACKAGE_SECRET, teamId: null},
        execution: {
            runId: INTEGRATION_SECRET,
            rootWorkflowRunId: 'root',
            workflowName: 'test',
            stepId: 'step',
            catalogSnapshotId: 'catalog',
            stepAttemptId: 1,
            context: {},
        },
        packageConfig: {token: PACKAGE_SECRET},
        packageCredential: {token: CREDENTIAL_SECRET},
        integration: {
            provider: 'test',
            config: {token: INTEGRATION_SECRET},
        },
    } as unknown as PackageHostCapabilityInvocation;

    await assert.rejects(
        registry.invoke(raw),
        (error: unknown) => {
            assert.ok(error instanceof Error);
            assert.doesNotMatch(error.message, new RegExp(PACKAGE_SECRET, 'u'));
            assert.doesNotMatch(error.message, new RegExp(INTEGRATION_SECRET, 'u'));
            assert.doesNotMatch(error.message, new RegExp(CREDENTIAL_SECRET, 'u'));
            return true;
        },
    );
});

void test('package bridge keeps secrets in handler context but projects host capability config', async () => {
    const registries = packageRegistries(true);
    const runtime = new PackageRuntimeRegistryService();
    const capabilities = new PackageHostCapabilityRegistry();
    let captured: PackageHostCapabilityInvocation | null = null;
    capabilities.register({
        capability: 'test.capture',
        contextAccess: {
            packageConfig: true,
            integration: true,
        },
        async invoke(invocation) {
            captured = invocation;
            return {ok: true};
        },
    });
    const config = packageConfig();
    const unusedDependency = {} as never;
    const packageNames = {assertPackageNamesAvailable(): void {}} as never;
    const bridge = new PackageRuntimeBridgeService(
        runtime,
        capabilities,
        unusedDependency,
        packageNames,
        packageNames,
        packageNames,
        {activate(): void {}} as never,
        {register(): void {}} as never,
        {record(): void {}} as never,
    );
    assert.throws(
        () => bridge.preflight(registries, {
            '@sprout/test': {...config, endpoint: 'not-a-url'},
        }),
        /Package "@sprout\/test" invocation config is invalid/u,
    );
    bridge.activate(registries, {'@sprout/test': config});
    const webhook = registries.webhooks.get('test.webhook');
    assert.ok(webhook);
    const context = bridge.webhookContext(
        webhook,
        new AbortController().signal,
        {connectionRef: 'connection-1', config},
    );

    assert.deepEqual(context.package.config, config);
    assert.deepEqual(context.integration?.config, config);
    assert.equal(context.integration?.connection.ref, 'connection-1');
    await context.host.invoke({
        capability: 'test.capture',
        operation: 'capture',
        input: {},
    });

    assert.ok(captured !== null);
    const serialized = JSON.stringify(captured);
    assert.match(serialized, /https:\/\/service\.example\.test/u);
    assert.doesNotMatch(serialized, new RegExp(PACKAGE_SECRET, 'u'));
    assert.doesNotMatch(serialized, new RegExp(INTEGRATION_SECRET, 'u'));
    assert.doesNotMatch(serialized, new RegExp(CREDENTIAL_SECRET, 'u'));
});

void test('package integration setup supplies validated config to host capabilities', async () => {
    let captured: PackageHostCapabilityInvocation | null = null;
    const connector: SproutIntegration['connector'] = {
        async validatePat(input, context) {
            await context.host.invoke({
                capability: 'test.capture',
                operation: 'capture',
                input: {},
            });
            return {
                authType: 'pat_bearer',
                accessToken: input,
                refreshToken: null,
                expiresAt: null,
                scopes: null,
                accountId: null,
            };
        },
    };
    const registries = packageRegistries(false, undefined, connector);
    const runtime = new PackageRuntimeRegistryService();
    const capabilities = new PackageHostCapabilityRegistry();
    capabilities.register({
        capability: 'test.capture',
        contextAccess: {integration: true},
        async invoke(invocation) {
            captured = invocation;
            return {ok: true};
        },
    });
    const unusedDependency = {} as never;
    const packageNames = {assertPackageNamesAvailable(): void {}} as never;
    const bridge = new PackageRuntimeBridgeService(
        runtime,
        capabilities,
        unusedDependency,
        packageNames,
        packageNames,
        packageNames,
        {activate(): void {}} as never,
        {register(): void {}} as never,
        {record(): void {}} as never,
    );
    bridge.activate(registries);
    const registration = bridge.integrationRegistrations().find(({id}) => id === 'test');
    assert.ok(registration?.connector.validatePat);

    await registration.connector.validatePat('pat-value', packageConfig());

    assert.deepEqual((captured as PackageHostCapabilityInvocation | null)?.integration, {
        provider: 'test',
        config: {endpoint: 'https://service.example.test'},
    });
});

void test('durable package MCP tools retain their admitted config after activation changes', async () => {
    const observedEndpoints: string[] = [];
    const observedOrigins: string[] = [];
    const tool = Object.freeze({
        kind: 'tool',
        id: 'test.read',
        description: 'Read the admitted package endpoint.',
        effect: 'read',
        idempotent: true,
        surfaces: Object.freeze(['agent', 'workflow'] as const),
        visibility: {allowedWorkflows: Object.freeze(['test.workflow'])},
        input: z.object({}).strict(),
        output: z.object({endpoint: z.string()}).strict(),
        handler(_input, context) {
            const config = z.object({endpoint: z.string()}).passthrough().parse(
                context.package.config,
            );
            observedEndpoints.push(config.endpoint);
            observedOrigins.push(context.origin.kind);
            return {endpoint: config.endpoint};
        },
    }) satisfies SproutTool;
    const registries = packageRegistries(true, tool);
    const runtime = new PackageRuntimeRegistryService();
    const capabilities = new PackageHostCapabilityRegistry();
    capabilities.register({
        capability: 'test.capture',
        contextAccess: {},
        invoke: () => Promise.resolve(null),
    });
    const unusedDependency = {} as never;
    const packageNames = {assertPackageNamesAvailable(): void {}} as never;
    const bridge = new PackageRuntimeBridgeService(
        runtime,
        capabilities,
        unusedDependency,
        packageNames,
        packageNames,
        packageNames,
        {activate(): void {}} as never,
        {register(): void {}} as never,
        {record(): void {}} as never,
    );
    const admitted = bridge.preflight(registries, {
        '@sprout/test': {
            ...packageConfig(),
            endpoint: 'https://original.example.test',
        },
    });
    bridge.activatePrepared(admitted);
    const loadedTool = registries.tools.get(tool.id);
    assert.ok(loadedTool);
    const definition = bridge.toolDefinition(loadedTool.binding);

    bridge.activate(registries, {
        '@sprout/test': {
            ...packageConfig(),
            endpoint: 'https://changed.example.test',
        },
    });
    const durableContext: McpToolContext = {
        origin: {kind: 'agent', agentName: 'test-agent'},
        agentName: 'test-agent',
        workflowRun: {
            id: 'run-1',
            workflowName: 'test.workflow',
            packageInvocationConfigs: admitted.packageInvocationConfigs,
        },
    };
    assert.deepEqual(
        await definition.handler({}, durableContext),
        {endpoint: 'https://original.example.test'},
    );
    assert.deepEqual(
        await definition.handler({}, {
            origin: {kind: 'agent', agentName: 'test-agent'},
            agentName: 'test-agent',
        }),
        {endpoint: 'https://changed.example.test'},
    );
    assert.deepEqual(
        await bridge.runReadTool(
            {...loadedTool.binding, kind: 'tool'},
            {},
            {
                runId: 'run-1',
                context: {userId: 'user-1'},
                signal: new AbortController().signal,
                nodeId: 'read',
                runStartedAt: '2026-08-13T12:00:00.000Z',
                workflow: {
                    agents: {},
                    workflowName: 'test.workflow',
                    engineBinding: {
                        catalogSnapshotId: 'catalog-1',
                        stepAttemptId: 1,
                        packageModuleArtifacts: [
                            snapshotPackageModuleArtifact(registries.modules[0]),
                        ],
                        packageInvocationConfigs: admitted.packageInvocationConfigs,
                    },
                },
            },
            new Map(),
        ),
        {endpoint: 'https://original.example.test'},
    );
    await assert.rejects(
        definition.handler({}, {
            origin: {kind: 'agent', agentName: 'test-agent'},
            agentName: 'test-agent',
            workflowRun: {
                id: 'run-2',
                workflowName: 'test.workflow',
            },
        }),
        /requires one exact invocation config snapshot/u,
    );
    await assert.rejects(
        definition.handler({}, {
            origin: {kind: 'agent', agentName: 'test-agent'},
            agentName: 'test-agent',
            workflowRun: {
                id: 'run-3',
                workflowName: 'test.workflow',
                packageInvocationConfigs: admitted.packageInvocationConfigs.map(
                    (snapshot) => ({
                        ...snapshot,
                        artifactDigest: `sha256:${'9'.repeat(64)}`,
                    }),
                ),
            },
        }),
        /requires one exact invocation config snapshot/u,
    );
    assert.deepEqual(observedEndpoints, [
        'https://original.example.test',
        'https://changed.example.test',
        'https://original.example.test',
    ]);
    assert.deepEqual(observedOrigins, ['agent', 'agent', 'workflow']);
});

void test('read-only package MCP tools retain every required integration', () => {
    const tool = Object.freeze({
        kind: 'tool',
        id: 'test.cross-provider-read',
        description: 'Read data using two admitted providers.',
        effect: 'read',
        idempotent: true,
        surfaces: Object.freeze(['agent', 'workflow'] as const),
        integrationIds: Object.freeze(['gitlab', 'jira'] as const),
        input: z.object({}).strict(),
        output: z.object({ok: z.boolean()}).strict(),
        handler: () => ({ok: true}),
    }) satisfies SproutTool;
    const registries = packageRegistries(false, tool);
    const runtime = new PackageRuntimeRegistryService();
    runtime.activate(registries);
    const bridge = capabilityBridge(
        runtime,
        {register(): void {}},
        {record(): void {}},
    );
    const loaded = registries.tools.get(tool.id);
    assert.ok(loaded);

    const definition = bridge.toolDefinition(loaded.binding);

    assert.equal(definition.requiredIntegration, undefined);
    assert.deepEqual(definition.requiredIntegrations, ['gitlab', 'jira']);
});

void test('package capability snapshot commits with runtime publication and audits removal once', async () => {
    const current = packageRegistries();
    const empty = emptyRegistries();
    const workflows = [{
        packageName: '@sprout/test',
        workflowName: 'test.workflow',
    }] as const;
    const runtime = new PackageRuntimeRegistryService();
    const additions: string[] = [];
    const removals: string[] = [];
    const bridge = capabilityBridge(
        runtime,
        {
            register(ref: ActivePackageModuleCapability) {
                assert.ok(
                    bridge.activeModuleCapabilitySnapshot()
                        .some((candidate) => candidate.capability === ref.capability),
                );
                additions.push(ref.capability);
            },
        },
        {
            record(ref: ActivePackageModuleCapability) {
                assert.ok(
                    bridge.activeModuleCapabilitySnapshot()
                        .every((candidate) => candidate.capability !== ref.capability),
                );
                removals.push(ref.capability);
            },
        },
    );

    runtime.activate(current);
    bridge.commitPublishedCapabilities(current, workflows);
    assert.deepEqual(additions, ['test', 'test.webhook', 'test.workflow']);
    assert.deepEqual(
        bridge.activeModuleCapabilitySnapshot().map(({capability}) => capability),
        ['test', 'test.webhook', 'test.workflow'],
    );

    const prepared = runtime.prepare(empty);
    await assert.rejects(
        runtime.publishPrepared(
            prepared,
            () => Promise.reject(new Error('catalog activation failed')),
            (registries) => {
                bridge.commitPublishedCapabilities(registries);
            },
        ),
        /catalog activation failed/u,
    );
    assert.deepEqual(
        bridge.activeModuleCapabilitySnapshot().map(({capability}) => capability),
        ['test', 'test.webhook', 'test.workflow'],
    );
    assert.deepEqual(removals, []);

    await runtime.publishPrepared(
        prepared,
        () => Promise.resolve('activated'),
        (registries) => {
            bridge.commitPublishedCapabilities(registries);
        },
    );
    assert.deepEqual(bridge.activeModuleCapabilitySnapshot(), []);
    assert.deepEqual(removals, ['test', 'test.webhook', 'test.workflow']);

    bridge.commitPublishedCapabilities(empty);
    assert.deepEqual(removals, ['test', 'test.webhook', 'test.workflow']);
});

void test('package capability snapshot replacement does not fail on audit errors', () => {
    const runtime = new PackageRuntimeRegistryService();
    const bridge = capabilityBridge(
        runtime,
        {
            register() {
                throw new Error('registration audit unavailable');
            },
        },
        {
            record() {
                throw new Error('removal audit unavailable');
            },
        },
    );

    const current = packageRegistries();
    runtime.activate(current);
    assert.doesNotThrow(() => bridge.commitPublishedCapabilities(current));
    assert.equal(bridge.activeModuleCapabilitySnapshot().length, 2);
    const empty = emptyRegistries();
    runtime.activate(empty);
    assert.doesNotThrow(() => bridge.commitPublishedCapabilities(empty));
    assert.deepEqual(bridge.activeModuleCapabilitySnapshot(), []);
});

function packageRegistries(
    withInvocationConfig = false,
    tool?: SproutTool,
    connector: SproutIntegration['connector'] = Object.freeze({}),
): PackageModuleRegistries {
    const configSchema = z.object({
        endpoint: z.url(),
        packageSecret: z.string().min(1),
        integrationSecret: z.string().min(1),
    }).strict();
    const integration = Object.freeze({
        kind: 'integration',
        id: 'test',
        label: 'Test',
        config: configSchema,
        credential: z.object({token: z.string().min(1)}).strict(),
        credentialSchemaVersion: 1,
        configSecretFields: Object.freeze(['packageSecret', 'integrationSecret']),
        credentialSecretFields: Object.freeze(['token']),
        entities: Object.freeze([]),
        relations: Object.freeze([]),
        connector,
    }) satisfies SproutIntegration;
    const webhook = Object.freeze({
        kind: 'webhook',
        id: 'test.webhook',
        provider: 'test',
        event: z.object({eventId: z.string()}).strict(),
        verifyAndNormalize: () => ({eventId: 'event-1'}),
    }) satisfies SproutWebhook;
    const loadedIntegration = loadedDescriptor(integration);
    const loadedWebhook = loadedDescriptor(webhook);
    const loadedTool = tool === undefined ? undefined : loadedDescriptor(tool);
    const module = Object.freeze({
        packageName: '@sprout/test',
        packageVersion: '1.0.0',
        dependencies: Object.freeze([]),
        artifactDigest: SHA256_ZERO,
        artifactBase64: Buffer.from('test-package', 'utf8').toString('base64'),
        descriptorDigest: SHA256_ZERO,
        handlerDigest: SHA256_ZERO,
        handlerRuntime: 'live_nest',
        definition: Object.freeze({
            requiredHostCapabilities: Object.freeze(['test.capture']),
            ...(withInvocationConfig
                ? {
                    invocation: Object.freeze({
                        config: configSchema,
                        configSecretFields: Object.freeze([
                            'packageSecret',
                            'integrationSecret',
                        ]),
                        credentialSecretFields: Object.freeze([]),
                    }),
                }
                : {}),
        }),
        ...(withInvocationConfig
            ? {
                invocation: Object.freeze({
                    schemas: Object.freeze({}),
                    configRevision: SHA256_ZERO,
                }),
            }
            : {}),
        descriptors: Object.freeze([
            loadedIntegration,
            loadedWebhook,
            ...(loadedTool === undefined ? [] : [loadedTool]),
        ]),
    }) as unknown as LoadedPackageModule;
    return Object.freeze({
        modules: Object.freeze([module]),
        contracts: new Map(),
        entities: new Map(),
        relations: new Map(),
        validators: new Map(),
        integrations: new Map([[integration.id, loadedIntegration]]),
        tools: new Map(
            loadedTool === undefined || tool === undefined
                ? []
                : [[tool.id, loadedTool]],
        ),
        webhooks: new Map([[webhook.id, loadedWebhook]]),
        triggers: new Map(),
        zodContracts: new ZodContractRegistry(),
        activationDigest: SHA256_ZERO,
    });
}


function emptyRegistries(): PackageModuleRegistries {
    return Object.freeze({
        modules: Object.freeze([]),
        contracts: new Map(),
        entities: new Map(),
        relations: new Map(),
        validators: new Map(),
        integrations: new Map(),
        tools: new Map(),
        webhooks: new Map(),
        triggers: new Map(),
        zodContracts: new ZodContractRegistry(),
        activationDigest: `sha256:${'1'.repeat(64)}`,
    });
}

function capabilityBridge(
    runtime: PackageRuntimeRegistryService,
    modulePolicies: Readonly<{register(ref: ActivePackageModuleCapability): void}>,
    moduleAudit: Readonly<{record(ref: ActivePackageModuleCapability): void}>,
): PackageRuntimeBridgeService {
    const unusedDependency = {} as never;
    return new PackageRuntimeBridgeService(
        runtime,
        new PackageHostCapabilityRegistry(),
        unusedDependency,
        unusedDependency,
        unusedDependency,
        unusedDependency,
        {activate(): void {}} as never,
        modulePolicies as never,
        moduleAudit as never,
    );
}

function loadedDescriptor<
    TDescriptor extends SproutIntegration | SproutTool | SproutWebhook,
>(
    descriptor: TDescriptor,
): LoadedPackageDescriptor<TDescriptor> {
    const binding = Object.freeze({
        packageName: '@sprout/test',
        packageVersion: '1.0.0',
        artifactDigest: SHA256_ZERO,
        kind: descriptor.kind,
        id: descriptor.id,
        descriptorDigest: SHA256_ZERO,
        handlerDigest: SHA256_ZERO,
    });
    const schemas = descriptor.kind === 'tool'
        && descriptor.input !== undefined
        && descriptor.output !== undefined
        ? Object.freeze({
            input: materializePackageZodSchema(
                descriptor.input,
                syntheticPackageSchemaId(
                    binding.packageName,
                    'tool',
                    descriptor.id,
                    'input',
                ),
                'input',
            ),
            output: materializePackageZodSchema(
                descriptor.output,
                syntheticPackageSchemaId(
                    binding.packageName,
                    'tool',
                    descriptor.id,
                    'output',
                ),
                'output',
            ),
        })
        : Object.freeze({});
    return Object.freeze({
        packageName: binding.packageName,
        packageVersion: binding.packageVersion,
        artifactDigest: binding.artifactDigest,
        descriptorDigest: binding.descriptorDigest,
        handlerDigest: binding.handlerDigest,
        binding,
        descriptor,
        schemas,
        ...(descriptor.kind === 'integration'
            ? {
                connectionPackageBinding: Object.freeze({
                    packageName: binding.packageName,
                    packageVersion: binding.packageVersion,
                    credentialSchemaVersion: descriptor.credentialSchemaVersion,
                    configRevision: SHA256_ZERO,
                }),
            }
            : {}),
    }) as unknown as LoadedPackageDescriptor<TDescriptor>;
}

function packageConfig() {
    return {
        endpoint: 'https://service.example.test',
        packageSecret: PACKAGE_SECRET,
        integrationSecret: INTEGRATION_SECRET,
    };
}
