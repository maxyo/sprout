import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import {z} from 'zod';
import {FreshBaseline1786300000000} from '../../../src/platform/persistence/migrations/1786300000000-fresh-baseline';
import {
    AddWorkflowDialogThreads1789607000000,
} from '../../../src/platform/persistence/migrations/1789607000000-add-workflow-dialog-threads';

const ColumnSchema = z.object({name: z.string(), dflt_value: z.string().nullable()}).passthrough();

void test('dialog thread migration adds reply mode and the thread binding tables', async (t) => {
    const dataSource = new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        migrations: [FreshBaseline1786300000000, AddWorkflowDialogThreads1789607000000],
        migrationsRun: true,
        synchronize: false,
    });
    await dataSource.initialize();
    t.after(() => dataSource.destroy());

    const columns = z.array(ColumnSchema).parse(
        await dataSource.query('PRAGMA table_info("workflow_question_sets")'),
    );
    const mode = columns.find(({name}) => name === 'mode');
    assert.equal(mode?.dflt_value, "'form'");
    assert.ok(columns.some(({name}) => name === 'threadBindingId'));

    const indexes = z.array(z.object({name: z.string()}).passthrough()).parse(await dataSource.query(
        `SELECT "name" FROM "sqlite_master" WHERE "type" = 'index' AND "name" LIKE '%workflow_thread%'
           AND "name" NOT LIKE 'sqlite_autoindex%'
         ORDER BY "name"`,
    ));
    assert.deepEqual(indexes.map(({name}) => name), [
        'IDX_workflow_thread_binding_owner',
        'IDX_workflow_thread_binding_root',
        'IDX_workflow_thread_inbox_pending',
        'UQ_workflow_thread_binding_active',
        'UQ_workflow_thread_inbox_message',
    ]);

    await assert.rejects(dataSource.query(
        `INSERT INTO "workflow_thread_bindings"
         ("id", "rootWorkflowRunId", "ownerWorkflowRunId", "ownerStepId", "channel", "channelId",
          "threadId", "respondersJson", "status", "closedAt")
         VALUES ('b1', 'run', 'run', 'step', 'email', 'C1', 'T1', '[]', 'active', NULL)`,
    ), /CHECK constraint failed/u);

    const runner = dataSource.createQueryRunner();
    try {
        await new AddWorkflowDialogThreads1789607000000().down(runner);
        const after = z.array(ColumnSchema).parse(
            await runner.query('PRAGMA table_info("workflow_question_sets")'),
        );
        assert.equal(after.some(({name}) => name === 'mode' || name === 'threadBindingId'), false);
    } finally {
        await runner.release();
    }
});
