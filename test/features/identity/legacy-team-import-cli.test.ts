import 'reflect-metadata';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {DataSource} from 'typeorm';
import {DB_ENTITIES} from '../../../src/platform/persistence/schema';
import {databaseMigrationGlob} from '../../../src/platform/persistence/migration-source';
import {initDataSource} from '../../../src/platform/persistence/data-source';
import {TokenCipherService} from '../../../src/features/identity/auth/token-cipher.service';
import {IntegrationConnectionEntity} from '../../../src/features/identity/users/entities/integration-connection.entity';
import {IntegrationConnectionRepository} from '../../../src/features/identity/users/integration-connection.repository';
import {TeamEntity} from '../../../src/features/identity/users/team.entity';
import {UserEntity} from '../../../src/features/identity/users/user.entity';
import {createAppConfig, secret} from '../../helpers/config.helper';

const execute = promisify(execFile);
const revision = 'sha256:f0369c033cf9aafbf63f8c286962ced5f10d4922b87ddbb9e560fe8ba8557e29';
const ref = 'declared:database:team:ACME:payments-stage-postgres';

void test('CLI rehearses schema migration only on the cold snapshot copy and failed rehearsal leaves the original unchanged', {timeout: 120_000}, async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-import-cli-test-'));
    const database = path.join(directory, 'tasks.sqlite');
    const snapshot = path.join(directory, 'closed-backup.sqlite');
    const pendingConfig = path.join(directory, 'pending.json');
    const sourceConfig = path.join(directory, 'legacy.json');
    const source = new DataSource({type: 'better-sqlite3', database, entities: DB_ENTITIES, migrations: [databaseMigrationGlob()], migrationsRun: false});
    await source.initialize();
    try {
        const legacyMigrations = source.migrations.filter(migration => Number(migration.name?.slice(-13)) < 1789601000000);
        source.migrations.splice(0, source.migrations.length, ...legacyMigrations);
        await source.runMigrations();
        await source.query("INSERT INTO teams (teamId, name) VALUES ('ACME', 'ACME')");
        await source.query("INSERT INTO users (userId, teamId, role) VALUES ('operator', 'ACME', 'admin')");
    } finally { await source.destroy(); }
    const config = {
        'sprout/integration.encryptionKey': Buffer.alloc(32, 25).toString('base64'),
        'sprout/llm.runtimeDockerImage': 'sprout-test:offline',
        'sprout/storage.path': database,
    };
    const legacy = {...config,
        'sprout/team.ACME.prompt': 'Imported prompt',
        'sprout/integrations.connections': [{provider: 'database', alias: 'payments-stage-postgres', scope: {kind: 'team', id: 'ACME'},
            config: {driver: 'postgres', host: 'fixture.internal', database: 'fixture'},
            credential: {authType: 'username_password', username: 'fixture', password: 'must-not-be-printed'},
        }],
    };
    fs.writeFileSync(pendingConfig, JSON.stringify(config));
    fs.writeFileSync(sourceConfig, JSON.stringify(legacy));
    const env = {...process.env, CONFIG_FILE: pendingConfig, STORAGE_PATH: database, TS_NODE_PROJECT: path.resolve('tsconfig.test.json')};
    const argv = ['-r', 'ts-node/register/transpile-only', 'src/features/identity/users/legacy-team-import.cli.ts',
        '--legacy-config', sourceConfig, '--database-snapshot', snapshot, '--actor-user-id', 'operator',
        '--normal-team-id', 'ACME', '--normal-connection-ref', ref, '--database-source-revision', revision];
    try {
        fs.copyFileSync(database, snapshot);
        const before = fingerprint(database);
        const snapshotBefore = fingerprint(snapshot);
        const filesBefore = fs.readdirSync(directory).sort();
        const dry = await execute(process.execPath, [...argv, '--dry-run'], {env, timeout: 45_000, maxBuffer: 16_384});
        assert.match(dry.stdout, /"phase":"preflight"/u);
        assert.equal(dry.stderr, '');
        assert.equal(dry.stdout.includes('must-not-be-printed'), false);
        assert.equal(fingerprint(database), before);
        assert.equal(fingerprint(snapshot), snapshotBefore);
        assert.deepEqual(fs.readdirSync(directory).sort(), filesBefore);
        const applied = await execute(process.execPath, [...argv, '--apply'], {env, timeout: 45_000, maxBuffer: 16_384});
        assert.match(applied.stdout, /"phase":"applied"/u);
        assert.notEqual(fingerprint(database), before);
        fs.copyFileSync(database, snapshot);
        fs.writeFileSync(sourceConfig, JSON.stringify({...legacy, 'sprout/team.ACME.prompt': 'A conflicting overwrite'}));
        const changed = fingerprint(database);
        await assert.rejects(execute(process.execPath, [...argv, '--apply'], {env, timeout: 45_000, maxBuffer: 16_384}), (error: unknown) => {
            assert.ok(error instanceof Error && 'stderr' in error);
            assert.equal(error.stderr, 'legacy_import_team_conflict\n');
            assert.equal(error.message.includes('must-not-be-printed'), false);
            return true;
        });
        assert.equal(fingerprint(database), changed);
        fs.writeFileSync(sourceConfig, JSON.stringify(config));
        const repeated = await execute(process.execPath, [...argv, '--apply'], {env, timeout: 45_000, maxBuffer: 16_384});
        assert.match(repeated.stdout, /"importedConnections":0/u);
    } finally { fs.rmSync(directory, {recursive: true, force: true}); }
});

function fingerprint(file: string): string { return createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }

void test('CLI requires explicit offline upgrade for persisted epoch connections, rehearses safely, and repeats without churn', {timeout: 150_000}, async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'database-upgrade-cli-test-'));
    const database = path.join(directory, 'tasks.sqlite');
    const snapshot = path.join(directory, 'closed-backup.sqlite');
    const pendingConfig = path.join(directory, 'pending.json');
    const sourceConfig = path.join(directory, 'source.json');
    const key = Buffer.alloc(32, 29).toString('base64');
    const cipher = new TokenCipherService(createAppConfig({integrationEncryptionKey: secret(key)}));
    const config = {'sprout/integration.encryptionKey': key, 'sprout/llm.runtimeDockerImage': 'sprout-test:offline', 'sprout/storage.path': database};
    let original: IntegrationConnectionEntity;
    const source = await initDataSource(database);
    try {
        await source.getRepository(TeamEntity).insert({teamId: 'ACME', name: 'ACME', settingsJson: JSON.stringify({prompt: 'Current team prompt'}), revision: 3});
        await source.getRepository(UserEntity).insert({userId: 'operator', teamId: 'ACME', role: 'admin'});
        const repo = new IntegrationConnectionRepository(source.getRepository(IntegrationConnectionEntity), cipher);
        const record = await repo.importConnection({provider: 'database', connectionRef: ref, connectionAlias: 'payments-stage-postgres',
            scope: {kind: 'team', id: 'ACME'}, packageBinding: {packageName: '@sprout/database', packageVersion: '2.0.0', credentialSchemaVersion: 1, configRevision: revision},
            capabilities: ['query'], grants: {allowedUserIds: ['operator'], allowedWorkflowNames: ['preserved']},
            config: {driver: 'postgres', host: 'fixture.internal', database: 'fixture'},
            credential: {authType: 'username_password', username: 'fixture', password: 'must-not-be-printed'}, idempotencyKey: 'old-declared-import'});
        await source.getRepository(IntegrationConnectionEntity).update({id: record.connectionId}, {id: ref, createdAt: new Date(0), updatedAt: new Date(0), stateChangedAt: new Date(0)});
        original = await source.getRepository(IntegrationConnectionEntity).findOneByOrFail({id: ref});
    } finally { await source.destroy(); }
    fs.writeFileSync(pendingConfig, JSON.stringify(config));
    fs.writeFileSync(sourceConfig, JSON.stringify(config));
    fs.copyFileSync(database, snapshot);
    const env = {...process.env, CONFIG_FILE: pendingConfig, STORAGE_PATH: database, TS_NODE_PROJECT: path.resolve('tsconfig.test.json')};
    const argv = ['-r', 'ts-node/register/transpile-only', 'src/features/identity/users/legacy-team-import.cli.ts',
        '--legacy-config', sourceConfig, '--database-snapshot', snapshot, '--actor-user-id', 'operator',
        '--normal-team-id', 'ACME', '--normal-connection-ref', ref, '--database-source-revision', revision];
    const invoke = (flags: string[]) => execute(process.execPath, [...argv, ...flags], {env, timeout: 45_000, maxBuffer: 16_384});
    try {
        const before = fingerprint(database);
        await assert.rejects(invoke(['--apply']), (error: unknown) => {
            assert.ok(error instanceof Error && 'stderr' in error);
            assert.equal(error.stderr, 'legacy_import_persisted_database_binding_mismatch\n');
            return true;
        });
        assert.equal(fingerprint(database), before);
        const dry = await invoke(['--upgrade-database-approvals', '--dry-run']);
        assert.match(dry.stdout, /"upgradedDatabases":1/u);
        assert.equal(dry.stdout.includes('must-not-be-printed'), false);
        assert.equal(fingerprint(database), before);
        fs.writeFileSync(sourceConfig, JSON.stringify({...config, 'sprout/team.ACME.prompt': 'Stale prompt from a backup'}));
        await assert.rejects(invoke(['--upgrade-database-approvals', '--apply']), (error: unknown) => {
            assert.ok(error instanceof Error && 'stderr' in error);
            assert.equal(error.stderr, 'legacy_import_team_conflict\n');
            return true;
        });
        assert.equal(fingerprint(database), before);
        fs.writeFileSync(sourceConfig, JSON.stringify(config));
        const applied = await invoke(['--upgrade-database-approvals', '--apply']);
        assert.match(applied.stdout, /"phase":"applied"[^\n]*"upgradedDatabases":1/u);
        const readback = await initDataSource(database);
        let upgraded: IntegrationConnectionEntity;
        try {
            upgraded = await readback.getRepository(IntegrationConnectionEntity).findOneByOrFail({id: ref});
            assert.deepEqual(upgraded, Object.assign(new IntegrationConnectionEntity(), original, {configCiphertext: upgraded.configCiphertext, configRevision: upgraded.configRevision, updatedAt: upgraded.updatedAt}));
            assert.notEqual(upgraded.configRevision, revision);
            assert.ok(upgraded.updatedAt.getTime() > original.updatedAt.getTime());
            assert.deepEqual(JSON.parse(cipher.decrypt(upgraded.configCiphertext)) as unknown, {driver: 'postgres', host: 'fixture.internal', database: 'fixture', approvesMode: 'normal'});
        } finally { await readback.destroy(); }
        fs.copyFileSync(database, snapshot);
        const repeated = await invoke(['--upgrade-database-approvals', '--apply']);
        assert.match(repeated.stdout, /"phase":"applied"[^\n]*"upgradedDatabases":0/u);
        const final = await initDataSource(database);
        try { assert.deepEqual(await final.getRepository(IntegrationConnectionEntity).findOneByOrFail({id: ref}), upgraded); }
        finally { await final.destroy(); }
    } finally { fs.rmSync(directory, {recursive: true, force: true}); }
});
