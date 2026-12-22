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
    AddWorkflowCommunicationMessages1786469000000,
} from '../../src/platform/persistence/migrations/1786469000000-add-workflow-communication-messages';

const ColumnSchema = z.object({name: z.string()}).passthrough();
const IndexSchema = z.object({name: z.string(), sql: z.string().nullable()}).passthrough();

void test('workflow communication storage exists on fresh and migrated databases', async (t) => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'sprout-communication-migration-'));
    t.after(() => rmSync(directory, {recursive: true, force: true}));
    const scenarios = [
        {name: 'fresh', migrations: [FreshBaseline1786300000000]},
        {name: 'upgrade', migrations: [AddWorkflowCommunicationMessages1786469000000]},
    ];
    for (const scenario of scenarios) {
        const dataSource = new DataSource({
            type: 'better-sqlite3',
            database: path.join(directory, `${scenario.name}.sqlite`),
            migrations: scenario.migrations,
            migrationsRun: true,
            synchronize: false,
        });
        await dataSource.initialize();
        t.after(() => dataSource.destroy());

        const columns = z.array(ColumnSchema).parse(await dataSource.query(
            'PRAGMA table_info("workflow_communication_messages")',
        ));
        assert.deepEqual(columns.map(({name}) => name), [
            'id',
            'workflowRunId',
            'workflowName',
            'room',
            'senderAgent',
            'senderStepId',
            'body',
            'createdAt',
        ]);
        const indexes = z.array(IndexSchema).parse(await dataSource.query(
            `SELECT "name", "sql" FROM "sqlite_master"
             WHERE "type" = 'index'
               AND "name" = 'IDX_workflow_communication_messages_room_order'`,
        ));
        assert.equal(indexes.length, 1);
        assert.match(indexes[0]?.sql ?? '', /"workflowRunId", "room", "id"/u);
        const table = z.array(IndexSchema).parse(await dataSource.query(
            `SELECT "name", "sql" FROM "sqlite_master"
             WHERE "type" = 'table'
               AND "name" = 'workflow_communication_messages'`,
        ));
        assert.match(table[0]?.sql ?? '', /length\("senderAgent"\)/u);
    }
});
