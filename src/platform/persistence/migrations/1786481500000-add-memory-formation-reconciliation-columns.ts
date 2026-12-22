import type {MigrationInterface, QueryRunner} from 'typeorm';

const TABLE_NAME = 'memory_formation_jobs';

export class AddMemoryFormationReconciliationColumns1786481500000 implements MigrationInterface {
    name = 'AddMemoryFormationReconciliationColumns1786481500000';

    async up(queryRunner: QueryRunner): Promise<void> {
        if (!await queryRunner.hasTable(TABLE_NAME)) return;
        if (!await queryRunner.hasColumn(TABLE_NAME, 'sourceModel')) {
            throw new Error('memory_formation_reconciliation_source_model_required');
        }

        if (!await queryRunner.hasColumn(TABLE_NAME, 'reconcileModel')) {
            await queryRunner.query(`
                ALTER TABLE "memory_formation_jobs"
                ADD COLUMN "reconcileModel" varchar NOT NULL DEFAULT ('')
            `);
        }
        await queryRunner.query(`
            UPDATE "memory_formation_jobs"
            SET "reconcileModel" = "sourceModel"
            WHERE "reconcileModel" IS NULL OR trim("reconcileModel") = ''
        `);
        const rowsWithoutReconcileModel = await queryRunner.query(`
            SELECT 1 AS "missing"
            FROM "memory_formation_jobs"
            WHERE "reconcileModel" IS NULL OR trim("reconcileModel") = ''
            LIMIT 1
        `) as Array<{missing: number}>;
        if (rowsWithoutReconcileModel.length > 0) {
            throw new Error('memory_formation_reconcile_model_backfill_failed');
        }

        if (!await queryRunner.hasColumn(TABLE_NAME, 'decisionsJson')) {
            await queryRunner.query(`
                ALTER TABLE "memory_formation_jobs"
                ADD COLUMN "decisionsJson" text
                CHECK ("decisionsJson" IS NULL OR json_valid("decisionsJson"))
            `);
        }
        if (!await queryRunner.hasColumn(TABLE_NAME, 'publishedEntryCount')) {
            await queryRunner.query(`
                ALTER TABLE "memory_formation_jobs"
                ADD COLUMN "publishedEntryCount" integer
                CHECK ("publishedEntryCount" IS NULL OR "publishedEntryCount" >= 0)
            `);
        }
    }

    down(): Promise<void> {
        return Promise.reject(
            new Error('AddMemoryFormationReconciliationColumns1786481500000 is irreversible.'),
        );
    }
}
