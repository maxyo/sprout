import type {MigrationInterface, QueryRunner} from 'typeorm';

export class AddPanelPasswords1789000400000 implements MigrationInterface {
    name = 'AddPanelPasswords1789000400000';
    async up(runner: QueryRunner): Promise<void> {
        if (!await runner.hasColumn('panel_sessions', 'authMethod')) await runner.query(`ALTER TABLE panel_sessions ADD COLUMN authMethod varchar NOT NULL DEFAULT 'magic_link'`);
        if (!await runner.hasColumn('panel_sessions', 'passwordRevision')) await runner.query('ALTER TABLE panel_sessions ADD COLUMN passwordRevision integer');
        await runner.query(`CREATE TABLE IF NOT EXISTS panel_password_credentials (userId varchar PRIMARY KEY NOT NULL, username varchar NOT NULL UNIQUE, passwordHash text NOT NULL, revision integer NOT NULL, changedAt datetime NOT NULL)`);
        await runner.query(`CREATE TABLE IF NOT EXISTS panel_password_throttles (keyHash varchar PRIMARY KEY NOT NULL, attempts integer NOT NULL, expiresAt datetime NOT NULL)`);
        await runner.query(`CREATE INDEX IF NOT EXISTS IDX_panel_password_throttles_expiry ON panel_password_throttles (expiresAt)`);
        await runner.query(`CREATE TABLE IF NOT EXISTS panel_verified_bot_contexts (userId varchar PRIMARY KEY NOT NULL, destinationJson text NOT NULL, verifiedAt datetime NOT NULL)`);
    }
    down(): Promise<void> { return Promise.reject(new Error('Panel password credentials cannot be reverted automatically.')); }
}
