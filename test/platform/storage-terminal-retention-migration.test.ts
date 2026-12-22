import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import {z} from 'zod';
import {AddStorageTerminalRetention1789000600000} from '../../src/platform/persistence/migrations/1789000600000-add-storage-terminal-retention';

void test('storage retention upgrade preserves legacy records with zero retention and enforces bounds', async (t) => {
    const source = new DataSource({type: 'better-sqlite3', database: ':memory:'});
    await source.initialize();
    t.after(async () => source.destroy());
    await source.query('CREATE TABLE storages (id varchar PRIMARY KEY, payload text NOT NULL)');
    await source.query('INSERT INTO storages (id, payload) VALUES (?, ?)', ['legacy', 'preserve-exactly']);
    const runner = source.createQueryRunner();
    const migration = new AddStorageTerminalRetention1789000600000();
    await migration.up(runner);
    await migration.up(runner);
    const rows = z.array(z.object({id: z.string(), payload: z.string(), postTerminalRetentionMs: z.number()}))
        .parse(await source.query('SELECT * FROM storages'));
    assert.deepEqual(rows, [{id: 'legacy', payload: 'preserve-exactly', postTerminalRetentionMs: 0}]);
    await source.query('UPDATE storages SET postTerminalRetentionMs = 604800000');
    for (const value of [-1, 0.5, 604_800_001, null]) {
        await assert.rejects(source.query('UPDATE storages SET postTerminalRetentionMs = ?', [value]));
    }
    await assert.rejects(migration.down(), /cannot be discarded/u);
});
