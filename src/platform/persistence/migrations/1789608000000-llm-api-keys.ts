import type {MigrationInterface, QueryRunner} from 'typeorm';

export class LlmApiKeys1789608000000 implements MigrationInterface {
    name = 'LlmApiKeys1789608000000';

    // Rows written before this migration hold account login tokens, which the runtime cannot use.
    // Sharing consent is reset with them: teammates' use of an API key is billed to its owner.
    async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query('DELETE FROM "oauth_credentials"');
        await queryRunner.query('ALTER TABLE "oauth_credentials" DROP COLUMN "refreshToken"');
        await queryRunner.query('ALTER TABLE "oauth_credentials" DROP COLUMN "idToken"');
        await queryRunner.query('ALTER TABLE "oauth_credentials" DROP COLUMN "expiresAt"');
        await queryRunner.query(
            'ALTER TABLE "users" RENAME COLUMN "shareLlmSubscription" TO "shareLlmApiKey"',
        );
        await queryRunner.query('UPDATE "users" SET "shareLlmApiKey" = 0 WHERE "shareLlmApiKey" <> 0');
    }

    async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(
            'ALTER TABLE "users" RENAME COLUMN "shareLlmApiKey" TO "shareLlmSubscription"',
        );
        await queryRunner.query('ALTER TABLE "oauth_credentials" ADD COLUMN "refreshToken" varchar');
        await queryRunner.query('ALTER TABLE "oauth_credentials" ADD COLUMN "idToken" varchar');
        await queryRunner.query('ALTER TABLE "oauth_credentials" ADD COLUMN "expiresAt" datetime');
    }
}
