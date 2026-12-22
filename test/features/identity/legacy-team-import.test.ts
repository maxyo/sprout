import 'reflect-metadata';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import {z} from 'zod';
import {TokenCipherService} from '../../../src/features/identity/auth/token-cipher.service';
import {IntegrationConnectionEntity} from '../../../src/features/identity/users/entities/integration-connection.entity';
import {IntegrationConnectionRepository} from '../../../src/features/identity/users/integration-connection.repository';
import {prepareLegacyTeamImport, importLegacyTeamPlan, legacyBindingsUseReferences, type LegacyImportProvider} from '../../../src/features/identity/users/legacy-team-import';
import {TeamAuditEntity} from '../../../src/features/identity/users/team-audit.entity';
import {TeamEntity} from '../../../src/features/identity/users/team.entity';
import {UserEntity} from '../../../src/features/identity/users/user.entity';
import {createAppConfig, secret} from '../../helpers/config.helper';

const sourceRevision = `sha256:${'1'.repeat(64)}`;
const binding = {packageName: '@sprout/database', packageVersion: '2.0.0', credentialSchemaVersion: 1, configRevision: `sha256:${'2'.repeat(64)}`};
const credential = {username: 'test', password: 'never-print-this-credential'};
const providers: ReadonlyMap<string, LegacyImportProvider> = new Map([
    ['database', {binding, legacyConfigRevision: sourceRevision, config: z.object({host: z.string(), approvesMode: z.enum(['critical', 'normal']).default('critical')}), credential: z.object({username: z.string(), password: z.string()})}],
    ['rabbitmq', {binding: {...binding, packageName: '@sprout/rabbitmq'}, config: z.object({url: z.string()}), credential: z.object({username: z.string(), password: z.string()})}],
]);
const ref = 'declared:database:team:ACME:payments-stage-postgres';
const options = {actorUserId: 'operator', normalTeamId: 'ACME', normalConnectionRef: ref, databaseSourceRevision: sourceRevision};
function legacy() {
    return {
        'sprout/team.ACME.prompt': 'Preserve the team prompt',
        'sprout/team.ACME.language': 'ru',
        'sprout/team.ACME.credentials': {shared: {provider: 'database', ownerUserId: 'operator'}},
        'sprout/modules': {teams: {ACME: [{id: 'database', enabled: true}]}},
        'sprout/integrations.connections': [
            {provider: 'database', alias: 'payments-stage-postgres', scope: {kind: 'team', id: 'ACME'}, capabilities: ['query'], grants: {allowedUserIds: ['operator'], allowedWorkflowNames: []}, config: {host: 'fixture.internal'}, credential},
            {provider: 'database', alias: 'other', scope: {kind: 'user', id: 'operator'}, config: {host: 'other.internal'}, credential},
            {provider: 'rabbitmq', alias: 'messages', scope: {kind: 'team', id: 'ACME'}, config: {url: 'https://fixture.invalid'}, credential},
        ],
    };
}

void test('offline import preserves all declared references, team settings, credentials and permissions; repeat is a no-op', async () => {
    await fixture(async (source, cipher, repository) => {
        const plan = prepareLegacyTeamImport(legacy(), providers, options);
        const before = await source.getRepository(TeamEntity).findOneByOrFail({teamId: 'ACME'});
        assert.deepEqual(await importLegacyTeamPlan(source, cipher, plan, false), {teams: 1, connections: 3, importedTeams: 1, importedConnections: 3});
        assert.equal(await source.getRepository(IntegrationConnectionEntity).count(), 0);
        assert.equal((await source.getRepository(TeamEntity).findOneByOrFail({teamId: 'ACME'})).settingsJson, before.settingsJson);
        await importLegacyTeamPlan(source, cipher, plan, true);
        const current = await repository.findByRef(ref);
        assert.ok(current);
        assert.equal(current.config.approvesMode, 'normal');
        assert.deepEqual(current.packageBinding, binding);
        assert.deepEqual(current.grants, {allowedUserIds: ['operator'], allowedWorkflowNames: []});
        assert.deepEqual(await repository.readCredential(current.connectionId), credential);
        assert.equal((await repository.findByRef('declared:database:user:operator:other'))?.config.approvesMode, 'critical');
        assert.ok(await repository.findByRef('declared:rabbitmq:team:ACME:messages'));
        const team = await source.getRepository(TeamEntity).findOneByOrFail({teamId: 'ACME'});
        const settings = JSON.parse(team.settingsJson) as {prompt: string; language: string; credentialAliases: unknown[]; modulePolicies: unknown[]};
        assert.equal(settings.prompt, 'Preserve the team prompt');
        assert.equal(settings.language, 'ru');
        assert.equal(settings.credentialAliases.length, 1);
        assert.equal(settings.modulePolicies.length, 1);
        const raw = await source.getRepository(IntegrationConnectionEntity).findOneByOrFail({connectionRef: ref});
        assert.match(raw.credentialCiphertext, /^enc:v1:/u);
        assert.equal(raw.credentialCiphertext.includes(credential.password), false);
        const audit = await source.getRepository(TeamAuditEntity).find();
        assert.equal(audit.length, 4);
        assert.equal(JSON.stringify(audit).includes(credential.password), false);
        assert.deepEqual(await importLegacyTeamPlan(source, cipher, plan, true), {teams: 1, connections: 3, importedTeams: 0, importedConnections: 0});
        assert.equal((await repository.findByRef(ref))?.connectionId, current.connectionId);
        assert.equal((await source.getRepository(IntegrationConnectionEntity).findOneByOrFail({connectionRef: ref})).credentialCiphertext, raw.credentialCiphertext);
        assert.equal(await source.getRepository(TeamAuditEntity).count(), 4);
    });
});

void test('preflight rejects unknown legacy keys, wrong source binding and a mistargeted normal override without leaking values', () => {
    assert.throws(() => prepareLegacyTeamImport({...legacy(), 'sprout/team.ACME.permissions': credential.password}, providers, options), /^Error: legacy_import_unsupported_team_setting$/u);
    assert.throws(() => prepareLegacyTeamImport(legacy(), providers, {...options, databaseSourceRevision: `sha256:${'3'.repeat(64)}`}), /legacy_import_database_source_binding_mismatch/u);
    assert.throws(() => prepareLegacyTeamImport(legacy(), providers, {...options, normalTeamId: 'Other'}), /legacy_import_normal_target_not_unique/u);
    assert.throws(() => prepareLegacyTeamImport(legacy(), providers, {...options, actorUserId: undefined}), /legacy_import_actor_required/u);
});

void test('existing incompatible database binding and team conflicts abort before any imports', async () => {
    await fixture(async (source, cipher, repository) => {
        const plan = prepareLegacyTeamImport(legacy(), providers, options);
        await repository.importConnection({...plan.connections[1], packageBinding: {...binding, configRevision: sourceRevision}});
        await assert.rejects(importLegacyTeamPlan(source, cipher, plan, true), /legacy_import_persisted_database_binding_mismatch/u);
        assert.equal(await source.getRepository(IntegrationConnectionEntity).count(), 1);
        assert.equal(await source.getRepository(TeamAuditEntity).count(), 0);
    });
    await fixture(async (source, cipher) => {
        await source.getRepository(TeamEntity).update({teamId: 'ACME'}, {settingsJson: JSON.stringify({prompt: 'A separately edited prompt'})});
        await assert.rejects(importLegacyTeamPlan(source, cipher, prepareLegacyTeamImport(legacy(), providers, options), true), /legacy_import_team_conflict/u);
        assert.equal(await source.getRepository(IntegrationConnectionEntity).count(), 0);
    });
});

void test('a late repository failure rolls back earlier connection and settings imports', async () => {
    await fixture(async (source, cipher) => {
        const plan = prepareLegacyTeamImport(legacy(), providers, options);
        const original = IntegrationConnectionRepository.prototype.importConnection;
        IntegrationConnectionRepository.prototype.importConnection = async function(input) {
            if (input.provider === 'rabbitmq') throw new Error('injected failure');
            return original.call(this, input);
        };
        try { await assert.rejects(importLegacyTeamPlan(source, cipher, plan, true), /injected failure/u); }
        finally { IntegrationConnectionRepository.prototype.importConnection = original; }
        assert.equal(await source.getRepository(IntegrationConnectionEntity).count(), 0);
        assert.equal((await source.getRepository(TeamEntity).findOneByOrFail({teamId: 'ACME'})).settingsJson, '{}');
        assert.equal(await source.getRepository(TeamAuditEntity).count(), 0);
    });
});

async function fixture(run: (source: DataSource, cipher: TokenCipherService, repository: IntegrationConnectionRepository) => Promise<void>) {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-team-import-test-'));
    const source = new DataSource({type: 'better-sqlite3', database: path.join(folder, 'test.sqlite'), entities: [TeamEntity, UserEntity, TeamAuditEntity, IntegrationConnectionEntity], synchronize: true});
    await source.initialize();
    const cipher = new TokenCipherService(createAppConfig({integrationEncryptionKey: secret(Buffer.alloc(32, 31).toString('base64'))}));
    try {
        await source.getRepository(TeamEntity).insert({teamId: 'ACME', name: 'ACME', settingsJson: '{}', revision: 1});
        await source.getRepository(UserEntity).insert({userId: 'operator', teamId: 'ACME', role: 'admin'});
        await run(source, cipher, new IntegrationConnectionRepository(source.getRepository(IntegrationConnectionEntity), cipher));
    } finally { await source.destroy(); fs.rmSync(folder, {recursive: true, force: true}); }
}

void test('pinned-run guard only matches imported exact references, preserving unrelated recovery runs', () => {
    const refs = new Set([ref]);
    const connectionReference = {provider: 'database', scope: {kind: 'team', id: 'ACME'}, connectionRef: ref};
    assert.equal(legacyBindingsUseReferences(JSON.stringify({integrations: [{connectionReference}]}), refs), true);
    assert.equal(legacyBindingsUseReferences(JSON.stringify({integrations: [{connectionReference: {...connectionReference, connectionRef: 'declared:database:team:ACME:unrelated'}}]}), refs), false);
    assert.equal(legacyBindingsUseReferences(JSON.stringify({integrations: []}), refs), false);
    assert.throws(() => legacyBindingsUseReferences('{bad', refs), /legacy_import_workflow_binding_invalid/u);
});

void test('replay refuses to restore an imported setting subsequently cleared by its owner', async () => {
    await fixture(async (source, cipher) => {
        const plan = prepareLegacyTeamImport(legacy(), providers, options);
        await importLegacyTeamPlan(source, cipher, plan, true);
        await source.getRepository(TeamEntity).update({teamId: 'ACME'}, {settingsJson: '{}', revision: 3});
        await assert.rejects(importLegacyTeamPlan(source, cipher, plan, true), /legacy_import_team_conflict/u);
    });
});

void test('a later deploy with cleaned configuration and the same normal override only verifies the existing target', async () => {
    await fixture(async (source, cipher, repository) => {
        await importLegacyTeamPlan(source, cipher, prepareLegacyTeamImport(legacy(), providers, options), true);
        const row = await repository.findByRef(ref);
        assert.ok(row);
        const clean = prepareLegacyTeamImport({}, providers, options);
        assert.deepEqual(await importLegacyTeamPlan(source, cipher, clean, true), {teams: 0, connections: 0, importedTeams: 0, importedConnections: 0});
        assert.deepEqual(await repository.findByRef(ref), row);
        await repository.update(ref, row.updatedAt, {config: {...row.config, approvesMode: 'critical'}});
        await assert.rejects(importLegacyTeamPlan(source, cipher, clean, true), /legacy_import_normal_target_mismatch/u);
    });
    await fixture(async (source, cipher) => {
        await assert.rejects(importLegacyTeamPlan(source, cipher, prepareLegacyTeamImport({}, providers, options), false), /legacy_import_normal_target_mismatch/u);
    });
});
