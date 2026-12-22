import {type MigrationInterface, type QueryRunner} from 'typeorm';

export class AddTeams1786478000000 implements MigrationInterface {
    name = 'AddTeams1786478000000';

    async up(queryRunner: QueryRunner): Promise<void> {
        if (!await queryRunner.hasTable('teams')) {
            await queryRunner.query(TEAMS_TABLE_DDL);
        }
        if (await queryRunner.hasColumn('users', 'teamId')) return;

        const unassigned = await queryRunner.query(
            `SELECT "userId" FROM "users"
             WHERE "direction" IS NULL OR TRIM("direction") = ''
             ORDER BY "userId" LIMIT 20`,
        ) as Array<{userId: string}>;
        if (unassigned.length > 0) {
            throw new Error(
                `team_assignment_required: ${unassigned.map((row) => row.userId).join(', ')}`,
            );
        }

        await queryRunner.query(`
            INSERT OR IGNORE INTO "teams" ("teamId", "name")
            SELECT DISTINCT TRIM("direction"), TRIM("direction") FROM "users"
            WHERE "direction" IS NOT NULL AND TRIM("direction") <> ''
        `);
        await queryRunner.query('ALTER TABLE "users" RENAME TO "users_before_teams"');
        await queryRunner.query(USERS_TABLE_DDL);
        await queryRunner.query(`
            INSERT INTO "users" (
                "userId", "role", "name", "email", "customPrompt", "teamId",
                "shareLlmSubscription", "useTeamLlmQuota", "onboardingCompletedAt",
                "createdAt", "updatedAt"
            ) SELECT
                "userId", "role", "name", "email", "customPrompt", TRIM("direction"),
                "shareLlmSubscription", "useTeamLlmQuota", "onboardingCompletedAt",
                "createdAt", "updatedAt"
            FROM "users_before_teams"
        `);
        await queryRunner.query('DROP TABLE "users_before_teams"');
        await queryRunner.query('CREATE INDEX "IDX_users_team" ON "users" ("teamId")');
    }

    down(): Promise<void> {
        return Promise.reject(new Error('AddTeams1786478000000 is irreversible.'));
    }
}

const TEAMS_TABLE_DDL = `CREATE TABLE "teams" (
    "teamId" varchar PRIMARY KEY NOT NULL,
    "name" varchar NOT NULL,
    "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
    "updatedAt" datetime NOT NULL DEFAULT (datetime('now'))
)`;

const USERS_TABLE_DDL = `CREATE TABLE "users" (
    "userId" varchar PRIMARY KEY NOT NULL,
    "role" varchar NOT NULL DEFAULT ('user'),
    "name" varchar, "email" varchar, "customPrompt" text,
    "teamId" varchar NOT NULL,
    "shareLlmSubscription" boolean NOT NULL DEFAULT (0),
    "useTeamLlmQuota" boolean NOT NULL DEFAULT (0),
    "onboardingCompletedAt" datetime,
    "createdAt" datetime NOT NULL DEFAULT (datetime('now')),
    "updatedAt" datetime NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY ("teamId") REFERENCES "teams" ("teamId") ON DELETE RESTRICT
)`;
