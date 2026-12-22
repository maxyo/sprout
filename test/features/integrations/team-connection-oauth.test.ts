import {z} from 'zod';
import {IntegrationInvocationService} from '../../../src/features/integrations/audit/integration-invocation.service';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import {IntegrationConnectionEntity} from '../../../src/features/identity/users/entities/integration-connection.entity';
import {IntegrationOAuthStateEntity} from '../../../src/features/identity/auth/entities/integration-oauth-state.entity';
import {IntegrationConnectionRepository} from '../../../src/features/identity/users/integration-connection.repository';
import {IntegrationConnectionService} from '../../../src/features/identity/users/integration-connection.service';
import {IntegrationCredentialService} from '../../../src/features/identity/auth/integration-credential.service';
import {IntegrationOAuthStateRepository} from '../../../src/features/identity/auth/integration-oauth-state.repository';
import {TokenCipherService} from '../../../src/features/identity/auth/token-cipher.service';
import {RefreshSingleFlight} from '../../../src/features/identity/auth/refresh-single-flight';
import type {TeamCredentialService} from '../../../src/features/identity/auth/team-credential.service';
import type {IntegrationRegistryService} from '../../../src/features/integrations/core';
import type {IntegrationOAuthService} from '../../../src/features/identity/auth/integration-oauth.service';
import type {TeamAccessService} from '../../../src/features/identity/users/team-access.service';
import {createAppConfig} from '../../helpers/config.helper';
import {initializeConnectionHistory} from '../../helpers/connection-history.helper';

void test('team OAuth binds admin actor to explicit target and revocation prevents exchange or persistence', async () => {
    const db = new DataSource({type: 'better-sqlite3', database: ':memory:', entities: [IntegrationConnectionEntity, IntegrationOAuthStateEntity], synchronize: true});
    await db.initialize();
    try {
        await initializeConnectionHistory(db);
        const config = createAppConfig(); const cipher = new TokenCipherService(config);
        const repository = new IntegrationConnectionRepository(db.getRepository(IntegrationConnectionEntity), cipher);
        const connections = new IntegrationConnectionService(repository);
        const states = new IntegrationOAuthStateRepository(db.getRepository(IntegrationOAuthStateEntity), config, cipher);
        let active = true; let exchanges = 0; let stateSequence = 0;
        const access = {async requireTeam(userId: string, teamId: string) {
            assert.equal(userId, 'admin-real'); assert.equal(teamId, 'target-team');
            if (!active) throw new Error('membership revoked');
            return {userId, teamId: 'admin-home-team', role: 'admin'};
        }} as unknown as TeamAccessService;
        const oauth = {
            isProviderConfigured: () => true,
            newState: () => `state-${++stateSequence}`,
            buildAuthUrl: (_provider: string, state: string) => ({provider: 'google', state, authUrl: `https://provider.example.test/?state=${state}`}),
            async exchangeCode() {exchanges += 1; return {accessToken: 'private-oauth-token', refreshToken: null, expiresAt: null, scope: null, accountId: null};},
        } as unknown as IntegrationOAuthService;
        const registry = {getConnector: () => ({}), get: () => ({packageBinding: {packageName: '@sprout/calendar', packageVersion: '1.0.0', credentialSchemaVersion: 1, configRevision: 'v1'}})} as unknown as IntegrationRegistryService;
        const credentials = new IntegrationCredentialService(oauth, connections, states, registry, new RefreshSingleFlight(), {} as TeamCredentialService, access);
        const target = {teamId: 'target-team', connectionAlias: 'calendar', capabilities: [], grants: {allowedUserIds: ['runtime-user'], allowedWorkflowNames: []}};
        const started = await credentials.connectTeam('admin-real', 'google', {clientSecret: 'secret-config'}, null, target, 'request-1');
        assert.equal(started.kind, 'oauth');
        active = false;
        await assert.rejects(() => credentials.completeAuth('state-1', 'provider-code'), /revoked/u);
        assert.equal(exchanges, 0);
        assert.equal(await db.getRepository(IntegrationConnectionEntity).count(), 0);
        active = true;
        await credentials.connectTeam('admin-real', 'google', {clientSecret: 'secret-config'}, null, target, 'request-2');
        await credentials.completeAuth('state-2', 'provider-code');
        assert.equal(exchanges, 1);
        const row = await db.getRepository(IntegrationConnectionEntity).findOneByOrFail({ownerId: 'target-team'});
        assert.equal(row.ownerKind, 'team');
        assert.equal(row.credentialCiphertext.includes('private-oauth-token'), false);
        const audit: unknown = await db.query('SELECT actorUserId, teamId FROM integration_connection_changes');
        assert.deepEqual(audit, [{actorUserId: 'admin-real', teamId: 'target-team'}]);
    } finally {await db.destroy();}
});

void test('team OAuth runtime refresh keeps management restricted, persists by CAS and rechecks current grants', async () => {
    const db = new DataSource({type: 'better-sqlite3', database: ':memory:', entities: [IntegrationConnectionEntity], synchronize: true});
    await db.initialize();
    try {
        await initializeConnectionHistory(db);
        const config = createAppConfig();
        const repository = new IntegrationConnectionRepository(db.getRepository(IntegrationConnectionEntity), new TokenCipherService(config));
        const connections = new IntegrationConnectionService(repository);
        const history = new IntegrationInvocationService(db);
        const binding = {packageName: '@sprout/calendar', packageVersion: '1.0.0', credentialSchemaVersion: 1, configRevision: 'v1'};
        const created = await repository.create({provider: 'google', scope: {kind: 'team', id: 'target-team'}, packageBinding: binding,
            connectionAlias: 'calendar', capabilities: [], grants: {allowedUserIds: ['runtime-user'], allowedWorkflowNames: ['daily']},
            credential: {authType: 'oauth', accessToken: 'expired', refreshToken: 'refresh-secret', expiresAt: '2020-01-01T00:00:00.000Z', accountId: null, scopes: null},
            config: {}, idempotencyKey: 'team-refresh'});
        let allowed = true; let refreshed = 0; let revokeDuringRefresh = false;
        const runtimeAccess = () => ({callerUserId: 'runtime-user', callerTeamId: allowed ? 'target-team' : null, callerRole: 'user' as const, workflowName: 'daily'});
        const team = {connectionAccess: async () => runtimeAccess()} as unknown as TeamCredentialService;
        const oauth = {async refreshToken() {
            refreshed += 1;
            assert.equal((await history.list('target-team', {source: 'service'})).items[0]?.status, 'running');
            if (revokeDuringRefresh) allowed = false;
            return {accessToken: 'fresh-secret', refreshToken: 'rotated-secret', expiresAt: new Date(Date.now() + 3_600_000), scope: null, accountId: null};
        }} as unknown as IntegrationOAuthService;
        const registry = {get: () => ({packageBinding: binding})} as unknown as IntegrationRegistryService;
        const credentials = new IntegrationCredentialService(oauth, connections, {} as IntegrationOAuthStateRepository,
            registry, new RefreshSingleFlight(), team, undefined, history);
        assert.equal(await connections.replaceCredential({provider: created.provider, scope: created.scope, connectionRef: created.connectionRef}, created.updatedAt, {token: 'unapproved'}, runtimeAccess()), false);
        const resolved = await credentials.resolveCredentialBindingByRef('runtime-user', 'google', created.connectionRef, 'daily');
        assert.equal(resolved?.accessToken, 'fresh-secret');
        assert.equal(refreshed, 1);
        const current = await repository.findByRef(created.connectionRef); assert.ok(current);
        await repository.replaceCredential(current.connectionId, current.updatedAt,
            {authType: 'oauth', accessToken: 'expired-again', refreshToken: 'refresh-secret', expiresAt: '2020-01-01T00:00:00.000Z', accountId: null, scopes: null});
        revokeDuringRefresh = true;
        assert.equal(await credentials.resolveCredentialBindingByRef('runtime-user', 'google', created.connectionRef, 'daily'), null);
        const after = await repository.findByRef(created.connectionRef); assert.ok(after);
        assert.equal(z.object({accessToken: z.string()}).parse((await repository.readCredentialSnapshot(after.connectionId, binding)).credential).accessToken, 'expired-again');
        assert.equal((await history.list('target-team', {source: 'service'})).total, 2);
        assert.equal(JSON.stringify(await history.list('target-team', {})).includes('fresh-secret'), false);
    } finally {await db.destroy();}
});
