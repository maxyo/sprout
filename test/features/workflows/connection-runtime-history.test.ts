import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import {z} from 'zod';
import type {SproutIntegration, SproutTool} from '@sprout/sdk';
import type {IntegrationCredentialService} from '../../../src/features/identity/auth/integration-credential.service';
import {IntegrationInvocationService} from '../../../src/features/integrations/audit/integration-invocation.service';
import type {LoadedPackageDescriptor, LoadedPackageModule, PackageModuleRegistries} from '../../../src/features/workflows/catalog/package-module-loader';
import {PackageRuntimeRegistryService} from '../../../src/features/workflows/catalog/package-runtime-registry.service';
import {materializePackageZodSchema, syntheticPackageSchemaId} from '../../../src/features/workflows/catalog/package-schema-materialization';
import {workflowIntegrationBindingRef, WorkflowEngineIntegrationCredentialBindingSchema} from '../../../src/features/workflows/engine/action-admission';
import type {WorkflowActionAdapterContext} from '../../../src/features/workflows/engine/actions/workflow-action-adapter';
import {ZodContractRegistry} from '../../../src/features/workflows/engine/zod-contract-registry';
import {PackageRuntimeBridgeService} from '../../../src/features/workflows/runtime/package-runtime-bridge.service';
import {StorageWorkflowProcessorService} from '../../../src/features/workflows/tools/storage-workflow-processor.service';
import type {ProcessRunnerService, SpawnedProcess} from '../../../src/platform/process-runner/process-runner.service';
import {initializeConnectionHistory} from '../../helpers/connection-history.helper';
import {createAppConfig} from '../../helpers/config.helper';

const DIGEST = `sha256:${'a'.repeat(64)}`;
const PACKAGE = '@sprout/history-acceptance';
const PACKAGE_BINDING = {packageName: PACKAGE, packageVersion: '1.0.0', credentialSchemaVersion: 1, configRevision: DIGEST};
const CONNECTION = {provider: 'gitlab', scope: {kind: 'team' as const, id: 'core'}, connectionRef: 'declared:gitlab:team:core:main'};
const SECRET = 'test-credential-never-stored-in-history';

void test('package mutation dispatch durably links the consumed grant to its decision actor before the handler', async () => withDatabase(async (db, observer, reopen) => {
    let calls = 0;
    const history = new IntegrationInvocationService(db);
    const {bridge, toolBinding, credentialBinding} = runtime(history, async () => {
        calls += 1;
        await assertInvocation(observer, 'test.write', 'running');
        return {accepted: true};
    });
    const context = actionContext(toolBinding, credentialBinding);
    const adapter = bridge.mutationToolAdapter(toolBinding);
    const inspection = await adapter.inspect(context);
    assert.equal((await history.list('core', {})).total, 0);
    const result = await adapter.dispatch({...context, originInspection: inspection});
    assert.equal(result?.decision, 'applied');
    assert.equal(calls, 1);
    await assertInvocation(await reopen(), 'test.write', 'success');
    assert.equal((await history.list('another-team', {})).total, 0);
}));

void test('repository credential evidence reaches durable storage invocation with the consumed grant and actual approver', async () => withDatabase(async (db, observer, reopen) => {
    const history = new IntegrationInvocationService(db);
    const {bridge, credentialBinding} = runtime(history, async () => ({accepted: true}));
    const git = await bridge.resolveRepositoryAuth({binding: credentialBinding, callerUserId: 'initiator', workflowName: 'review',
        repositoryUrl: 'https://gitlab.example.test/group/project.git', signal: new AbortController().signal,
        attribution: {teamId: 'core', workflowRunId: 'workflow-child', rootWorkflowRunId: 'workflow-root', stepId: 'checkout', actionSetId: 'consumed-action-set'}});
    assert.equal((await history.list('core', {})).total, 0);
    let effects = 0;
    const runner = {
        spawn(command: string): SpawnedProcess {
            assert.equal(command, 'docker');
            const child = Object.assign(new EventEmitter(), {stdout: new PassThrough(), stderr: new PassThrough(), killed: false, kill: () => true});
            void assertInvocation(observer, 'storage.checkout', 'running').then(() => {
                effects += 1;
                child.stdout?.end(JSON.stringify({branch: 'feature/review', baseBranch: 'main', baseSha: 'b'.repeat(40), headSha: 'a'.repeat(40)}));
                child.emit('close', 0, null);
            }).catch(error => {child.emit('error', error);});
            return child;
        },
    } as ProcessRunnerService;
    const processor = new StorageWorkflowProcessorService(createAppConfig(), runner, history);
    const result = await processor.checkout({backendRef: 'history-test-volume', path: '.', repositoryUrl: 'https://gitlab.example.test/group/project.git',
        branch: 'feature/review', baseBranch: 'main', git});
    assert.equal(result.headSha, 'a'.repeat(40));
    assert.equal(effects, 1);
    await assertInvocation(await reopen(), 'storage.checkout', 'success');
}));

async function withDatabase(execute: (db: DataSource, observer: IntegrationInvocationService, reopen: () => Promise<IntegrationInvocationService>) => Promise<void>): Promise<void> {
    const directory = await mkdtemp(path.join(tmpdir(), 'sprout-connection-runtime-'));
    const filename = path.join(directory, 'history.sqlite');
    const db = new DataSource({type: 'better-sqlite3', database: filename, entities: []});
    const readback = new DataSource({type: 'better-sqlite3', database: filename, entities: []});
    try {
        await db.initialize();
        await initializeConnectionHistory(db);
        await db.query('CREATE TABLE resume_events (id TEXT, waitRequestId TEXT, sequence INTEGER, type TEXT, action TEXT, actorUserId TEXT, payloadJson TEXT)');
        await db.query('CREATE TABLE workflow_approval_uses (approvalId TEXT, actionSetId TEXT)');
        await db.transaction(async manager => {
            await manager.query('INSERT INTO resume_events VALUES (?, ?, ?, ?, ?, ?, ?)', ['actual-decision', 'consumed-grant', 1, 'wait_request.resumed', 'approve', 'actual-team-owner', '{}']);
            await manager.query('INSERT INTO workflow_approval_uses VALUES (?, ?)', ['consumed-grant', 'consumed-action-set']);
        });
        await readback.initialize();
        await execute(db, new IntegrationInvocationService(readback), async () => {
            await readback.destroy();
            await readback.initialize();
            return new IntegrationInvocationService(readback);
        });
    } finally {
        if (readback.isInitialized) await readback.destroy();
        if (db.isInitialized) await db.destroy();
        await rm(directory, {recursive: true, force: true});
    }
}

async function assertInvocation(history: IntegrationInvocationService, operation: string, status: 'running' | 'success'): Promise<void> {
    const result = await history.list('core', {});
    assert.equal(result.total, 1);
    const [item] = result.items;
    assert.equal(item.operation, operation);
    assert.equal(item.source, operation.startsWith('storage.') ? 'storage' : 'workflow');
    assert.equal(item.status, status);
    assert.equal(item.actorUserId, 'initiator');
    assert.equal(item.approverUserId, 'actual-team-owner');
    assert.equal(item.approvalGrantId, 'consumed-grant');
    assert.equal(item.approvalDecisionEventId, 'actual-decision');
    assert.equal(item.approvalMode, 'human');
    assert.equal(item.actionSetId, 'consumed-action-set');
    assert.equal(item.workflowRunId, 'workflow-child');
    assert.equal(item.rootWorkflowRunId, 'workflow-root');
    assert.equal(item.stepId, operation.startsWith('storage.') ? 'checkout' : 'write');
    assert.deepEqual(item.connections, [{...CONNECTION, packageBinding: PACKAGE_BINDING}]);
    assert.equal(item.endedAt === null, status === 'running');
    assert.equal(item.durationMs === null, status === 'running');
    assert.equal(JSON.stringify(result).includes(SECRET), false);
}

function runtime(history: IntegrationInvocationService, effect: () => Promise<{accepted: boolean}>) {
    const credentialBinding = WorkflowEngineIntegrationCredentialBindingSchema.parse((() => {
        const identity = {workflowAlias: 'source', provider: 'gitlab', connectionId: 'connection-main', connectionReference: CONNECTION,
            packageBinding: PACKAGE_BINDING, credentialRevision: '2026-09-01T00:00:00.000Z', credentialDigest: DIGEST,
            credentialOwnerUserId: 'initiator', audit: {source: 'team', provider: 'gitlab', teamId: 'core'}, authType: 'oauth', accountId: null, scopes: null};
        return {...identity, bindingRef: workflowIntegrationBindingRef(identity)};
    })());
    const integration = {
        kind: 'integration', id: 'gitlab', label: 'GitLab', config: z.object({url: z.url()}).strict(),
        credential: z.object({authType: z.string(), accessToken: z.string(), refreshToken: z.null(), expiresAt: z.null(), accountId: z.null(), scopes: z.null()}).strict(),
        credentialSchemaVersion: 1, configSecretFields: [], credentialSecretFields: ['accessToken'], capabilities: {repositoryAuth: true}, entities: [], relations: [],
        connector: {resolveRepositoryAuth: () => ({kind: 'git_http' as const, username: 'oauth2', password: SECRET})},
    } satisfies SproutIntegration;
    const tool = {
        kind: 'tool', id: 'test.write', effect: 'mutation', idempotent: true, surfaces: ['workflow'], approvalFloor: 'normal', integrationIds: ['gitlab'],
        input: z.object({target: z.string()}).strict(), output: z.object({accepted: z.boolean()}).strict(),
        handler: async (_input, context) => {
            assert.equal(integration.credential.parse(context.integration?.credential).accessToken, SECRET);
            return effect();
        },
    } satisfies SproutTool;
    const loadedIntegration = {...loadedDescriptor(integration), connectionPackageBinding: PACKAGE_BINDING};
    const loadedTool = loadedDescriptor(tool);
    const module = {packageName: PACKAGE, packageVersion: '1.0.0', dependencies: [], artifactDigest: DIGEST,
        artifactBase64: Buffer.from('history-test-package').toString('base64'), descriptorDigest: DIGEST, handlerDigest: DIGEST,
        handlerRuntime: 'live_nest', definition: {requiredHostCapabilities: []}, descriptors: [loadedIntegration, loadedTool]} as unknown as LoadedPackageModule;
    const registries = {modules: [module], contracts: new Map(), entities: new Map(), relations: new Map(), validators: new Map(),
        integrations: new Map([['gitlab', loadedIntegration]]), tools: new Map([['test.write', loadedTool]]), webhooks: new Map(), triggers: new Map(),
        zodContracts: new ZodContractRegistry(), activationDigest: DIGEST} satisfies PackageModuleRegistries;
    const registry = new PackageRuntimeRegistryService();
    registry.activate(registries);
    const credentials = {resolveBoundCredential: async () => ({...credentialBinding, accessToken: SECRET, isUserOwned: false, integrationConfig: {url: 'https://gitlab.example.test'}})} as unknown as IntegrationCredentialService;
    const unused = {} as never;
    const bridge = new PackageRuntimeBridgeService(registry, unused, credentials, unused, unused, unused, unused, unused, unused, history);
    return {bridge, credentialBinding, toolBinding: {...loadedTool.binding, kind: 'tool' as const}};
}

function loadedDescriptor<T extends SproutIntegration | SproutTool>(descriptor: T): LoadedPackageDescriptor<T> {
    const binding = {packageName: PACKAGE, packageVersion: '1.0.0', artifactDigest: DIGEST, kind: descriptor.kind, id: descriptor.id, descriptorDigest: DIGEST, handlerDigest: DIGEST};
    const schemas = descriptor.kind === 'tool' && descriptor.input !== undefined && descriptor.output !== undefined ? {
        input: materializePackageZodSchema(descriptor.input, syntheticPackageSchemaId(PACKAGE, 'tool', descriptor.id, 'input'), 'input'),
        output: materializePackageZodSchema(descriptor.output, syntheticPackageSchemaId(PACKAGE, 'tool', descriptor.id, 'output'), 'output'),
    } : {};
    return {...binding, binding, descriptor, schemas} as unknown as LoadedPackageDescriptor<T>;
}

function actionContext(packageRuntimeBinding: ReturnType<typeof runtime>['toolBinding'], binding: ReturnType<typeof runtime>['credentialBinding']): WorkflowActionAdapterContext {
    return {actionSetId: 'consumed-action-set', approvalLevel: 'normal', workflowRunId: 'workflow-child', rootWorkflowRunId: 'workflow-root',
        workflowName: 'review', catalogSnapshotId: 'catalog-1', executionEpoch: 1, leaseToken: 'lease-1', stepId: 'write', stepAttemptId: 1,
        runStartedAt: null, actionId: 'action-1', operation: 'test.write', requestBytes: Buffer.from(JSON.stringify({target: 'resource-1'})),
        requestDigest: DIGEST, guards: [], principal: {userId: 'initiator', teamId: 'core'},
        bindingAuthority: {capabilityDigest: DIGEST, bindings: [binding], selectedBinding: binding, packageRuntimeBinding},
        signal: new AbortController().signal, phase: 'before_dispatch', dispatchError: null, originInspection: null};
}
