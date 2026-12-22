import 'reflect-metadata';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import {WorkflowRunFeedbackEntity} from '../../../src/features/workflows/entities/workflow-run-feedback.entity';
import {WorkflowRunFeedbackService} from '../../../src/features/workflows/runtime/workflow-run-feedback.service';

void test('workflow feedback upsert is idempotent per run and actor', async () => {
    const dataSource = new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        entities: [WorkflowRunFeedbackEntity],
        synchronize: true,
    });
    await dataSource.initialize();
    try {
        const repository = dataSource.getRepository(WorkflowRunFeedbackEntity);
        const service = new WorkflowRunFeedbackService(repository);

        const inserted = await service.save({
            workflowRunId: 'run-1',
            actorUserId: 'user-1',
            rating: 'positive',
        });
        const repeated = await service.save({
            workflowRunId: 'run-1',
            actorUserId: 'user-1',
            rating: 'positive',
        });
        const changed = await service.save({
            workflowRunId: 'run-1',
            actorUserId: 'user-1',
            rating: 'negative',
        });
        await service.save({
            workflowRunId: 'run-1',
            actorUserId: 'user-2',
            rating: 'positive',
        });

        assert.equal(inserted.id, repeated.id);
        assert.equal(changed.id, inserted.id);
        assert.equal(changed.rating, 'negative');
        assert.equal(changed.source, 'slack');
        assert.equal(await repository.count(), 2);
        assert.deepEqual(
            (await repository.find({order: {actorUserId: 'ASC'}})).map((row) => ({
                actorUserId: row.actorUserId,
                rating: row.rating,
            })),
            [
                {actorUserId: 'user-1', rating: 'negative'},
                {actorUserId: 'user-2', rating: 'positive'},
            ],
        );
    } finally {
        await dataSource.destroy();
    }
});
