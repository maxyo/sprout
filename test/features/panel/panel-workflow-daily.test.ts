import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import {DataSource} from 'typeorm';
import {DB_ENTITIES} from '../../../src/platform/persistence/schema';
import {databaseMigrationGlob} from '../../../src/platform/persistence/migration-source';
import {PanelAnalyticsService} from '../../../src/features/panel/analytics/panel-analytics.service';
import {PanelAnalyticsQuerySchema} from '../../../src/features/panel/analytics/panel-analytics.contracts';
import {calendarDays} from '../../../src/features/panel/analytics/panel-calendar';
import {WorkflowRunEntity} from '../../../src/features/workflows/entities/workflow-run.entity';
import {catalogWorkflowRunFixture} from '../../helpers/workflow-run.fixture';
import {WorkflowRunRelationEntity} from '../../../src/features/workflows/entities/workflow-engine-state.entities';
import {PanelMemoryDailyQuerySchema} from '../../../src/features/panel/analytics/panel-memory-history.contracts';

void test('calendar days preserve timezone boundaries, half-hour offsets, DST and exclusive end', () => {
    const spring = calendarDays('2026-03-28T22:00:00Z', '2026-03-30T21:00:00Z', 'Europe/Athens');
    assert.deepEqual(spring.map(day => [day.day, Date.parse(day.to) - Date.parse(day.from)]), [['2026-03-29', 23 * 3600000], ['2026-03-30', 24 * 3600000]]);
    const halfHour = calendarDays('2026-09-01T18:30:00Z', '2026-09-02T18:30:00Z', 'Asia/Kolkata');
    assert.deepEqual(halfHour, [{day: '2026-09-02', from: '2026-09-01T18:30:00.000Z', to: '2026-09-02T18:30:00.000Z'}]);
    assert.throws(() => calendarDays('2026-09-01T00:00:00Z', '2026-09-02T00:00:00Z', 'not/a-zone'));
    assert.equal(PanelMemoryDailyQuerySchema.safeParse({teamId: 'a', from: '2026-09-03', to: '2026-09-02'}).success, false);
    assert.equal(PanelMemoryDailyQuerySchema.safeParse({teamId: 'a', from: '2024-09-03', to: '2026-09-02'}).success, false);
});

void test('workflow daily excludes nested children by default and keeps recovery, waiting and cancellations distinct', async t => {
    const db = await new DataSource({type: 'better-sqlite3', database: ':memory:', entities: DB_ENTITIES,
        migrations: [databaseMigrationGlob()], migrationsRun: true}).initialize();
    t.after(() => db.destroy());
    const createdAt = new Date('2026-09-02T08:00:00Z');
    const outcomes = [['root', 'failed'], ['child', 'failed'], ['grandchild', 'completed'],
        ['recovery', 'recovery_required'], ['cancelled', 'cancelled'], ['waiting', 'waiting']] as const;
    for (const [id] of outcomes) {
        await db.getRepository(WorkflowRunEntity).save(catalogWorkflowRunFixture({id, status: 'running', attributionTeamId: 'a', createdAt, lockExpiresAt: new Date(Date.now() + 60_000)}));
    }
    for (const [parent, child] of [['root', 'child'], ['child', 'grandchild']] as const) {
        await db.getRepository(WorkflowRunRelationEntity).save({id: `relation-${child}`, parentWorkflowRunId: parent,
            childWorkflowRunId: child, stepId: 'child-step', itemKey: null, parentExecutionEpoch: 1,
            childExecutionEpoch: 1, status: 'active', cancellationRequestedAt: null,
            cancellationRequestDigest: null, terminalStatus: null, terminalCompletionSequence: null,
            terminalResultDigest: null, terminalAt: null});
    }
    for (const [id, status] of outcomes) await db.getRepository(WorkflowRunEntity).update(id, {status});
    const analytics = new PanelAnalyticsService(db);
    const query = {...PanelAnalyticsQuerySchema.parse({teamId: 'a', from: '2026-09-02T00:00:00Z', to: '2026-09-03T00:00:00Z'}), timezone: 'UTC'};
    const roots = (await analytics.workflowDaily(query)).items[0];
    assert.deepEqual([roots.total, roots.failed, roots.recoveryRequired, roots.cancelled, roots.active, roots.waiting, roots.failureRate], [4, 1, 1, 1, 1, 1, 0.5]);
    const all = (await analytics.workflowDaily({...query, includeChildren: 'true'})).items[0];
    assert.deepEqual([all.total, all.failed, all.completed, all.failureRate], [6, 2, 1, 0.5]);
    assert.equal((await analytics.workflowDaily({...query, workflowRunId: 'grandchild'})).items[0].total, 1);
});

void test('workflow daily counts creation date, updates late outcomes, and returns zero days with isolated team/initiator filters', async t => {
    const db = await new DataSource({type: 'better-sqlite3', database: ':memory:', entities: DB_ENTITIES,
        migrations: [databaseMigrationGlob()], migrationsRun: true}).initialize();
    t.after(() => db.destroy());
    const repository = db.getRepository(WorkflowRunEntity);
    const createdAt = new Date('2026-09-01T18:31:00Z');
    await repository.save(catalogWorkflowRunFixture({id: 'late', attributionTeamId: 'a', createdAt,
        startedAt: createdAt, createdByUserId: 'alice', ownerUserId: 'alice'}));
    await repository.save(catalogWorkflowRunFixture({id: 'other-team', attributionTeamId: 'b', createdAt,
        startedAt: createdAt, createdByUserId: 'bob', ownerUserId: 'bob'}));
    const analytics = new PanelAnalyticsService(db);
    const query = {...PanelAnalyticsQuerySchema.parse({teamId: 'a', userId: 'alice', from: '2026-09-01T18:30:00Z', to: '2026-09-04T18:30:00Z'}), timezone: 'Asia/Kolkata'};
    const before = await analytics.workflowDaily(query);
    assert.deepEqual(before.items.map(day => [day.day, day.total, day.active]), [['2026-09-02', 1, 1], ['2026-09-03', 0, 0], ['2026-09-04', 0, 0]]);
    await repository.update('late', {status: 'failed', error: 'failure', finishedAt: new Date('2026-09-04T00:00:00Z')});
    const after = await analytics.workflowDaily(query);
    assert.equal(after.items[0].failed, 1);
    assert.equal(after.items[0].failureRate, 1);
    assert.equal(after.items[2].failed, 0);
    assert.equal((await analytics.workflowDaily({...query, userId: 'bob'})).items.reduce((sum, day) => sum + day.total, 0), 0);
    assert.equal((await analytics.workflowDaily({...query, teamId: 'b', userId: 'bob'})).items[0].total, 1);
});
