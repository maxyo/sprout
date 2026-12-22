import {type MigrationInterface, type QueryRunner} from 'typeorm';

export class AddMemoryFormationPublicationStage1786477000000 implements MigrationInterface {
    name = 'AddMemoryFormationPublicationStage1786477000000';

    async up(queryRunner: QueryRunner): Promise<void> {
        if (!await queryRunner.hasTable('memory_formation_jobs')) return;
        if (!await queryRunner.hasColumn('memory_formation_jobs', 'publicationPlanJson')) {
            await queryRunner.query(`
                ALTER TABLE "memory_formation_jobs"
                ADD COLUMN "publicationPlanJson" text
                CHECK ("publicationPlanJson" IS NULL OR json_valid("publicationPlanJson"))
            `);
        }
        if (!await queryRunner.hasColumn('memory_formation_jobs', 'publicationReceiptJson')) {
            await queryRunner.query(`
                ALTER TABLE "memory_formation_jobs"
                ADD COLUMN "publicationReceiptJson" text
                CHECK ("publicationReceiptJson" IS NULL OR (
                    json_valid("publicationReceiptJson")
                    AND "publicationPlanJson" IS NOT NULL
                ))
            `);
        }
    }

    down(): Promise<void> {
        return Promise.reject(
            new Error('AddMemoryFormationPublicationStage1786477000000 is irreversible.'),
        );
    }
}
