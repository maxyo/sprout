import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import {TeamPromptsService} from '../../../src/features/agents/prompts/team-prompts.service';
import {TeamEntity} from '../../../src/features/identity/users/team.entity';
import {TeamService} from '../../../src/features/identity/users/team.service';

void test('TeamPromptsService uses DB settings and refreshes without a restart', async (t) => {
    const db = new DataSource({type: 'better-sqlite3', database: ':memory:', entities: [TeamEntity], synchronize: true});
    await db.initialize();
    t.after(() => db.destroy());
    await db.getRepository(TeamEntity).insert({teamId: 'acme', name: 'Payments', settingsJson: JSON.stringify({prompt: 'Team context', language: 'Russian'})});
    const teams = new TeamService(db.getRepository(TeamEntity));
    await teams.onModuleInit();
    const service = new TeamPromptsService(teams);
    assert.deepEqual(service.getDirections(), [{id: 'acme', name: 'Payments'}]);
    assert.equal(service.getDirectionPrompt('acme'), 'Team context');
    assert.equal(service.getDirectionLanguage('acme'), 'Russian');
    assert.equal(service.getDirectionPrompt('missing'), null);
    await db.getRepository(TeamEntity).update({teamId: 'acme'}, {settingsJson: JSON.stringify({prompt: 'Updated context', language: 'English'})});
    await teams.refresh();
    assert.equal(service.getDirectionPrompt('acme'), 'Updated context');
    assert.equal(service.getDirectionLanguage('acme'), 'English');
});
