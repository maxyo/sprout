import assert from 'node:assert/strict';
import {test} from 'node:test';
import {IntegrationCredentialService} from '../../../src/features/identity/auth/integration-credential.service';
import {TeamCredentialService} from '../../../src/features/identity/auth/team-credential.service';
import {userContext} from '../../../src/features/identity/auth/user-context';
import {RefreshSingleFlight} from '../../../src/features/identity/auth/refresh-single-flight';
import {OAuthTokenError} from '../../../src/features/identity/auth/oauth-token-error';
import type {IntegrationOAuthService} from '../../../src/features/identity/auth/integration-oauth.service';
import type {IntegrationTokenSet} from '../../../src/features/identity/auth/integration-oauth.types';
import type {IntegrationOAuthStateRepository} from '../../../src/features/identity/auth/integration-oauth-state.repository';
import type {IntegrationRegistryService} from '../../../src/features/integrations/core';
import type {IntegrationConnectionService} from '../../../src/features/identity/users/integration-connection.service';
import type {TeamService} from '../../../src/features/identity/users/team.service';
import {TeamSettingsSchema} from '../../../src/features/identity/users/team-settings';
import type {UserService} from '../../../src/features/identity/users/user.service';
import type {IntegrationProviderId as IntegrationProvider} from '@sprout/sdk';

void test('IntegrationCredentialService resolves allowed team credential aliases without exposing token in audit', async () => {
    const repo = new FakeIntegrationRepo();
    repo.seed('svc-delivery', 'gitlab', 'team-secret-token');
    repo.seed('U1', 'gitlab', 'user-secret-token');
    const service = createIntegrationCredentialService(repo, {U1: 'core'}, {
        'sprout/team.core.credentials': {
            delivery: {
                provider: 'gitlab',
                ownerUserId: 'svc-delivery',
                scopes: ['repository:write'],
                allowedUsers: ['U1'],
                allowedWorkflows: ['deploy-flow'],
            },
        },
    });

    const resolved = await userContext.run(
        {userId: 'U1', workflowName: 'deploy-flow'},
        () => service.resolveCredential('U1', 'gitlab', {
            gitlab: {source: 'team', alias: 'delivery', scope: 'repository:write', fallback: 'none'},
        }),
    );

    assert.equal(resolved?.accessToken, 'team-secret-token');
    assert.equal(resolved?.isUserOwned, false);
    assert.deepEqual(resolved?.audit, {
        source: 'team',
        provider: 'gitlab',
        alias: 'delivery',
        scope: 'repository:write',
        ownerUserId: 'svc-delivery',
        teamId: 'core',
        fallback: 'none',
    });
    assert.equal(JSON.stringify(resolved?.audit).includes('team-secret-token'), false);
});

void test('immutable integration binding rechecks team ACL and exact credential revision', async () => {
    const repo = new FakeIntegrationRepo();
    repo.seed('svc-delivery', 'gitlab', 'team-secret-token');
    const service = createIntegrationCredentialService(repo, {
        U1: 'core',
        U2: 'core',
    }, {
        'sprout/team.core.credentials': {
            delivery: {
                provider: 'gitlab',
                ownerUserId: 'svc-delivery',
                allowedUsers: ['U1'],
                allowedWorkflows: ['deploy-flow'],
            },
        },
    });
    const resolved = await service.resolveCredentialBinding('U1', 'gitlab', {
        gitlab: {source: 'team', alias: 'delivery', fallback: 'none'},
    }, 'deploy-flow');
    assert.ok(resolved);
    assert.equal(resolved.connectionId, 'conn_gitlab_svc-delivery');
    assert.equal(resolved.connectionReference.connectionRef, 'conn_gitlab_svc-delivery');
    assert.equal(resolved.credentialRevision, new Date(0).toISOString());
    assert.match(resolved.credentialDigest, /^sha256:[a-f0-9]{64}$/u);
    const binding = {
        provider: resolved.provider,
        connectionId: resolved.connectionId,
        connectionReference: resolved.connectionReference,
        packageBinding: resolved.packageBinding,
        credentialRevision: resolved.credentialRevision,
        credentialDigest: resolved.credentialDigest,
        credentialOwnerUserId: resolved.credentialOwnerUserId,
        audit: resolved.audit,
    };

    assert.equal((await service.resolveBoundCredential({
        callerUserId: 'U1',
        workflowName: 'deploy-flow',
        binding: {
            ...binding,
            authType: resolved.authType,
            accountId: resolved.accountId,
            scopes: resolved.scopes,
        },
    }))?.accessToken, 'team-secret-token');
    assert.equal(await service.resolveBoundCredential({
        callerUserId: 'U2',
        workflowName: 'deploy-flow',
        binding,
    }), null);
    assert.equal(await service.resolveBoundCredential({
        callerUserId: 'U1',
        workflowName: 'deploy-flow',
        binding: {
            ...binding,
            credentialRevision: new Date(1_000).toISOString(),
        },
    }), null);
});

void test('bound integration context never falls back to another runtime credential', async () => {
    const repo = new FakeIntegrationRepo();
    repo.seed('U1', 'jira', 'admitted-jira-token');
    repo.seed('U1', 'gitlab', 'global-gitlab-token');
    const service = createIntegrationCredentialService(repo, {U1: 'core'}, {
        'sprout/team.core.credentials': {},
    });
    const admitted = await service.resolveCredentialBinding('U1', 'jira');
    assert.ok(admitted);
    const boundIntegrationCredentials = new Map<IntegrationProvider, typeof admitted>([
        ['jira', admitted],
    ]);

    const result = await userContext.run({
        userId: 'U1',
        workflowName: 'catalog-flow',
        boundIntegrationCredentials,
    }, async () => ({
        jira: await service.resolveCredential('U1', 'jira'),
        gitlab: await service.resolveCredential('U1', 'gitlab'),
        otherCaller: await service.resolveCredential('U2', 'jira'),
        otherWorkflow: await service.resolveCredential(
            'U1',
            'jira',
            undefined,
            'other-flow',
        ),
    }));

    assert.equal(result.jira?.accessToken, 'admitted-jira-token');
    assert.equal(result.gitlab, null);
    assert.equal(result.otherCaller, null);
    assert.equal(result.otherWorkflow, null);
});

void test('IntegrationCredentialService denies team credential aliases outside permission model', async () => {
    const repo = new FakeIntegrationRepo();
    repo.seed('svc-delivery', 'gitlab', 'team-secret-token');
    const service = createIntegrationCredentialService(repo, {U2: 'core'}, {
        'sprout/team.core.credentials': {
            delivery: {
                provider: 'gitlab',
                ownerUserId: 'svc-delivery',
                allowedUsers: ['U1'],
            },
        },
    });

    await assert.rejects(
        () => service.resolveCredential('U2', 'gitlab', {
            gitlab: {source: 'team', alias: 'delivery', fallback: 'user'},
        }),
        /not allowed/,
    );
});

void test('IntegrationCredentialService falls back to user credentials only when configured', async () => {
    const repo = new FakeIntegrationRepo();
    repo.seed('U1', 'jira', 'user-token');
    const service = createIntegrationCredentialService(repo, {U1: 'core'}, {
        'sprout/team.core.credentials': {},
    });

    const resolved = await service.resolveCredential('U1', 'jira', {
        jira: {source: 'team', alias: 'missing', fallback: 'user'},
    });

    assert.equal(resolved?.accessToken, 'user-token');
    assert.equal(resolved?.isUserOwned, true);
    assert.equal(resolved?.audit.source, 'user');
    assert.equal(resolved?.audit.alias, 'missing');
});

void test('IntegrationCredentialService uses alias fallback when selector omits fallback', async () => {
    const repo = new FakeIntegrationRepo();
    repo.seed('U1', 'gitlab', 'user-token');
    const service = createIntegrationCredentialService(repo, {U1: 'core'}, {
        'sprout/team.core.credentials': {
            delivery: {
                provider: 'gitlab',
                ownerUserId: 'svc-missing',
                fallback: 'user',
            },
        },
    });

    const resolved = await service.resolveCredential('U1', 'gitlab', {
        gitlab: {source: 'team', alias: 'delivery'},
    });

    assert.equal(resolved?.accessToken, 'user-token');
    assert.equal(resolved?.isUserOwned, true);
    assert.equal(resolved?.audit.source, 'user');
    assert.equal(resolved?.audit.alias, 'delivery');
    assert.equal(resolved?.audit.fallback, 'user');
});

void test('IntegrationCredentialService falls back when selected owner credential is deleted during refresh', async () => {
    const repo = new FakeIntegrationRepo();
    repo.seedOauth('svc-expired', 'gitlab', {
        accessToken: 'expired-team-token',
        refreshToken: null,
        expiresAt: new Date(Date.now() - 60_000),
    });
    repo.seed('U1', 'gitlab', 'user-token');
    const service = createIntegrationCredentialService(repo, {U1: 'core'}, {
        'sprout/team.core.credentials': {
            delivery: {
                provider: 'gitlab',
                ownerUserId: 'svc-expired',
                fallback: 'user',
            },
        },
    });

    const resolved = await service.resolveCredential('U1', 'gitlab', {
        gitlab: {source: 'team', alias: 'delivery'},
    });

    assert.equal(resolved?.accessToken, 'user-token');
    assert.equal(resolved?.isUserOwned, true);
    assert.equal(resolved?.audit.source, 'user');
    assert.equal(resolved?.audit.alias, 'delivery');
    assert.equal(resolved?.audit.fallback, 'user');
    assert.equal(await repo.find('svc-expired', 'gitlab'), null);
});

void test('IntegrationCredentialService falls back when selected owner credential is revoked during refresh', async () => {
    const repo = new FakeIntegrationRepo();
    repo.seedOauth('svc-revoked', 'gitlab', {
        accessToken: 'expired-team-token',
        refreshToken: 'revoked-refresh',
        expiresAt: new Date(Date.now() - 60_000),
    });
    repo.seed('U1', 'gitlab', 'user-token');
    const service = createIntegrationCredentialService(repo, {U1: 'core'}, {
        'sprout/team.core.credentials': {
            delivery: {
                provider: 'gitlab',
                ownerUserId: 'svc-revoked',
                fallback: 'user',
            },
        },
    }, {
        async refreshToken(): Promise<IntegrationTokenSet> {
            throw new OAuthTokenError('invalid_grant', 'gitlab OAuth refresh token revoked');
        },
    });

    const resolved = await service.resolveCredential('U1', 'gitlab', {
        gitlab: {source: 'team', alias: 'delivery'},
    });

    assert.equal(resolved?.accessToken, 'user-token');
    assert.equal(resolved?.isUserOwned, true);
    assert.equal(resolved?.audit.source, 'user');
    assert.equal(resolved?.audit.alias, 'delivery');
    assert.equal(resolved?.audit.fallback, 'user');
    assert.equal(await repo.find('svc-revoked', 'gitlab'), null);
});

void test('IntegrationCredentialService accepts explicit workflowName for team credential allowlists', async () => {
    const repo = new FakeIntegrationRepo();
    repo.seed('svc-jira', 'jira', 'team-token');
    const service = createIntegrationCredentialService(repo, {U1: 'core'}, {
        'sprout/team.core.credentials': {
            delivery: {
                provider: 'jira',
                ownerUserId: 'svc-jira',
                allowedWorkflows: ['direct-flow'],
            },
        },
    });

    const resolved = await service.resolveCredential('U1', 'jira', {
        jira: {source: 'team', alias: 'delivery', fallback: 'none'},
    }, 'direct-flow');

    assert.equal(resolved?.accessToken, 'team-token');
    assert.equal(resolved?.audit.source, 'team');
});

class FakeIntegrationRepo {
    private readonly rows = new Map<string, {
        authType: 'oauth' | 'pat_bearer' | 'pat_basic';
        accessToken: string;
        refreshToken: string | null;
        expiresAt: Date | null;
        accountId: string | null;
        scopes: string | null;
    }>();

    seed(userId: string, provider: IntegrationProvider, accessToken: string): void {
        this.rows.set(`${provider}:${userId}`, {
            authType: 'pat_bearer',
            accessToken,
            refreshToken: null,
            expiresAt: null,
            accountId: userId,
            scopes: null,
        });
    }

    seedOauth(userId: string, provider: IntegrationProvider, overrides: {
        accessToken: string;
        refreshToken: string | null;
        expiresAt: Date | null;
    }): void {
        this.rows.set(`${provider}:${userId}`, {
            authType: 'oauth',
            accessToken: overrides.accessToken,
            refreshToken: overrides.refreshToken,
            expiresAt: overrides.expiresAt,
            accountId: userId,
            scopes: null,
        });
    }

    async find(userId: string, provider: IntegrationProvider): Promise<{
        authType: 'oauth' | 'pat_bearer' | 'pat_basic';
        accessToken: string;
        refreshToken: string | null;
        expiresAt: Date | null;
        accountId: string | null;
        scopes: string | null;
    } | null> {
        return this.rows.get(`${provider}:${userId}`) ?? null;
    }

    async upsertOAuth(userId: string, provider: IntegrationProvider, tokens: IntegrationTokenSet): Promise<void> {
        const existing = await this.find(userId, provider);
        this.rows.set(`${provider}:${userId}`, {
            authType: 'oauth',
            accessToken: tokens.accessToken,
            refreshToken: tokens.refreshToken,
            expiresAt: tokens.expiresAt,
            accountId: tokens.accountId ?? existing?.accountId ?? null,
            scopes: tokens.scope,
        });
    }

    async delete(userId: string, provider: IntegrationProvider): Promise<void> {
        this.rows.delete(`${provider}:${userId}`);
    }
}

function createIntegrationCredentialService(
    repo: FakeIntegrationRepo,
    directions: Record<string, string | null>,
    rawConfig: Record<string, unknown>,
    oauth: Partial<IntegrationOAuthService> = {},
): IntegrationCredentialService {
    const teamCredentials = new TeamCredentialService(
        {getSettings(teamId: string) {
            const source = rawConfig[`sprout/team.${teamId}.credentials`];
            const aliases = source && typeof source === 'object' ? Object.entries(source).map(([alias, entry]) => ({alias, ...(entry as Record<string, unknown>)})) : [];
            return TeamSettingsSchema.parse({credentialAliases: aliases});
        }} as TeamService,
        {
            async findByUserId(userId: string) {
                const configured = Object.entries(rawConfig).find(([, aliases]) => aliases !== null && typeof aliases === 'object' && Object.values(aliases).some((entry: unknown) => entry !== null && typeof entry === 'object' && 'ownerUserId' in entry && entry.ownerUserId === userId));
                const ownerTeam = configured?.[0].match(/^sprout\/team\.(.+)\.credentials$/u)?.[1];
                return {userId, teamId: directions[userId] ?? ownerTeam ?? ''};
            },
        } as unknown as UserService,
    );
    return new IntegrationCredentialService(
        oauth as IntegrationOAuthService,
        connectionService(repo),
        {} as IntegrationOAuthStateRepository,
        {
            listProviderIds() {
                return ['gitlab', 'jira'];
            },
            labelFor(provider: string) {
                return provider;
            },
            get(provider: IntegrationProvider) {
                return {packageBinding: testPackageBinding(provider)};
            },
        } as unknown as IntegrationRegistryService,
        new RefreshSingleFlight(),
        teamCredentials,
    );
}

function connectionService(repo: FakeIntegrationRepo): IntegrationConnectionService {
    const listOwnedForProvider = async (scope: {id: string}, provider: IntegrationProvider) => {
        const stored = await repo.find(scope.id, provider);
        return stored ? [{
            reference: {
                provider,
                scope: {kind: 'user' as const, id: scope.id},
                connectionRef: `conn_${provider}_${scope.id}`,
            },
            connectionAlias: 'primary',
            packageBinding: testPackageBinding(provider),
            state: 'enabled',
            capabilities: [],
            createdAt: new Date(0),
            updatedAt: new Date(0),
        }] : [];
    };
    return {
        async listForProvider(scope: {id: string}, provider: IntegrationProvider) {
            return (await listOwnedForProvider(scope, provider)).map(({connectionAlias: _connectionAlias, ...row}) => row);
        },
        async listOwnedForProvider(scope: {id: string}, provider: IntegrationProvider) {
            return await listOwnedForProvider(scope, provider);
        },
        async resolveCredentialMaterial(request: {
            selector: {provider: IntegrationProvider; scope: {id: string}};
        }) {
            const stored = await repo.find(request.selector.scope.id, request.selector.provider);
            if (!stored) {
                return {
                    ok: false,
                    error: {
                        code: 'connection_unavailable',
                        message: 'unavailable',
                        provider: request.selector.provider,
                        scope: request.selector.scope,
                    },
                };
            }
            const reference = {
                provider: request.selector.provider,
                scope: {kind: 'user' as const, id: request.selector.scope.id},
                connectionRef: `conn_${request.selector.provider}_${request.selector.scope.id}`,
            };
            const packageBinding = testPackageBinding(request.selector.provider);
            return {
                ok: true,
                connection: {
                    ok: true,
                    connection: {
                        connectionId: reference.connectionRef,
                        reference,
                        capabilities: [],
                        packageBinding,
                    },
                },
                credential: {
                    ...stored,
                    expiresAt: stored.expiresAt?.toISOString() ?? null,
                },
                credentialUpdatedAt: new Date(0),
                packageBinding,
            };
        },
        async replaceCredential(reference: {provider: IntegrationProvider; scope: {id: string}}, _version: Date, material: {
            accessToken: string;
            refreshToken: string | null;
            expiresAt: string | null;
            scopes: string | null;
            accountId: string | null;
        }) {
            await repo.upsertOAuth(reference.scope.id, reference.provider, {
                accessToken: material.accessToken,
                refreshToken: material.refreshToken,
                expiresAt: material.expiresAt === null ? null : new Date(material.expiresAt),
                scope: material.scopes,
                accountId: material.accountId,
            });
            return true;
        },
        async removeIfCurrent(reference: {provider: IntegrationProvider; scope: {id: string}}) {
            await repo.delete(reference.scope.id, reference.provider);
            return true;
        },
    } as unknown as IntegrationConnectionService;
}

function testPackageBinding(provider: IntegrationProvider) {
    return {
        packageName: provider === 'gitlab' ? '@sprout/scm' : `@sprout/${provider}`,
        packageVersion: '1.0.0',
        credentialSchemaVersion: 1,
        configRevision: 'v1',
    };
}
