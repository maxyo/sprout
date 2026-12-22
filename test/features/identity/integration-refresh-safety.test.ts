import assert from 'node:assert/strict';
import {test} from 'node:test';
import {IntegrationCredentialService} from '../../../src/features/identity/auth/integration-credential.service';
import type {IntegrationOAuthStateRepository} from '../../../src/features/identity/auth/integration-oauth-state.repository';
import type {IntegrationOAuthService} from '../../../src/features/identity/auth/integration-oauth.service';
import type {IntegrationTokenSet} from '../../../src/features/identity/auth/integration-oauth.types';
import {RefreshSingleFlight} from '../../../src/features/identity/auth/refresh-single-flight';
import {OAuthTokenError, isInvalidGrantError} from '../../../src/features/identity/auth/oauth-token-error';
import {TokenCipherService} from '../../../src/features/identity/auth/token-cipher.service';
import {isRecord} from '../../../src/features/identity/auth/oauth-http.utils';
import {hashToken} from '../../../src/shared/utils/token-hash';
import {
    IntegrationAuthTypeSchema,
    type IntegrationAuthType,
    type IntegrationProviderId as IntegrationProvider,
} from '@sprout/sdk';
import type {IntegrationConnectionService} from '../../../src/features/identity/users/integration-connection.service';
import type {IntegrationRegistryService} from '../../../src/features/integrations/core';
import {createAppConfig, secret} from '../../helpers/config.helper';

const VALID_KEY = Buffer.alloc(32, 5).toString('base64');

type StoredIntegrationRecord = {
    userId: string;
    provider: IntegrationProvider;
    authType: IntegrationAuthType;
    accessToken: string;
    refreshToken: string | null;
    expiresAt: Date | null;
    scopes: string | null;
    accountId: string | null;
};

type SavedIntegrationRecordLike = Omit<StoredIntegrationRecord, 'userId' | 'provider'>;

class FakeIntegrationRepo {
    private store = new Map<string, StoredIntegrationRecord>();
    public deleted: string[] = [];
    public saves = 0;

    seed(cred: StoredIntegrationRecord): void {
        this.store.set(integrationKey(cred.provider, cred.userId), cred);
    }

    async find(userId: string, provider: IntegrationProvider): Promise<StoredIntegrationRecord | null> {
        return this.store.get(integrationKey(provider, userId)) ?? null;
    }

    async listForUser(userId: string): Promise<StoredIntegrationRecord[]> {
        return [...this.store.values()].filter((record) => record.userId === userId);
    }

    async listProvidersForUser(userId: string): Promise<IntegrationProvider[]> {
        return (await this.listForUser(userId)).map((record) => record.provider);
    }

    async upsertOAuth(userId: string, provider: IntegrationProvider, tokens: IntegrationTokenSet): Promise<void> {
        this.saves += 1;
        const existing = this.store.get(integrationKey(provider, userId)) ?? storedIntegration({userId, provider});
        this.store.set(integrationKey(provider, userId), {
            ...existing,
            authType: 'oauth',
            accessToken: tokens.accessToken,
            refreshToken: tokens.refreshToken,
            expiresAt: tokens.expiresAt,
            scopes: tokens.scope,
            accountId: tokens.accountId,
        });
    }

    async save(userId: string, provider: IntegrationProvider, record: SavedIntegrationRecordLike): Promise<void> {
        this.store.set(integrationKey(provider, userId), {userId, provider, ...record});
    }

    async delete(userId: string, provider: IntegrationProvider): Promise<void> {
        this.deleted.push(integrationKey(provider, userId));
        this.store.delete(integrationKey(provider, userId));
    }
}

function integrationKey(provider: string, userId: string): string {
    return `${provider}:${userId}`;
}

function storedIntegration(overrides: Partial<StoredIntegrationRecord> = {}): StoredIntegrationRecord {
    return {
        userId: 'U1',
        provider: 'jira',
        authType: 'oauth',
        accessToken: 'old-access',
        refreshToken: 'old-refresh',
        expiresAt: new Date(Date.now() + 60 * 1000),
        scopes: 'read:jira-work',
        accountId: 'account-1',
        ...overrides,
    };
}

function integrationCredentials(
    repo: FakeIntegrationRepo,
    oauth: Partial<IntegrationOAuthService>,
): IntegrationCredentialService {
    return new IntegrationCredentialService(
        oauth as IntegrationOAuthService,
        connectionService(repo),
        {} as IntegrationOAuthStateRepository,
        {
            listProviderIds() {
                return ['jira'];
            },
            labelFor(provider: IntegrationProvider) {
                return provider;
            },
            get() {
                return {packageBinding: jiraPackageBinding()};
            },
            getConnector() {
                return undefined;
            },
        } as unknown as IntegrationRegistryService,
        new RefreshSingleFlight(),
        {
            async resolveTeamCredential() {
                return null;
            },
        } as never,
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
            packageBinding: jiraPackageBinding(),
            state: 'enabled',
            capabilities: [],
            createdAt: new Date(0),
            updatedAt: new Date(0),
        }] : [];
    };
    const replaceCredential = async (reference: {provider: IntegrationProvider; scope: {id: string}}, _version: Date, material: unknown) => {
        if (!isRecord(material)) return false;
        await repo.save(reference.scope.id, reference.provider, {
            authType: IntegrationAuthTypeSchema.parse(material.authType),
            accessToken: String(material.accessToken),
            refreshToken: material.refreshToken === null ? null : String(material.refreshToken),
            expiresAt: material.expiresAt === null ? null : new Date(String(material.expiresAt)),
            scopes: material.scopes === null ? null : String(material.scopes),
            accountId: material.accountId === null ? null : String(material.accountId),
        });
        repo.saves += 1;
        return true;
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
            const packageBinding = jiraPackageBinding();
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
                    authType: stored.authType,
                    accessToken: stored.accessToken,
                    refreshToken: stored.refreshToken,
                    expiresAt: stored.expiresAt?.toISOString() ?? null,
                    scopes: stored.scopes,
                    accountId: stored.accountId,
                },
                credentialUpdatedAt: new Date(0),
                packageBinding,
            };
        },
        replaceCredential,
        refreshRuntimeCredential: replaceCredential,
        async removeIfCurrent(reference: {provider: IntegrationProvider; scope: {id: string}}) {
            await repo.delete(reference.scope.id, reference.provider);
            return true;
        },
    } as unknown as IntegrationConnectionService;
}

function jiraPackageBinding() {
    return {
        packageName: '@sprout/jira',
        packageVersion: '1.0.0',
        credentialSchemaVersion: 1,
        configRevision: 'v1',
    };
}

void test('isRecord rejects null, arrays, primitives and accepts plain objects', () => {
    assert.equal(isRecord({a: 1}), true);
    assert.equal(isRecord(null), false);
    assert.equal(isRecord([1, 2]), false);
    assert.equal(isRecord('x'), false);
    assert.equal(isRecord(7), false);
});

void test('OAuthTokenError gates destructive revocation on the exact provider code', () => {
    assert.equal(isInvalidGrantError(new OAuthTokenError('invalid_grant', 'revoked')), true);
    assert.equal(isInvalidGrantError(new OAuthTokenError('temporarily_unavailable', 'retry')), false);
    assert.equal(isInvalidGrantError(new Error('OAuth token exchange failed: invalid_grant')), false);
});

void test('hashToken produces a stable sha256 hex that is not the raw token', () => {
    const hashed = hashToken('integration-secret');
    assert.match(hashed, /^[0-9a-f]{64}$/);
    assert.notEqual(hashed, 'integration-secret');
    assert.equal(hashed, hashToken('integration-secret'));
});

void test('TokenCipherService decrypts only authenticated current ciphertext', () => {
    const cipher = new TokenCipherService(createAppConfig({
        integrationEncryptionKey: secret(VALID_KEY),
    }));
    assert.throws(() => cipher.decrypt('legacy-plain'), /non-encrypted token/);
    assert.throws(() => cipher.decrypt('enc:v2:garbage'), /unsupported cipher version/);
    assert.equal(cipher.decrypt(cipher.encrypt('round-trip')), 'round-trip');
});

void test('integration refresh keeps the credential on a transient provider failure', async () => {
    const repo = new FakeIntegrationRepo();
    repo.seed(storedIntegration());
    const service = integrationCredentials(repo, {
        async refreshToken(): Promise<IntegrationTokenSet> {
            throw new Error('fetch failed: ECONNRESET');
        },
    });

    const result = await service.resolveCredential('U1', 'jira');

    assert.equal(result, null);
    assert.deepEqual(repo.deleted, []);
    assert.equal((await repo.find('U1', 'jira'))?.accessToken, 'old-access');
});

void test('integration refresh deletes the credential on confirmed invalid_grant', async () => {
    const repo = new FakeIntegrationRepo();
    repo.seed(storedIntegration());
    const service = integrationCredentials(repo, {
        async refreshToken(): Promise<IntegrationTokenSet> {
            throw new OAuthTokenError('invalid_grant', 'jira OAuth error');
        },
    });

    const result = await service.resolveCredential('U1', 'jira');

    assert.equal(result, null);
    assert.deepEqual(repo.deleted, ['jira:U1']);
    assert.equal(await repo.find('U1', 'jira'), null);
});

void test('parallel integration refreshes collapse into one upstream rotation', async () => {
    const repo = new FakeIntegrationRepo();
    repo.seed(storedIntegration({refreshToken: 'old-refresh'}));
    let calls = 0;
    const service = integrationCredentials(repo, {
        async refreshToken(): Promise<IntegrationTokenSet> {
            calls += 1;
            await new Promise((resolve) => setTimeout(resolve, 10));
            return integrationTokenSet({
                accessToken: 'fresh-access',
                refreshToken: 'rotated-refresh',
                expiresAt: hoursFromNow(2),
                accountId: 'account-2',
            });
        },
    });

    const [first, second] = await Promise.all([
        service.resolveCredential('U1', 'jira'),
        service.resolveCredential('U1', 'jira'),
    ]);

    assert.equal(calls, 1);
    assert.equal(first?.accessToken, 'fresh-access');
    assert.equal(second?.accessToken, 'fresh-access');
    assert.equal((await repo.find('U1', 'jira'))?.refreshToken, 'rotated-refresh');
    assert.equal(repo.saves, 1);
});

void test('integration refresh retries once with the latest DB token after invalid_grant from rotation', async () => {
    const repo = new FakeIntegrationRepo();
    repo.seed(storedIntegration({refreshToken: 'stale-refresh'}));
    let calls = 0;
    const service = integrationCredentials(repo, {
        async refreshToken(_provider: IntegrationProvider, refreshToken: string): Promise<IntegrationTokenSet> {
            calls += 1;
            if (refreshToken === 'stale-refresh') {
                repo.seed(storedIntegration({refreshToken: 'rotated-by-peer'}));
                throw new OAuthTokenError('invalid_grant', 'jira OAuth error');
            }
            assert.equal(refreshToken, 'rotated-by-peer');
            return integrationTokenSet({
                accessToken: 'fresh-after-retry',
                refreshToken: 'fresh-refresh',
                expiresAt: hoursFromNow(2),
            });
        },
    });

    const result = await service.resolveCredential('U1', 'jira');

    assert.equal(calls, 2);
    assert.equal(result?.accessToken, 'fresh-after-retry');
    assert.deepEqual(repo.deleted, []);
    assert.equal((await repo.find('U1', 'jira'))?.refreshToken, 'fresh-refresh');
});

function integrationTokenSet(overrides: Partial<IntegrationTokenSet> = {}): IntegrationTokenSet {
    return {
        accessToken: 'integration-access',
        refreshToken: 'integration-refresh',
        expiresAt: null,
        scope: 'integration-scope',
        accountId: null,
        ...overrides,
    };
}

function hoursFromNow(hours: number): Date {
    return new Date(Date.now() + hours * 60 * 60 * 1000);
}
