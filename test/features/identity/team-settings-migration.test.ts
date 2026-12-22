import 'reflect-metadata';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import {DB_ENTITIES} from '../../../src/platform/persistence/schema';
import {databaseMigrationGlob} from '../../../src/platform/persistence/migration-source';
import {DbTeamSettings1789601000000} from '../../../src/platform/persistence/migrations/1789601000000-db-team-settings';
import {TeamEntity} from '../../../src/features/identity/users/team.entity';
import {UserEntity} from '../../../src/features/identity/users/user.entity';
import {TeamService} from '../../../src/features/identity/users/team.service';
import {TeamSettingsSchema} from '../../../src/features/identity/users/team-settings';

void test('full migration chain preserves users triggers and supports idempotent settings import', async (t) => {
    const db = await new DataSource({type: 'better-sqlite3', database: ':memory:', entities: DB_ENTITIES, migrations: [databaseMigrationGlob()], migrationsRun: true, synchronize: false}).initialize();
    t.after(() => db.destroy());
    const triggers = await db.query<Array<{name: string}>>('SELECT name FROM sqlite_master WHERE type = ? ORDER BY name', ['trigger']);
    assert.ok(triggers.some((trigger) => trigger.name === 'TRG_panel_conversation_turn_queue_insert'));
    await db.getRepository(TeamEntity).insert({teamId: 'imported', name: 'Imported team'});
    await db.getRepository(UserEntity).insert({userId: 'retained-admin', teamId: 'imported', role: 'admin'});
    const runner = db.createQueryRunner();
    try { await new DbTeamSettings1789601000000().up(runner); } finally { await runner.release(); }
    assert.equal((await db.getRepository(UserEntity).findOneByOrFail({userId: 'retained-admin'})).role, 'admin');
    await assert.rejects(db.query("UPDATE users SET role = 'superadmin' WHERE userId = 'retained-admin'"), /Unsupported user role/u);
    await assert.rejects(db.query("INSERT INTO users (userId, role, teamId) VALUES ('invalid-user', 'superadmin', 'imported')"), /Unsupported user role/u);
    assert.deepEqual(await db.query('PRAGMA foreign_key_check'), []);
    assert.deepEqual(await db.query('SELECT name FROM sqlite_master WHERE type = ? ORDER BY name', ['trigger']), triggers);
    const settings = TeamSettingsSchema.parse({prompt: 'Imported context', language: 'Russian', modulePolicies: [{id: '@sprout/scm', enabled: false}], credentialAliases: [{alias: 'delivery', provider: 'gitlab', ownerUserId: 'retained-admin'}]});
    const imported = JSON.stringify(settings);
    for (let attempt = 0; attempt < 2; attempt++) {
        await db.transaction(async (manager) => {
            const repository = manager.getRepository(TeamEntity);
            const row = await repository.findOneByOrFail({teamId: 'imported'});
            if (row.settingsJson !== imported) await repository.update({teamId: row.teamId, revision: 1}, {settingsJson: imported, revision: 2});
        });
    }
    const teams = new TeamService(db.getRepository(TeamEntity)); await teams.onModuleInit();
    assert.deepEqual(teams.getSettings('imported'), settings);
    assert.equal((await teams.require('imported')).revision, 2);
});
