import type {MigrationInterface, QueryRunner} from 'typeorm';

export class AddStorageTerminalRetention1789000600000 implements MigrationInterface {
    name = 'AddStorageTerminalRetention1789000600000';

    async up(queryRunner: QueryRunner): Promise<void> {
        if (!await queryRunner.hasColumn('storages', 'postTerminalRetentionMs')) {
            await queryRunner.query(`ALTER TABLE "storages"
                ADD COLUMN "postTerminalRetentionMs" integer NOT NULL DEFAULT 0
                CHECK (typeof("postTerminalRetentionMs") = 'integer' AND "postTerminalRetentionMs" BETWEEN 0 AND 604800000)`);
        }
    }

    down(): Promise<void> {
        return Promise.reject(new Error('Storage retention policy cannot be discarded.'));
    }
}
