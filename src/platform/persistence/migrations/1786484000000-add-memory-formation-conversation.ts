import type {MigrationInterface, QueryRunner} from 'typeorm';

const SOURCE_TURN_JOBS_INSERT_TRIGGER =
    'TRG_memory_formation_jobs_source_turn_jobs_insert';
const SOURCE_TURN_JOBS_UPDATE_TRIGGER =
    'TRG_memory_formation_jobs_source_turn_jobs_update';

export class AddMemoryFormationConversation1786484000000 implements MigrationInterface {
    name = 'AddMemoryFormationConversation1786484000000';

    async up(queryRunner: QueryRunner): Promise<void> {
        if (!await queryRunner.hasTable('memory_formation_jobs')) return;
        if (!await queryRunner.hasColumn('memory_formation_jobs', 'conversationKey')) {
            await queryRunner.query(
                'ALTER TABLE "memory_formation_jobs" ADD COLUMN "conversationKey" varchar',
            );
        }
        if (!await queryRunner.hasColumn('memory_formation_jobs', 'sourceTurnJobIdsJson')) {
            await queryRunner.query(
                'ALTER TABLE "memory_formation_jobs" ADD COLUMN '
                + '"sourceTurnJobIdsJson" text NOT NULL DEFAULT \'[]\'',
            );
        }
        await queryRunner.query(sourceTurnJobsTriggerSql(
            SOURCE_TURN_JOBS_INSERT_TRIGGER,
            'INSERT',
        ));
        await queryRunner.query(sourceTurnJobsTriggerSql(
            SOURCE_TURN_JOBS_UPDATE_TRIGGER,
            'UPDATE OF "jobKind", "conversationKey", "sourceTurnJobIdsJson"',
        ));
        await queryRunner.query(`
            CREATE INDEX IF NOT EXISTS "IDX_memory_formation_jobs_conversation"
            ON "memory_formation_jobs" (
                "jobKind", "conversationKey", "createdAt", "sourceRunId"
            )
        `);
    }

    down(): Promise<void> {
        return Promise.reject(
            new Error('AddMemoryFormationConversation1786484000000 is irreversible.'),
        );
    }
}

function sourceTurnJobsTriggerSql(name: string, action: string): string {
    return `CREATE TRIGGER IF NOT EXISTS "${name}"
        BEFORE ${action} ON "memory_formation_jobs"
        WHEN CASE
            WHEN json_valid(NEW."sourceTurnJobIdsJson") = 0 THEN 1
            WHEN json_type(NEW."sourceTurnJobIdsJson") <> 'array' THEN 1
            WHEN NEW."jobKind" = 'turn'
                AND json_array_length(NEW."sourceTurnJobIdsJson") = 0 THEN 0
            WHEN NEW."jobKind" = 'consolidation'
                AND NEW."conversationKey" IS NOT NULL
                AND json_array_length(NEW."sourceTurnJobIdsJson") BETWEEN 2 AND 32 THEN 0
            ELSE 1
        END = 1
        BEGIN
            SELECT RAISE(ABORT, 'memory_formation_source_turn_jobs_invalid');
        END`;
}
