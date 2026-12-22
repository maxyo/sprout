import type {MigrationInterface, QueryRunner} from 'typeorm';

export class AddUserOnboardingCompletedAt1786380000000 implements MigrationInterface {
    name = 'AddUserOnboardingCompletedAt1786380000000';

    async up(queryRunner: QueryRunner): Promise<void> {
        const columns = await queryRunner.query('PRAGMA table_info("users")') as Array<{name: string}>;
        if (columns.some((column) => column.name === 'onboardingCompletedAt')) return;
        await queryRunner.query('ALTER TABLE "users" ADD COLUMN "onboardingCompletedAt" datetime');
    }

    down(): Promise<void> {
        return Promise.reject(new Error('The onboarding completion migration cannot be reverted.'));
    }
}
