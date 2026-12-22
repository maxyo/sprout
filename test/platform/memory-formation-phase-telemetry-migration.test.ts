import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import {
    AddMemoryFormationPhaseTelemetry1786488000000,
} from '../../src/platform/persistence/migrations/1786488000000-add-memory-formation-phase-telemetry';
import {
    serializeMemoryFormationPhaseAudit,
    type MemoryFormationPhaseTelemetry,
} from '../../src/features/memory/formation/memory-formation-phase-telemetry';

const JOB_ID = '00000000-0000-4000-8000-000000000001';
const NOW = '2026-09-03T08:00:00.000Z';

void test('phase telemetry migration is additive, bounded, idempotent and fences staging', async (t) => {
    const dataSource = await new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
    }).initialize();
    t.after(() => dataSource.destroy());
    const runner = dataSource.createQueryRunner();
    await runner.query(`
        CREATE TABLE "memory_formation_jobs" (
            "id" varchar PRIMARY KEY NOT NULL,
            "jobKind" varchar NOT NULL,
            "attempts" integer NOT NULL,
            "publicationPlanJson" text
        )
    `);
    await runner.query(
        `INSERT INTO "memory_formation_jobs"
            ("id", "jobKind", "attempts", "publicationPlanJson")
        VALUES (?, 'turn', 1, '{}')`,
        [JOB_ID],
    );
    const migration = new AddMemoryFormationPhaseTelemetry1786488000000();

    await migration.up(runner);
    await migration.up(runner);

    const table = await runner.getTable('memory_formation_jobs');
    assert.ok(table?.findColumnByName('phaseTelemetryJson'));
    assert.deepEqual(
        await runner.query(
            'SELECT "publicationPlanJson", "phaseTelemetryJson" '
            + 'FROM "memory_formation_jobs" WHERE "id" = ?',
            [JOB_ID],
        ),
        [{publicationPlanJson: '{}', phaseTelemetryJson: null}],
        'legacy staged jobs remain recoverable and explicitly incomplete',
    );
    await runner.query(
        'UPDATE "memory_formation_jobs" SET "attempts" = 2 WHERE "id" = ?',
        [JOB_ID],
    );
    await assert.rejects(
        runner.query(
            `INSERT INTO "memory_formation_jobs"
                ("id", "jobKind", "attempts", "publicationPlanJson", "phaseTelemetryJson")
            VALUES (?, 'turn', 1, '{}', NULL)`,
            ['00000000-0000-4000-8000-000000000003'],
        ),
        /staged memory formation requires settled phases/u,
    );

    await runner.query(
        `INSERT INTO "memory_formation_jobs"
            ("id", "jobKind", "attempts", "publicationPlanJson", "phaseTelemetryJson")
        VALUES (?, 'turn', 1, NULL, ?)`,
        [
            '00000000-0000-4000-8000-000000000002',
            serializeMemoryFormationPhaseAudit({
                version: 1,
                complete: true,
                truncated: false,
                phases: [],
            }),
        ],
    );
    await assert.rejects(
        runner.query(
            'UPDATE "memory_formation_jobs" SET "phaseTelemetryJson" = ? WHERE "id" = ?',
            ['{"version":1,"complete":true,"truncated":false,"phases":{}}',
                '00000000-0000-4000-8000-000000000002'],
        ),
        /invalid memory formation phase telemetry/u,
    );
    await assert.rejects(
        runner.query(
            'UPDATE "memory_formation_jobs" SET "phaseTelemetryJson" = ? WHERE "id" = ?',
            ['{"version":1,"phases":[]}',
                '00000000-0000-4000-8000-000000000002'],
        ),
        /invalid memory formation phase telemetry/u,
    );

    const extractionOnly = serializeMemoryFormationPhaseAudit({
        version: 1,
        complete: true,
        truncated: false,
        phases: [completedPhase('extraction')],
    });
    await runner.query(
        'UPDATE "memory_formation_jobs" SET "phaseTelemetryJson" = ? WHERE "id" = ?',
        [extractionOnly, '00000000-0000-4000-8000-000000000002'],
    );
    await assert.rejects(
        runner.query(
            'UPDATE "memory_formation_jobs" SET "publicationPlanJson" = ? WHERE "id" = ?',
            ['{}', '00000000-0000-4000-8000-000000000002'],
        ),
        /staged memory formation requires settled phases/u,
    );

    const complete = serializeMemoryFormationPhaseAudit({
        version: 1,
        complete: true,
        truncated: false,
        phases: [completedPhase('extraction'), completedPhase('reconciliation')],
    });
    await runner.query(
        'UPDATE "memory_formation_jobs" SET "phaseTelemetryJson" = ? WHERE "id" = ?',
        [complete, '00000000-0000-4000-8000-000000000002'],
    );
    await runner.query(
        'UPDATE "memory_formation_jobs" SET "publicationPlanJson" = ? WHERE "id" = ?',
        ['{}', '00000000-0000-4000-8000-000000000002'],
    );
    assert.deepEqual(
        await runner.query(
            'SELECT "publicationPlanJson" FROM "memory_formation_jobs" WHERE "id" = ?',
            ['00000000-0000-4000-8000-000000000002'],
        ),
        [{publicationPlanJson: '{}'}],
    );
});

void test('phase telemetry migration down is explicitly irreversible', async () => {
    await assert.rejects(
        new AddMemoryFormationPhaseTelemetry1786488000000().down(),
        /irreversible/u,
    );
});

function completedPhase(
    phase: 'extraction' | 'reconciliation',
): MemoryFormationPhaseTelemetry {
    return {
        jobId: '00000000-0000-4000-8000-000000000002',
        jobKind: 'turn',
        attempt: 1,
        leaseEpoch: 1,
        phase,
        status: 'completed',
        provider: 'openai',
        model: phase === 'extraction' ? 'gpt-extract' : 'gpt-reconcile',
        tokens: {input: 1, cachedInput: 0, output: 1},
        tokenUsageComplete: true,
        modelCallCount: 1,
        modelCallCountComplete: true,
        repairCount: 0,
        startedAt: NOW,
        finishedAt: NOW,
        durationMs: 0,
        errorCode: null,
    };
}
