import type {MigrationInterface, QueryRunner} from 'typeorm';

const VALIDATION_INSERT_TRIGGER = 'TRG_memory_formation_phase_telemetry_insert';
const VALIDATION_UPDATE_TRIGGER = 'TRG_memory_formation_phase_telemetry_update';
const STAGED_INSERT_TRIGGER = 'TRG_memory_formation_staged_phase_insert';
const STAGED_UPDATE_TRIGGER = 'TRG_memory_formation_staged_phase_update';

export class AddMemoryFormationPhaseTelemetry1786488000000 implements MigrationInterface {
    name = 'AddMemoryFormationPhaseTelemetry1786488000000';

    async up(queryRunner: QueryRunner): Promise<void> {
        if (!await queryRunner.hasTable('memory_formation_jobs')) return;
        if (!await queryRunner.hasColumn('memory_formation_jobs', 'phaseTelemetryJson')) {
            await queryRunner.query(
                'ALTER TABLE "memory_formation_jobs" '
                + 'ADD COLUMN "phaseTelemetryJson" text',
            );
        }
        for (const trigger of [
            VALIDATION_INSERT_TRIGGER,
            VALIDATION_UPDATE_TRIGGER,
            STAGED_INSERT_TRIGGER,
            STAGED_UPDATE_TRIGGER,
        ]) {
            await queryRunner.query(`DROP TRIGGER IF EXISTS "${trigger}"`);
        }
        await queryRunner.query(`
            CREATE TRIGGER "${VALIDATION_INSERT_TRIGGER}"
            BEFORE INSERT ON "memory_formation_jobs"
            WHEN ${invalidPhaseTelemetry('NEW')}
            BEGIN
                SELECT RAISE(ABORT, 'invalid memory formation phase telemetry');
            END
        `);
        await queryRunner.query(`
            CREATE TRIGGER "${VALIDATION_UPDATE_TRIGGER}"
            BEFORE UPDATE OF "phaseTelemetryJson" ON "memory_formation_jobs"
            WHEN ${invalidPhaseTelemetry('NEW')}
            BEGIN
                SELECT RAISE(ABORT, 'invalid memory formation phase telemetry');
            END
        `);
        await queryRunner.query(`
            CREATE TRIGGER "${STAGED_INSERT_TRIGGER}"
            BEFORE INSERT ON "memory_formation_jobs"
            WHEN ${invalidStagedPhaseTelemetry(false)}
            BEGIN
                SELECT RAISE(ABORT, 'staged memory formation requires settled phases');
            END
        `);
        await queryRunner.query(`
            CREATE TRIGGER "${STAGED_UPDATE_TRIGGER}"
            BEFORE UPDATE OF "publicationPlanJson", "phaseTelemetryJson", "attempts", "jobKind"
            ON "memory_formation_jobs"
            WHEN ${invalidStagedPhaseTelemetry(true)}
            BEGIN
                SELECT RAISE(ABORT, 'staged memory formation requires settled phases');
            END
        `);
    }

    down(): Promise<void> {
        return Promise.reject(
            new Error('AddMemoryFormationPhaseTelemetry1786488000000 is irreversible.'),
        );
    }
}

function invalidPhaseTelemetry(alias: 'NEW'): string {
    return `${alias}."phaseTelemetryJson" IS NOT NULL AND NOT (
        CASE WHEN json_valid(${alias}."phaseTelemetryJson") THEN COALESCE(
            json_extract(${alias}."phaseTelemetryJson", '$.version') = 1
            AND json_type(${alias}."phaseTelemetryJson", '$.complete') IN ('true', 'false')
            AND json_type(${alias}."phaseTelemetryJson", '$.truncated') IN ('true', 'false')
            AND json_type(${alias}."phaseTelemetryJson", '$.phases') = 'array'
            AND json_array_length(json_extract(
                ${alias}."phaseTelemetryJson", '$.phases'
            )) <= 10
            AND length(CAST(${alias}."phaseTelemetryJson" AS BLOB)) <= 16384,
            0
        )
        ELSE 0 END
    )`;
}

function invalidStagedPhaseTelemetry(allowLegacyReplay: boolean): string {
    const legacyReplay = allowLegacyReplay
        ? `AND NOT (
            OLD."publicationPlanJson" IS NOT NULL
            AND OLD."phaseTelemetryJson" IS NULL
            AND NEW."phaseTelemetryJson" IS NULL
        )`
        : '';
    return `NEW."publicationPlanJson" IS NOT NULL
        ${legacyReplay}
        AND (
            NEW."phaseTelemetryJson" IS NULL
            OR NOT EXISTS (
            SELECT 1
            FROM json_each(NEW."phaseTelemetryJson", '$.phases') AS primary_phase
            WHERE json_extract(primary_phase.value, '$.attempt') = NEW."attempts"
            AND json_extract(primary_phase.value, '$.status') = 'completed'
            AND json_extract(primary_phase.value, '$.phase') = CASE NEW."jobKind"
                WHEN 'turn' THEN 'extraction'
                ELSE 'consolidation'
            END
            AND EXISTS (
                SELECT 1
                FROM json_each(
                    NEW."phaseTelemetryJson", '$.phases'
                ) AS reconciliation_phase
                WHERE json_extract(
                    reconciliation_phase.value, '$.attempt'
                ) = NEW."attempts"
                AND json_extract(
                    reconciliation_phase.value, '$.leaseEpoch'
                ) = json_extract(primary_phase.value, '$.leaseEpoch')
                AND json_extract(reconciliation_phase.value, '$.status') = 'completed'
                AND json_extract(
                    reconciliation_phase.value, '$.phase'
                ) = 'reconciliation'
            )
        ))`;
}
