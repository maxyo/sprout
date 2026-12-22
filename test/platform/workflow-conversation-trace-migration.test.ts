import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {DataSource} from 'typeorm';
import {z} from 'zod';
import {
    FreshBaseline1786300000000,
} from '../../src/platform/persistence/migrations/1786300000000-fresh-baseline';
import {
    AddWorkflowConversationTrace1786458260000,
} from '../../src/platform/persistence/migrations/1786458260000-add-workflow-conversation-trace';

const ColumnSchema = z.object({name: z.string()}).passthrough();
const IndexSchema = z.object({name: z.string(), sql: z.string().nullable()}).passthrough();

void test('conversation trace schema is added after the immutable fresh baseline', async (t) => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'sprout-trace-migration-'));
    t.after(() => rmSync(directory, {recursive: true, force: true}));

    const dataSource = new DataSource({
        type: 'better-sqlite3',
        database: path.join(directory, 'sprout.sqlite'),
        migrations: [FreshBaseline1786300000000, AddWorkflowConversationTrace1786458260000],
        migrationsRun: true,
        synchronize: false,
    });
    await dataSource.initialize();
    t.after(() => dataSource.destroy());

    const columns = z.array(ColumnSchema).parse(await dataSource.query(
        'PRAGMA table_info("workflow_runs")',
    ));
    assert.equal(columns.some(({name}) => name === 'conversationTraceId'), true);

    const indexes = z.array(IndexSchema).parse(await dataSource.query(
        `SELECT "name", "sql" FROM "sqlite_master"
         WHERE "type" = 'index' AND "name" = 'IDX_workflow_runs_conversation_trace'`,
    ));
    assert.equal(indexes.length, 1);
    assert.match(indexes[0]?.sql ?? '', /\("conversationTraceId", "createdAt"\)/u);
    assert.deepEqual(
        await dataSource.query('SELECT "name" FROM "migrations" ORDER BY "timestamp"'),
        [
            {name: 'FreshBaseline1786300000000'},
            {name: 'AddWorkflowConversationTrace1786458260000'},
        ],
    );
});
