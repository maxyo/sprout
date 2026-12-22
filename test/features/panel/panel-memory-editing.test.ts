import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Test} from '@nestjs/testing';
import {DataSource} from 'typeorm';
import {PanelMemoryEditingService} from '../../../src/features/panel/editing/panel-memory-editing.service';
import {PanelMemoryQuerySchema} from '../../../src/features/panel/editing/panel-editing.contracts';
import {MemoryService} from '../../../src/features/memory/memory.service';
import {TeamService} from '../../../src/features/identity/users/team.service';

void test('bounded memory list omits the schema catalog unless it is explicitly requested', async (t) => {
    let descriptions = 0;
    const contexts: unknown[] = [];
    const catalog = {entities: [{schema: {description: 'schema'.repeat(30_000)}}]};
    const module = await Test.createTestingModule({providers: [PanelMemoryEditingService,
        {provide: MemoryService, useValue: {
            list: async (_request: unknown, context: unknown) => {contexts.push(context); return [{id: 'one', entity: 'Note'}];},
            describe: async () => {descriptions += 1; return catalog;},
        }},
        {provide: TeamService, useValue: {require: async () => ({teamId: 'core'})}},
        {provide: DataSource, useValue: {}},
    ]}).compile();
    t.after(() => module.close());
    const service = module.get(PanelMemoryEditingService);
    const list = await service.list(PanelMemoryQuerySchema.parse({teamId: 'core', limit: 1}), 'admin');
    assert.equal(list.catalog, null);
    assert.equal(descriptions, 0);
    assert.ok(Buffer.byteLength(JSON.stringify(list)) < 1_000);
    const described = await service.list(PanelMemoryQuerySchema.parse({teamId: 'core', limit: 1, includeCatalog: 'true'}), 'admin');
    assert.deepEqual(described.catalog, catalog);
    assert.equal(descriptions, 1);
    assert.deepEqual(contexts, [{userId: 'admin', teamId: 'core'}, {userId: 'admin', teamId: 'core'}]);
});
