import 'reflect-metadata';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import {FreshBaseline1786300000000} from '../../src/platform/persistence/migrations/1786300000000-fresh-baseline';
import {AddWorkflowRunFeedback1786470000000} from '../../src/platform/persistence/migrations/1786470000000-add-workflow-run-feedback';

void test('standalone workflow feedback migration extends a fresh baseline', async () => {
    const dataSource = new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        migrations: [FreshBaseline1786300000000, AddWorkflowRunFeedback1786470000000],
        migrationsRun: true,
        synchronize: false,
    });
    await dataSource.initialize();
    try {
        const columns = await dataSource.query(
            'PRAGMA table_info("workflow_run_feedback")',
        ) as Array<{name: string}>;
        assert.deepEqual(columns.map(({name}) => name), [
            'id',
            'workflowRunId',
            'actorUserId',
            'rating',
            'source',
            'createdAt',
            'updatedAt',
        ]);
        const indexes = await dataSource.query(
            'PRAGMA index_list("workflow_run_feedback")',
        ) as Array<{name: string; unique: number}>;
        assert.deepEqual(
            indexes.filter(({name}) => name === 'UQ_workflow_run_feedback_run_actor')
                .map(({name, unique}) => ({name, unique})),
            [{name: 'UQ_workflow_run_feedback_run_actor', unique: 1}],
        );
        const migrations = await dataSource.query(
            'SELECT "name" FROM "migrations" ORDER BY "id"',
        ) as Array<{name: string}>;
        assert.deepEqual(migrations.map(({name}) => name), [
            'FreshBaseline1786300000000',
            'AddWorkflowRunFeedback1786470000000',
        ]);
    } finally {
        await dataSource.destroy();
    }
});
