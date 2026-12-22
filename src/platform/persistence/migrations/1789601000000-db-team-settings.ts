import {type MigrationInterface, type QueryRunner} from 'typeorm';
import {z} from 'zod';

export class DbTeamSettings1789601000000 implements MigrationInterface {
    name = 'DbTeamSettings1789601000000';

    async up(queryRunner: QueryRunner): Promise<void> {
        for (const [table, column, definition] of [
            ['teams', 'settingsJson', `text NOT NULL DEFAULT '{}'`],
            ['teams', 'revision', 'integer NOT NULL DEFAULT 1'],
            ['users', 'active', 'boolean NOT NULL DEFAULT 1'],
            ['users', 'revision', 'integer NOT NULL DEFAULT 1'],
        ] as const) {
            if (!await queryRunner.hasColumn(table, column)) {
                await queryRunner.query(`ALTER TABLE "${table}" ADD COLUMN "${column}" ${definition}`);
            }
        }
        const invalidRoles: unknown = await queryRunner.query("SELECT userId FROM users WHERE role NOT IN ('admin', 'owner', 'user') LIMIT 1");
        if (z.array(z.object({userId: z.string()})).parse(invalidRoles).length > 0) throw new Error('invalid_user_role: repair unsupported DB roles before migrating team settings.');
        for (const event of ['INSERT', 'UPDATE OF role'] as const) {
            const name = event === 'INSERT' ? 'TRG_users_role_insert' : 'TRG_users_role_update';
            await queryRunner.query(`CREATE TRIGGER IF NOT EXISTS "${name}" BEFORE ${event} ON users
                WHEN NEW.role NOT IN ('admin', 'owner', 'user')
                BEGIN SELECT RAISE(ABORT, 'Unsupported user role'); END`);
        }
        await queryRunner.query(`CREATE TABLE IF NOT EXISTS "team_audit_events" (
            "id" varchar PRIMARY KEY NOT NULL,
            "actorUserId" varchar NOT NULL, "teamId" varchar NOT NULL,
            "operation" varchar NOT NULL, "targetId" varchar NOT NULL,
            "revision" integer NOT NULL, "changedFieldsJson" text NOT NULL,
            "createdAt" datetime NOT NULL
        )`);
        await queryRunner.query('CREATE INDEX IF NOT EXISTS "IDX_team_audit_team_created" ON "team_audit_events" ("teamId", "createdAt")');
    }

    down(): Promise<void> { return Promise.reject(new Error('DbTeamSettings1789601000000 preserves team audit history and is irreversible.')); }
}
