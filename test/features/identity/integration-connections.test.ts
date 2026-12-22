import {initializeConnectionHistory} from '../../helpers/connection-history.helper';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {DataSource, type Repository} from 'typeorm';
import {TokenCipherService} from '../../../src/features/identity/auth/token-cipher.service';
import {IntegrationConnectionEntity} from '../../../src/features/identity/users/entities/integration-connection.entity';
import {
    IntegrationConnectionRepository,
} from '../../../src/features/identity/users/integration-connection.repository';
import {
    IntegrationConnectionService,
    IntegrationConnectionServiceError,
} from '../../../src/features/identity/users/integration-connection.service';
import {createAppConfig, secret} from '../../helpers/config.helper';
import {DeclaredIntegrationConnectionsService} from '../../../src/features/integrations/core/declared-integration-connections.service';
import type {DeclaredIntegrationConnection} from '../../../src/features/integrations/core/declared-integration-connections.schema';

const ENCRYPTION_KEY = Buffer.alloc(32, 21).toString('base64');
const WRONG_ENCRYPTION_KEY = Buffer.alloc(32, 22).toString('base64');
const USER_SCOPE = {kind: 'user' as const, id: 'user-1'};
const USER_ACCESS = {
    callerUserId: 'user-1',
    callerTeamId: null,
    workflowName: null,
    allowedCapabilities: ['issues:read', 'issues:write'],
    isGlobalAdmin: false,
};

void test('create encrypts credentials and normalizes scoped aliases', async () => {
    await withRepository(async ({raw, service}) => {
        const input = createInput({
            connectionAlias: '  Primary   Jira  ',
            credential: {accessToken: 'top-secret-token'},
            idempotencyKey: 'request-primary-jira',
        });
        const created = await service.create(input, USER_ACCESS);
        const repeated = await service.create(input, USER_ACCESS);
        assert.equal(repeated.reference.connectionRef, created.reference.connectionRef);
        assert.match(created.reference.connectionRef, /^conn_[A-Za-z0-9_-]{32}$/);

        const stored = await raw.findOneByOrFail({connectionRef: created.reference.connectionRef});
        assert.equal(stored.normalizedAlias, 'primary jira');
        assert.match(stored.credentialCiphertext, /^enc:v1:/);
        assert.equal(stored.credentialCiphertext.includes('top-secret-token'), false);
        assert.equal(await raw.count(), 1);
        assertPublicValueIsRedacted(created, ['top-secret-token', 'primary jira', stored.id, stored.credentialCiphertext]);

        await assert.rejects(
            () => service.create(createInput({
                connectionAlias: 'PRIMARY JIRA',
                idempotencyKey: 'request-alias-collision',
            }), USER_ACCESS),
            (error: unknown) =>
                error instanceof IntegrationConnectionServiceError
                && error.code === 'connection_conflict'
                && !error.message.includes('PRIMARY JIRA'),
        );
        await assert.rejects(
            () => service.create(createInput({
                connectionAlias: 'changed',
                idempotencyKey: input.idempotencyKey,
            }), USER_ACCESS),
            (error: unknown) =>
                error instanceof IntegrationConnectionServiceError
                && error.code === 'connection_conflict',
        );
        await assert.rejects(
            () => service.create(createInput({
                connectionAlias: input.connectionAlias,
                credential: {accessToken: 'different-secret'},
                idempotencyKey: input.idempotencyKey,
            }), USER_ACCESS),
            (error: unknown) =>
                error instanceof IntegrationConnectionServiceError
                && error.code === 'connection_conflict'
                && !error.message.includes('different-secret'),
        );

        const otherProvider = await service.create(createInput({
            provider: 'scm',
            connectionAlias: 'Primary Jira',
            idempotencyKey: 'request-other-provider',
        }), USER_ACCESS);
        const otherScope = await service.create(createInput({
            scope: {kind: 'user', id: 'user-2'},
            connectionAlias: 'Primary Jira',
            idempotencyKey: 'request-other-scope',
        }), {...USER_ACCESS, callerUserId: 'user-2'});
        assert.notEqual(otherProvider.reference.connectionRef, created.reference.connectionRef);
        assert.notEqual(otherScope.reference.connectionRef, created.reference.connectionRef);

    });
});

void test('resolution fails closed for lifecycle, scope, authorization, and capability policy', async () => {
    await withRepository(async ({service}) => {
        const enabled = await service.create(createInput({
            connectionAlias: 'private enabled alias',
            idempotencyKey: 'request-enabled',
        }), USER_ACCESS);
        const disabled = await service.create(createInput({
            connectionAlias: 'private disabled alias',
            state: 'disabled',
            idempotencyKey: 'request-disabled',
        }), USER_ACCESS);
        const unavailable = await service.create(createInput({
            connectionAlias: 'private unavailable alias',
            state: 'unavailable',
            idempotencyKey: 'request-unavailable',
        }), USER_ACCESS);

        assertResolutionCode(await service.findByRef(enabled.reference, USER_ACCESS, ['issues:read']), null);
        assertResolutionCode(
            await service.findByRef(enabled.reference, {...USER_ACCESS, allowedCapabilities: []}, ['issues:read']),
            'connection_capability_denied',
        );
        assertResolutionCode(await service.findByRef(disabled.reference, USER_ACCESS), 'connection_disabled');
        assertResolutionCode(await service.findByRef(unavailable.reference, USER_ACCESS), 'connection_unavailable');
        assertResolutionCode(
            await service.findByRef(
                {...enabled.reference, provider: 'scm'},
                USER_ACCESS,
            ),
            'connection_provider_mismatch',
        );
        assertResolutionCode(
            await service.findByRef(
                {...enabled.reference, scope: {kind: 'team', id: 'team-1'}},
                USER_ACCESS,
            ),
            'connection_scope_mismatch',
        );

        const team = await service.create(createInput({
            scope: {kind: 'team', id: 'team-1'},
            connectionAlias: 'team connection',
            grants: {allowedUserIds: ['member-1'], allowedWorkflowNames: ['approved-workflow']},
            idempotencyKey: 'request-team',
        }), {
            callerUserId: 'member-1',
            callerTeamId: 'team-1',
            callerRole: 'owner',
            workflowName: 'approved-workflow',
            allowedCapabilities: ['issues:read'],
            isGlobalAdmin: false,
        });
        assertResolutionCode(
            await service.findByRef(team.reference, {
                callerUserId: 'admin-1',
                callerTeamId: 'team-1',
                workflowName: 'approved-workflow',
                allowedCapabilities: ['issues:read'],
                isGlobalAdmin: true,
            }),
            'connection_not_allowed',
        );
        assertResolutionCode(
            await service.findByRef(team.reference, {
                callerUserId: 'member-1',
                callerTeamId: 'team-1',
                workflowName: 'other-workflow',
                allowedCapabilities: ['issues:read'],
                isGlobalAdmin: true,
            }),
            'connection_not_allowed',
        );
        assertResolutionCode(
            await service.findByRef(team.reference, {
                callerUserId: 'member-1',
                callerTeamId: 'team-1',
                workflowName: 'approved-workflow',
                allowedCapabilities: ['issues:read'],
                isGlobalAdmin: true,
            }),
            null,
        );

        const visible = await service.listActive(USER_SCOPE, 'jira', USER_ACCESS, ['issues:read']);
        assert.deepEqual(visible.map((item) => item.reference.connectionRef), [enabled.reference.connectionRef]);
        assertPublicValueIsRedacted(visible, [
            'private enabled alias',
            'private disabled alias',
            'private unavailable alias',
        ]);

        await service.remove(enabled.reference, USER_ACCESS);
        assertResolutionCode(await service.findByRef(enabled.reference, USER_ACCESS), 'connection_unavailable');
    });
});

void test('credential reads recheck lifecycle after candidate resolution', async () => {
    await withRepository(async ({repository, service}) => {
        const created = await service.create(createInput({
            connectionAlias: 'crypto',
            credential: {accessToken: 'cipher-secret'},
            idempotencyKey: 'request-crypto',
        }), USER_ACCESS);
        const request = canonicalRequest(created.reference.connectionRef);
        const resolved = await service.resolveCredentialMaterial(request, USER_ACCESS);
        assert.equal(resolved.ok, true);
        if (resolved.ok) assert.deepEqual(resolved.credential, {accessToken: 'cipher-secret'});

        const readCredentialSnapshot = repository.readCredentialSnapshot.bind(repository);
        repository.readCredentialSnapshot = async (connectionId) => {
            await service.remove(created.reference, USER_ACCESS);
            return readCredentialSnapshot(connectionId);
        };
        assertResolutionCode(
            await service.resolveCredentialMaterial(request, USER_ACCESS),
            'connection_unavailable',
        );
    });
});

void test('configuration connections are ignored until explicitly imported with their exact reference and binding', async () => {
    await withRepository(async ({dataSource}) => {
        const {service, repository} = createServices(dataSource, ENCRYPTION_KEY, [{
            provider: 'jira',
            alias: 'Configured Jira',
            scope: USER_SCOPE,
            capabilities: ['issues:read'],
            grants: {allowedUserIds: [], allowedWorkflowNames: []},
            config: {baseUrl: 'https://jira.declared.test'},
            credential: {accessToken: 'declared-token'},
        }]);
        assert.deepEqual(await service.listActiveForUser(USER_SCOPE.id, USER_ACCESS), []);
        await repository.importConnection({...createInput({connectionAlias: 'Configured Jira'}), connectionRef: 'declared:jira:user:user-1:configured jira'});
        const persisted = await service.create(createInput({
            provider: 'scm',
            connectionAlias: 'Configured GitLab',
            idempotencyKey: 'persisted-scm',
        }), USER_ACCESS);

        const active = await service.listActiveForUser(USER_SCOPE.id, USER_ACCESS);
        const owned = await service.listOwnedActiveForUser(USER_SCOPE.id, USER_ACCESS);
        assert.deepEqual(active.map((connection) => connection.reference.connectionRef), [
            persisted.reference.connectionRef,
            'declared:jira:user:user-1:configured jira',
        ].sort());
        assert.equal('connectionAlias' in active[0]!, false);
        assert.deepEqual(
            owned.map((connection) => connection.connectionAlias).sort(),
            ['configured gitlab', 'configured jira'],
        );
        assert.deepEqual(
            await service.listConnectedProvidersForUser(USER_SCOPE.id, USER_ACCESS),
            ['jira', 'scm'],
        );
    });
});

void test('credential read deletes an incompatible package binding and releases its alias', async () => {
    await withRepository(async ({raw, service}) => {
        const created = await service.create(createInput(), USER_ACCESS);
        const request = canonicalRequest(created.reference.connectionRef);

        assertResolutionCode(await service.resolveCredentialMaterial(
            request,
            USER_ACCESS,
            {
                packageName: '@sprout/jira',
                packageVersion: '2.0.0',
                credentialSchemaVersion: 1,
                configRevision: 'v1',
            },
        ), 'connection_unavailable');

        assert.equal(await raw.findOneBy({connectionRef: created.reference.connectionRef}), null);
        assertResolutionCode(await service.resolve(request, USER_ACCESS), 'connection_unavailable');

        const reconnected = await service.create(createInput({
            packageBinding: {
                packageName: '@sprout/jira',
                packageVersion: '2.0.0',
                credentialSchemaVersion: 1,
                configRevision: 'v1',
            },
            idempotencyKey: 'request-reconnected',
        }), USER_ACCESS);
        assert.notEqual(reconnected.reference.connectionRef, created.reference.connectionRef);
    });
});

void test('credential rotation and removal reject stale CAS versions', async () => {
    await withRepository(async ({raw, service}) => {
        const created = await service.create(createInput({
            connectionAlias: 'cas',
            credential: {accessToken: 'initial'},
            idempotencyKey: 'request-cas',
        }), USER_ACCESS);
        const initial = await raw.findOneByOrFail({connectionRef: created.reference.connectionRef});

        assert.equal(await service.replaceCredential(
            created.reference,
            initial.updatedAt,
            {accessToken: 'rotated'},
            USER_ACCESS,
        ), true);
        assert.equal(await service.replaceCredential(
            created.reference,
            initial.updatedAt,
            {accessToken: 'stale-overwrite'},
            USER_ACCESS,
        ), false);
        assert.equal(await service.removeIfCurrent(
            created.reference,
            initial.updatedAt,
            USER_ACCESS,
        ), false);

        const resolved = await service.resolveCredentialMaterial(
            canonicalRequest(created.reference.connectionRef),
            USER_ACCESS,
        );
        assert.equal(resolved.ok, true);
        if (!resolved.ok) return;
        assert.deepEqual(resolved.credential, {accessToken: 'rotated'});
        assert.equal(await service.removeIfCurrent(
            created.reference,
            resolved.credentialUpdatedAt,
            USER_ACCESS,
        ), true);
        assert.equal(await raw.findOneBy({connectionRef: created.reference.connectionRef}), null);
    });
});

void test('credential reads fail closed for wrong keys and unsupported or malformed ciphertext', async () => {
    await withRepository(async ({raw, service, dataSource}) => {
        const created = await service.create(createInput({
            connectionAlias: 'crypto',
            credential: {accessToken: 'cipher-secret'},
            idempotencyKey: 'request-crypto',
        }), USER_ACCESS);
        const request = canonicalRequest(created.reference.connectionRef);
        const wrongKeyService = createServices(dataSource, WRONG_ENCRYPTION_KEY).service;
        assertResolutionCode(
            await wrongKeyService.resolveCredentialMaterial(request, USER_ACCESS),
            'connection_unavailable',
        );

        await raw.update(
            {connectionRef: created.reference.connectionRef},
            {credentialCiphertext: 'enc:v2:unsupported'},
        );
        assertResolutionCode(
            await service.resolveCredentialMaterial(request, USER_ACCESS),
            'connection_unavailable',
        );
        await raw.update(
            {connectionRef: created.reference.connectionRef},
            {credentialCiphertext: 'enc:v1:AA=='},
        );
        assertResolutionCode(
            await service.resolveCredentialMaterial(request, USER_ACCESS),
            'connection_unavailable',
        );
    });
});

void test('concurrent canonical creates converge through SQLite uniqueness and busy retry', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sprout-integration-connection-race-'));
    const dbPath = path.join(tmpDir, 'connections.sqlite');
    const left = await initializeFileDataSource(dbPath, true);
    const right = await initializeFileDataSource(dbPath, false);
    try {
        const leftServices = createServices(left);
        const rightServices = createServices(right);
        const input = createInput({
            connectionAlias: 'race',
            idempotencyKey: 'request-concurrent-create',
        });
        const [leftCreated, rightCreated] = await Promise.all([
            leftServices.repository.create(input),
            rightServices.repository.create(input),
        ]);
        assert.equal(leftCreated.connectionRef, rightCreated.connectionRef);
        assert.equal(await left.getRepository(IntegrationConnectionEntity).count(), 1);

    } finally {
        await right.destroy();
        await left.destroy();
        fs.rmSync(tmpDir, {recursive: true, force: true});
    }
});

type RepositoryContext = {
    dataSource: DataSource;
    raw: Repository<IntegrationConnectionEntity>;
    repository: IntegrationConnectionRepository;
    service: IntegrationConnectionService;
    cipher: TokenCipherService;
};

async function withRepository(run: (context: RepositoryContext) => Promise<void>): Promise<void> {
    const dataSource = new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        entities: [IntegrationConnectionEntity],
        synchronize: true,
        migrationsRun: false,
    });
    await dataSource.initialize();
    await initializeConnectionHistory(dataSource);
    try {
        await run({
            dataSource,
            raw: dataSource.getRepository(IntegrationConnectionEntity),
            ...createServices(dataSource),
        });
    } finally {
        await dataSource.destroy();
    }
}

function createServices(
    dataSource: DataSource,
    encryptionKey = ENCRYPTION_KEY,
    declared: readonly DeclaredIntegrationConnection[] = [],
): {
    repository: IntegrationConnectionRepository;
    service: IntegrationConnectionService;
    cipher: TokenCipherService;
} {
    const cipher = new TokenCipherService(createAppConfig({
        integrationEncryptionKey: secret(encryptionKey),
    }));
    const repository = new IntegrationConnectionRepository(
        dataSource.getRepository(IntegrationConnectionEntity),
        cipher,
    );
    return {
        repository,
        service: new IntegrationConnectionService(repository, declaredConnections(declared)),
        cipher,
    };
}

async function initializeFileDataSource(database: string, synchronize: boolean): Promise<DataSource> {
    const dataSource = new DataSource({
        type: 'better-sqlite3',
        database,
        entities: [IntegrationConnectionEntity],
        synchronize,
        migrationsRun: false,
        timeout: 50,
    });
    await dataSource.initialize();
    await initializeConnectionHistory(dataSource);
    return dataSource;
}

function createInput(overrides: {
    provider?: string;
    packageBinding?: {
        packageName: string;
        packageVersion: string;
        credentialSchemaVersion: number;
        configRevision: string;
    };
    scope?: {kind: 'user' | 'team'; id: string};
    connectionAlias?: string;
    state?: 'enabled' | 'disabled' | 'unavailable';
    capabilities?: string[];
    grants?: {allowedUserIds: string[]; allowedWorkflowNames: string[]};
    credential?: Record<string, string>;
    config?: Record<string, string>;
    idempotencyKey?: string;
} = {}) {
    return {
        provider: overrides.provider ?? 'jira',
        packageBinding: overrides.packageBinding ?? {
            packageName: '@sprout/jira',
            packageVersion: '1.0.0',
            credentialSchemaVersion: 1,
            configRevision: 'v1',
        },
        scope: overrides.scope ?? USER_SCOPE,
        connectionAlias: overrides.connectionAlias ?? 'Primary',
        state: overrides.state ?? 'enabled',
        capabilities: overrides.capabilities ?? ['issues:read'],
        grants: overrides.grants ?? {allowedUserIds: [], allowedWorkflowNames: []},
        credential: overrides.credential ?? {accessToken: 'token'},
        config: overrides.config ?? {baseUrl: 'https://jira.example.test'},
        idempotencyKey: overrides.idempotencyKey ?? 'request-default',
    };
}

function canonicalRequest(
    connectionRef?: string,
    userId = 'user-1',
) {
    return {
        origin: 'canonical' as const,
        selector: {
            provider: 'jira',
            scope: {kind: 'user' as const, id: userId},
            ...(connectionRef ? {connectionRef} : {}),
        },
        requiredCapabilities: [],
        requireExplicitSelection: false,
    };
}

function assertResolutionCode(
    result: {ok: boolean; error?: {code: string}},
    expected: string | null,
): void {
    assert.equal(result.ok, expected === null);
    if (expected !== null) assert.equal(result.error?.code, expected);
}

function assertPublicValueIsRedacted(value: unknown, forbidden: readonly string[]): void {
    const serialized = JSON.stringify(value);
    for (const item of forbidden) assert.equal(serialized.includes(item), false, item);
    for (const field of ['connectionAlias', 'normalizedAlias', 'connectionId']) {
        assert.equal(serialized.includes(`"${field}":`), false, field);
    }
    for (const field of ['mutationContext', 'credentialCiphertext']) {
        assert.equal(serialized.includes(`"${field}":`), false, field);
    }
}

function declaredConnections(
    entries: readonly DeclaredIntegrationConnection[] = [],
): DeclaredIntegrationConnectionsService {
    return new DeclaredIntegrationConnectionsService(
        {declaredIntegrationConnections: {reveal: () => entries}} as never,
    );
}

void test('management and runtime authorization are independent across three roles and two teams', async () => {
    await withRepository(async ({service}) => {
        const owner = {...USER_ACCESS, callerUserId: 'owner-a', callerTeamId: 'team-a', callerRole: 'owner' as const};
        const admin = {...USER_ACCESS, callerUserId: 'admin-b', callerTeamId: 'team-b', callerRole: 'admin' as const};
        const member = {...USER_ACCESS, callerUserId: 'member-a', callerTeamId: 'team-a', callerRole: 'user' as const};
        const input = createInput({scope: {kind: 'team', id: 'team-a'}, grants: {allowedUserIds: ['member-a'], allowedWorkflowNames: []}});
        await assert.rejects(() => service.create(input, member), /not allowed/u);
        await assert.rejects(() => service.create(input, {...owner, callerTeamId: 'team-b'}), /not allowed/u);
        const created = await service.create(input, owner);
        assertResolutionCode(await service.findByRef(created.reference, owner), 'connection_not_allowed');
        assertResolutionCode(await service.findByRef(created.reference, admin), 'connection_not_allowed');
        assertResolutionCode(await service.findByRef(created.reference, member), null);
        await assert.rejects(() => service.remove(created.reference, member), /not allowed/u);
        await assert.rejects(() => service.update(created.reference, created.updatedAt, {state: 'disabled'}, member), /not allowed/u);
        const disabled = await service.update(created.reference, created.updatedAt, {state: 'disabled'}, admin);
        await assert.rejects(() => service.update(created.reference, created.updatedAt, {state: 'enabled'}, owner), error => error instanceof IntegrationConnectionServiceError && error.code === 'connection_conflict');
        await service.update(created.reference, disabled.updatedAt, {state: 'enabled'}, owner);
    });
});

void test('import preserves declared references and exact binding; rotation CAS and history survive deletion', async () => {
    await withRepository(async ({service, repository, dataSource}) => {
        const reference = 'declared:jira:team:team-a:Общее подключение';
        const input = {...createInput({scope: {kind: 'team', id: 'team-a'}, grants: {allowedUserIds: ['runtime-user'], allowedWorkflowNames: []}}), connectionRef: reference};
        const imported = await repository.importConnection(input);
        const replay = await repository.importConnection(input);
        assert.equal(imported.connectionId, replay.connectionId);
        assert.deepEqual(imported.packageBinding, input.packageBinding);
        const owner = {...USER_ACCESS, callerUserId: 'owner', callerTeamId: 'team-a', callerRole: 'owner' as const};
        const ref = {provider: 'jira', scope: {kind: 'team' as const, id: 'team-a'}, connectionRef: reference};
        const changed = await service.update(ref, imported.updatedAt, {credential: {accessToken: 'never-log-this'}, connectionAlias: 'renamed'}, owner);
        await assert.rejects(() => service.remove(ref, owner, imported.updatedAt));
        await service.remove(ref, owner, changed.updatedAt);
        assert.equal(await repository.findByRef(reference), null);
        const changes: unknown = await dataSource.query('SELECT actorUserId, operation, changedFieldsJson FROM integration_connection_changes WHERE connectionRef = ?', [reference]);
        assert.equal(JSON.stringify(changes).includes('never-log-this'), false);
        assert.equal(JSON.stringify(changes).includes('owner'), true);
        assert.equal(JSON.stringify(changes).includes('deleted'), true);
    });
});
