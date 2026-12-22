import type {MigrationInterface, QueryRunner} from 'typeorm';

export class AddUserTimezone1786485000000 implements MigrationInterface {
    name = 'AddUserTimezone1786485000000';

    async up(queryRunner: QueryRunner): Promise<void> {
        if (!await queryRunner.hasTable('users')) return;
        if (await queryRunner.hasColumn('users', 'timezone')) return;
        await queryRunner.query(`
            ALTER TABLE "users" ADD COLUMN "timezone" varchar
            CHECK (
                "timezone" IS NULL
                OR (length("timezone") BETWEEN 1 AND 128 AND "timezone" = trim("timezone"))
            )
        `);
    }

    down(): Promise<void> {
        return Promise.reject(new Error('The user timezone migration cannot be reverted.'));
    }
}
