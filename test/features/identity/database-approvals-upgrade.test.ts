import 'reflect-metadata';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import type {DataSource} from 'typeorm';
import {z} from 'zod';
import {IntegrationCredentialService, type ImmutableIntegrationCredentialBinding} from '../../../src/features/identity/auth/integration-credential.service';
import type {IntegrationOAuthService} from '../../../src/features/identity/auth/integration-oauth.service';
import type {IntegrationOAuthStateRepository} from '../../../src/features/identity/auth/integration-oauth-state.repository';
import {RefreshSingleFlight} from '../../../src/features/identity/auth/refresh-single-flight';
import {TeamCredentialService} from '../../../src/features/identity/auth/team-credential.service';
import {TokenCipherService} from '../../../src/features/identity/auth/token-cipher.service';
import {upgradeDatabaseApprovals, type DatabaseApprovalsUpgrade} from '../../../src/features/identity/users/database-approvals-upgrade';
import {IntegrationConnectionEntity} from '../../../src/features/identity/users/entities/integration-connection.entity';
import {IntegrationConnectionRepository} from '../../../src/features/identity/users/integration-connection.repository';
import {IntegrationConnectionService} from '../../../src/features/identity/users/integration-connection.service';
import {TeamEntity} from '../../../src/features/identity/users/team.entity';
import type {TeamService} from '../../../src/features/identity/users/team.service';
import {UserEntity} from '../../../src/features/identity/users/user.entity';
import type {UserService} from '../../../src/features/identity/users/user.service';
import type {IntegrationRegistryService} from '../../../src/features/integrations/core';
import {workflowIntegrationBindingRef} from '../../../src/features/workflows/engine/action-admission';
import {WorkflowRunEntity, type WorkflowRunStatus} from '../../../src/features/workflows/entities/workflow-run.entity';
import {initDataSource} from '../../../src/platform/persistence/data-source';
import {createAppConfig, secret} from '../../helpers/config.helper';
import {catalogWorkflowRunFixture} from '../../helpers/workflow-run.fixture';

const sourceRevision = `sha256:${'1'.repeat(64)}`;
const targetBinding = {packageName: '@sprout/database', packageVersion: '2.0.0', credentialSchemaVersion: 1, configRevision: `sha256:${'2'.repeat(64)}`};
const sourceConfig = z.object({driver: z.literal('postgres'), host: z.string(), database: z.string()}).strict();
const targetConfig = sourceConfig.extend({approvesMode: z.enum(['critical', 'normal']).default('critical')});
const normalRef = 'declared:database:team:ACME:payments-stage-postgres';
const otherRef = 'declared:database:user:operator:other';
const config = {driver: 'postgres', host: 'fixture.internal', database: 'payments'};
const material = {authType: 'username_password', username: 'fixture-reader', password: 'synthetic-secret-do-not-log'};
const upgrade: DatabaseApprovalsUpgrade = {
    actorUserId: 'operator', sourceRevision, derivedSourceRevision: sourceRevision, targetBinding, sourceConfig, targetConfig,
    normalTarget: {teamId: 'ACME', connectionRef: normalRef},
};
const triggerName = 'TRG_integration_connections_immutable_package_binding';

void test('database approvals upgrade preserves identities, credential ciphertext, grants and settings; replay does not churn versions or audits', async () => {
    await fixture(async (source, cipher) => {
        await insertConnection(source, cipher, {connectionRef: otherRef, id: otherRef, ownerKind: 'user', ownerId: 'operator', state: 'disabled', updatedAt: new Date('2099-01-01T00:00:00.000Z')});
        await insertConnection(source, cipher, {connectionRef: 'declared:database:team:ACME:unavailable', id: 'unavailable', state: 'unavailable'});
        await insertConnection(source, cipher, {connectionRef: 'declared:rabbitmq:team:ACME:messages', id: 'messages', provider: 'rabbitmq', packageName: '@sprout/rabbitmq'});
        const before = await snapshot(source);
        assert.equal(await apply(source, cipher), 3);
        const after = await snapshot(source);
        assert.deepEqual(after.teams, before.teams);
        assert.deepEqual(after.users, before.users);
        assert.deepEqual(after.triggers, before.triggers);
        for (const old of before.connections) {
            const current = after.connections.find(row => row.id === old.id);
            assert.ok(current);
            if (old.provider !== 'database') { assert.deepEqual(current, old); continue; }
            assert.deepEqual({...current}, {...old, configCiphertext: current.configCiphertext, configRevision: targetBinding.configRevision, updatedAt: current.updatedAt});
            assert.ok(current.updatedAt.getTime() > old.updatedAt.getTime());
            assert.notEqual(current.configCiphertext, old.configCiphertext);
            assert.deepEqual(JSON.parse(cipher.decrypt(current.configCiphertext)) as unknown, {...config, approvesMode: old.connectionRef === normalRef ? 'normal' : 'critical'});
            assert.deepEqual(JSON.parse(cipher.decrypt(current.credentialCiphertext)) as unknown, material);
        }
        const changes = z.array(z.object({connectionRef: z.string(), changedFieldsJson: z.string(), version: z.string(), actorUserId: z.string()})).parse(after.changes);
        assert.equal(changes.length, 3);
        for (const change of changes) {
            assert.equal(change.actorUserId, 'operator');
            assert.deepEqual(JSON.parse(change.changedFieldsJson) as unknown, ['config.approvesMode', 'configRevision']);
            assert.equal(change.version, after.connections.find(row => row.connectionRef === change.connectionRef)?.updatedAt.toISOString());
        }
        assert.equal(JSON.stringify(changes).includes(material.password), false);
        assert.equal(await apply(source, cipher), 0);
        assert.deepEqual(await snapshot(source), after);
        await assertImmutableGuards(source);
    });
});

void test('old immutable credential pins cannot authorize the upgraded connection, while fresh binding and grants still resolve', async () => {
    await fixture(async (source, cipher) => {
        let activeBinding = {...targetBinding, configRevision: sourceRevision};
        const repository = new IntegrationConnectionRepository(source.getRepository(IntegrationConnectionEntity), cipher);
        const credentials = new IntegrationCredentialService(
            {} as IntegrationOAuthService,
            new IntegrationConnectionService(repository),
            {} as IntegrationOAuthStateRepository,
            {get: () => ({packageBinding: activeBinding})} as unknown as IntegrationRegistryService,
            new RefreshSingleFlight(),
            new TeamCredentialService({getSettings: () => null} as unknown as TeamService,
                {findByUserId: (userId: string) => source.getRepository(UserEntity).findOneBy({userId})} as unknown as UserService),
        );
        const old = await credentials.resolveCredentialBindingByRef('operator', 'database', normalRef, 'fixture-workflow');
        assert.ok(old);
        const pinned = immutableBinding(old);
        assert.ok(await credentials.resolveBoundCredential({callerUserId: 'operator', workflowName: 'fixture-workflow', binding: pinned}));
        await apply(source, cipher);
        activeBinding = targetBinding;
        assert.equal(await credentials.resolveBoundCredential({callerUserId: 'operator', workflowName: 'fixture-workflow', binding: pinned}), null);
        assert.equal(await source.getRepository(IntegrationConnectionEntity).count(), 1);
        const fresh = await credentials.resolveCredentialBindingByRef('operator', 'database', normalRef, 'fixture-workflow');
        assert.ok(fresh);
        assert.equal(fresh.connectionId, old.connectionId);
        assert.equal(fresh.credentialDigest, old.credentialDigest);
        assert.notEqual(fresh.credentialRevision, old.credentialRevision);
        assert.notEqual(workflowIntegrationBindingRef(fresh), workflowIntegrationBindingRef(old));
        assert.equal(fresh.integrationConfig.approvesMode, 'normal');
        assert.ok(await credentials.resolveBoundCredential({callerUserId: 'operator', workflowName: 'fixture-workflow', binding: immutableBinding(fresh)}));
        assert.equal(await credentials.resolveCredentialBindingByRef('operator', 'database', normalRef, 'ungranted-workflow'), null);
    });
});

void test('replay refuses to overwrite a normal target subsequently changed by its owner', async () => {
    await fixture(async (source, cipher) => {
        await apply(source, cipher);
        const repository = new IntegrationConnectionRepository(source.getRepository(IntegrationConnectionEntity), cipher);
        const current = await repository.findByRef(normalRef);
        assert.ok(current);
        await repository.update(normalRef, current.updatedAt, {config: {...current.config, approvesMode: 'critical'}});
        const before = await snapshot(source);
        await assert.rejects(apply(source, cipher), /database_approvals_upgrade_target_mismatch/u);
        assert.deepEqual(await snapshot(source), before);
    });
});

void test('all resumable states block only exact pending connection refs; unrelated recovery and completed pins remain unchanged', async () => {
    await fixture(async (source, cipher) => {
        for (const status of ['queued', 'running', 'waiting', 'cancelling', 'recovery_required'] as const) {
            await insertRun(source, `bound-${status}`, status, normalRef);
            const before = await snapshot(source);
            await assert.rejects(apply(source, cipher), /database_approvals_upgrade_bound_workflows/u);
            assert.deepEqual(await snapshot(source), before);
            await source.getRepository(WorkflowRunEntity).delete({id: `bound-${status}`});
        }
        await insertRun(source, 'unrelated-recovery', 'recovery_required', otherRef);
        await insertRun(source, 'completed-old-pin', 'completed', normalRef);
        const runs = await source.getRepository(WorkflowRunEntity).find({order: {id: 'ASC'}});
        assert.equal(await apply(source, cipher), 1);
        assert.deepEqual(await source.getRepository(WorkflowRunEntity).find({order: {id: 'ASC'}}), runs);
        await insertRun(source, 'new-running-pin', 'running', normalRef);
        assert.equal(await apply(source, cipher), 0);
    });
});

void test('unparseable active workflow bindings fail closed without changing connections or trigger', async () => {
    await fixture(async (source, cipher) => {
        await insertRun(source, 'invalid-authority', 'recovery_required', otherRef);
        await source.getRepository(WorkflowRunEntity).update({id: 'invalid-authority'}, {connectionBindingsJson: '{invalid'});
        const before = await snapshot(source);
        await assert.rejects(apply(source, cipher), /database_approvals_upgrade_workflow_binding_invalid/u);
        assert.deepEqual(await snapshot(source), before);
    });
});

void test('missing and modified immutable binding triggers fail closed before any write', async () => {
    await fixture(async (source, cipher) => {
        const original = z.array(z.object({sql: z.string()})).parse(await source.query('SELECT sql FROM sqlite_master WHERE name = ?', [triggerName]))[0].sql;
        await source.query(`DROP TRIGGER "${triggerName}"`);
        let before = await snapshot(source);
        await assert.rejects(apply(source, cipher), /database_approvals_upgrade_trigger_mismatch/u);
        assert.deepEqual(await snapshot(source), before);
        await source.query(original.replace("'integration connection package binding is immutable'", "'unexpected trigger replacement'"));
        before = await snapshot(source);
        await assert.rejects(apply(source, cipher), /database_approvals_upgrade_trigger_mismatch/u);
        assert.deepEqual(await snapshot(source), before);
    });
});

void test('source revision, exact normal target, admin and external transaction are mandatory', async () => {
    await fixture(async (source, cipher) => {
        const before = await snapshot(source);
        await assert.rejects(upgradeDatabaseApprovals(source, source.manager, cipher, upgrade), /database_approvals_upgrade_transaction_required/u);
        await assert.rejects(apply(source, cipher, {...upgrade, sourceRevision: `sha256:${'3'.repeat(64)}`}), /database_approvals_upgrade_source_mismatch/u);
        await assert.rejects(apply(source, cipher, {...upgrade, targetBinding: {...targetBinding, packageVersion: '3.0.0'}}), /database_approvals_upgrade_binding_mismatch/u);
        await assert.rejects(apply(source, cipher, {...upgrade, normalTarget: {teamId: 'other-team', connectionRef: normalRef}}), /database_approvals_upgrade_normal_target_mismatch/u);
        assert.deepEqual(await snapshot(source), before);
        await source.getRepository(UserEntity).update({userId: 'operator'}, {role: 'user'});
        const unprivileged = await snapshot(source);
        await assert.rejects(apply(source, cipher), /Administrator access is required/u);
        assert.deepEqual(await snapshot(source), unprivileged);
    });
});

void test('an old schema row with an undeclared approval mode or invalid config is rejected before writes', async () => {
    await fixture(async (source, cipher) => {
        for (const invalid of [{...config, approvesMode: 'normal'}, {...config, host: 42}]) {
            await source.getRepository(IntegrationConnectionEntity).update({connectionRef: normalRef}, {configCiphertext: cipher.encrypt(JSON.stringify(invalid))});
            const before = await snapshot(source);
            await assert.rejects(apply(source, cipher), /database_approvals_upgrade_invalid_config/u);
            assert.deepEqual(await snapshot(source), before);
        }
    });
});

void test('a late audit failure rolls back earlier row updates, ciphertexts, audits and the dropped immutable trigger', async () => {
    await fixture(async (source, cipher) => {
        await insertConnection(source, cipher, {connectionRef: otherRef, id: otherRef, ownerKind: 'user', ownerId: 'operator'});
        await source.query(`CREATE TRIGGER fixture_reject_second_upgrade_audit BEFORE INSERT ON integration_connection_changes
            WHEN NEW.connectionRef = '${otherRef}' BEGIN SELECT RAISE(ABORT, 'injected late audit failure'); END`);
        const before = await snapshot(source);
        await assert.rejects(apply(source, cipher), /injected late audit failure/u);
        assert.deepEqual(await snapshot(source), before);
        await assertImmutableGuards(source);
        await source.query('DROP TRIGGER fixture_reject_second_upgrade_audit');
        assert.equal(await apply(source, cipher), 2);
    });
});

void test('a skipped compare-and-swap update fails closed and restores the immutable trigger', async () => {
    await fixture(async (source, cipher) => {
        await source.query('CREATE TRIGGER fixture_skip_upgrade BEFORE UPDATE OF configRevision ON integration_connections BEGIN SELECT RAISE(IGNORE); END');
        const before = await snapshot(source);
        await assert.rejects(apply(source, cipher), /database_approvals_upgrade_conflict/u);
        assert.deepEqual(await snapshot(source), before);
        await source.query('DROP TRIGGER fixture_skip_upgrade');
        await assertImmutableGuards(source);
    });
});

async function fixture(run: (source: DataSource, cipher: TokenCipherService) => Promise<void>) {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'database-approvals-upgrade-test-'));
    const source = await initDataSource(path.join(folder, 'test.sqlite'));
    try {
        const cipher = new TokenCipherService(createAppConfig({integrationEncryptionKey: secret(Buffer.alloc(32, 31).toString('base64'))}));
        await source.getRepository(TeamEntity).insert({teamId: 'ACME', name: 'ACME', settingsJson: JSON.stringify({prompt: 'preserved', language: 'ru'}), revision: 3});
        await source.getRepository(UserEntity).insert({userId: 'operator', teamId: 'ACME', role: 'admin', active: true});
        await insertConnection(source, cipher);
        await run(source, cipher);
    } finally { await source.destroy(); fs.rmSync(folder, {recursive: true, force: true}); }
}

async function insertConnection(source: DataSource, cipher: TokenCipherService, overrides: Partial<IntegrationConnectionEntity> = {}) {
    const epoch = new Date(0);
    const connectionRef = overrides.connectionRef ?? normalRef;
    await source.getRepository(IntegrationConnectionEntity).insert({
        id: connectionRef, connectionRef, provider: 'database', ...targetBinding, configRevision: sourceRevision,
        ownerKind: 'team', ownerId: 'ACME', normalizedAlias: connectionRef.split(':').at(-1), state: 'enabled', stateChangedAt: epoch,
        capabilitiesJson: JSON.stringify(['query']), grantsJson: JSON.stringify({allowedUserIds: ['operator'], allowedWorkflowNames: ['fixture-workflow']}),
        credentialCiphertext: cipher.encrypt(JSON.stringify(material)), configCiphertext: cipher.encrypt(JSON.stringify(config)),
        idempotencyKey: `original:${connectionRef}`, requestFingerprint: `fingerprint:${connectionRef}`, createdAt: epoch, updatedAt: epoch,
        ...overrides,
    });
}

async function insertRun(source: DataSource, id: string, status: WorkflowRunStatus, connectionRef: string) {
    const terminal = status === 'recovery_required' || status === 'completed';
    await source.getRepository(WorkflowRunEntity).insert(catalogWorkflowRunFixture({
        id, status, startedAt: status === 'queued' ? null : new Date(1), finishedAt: terminal ? new Date(2) : null,
        completionSequence: terminal ? 1 : 0, cancellationRequestedAt: status === 'cancelling' ? new Date(2) : null,
        outputsJson: status === 'completed' ? '{}' : null, error: status === 'recovery_required' ? 'fixture recovery' : null,
        recoveryJson: status === 'recovery_required' ? '{}' : null,
        connectionBindingsJson: JSON.stringify({integrations: [{connectionReference: {provider: 'database', scope: {kind: 'team', id: 'ACME'}, connectionRef}}]}),
    }));
}

function apply(source: DataSource, cipher: TokenCipherService, options = upgrade) {
    return source.transaction(manager => upgradeDatabaseApprovals(source, manager, cipher, options));
}

async function snapshot(source: DataSource) {
    return {
        connections: await source.getRepository(IntegrationConnectionEntity).find({order: {connectionRef: 'ASC'}}),
        teams: await source.getRepository(TeamEntity).find({order: {teamId: 'ASC'}}),
        users: await source.getRepository(UserEntity).find({order: {userId: 'ASC'}}),
        runs: await source.getRepository(WorkflowRunEntity).find({order: {id: 'ASC'}}),
        changes: await source.query('SELECT * FROM integration_connection_changes ORDER BY connectionRef, id') as unknown,
        triggers: await source.query('SELECT name, tbl_name, sql FROM sqlite_master WHERE type = ? ORDER BY name', ['trigger']) as unknown,
    };
}

async function assertImmutableGuards(source: DataSource) {
    await assert.rejects(source.query('UPDATE integration_connections SET configRevision = ? WHERE connectionRef = ?', ['forbidden', normalRef]), /integration connection package binding is immutable/u);
    await assert.rejects(source.query('UPDATE integration_connections SET connectionRef = ? WHERE connectionRef = ?', ['forbidden', normalRef]), /integration connection ref is immutable/u);
}

function immutableBinding(value: ImmutableIntegrationCredentialBinding): ImmutableIntegrationCredentialBinding {
    const {provider, connectionId, connectionReference, packageBinding, credentialRevision, credentialDigest, credentialOwnerUserId, audit} = value;
    return {provider, connectionId, connectionReference, packageBinding, credentialRevision, credentialDigest, credentialOwnerUserId, audit};
}
