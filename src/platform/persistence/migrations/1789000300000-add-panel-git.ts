import type {MigrationInterface, QueryRunner} from 'typeorm';

export class AddPanelGit1789000300000 implements MigrationInterface {
    name = 'AddPanelGit1789000300000';
    async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE IF NOT EXISTS panel_git_mappings (teamId varchar NOT NULL, packageName varchar NOT NULL, revision integer NOT NULL, configJson text NOT NULL, updatedBy varchar NOT NULL, updatedAt datetime NOT NULL, PRIMARY KEY (teamId, packageName))`);
        await queryRunner.query(`CREATE TABLE IF NOT EXISTS panel_git_publications (id varchar PRIMARY KEY NOT NULL, draftId varchar NOT NULL, teamId varchar NOT NULL, actorUserId varchar NOT NULL, requestKey varchar NOT NULL, inputDigest varchar NOT NULL, snapshotJson text NOT NULL, status varchar NOT NULL, branch varchar NOT NULL, commitSha varchar, mergeRequestUrl text, error text, leaseToken varchar, leaseExpiresAt datetime, createdAt datetime NOT NULL, updatedAt datetime NOT NULL)`);
        await queryRunner.query(`CREATE UNIQUE INDEX IF NOT EXISTS IDX_panel_git_publications_request ON panel_git_publications (actorUserId, requestKey)`);
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS IDX_panel_git_publications_draft ON panel_git_publications (draftId, createdAt)`);
    }
    down(): Promise<void> { return Promise.reject(new Error('Panel Git publication history cannot be reverted automatically.')); }
}
