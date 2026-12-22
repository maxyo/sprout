import type {MigrationInterface, QueryRunner} from 'typeorm';

export class AddPanelSessions1789000000000 implements MigrationInterface {
    name = 'AddPanelSessions1789000000000';

    async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE IF NOT EXISTS "panel_login_tokens" (
            "tokenHash" varchar PRIMARY KEY NOT NULL, "userId" varchar NOT NULL,
            "destinationJson" text NOT NULL, "createdAt" datetime NOT NULL,
            "expiresAt" datetime NOT NULL, "consumedAt" datetime
        )`);
        await queryRunner.query('CREATE INDEX IF NOT EXISTS "IDX_panel_login_tokens_expiry" ON "panel_login_tokens" ("expiresAt")');
        await queryRunner.query(`CREATE TABLE IF NOT EXISTS "panel_sessions" (
            "id" varchar PRIMARY KEY NOT NULL, "tokenHash" varchar NOT NULL UNIQUE,
            "userId" varchar NOT NULL, "destinationJson" text NOT NULL,
            "createdAt" datetime NOT NULL, "expiresAt" datetime NOT NULL
        )`);
        await queryRunner.query('CREATE INDEX IF NOT EXISTS "IDX_panel_sessions_user" ON "panel_sessions" ("userId")');
        await queryRunner.query('CREATE INDEX IF NOT EXISTS "IDX_panel_sessions_expiry" ON "panel_sessions" ("expiresAt")');
    }

    down(): Promise<void> {
        return Promise.reject(new Error('Panel session migration cannot be reverted.'));
    }
}
