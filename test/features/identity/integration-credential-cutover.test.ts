import {initializeConnectionHistory} from '../../helpers/connection-history.helper';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DataSource, type Repository} from 'typeorm';
import {IntegrationCredentialService} from '../../../src/features/identity/auth/integration-credential.service';
import {OAuthTokenError} from '../../../src/features/identity/auth/oauth-token-error';
import {RefreshSingleFlight} from '../../../src/features/identity/auth/refresh-single-flight';
import type {TeamService} from '../../../src/features/identity/users/team.service';
import {TeamCredentialService} from '../../../src/features/identity/auth/team-credential.service';
import type {IntegrationOAuthStateRepository} from '../../../src/features/identity/auth/integration-oauth-state.repository';
import type {IntegrationOAuthService} from '../../../src/features/identity/auth/integration-oauth.service';
import {TokenCipherService} from '../../../src/features/identity/auth/token-cipher.service';
import type {IntegrationRegistryService} from '../../../src/features/integrations/core';
import {IntegrationConnectionEntity} from '../../../src/features/identity/users/entities/integration-connection.entity';
import {IntegrationConnectionRepository} from '../../../src/features/identity/users/integration-connection.repository';
import {DeclaredIntegrationConnectionsService} from '../../../src/features/integrations/core/declared-integration-connections.service';
import {IntegrationConnectionService} from '../../../src/features/identity/users/integration-connection.service';
import type {UserService} from '../../../src/features/identity/users/user.service';
import type {DeclaredIntegrationConnection} from '../../../src/features/integrations/core/declared-integration-connections.schema';
import {createAppConfig, secret} from '../../helpers/config.helper';

const USER_ID = 'cutover-user';
const JIRA_CONFIG = {baseUrl: 'https://jira.example.test'};
const ACCESS = {
    callerUserId: USER_ID,
    callerTeamId: null,
    workflowName: null,
    allowedCapabilities: [],
    isGlobalAdmin: false,
};

void test('OAuth/PAT lifecycle uses canonical storage and reconnects after disconnect', async () => {
    await withServices(async ({credentials, connections, raw}) => {
        assert.equal(await credentials.resolveCredential(USER_ID, 'jira'), null);

        await credentials.savePat(USER_ID, 'jira', 'pat-one', JIRA_CONFIG);
        assert.deepEqual(await credentials.listConnections(USER_ID), [{
            provider: 'jira',
            connectionRef: (await raw.findOneByOrFail({state: 'enabled'})).connectionRef,
            connectionAlias: 'primary',
            authType: 'pat_bearer',
            accountId: 'pat-account',
            expiresAt: null,
        }]);
        assert.equal((await credentials.resolveCredential(USER_ID, 'jira'))?.accessToken, 'pat-one');

        await credentials.disconnect(USER_ID, 'jira');
        assert.equal(await credentials.resolveCredential(USER_ID, 'jira'), null);
        assert.equal(await raw.count(), 0);

        await credentials.savePat(USER_ID, 'jira', 'pat-two', JIRA_CONFIG);
        assert.equal((await credentials.resolveCredential(USER_ID, 'jira'))?.accessToken, 'pat-two');
        assert.equal(await raw.count(), 1);
        assert.equal(await raw.countBy({state: 'enabled'}), 1);

        const connected = await connections.listConnectedProvidersForUser(USER_ID, ACCESS);
        assert.deepEqual(connected, ['jira']);
    });
});

void test('reconnect replaces a connection bound to an older package version', async () => {
    const options: ServiceOptions = {packageBinding: jiraPackageBinding()};
    await withServices(async ({credentials, raw}) => {
        await credentials.savePat(USER_ID, 'jira', 'pat-one', JIRA_CONFIG);
        const previous = await raw.findOneByOrFail({state: 'enabled'});

        options.packageBinding = {...jiraPackageBinding(), packageVersion: '2.0.0'};
        await credentials.savePat(USER_ID, 'jira', 'pat-two', JIRA_CONFIG);

        const current = await raw.findOneByOrFail({state: 'enabled'});
        assert.equal(await raw.count(), 1);
        assert.notEqual(current.connectionRef, previous.connectionRef);
        assert.equal(current.normalizedAlias, previous.normalizedAlias);
        assert.equal(current.packageVersion, '2.0.0');
        assert.equal((await credentials.resolveCredential(USER_ID, 'jira'))?.accessToken, 'pat-two');
    }, options);
});

void test('credential storage requires a package registry binding', async () => {
    await withServices(async ({credentials, raw}) => {
        await assert.rejects(
            () => credentials.savePat(USER_ID, 'jira', 'pat-one', JIRA_CONFIG),
            /Integration provider "jira" has no package connection binding/u,
        );
        assert.equal(await raw.count(), 0);
    }, {packageBinding: undefined});
});

void test('username/password credentials stay distinct from PAT and encrypted at rest', async () => {
    const packageBinding = {
        packageName: '@sprout/database',
        packageVersion: '1.0.0',
        credentialSchemaVersion: 1,
        configRevision: 'v1',
    } as const;
    await withServices(async ({credentials, raw}) => {
        const result = await credentials.connect(
            USER_ID,
            'database',
            {driver: 'postgres', host: 'db.internal.test', database: 'application'},
            {
                kind: 'username_password',
                username: 'sprout_reader',
                password: 'database-secret',
            },
            'Reporting DB',
        );
        assert.deepEqual(result, {kind: 'connected', accountId: 'sprout_reader'});
        const resolved = await credentials.resolveCredential(USER_ID, 'database');
        assert.equal(resolved?.authType, 'username_password');
        if (resolved?.authType !== 'username_password') {
            assert.fail('Expected username/password credentials.');
        }
        assert.equal(resolved.username, 'sprout_reader');
        assert.equal(resolved.password, 'database-secret');
        assert.equal(resolved.accessToken, undefined);

        const stored = await raw.findOneByOrFail({provider: 'database'});
        assert.equal(stored.normalizedAlias, 'reporting db');
        assert.equal(stored.credentialCiphertext.includes('sprout_reader'), false);
        assert.equal(stored.credentialCiphertext.includes('database-secret'), false);
    }, {
        provider: 'database',
        packageBinding,
        connector: {
            isUsernamePasswordAvailable: () => true,
            getUsernamePasswordHints: () => ({
                providerLabel: 'Database',
                instructions: 'Use a read-only account.',
            }),
            async validateUsernamePassword(input) {
                return {authType: 'username_password' as const, ...input};
            },
        },
    });
});

void test('canonical OAuth refresh rotates with CAS and confirmed revoke removes the current version', async () => {
    await withServices(async ({credentials, connections, raw, oauthState}) => {
        oauthState.refreshResult = {
            accessToken: 'fresh-access',
            refreshToken: 'fresh-refresh',
            expiresAt: new Date(Date.now() + 3_600_000),
            scope: 'read:jira-work',
            accountId: 'oauth-account',
        };
        await connections.create({
            provider: 'jira',
            packageBinding: jiraPackageBinding(),
            scope: {kind: 'user', id: USER_ID},
            connectionAlias: 'oauth',
            state: 'enabled',
            capabilities: [],
            grants: {allowedUserIds: [], allowedWorkflowNames: []},
            credential: {
                authType: 'oauth',
                accessToken: 'expired-access',
                refreshToken: 'expired-refresh',
                expiresAt: new Date(Date.now() - 1_000).toISOString(),
                scopes: 'read:jira-work',
                accountId: 'oauth-account',
            },
            config: {baseUrl: 'https://jira.example.test'},
            idempotencyKey: 'oauth-cutover-create',
        }, ACCESS);

        assert.equal((await credentials.resolveCredential(USER_ID, 'jira'))?.accessToken, 'fresh-access');
        assert.equal(await raw.count(), 1);

        oauthState.refreshError = new OAuthTokenError('invalid_grant', 'jira OAuth refresh token revoked');
        await raw.update({state: 'enabled'}, {updatedAt: new Date(0)});
        const row = await raw.findOneByOrFail({state: 'enabled'});
        await connections.replaceCredential({
            provider: 'jira',
            scope: {kind: 'user', id: USER_ID},
            connectionRef: row.connectionRef,
        }, row.updatedAt, {
            authType: 'oauth',
            accessToken: 'expired-again',
            refreshToken: 'revoked-refresh',
            expiresAt: new Date(Date.now() - 1_000).toISOString(),
            scopes: 'read:jira-work',
            accountId: 'oauth-account',
        }, ACCESS);

        assert.equal(await credentials.resolveCredential(USER_ID, 'jira'), null);
        assert.equal(await raw.findOneBy({connectionRef: row.connectionRef}), null);
    });
});

void test('provider-only resolution fails closed when more than one canonical candidate exists', async () => {
    await withServices(async ({credentials, connections}) => {
        for (const alias of ['first', 'second']) {
            await connections.create({
                provider: 'jira',
                packageBinding: jiraPackageBinding(),
                scope: {kind: 'user', id: USER_ID},
                connectionAlias: alias,
                state: 'enabled',
                capabilities: [],
                grants: {allowedUserIds: [], allowedWorkflowNames: []},
                credential: {
                    authType: 'pat_bearer',
                    accessToken: `${alias}-token`,
                    refreshToken: null,
                    expiresAt: null,
                    scopes: null,
                    accountId: null,
                },
                config: {baseUrl: 'https://jira.example.test'},
                idempotencyKey: `ambiguity-${alias}`,
            }, ACCESS);
        }

        await assert.rejects(
            () => credentials.resolveCredential(USER_ID, 'jira'),
            /Multiple jira connections are active/,
        );
        assert.deepEqual(
            await connections.listConnectedProvidersForUser(USER_ID, ACCESS),
            [],
        );
    });
});

void test('exact personal connection refs select one connection and never fall back', async () => {
    await withServices(async ({credentials, connections, raw}) => {
        for (const alias of ['first', 'second']) {
            await connections.create({
                provider: 'jira',
                packageBinding: jiraPackageBinding(),
                scope: {kind: 'user', id: USER_ID},
                connectionAlias: alias,
                state: 'enabled',
                capabilities: [],
                grants: {allowedUserIds: [], allowedWorkflowNames: []},
                credential: {
                    authType: 'pat_bearer',
                    accessToken: `${alias}-token`,
                    refreshToken: null,
                    expiresAt: null,
                    scopes: null,
                    accountId: `${alias}-account`,
                },
                config: JIRA_CONFIG,
                idempotencyKey: `exact-${alias}`,
            }, ACCESS);
        }
        const rows = await raw.find({order: {normalizedAlias: 'ASC'}});
        const first = rows.find(({normalizedAlias}) => normalizedAlias === 'first');
        assert.ok(first);
        const resolved = await credentials.resolveUserCredentialBindingByRef(
            USER_ID,
            'jira',
            first.connectionRef,
        );
        assert.equal(resolved?.accessToken, 'first-token');
        assert.equal(resolved?.connectionReference.connectionRef, first.connectionRef);
        assert.equal(
            await credentials.resolveUserCredentialBindingByRef(
                'another-user',
                'jira',
                first.connectionRef,
            ),
            null,
        );
        assert.equal(
            await credentials.resolveUserCredentialBindingByRef(
                USER_ID,
                'jira',
                'missing-connection-ref',
            ),
            null,
        );
        await connections.remove({
            provider: 'jira',
            scope: {kind: 'user', id: USER_ID},
            connectionRef: first.connectionRef,
        }, ACCESS);
        assert.equal(
            await credentials.resolveUserCredentialBindingByRef(
                USER_ID,
                'jira',
                first.connectionRef,
            ),
            null,
        );
    });
});

type OAuthState = {
    refreshResult: {
        accessToken: string;
        refreshToken: string | null;
        expiresAt: Date | null;
        scope: string | null;
        accountId: string | null;
    } | null;
    refreshError: Error | null;
};

type ServiceOptions = {
    declared?: DeclaredIntegrationConnection[];
    teamId?: string | null;
    provider?: string;
    packageBinding: ReturnType<typeof jiraPackageBinding> | undefined;
    connector?: ReturnType<IntegrationRegistryService['getConnector']>;
};

function jiraPackageBinding() {
    return {
        packageName: '@sprout/jira',
        packageVersion: '1.0.0',
        credentialSchemaVersion: 1,
        configRevision: 'v1',
    };
}

async function withServices(
    run: (context: {
        credentials: IntegrationCredentialService;
        connections: IntegrationConnectionService;
        raw: Repository<IntegrationConnectionEntity>;
        oauthState: OAuthState;
    }) => Promise<void>,
    options: ServiceOptions = {packageBinding: jiraPackageBinding()},
): Promise<void> {
    const dataSource = new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        entities: [IntegrationConnectionEntity],
        synchronize: true,
    });
    await dataSource.initialize();
    await initializeConnectionHistory(dataSource);
    try {
        const cipher = new TokenCipherService(createAppConfig({
            integrationEncryptionKey: secret(Buffer.alloc(32, 31).toString('base64')),
        }));
        const repository = new IntegrationConnectionRepository(
            dataSource.getRepository(IntegrationConnectionEntity),
            cipher,
        );
        for (const declared of options.declared ?? []) await repository.importConnection({
            connectionRef: `declared:${declared.provider}:${declared.scope.kind}:${declared.scope.id}:${declared.alias.toLowerCase()}`,
            provider: declared.provider, packageBinding: options.packageBinding ?? jiraPackageBinding(), scope: declared.scope,
            connectionAlias: declared.alias, capabilities: declared.capabilities, grants: declared.grants,
            config: declared.config as Record<string, string>, credential: declared.credential as Record<string, string>,
            idempotencyKey: `import:${declared.alias}`,
        });
        const connections = new IntegrationConnectionService(repository, new DeclaredIntegrationConnectionsService({declaredIntegrationConnections: {reveal: () => options.declared ?? []}} as never));
        const oauthState: OAuthState = {refreshResult: null, refreshError: null};
        const oauth = {
            isProviderConfigured() {
                return true;
            },
            async refreshToken() {
                if (oauthState.refreshError) throw oauthState.refreshError;
                if (!oauthState.refreshResult) throw new Error('refresh result not configured');
                return oauthState.refreshResult;
            },
        } as unknown as IntegrationOAuthService;
        const registry = {
            listProviderIds() {
                return [options.provider ?? 'jira'];
            },
            labelFor() {
                return 'Jira';
            },
            get() {
                return options.packageBinding === undefined
                    ? {}
                    : {packageBinding: options.packageBinding};
            },
            getConnector() {
                return options.connector ?? {
                    isPatAvailable() {
                        return true;
                    },
                    async validatePat(input: string) {
                        return {
                            authType: 'pat_bearer' as const,
                            accessToken: input,
                            refreshToken: null,
                            expiresAt: null,
                            scopes: null,
                            accountId: 'pat-account',
                        };
                    },
                };
            },
        } as unknown as IntegrationRegistryService;
        const credentials = new IntegrationCredentialService(
            oauth,
            connections,
            {} as IntegrationOAuthStateRepository,
            registry,
            new RefreshSingleFlight(),
            new TeamCredentialService({getSettings: () => null} as unknown as TeamService, {
                async findByUserId() {
                    return {teamId: options.teamId ?? null};
                },
            } as unknown as UserService),
        );
        await run({
            credentials,
            connections,
            raw: dataSource.getRepository(IntegrationConnectionEntity),
            oauthState,
        });
    } finally {
        await dataSource.destroy();
    }
}



void test('imported team credentials resolve explicitly and by default, then recheck grants and membership', async () => {
    const connection: DeclaredIntegrationConnection = {
        provider: 'jira', alias: 'shared', scope: {kind: 'team', id: 'ACME'}, capabilities: [],
        grants: {allowedUserIds: [USER_ID], allowedWorkflowNames: ['check']}, config: JIRA_CONFIG,
        credential: {authType: 'pat_bearer', accessToken: 'synthetic', refreshToken: null, expiresAt: null, accountId: null, scopes: null},
    };
    const options: ServiceOptions = {packageBinding: jiraPackageBinding(), teamId: 'ACME', declared: [connection]};
    await withServices(async ({credentials, connections, raw}) => {
        const ref = 'declared:jira:team:ACME:shared';
        assert.equal(await credentials.resolveCredentialBindingByRef(USER_ID, 'jira', ref, 'other'), null);
        const resolved = await credentials.resolveCredentialBindingByRef(USER_ID, 'jira', ref, 'check');
        assert.ok(resolved);
        assert.equal(resolved.audit.source, 'team');
        assert.equal(resolved.connectionReference.scope.kind, 'team');
        assert.equal((await credentials.resolveCredentialBinding(USER_ID, 'jira', {}, 'check'))?.connectionId, resolved.connectionId);
        const {connectionId, connectionReference, packageBinding, credentialRevision, credentialDigest, credentialOwnerUserId, provider, audit} = resolved;
        const binding = {connectionId, connectionReference, packageBinding, credentialRevision, credentialDigest, credentialOwnerUserId, provider, audit};
        assert.ok(await credentials.resolveBoundCredential({callerUserId: USER_ID, workflowName: 'check', binding}));
        assert.equal(await credentials.resolveBoundCredential({callerUserId: 'other-user', workflowName: 'check', binding}), null);
        options.teamId = 'other-team';
        assert.equal(await credentials.resolveBoundCredential({callerUserId: USER_ID, workflowName: 'check', binding}), null);
        options.teamId = 'ACME';
        connection.grants.allowedWorkflowNames = [];
        await raw.update({connectionRef: ref}, {grantsJson: JSON.stringify(connection.grants)});
        assert.ok((await credentials.listConnections(USER_ID)).some(row => row.connectionRef === ref));
        assert.deepEqual(await connections.listConnectedProvidersForUser(USER_ID, {...ACCESS, callerTeamId: 'ACME'}), ['jira']);
        assert.deepEqual(await credentials.listConnections('other-user'), []);
        connection.grants.allowedUserIds = [];
        await raw.update({connectionRef: ref}, {grantsJson: JSON.stringify(connection.grants)});
        assert.equal(await credentials.resolveBoundCredential({callerUserId: USER_ID, workflowName: 'check', binding}), null);
    }, options);
});
