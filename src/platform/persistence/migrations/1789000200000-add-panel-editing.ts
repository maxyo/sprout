import type {MigrationInterface, QueryRunner} from 'typeorm';

export class AddPanelEditing1789000200000 implements MigrationInterface {
    name = 'AddPanelEditing1789000200000';
    async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query('CREATE TABLE "panel_workflow_drafts" ("id" varchar PRIMARY KEY NOT NULL, "teamId" varchar NOT NULL, "name" varchar NOT NULL, "yaml" text NOT NULL, "originJson" text NOT NULL, "revision" integer NOT NULL, "publishedVersion" integer, "createdBy" varchar NOT NULL, "updatedAt" datetime NOT NULL)');
        await queryRunner.query('CREATE TABLE "panel_workflow_versions" ("id" varchar PRIMARY KEY NOT NULL, "workflowId" varchar NOT NULL, "version" integer NOT NULL, "executionName" varchar NOT NULL, "yaml" text NOT NULL, "snapshotJson" text NOT NULL, "sourceDigest" varchar NOT NULL, "graphDigest" varchar NOT NULL, "createdBy" varchar NOT NULL, "createdAt" datetime NOT NULL)');
        await queryRunner.query('CREATE UNIQUE INDEX "UQ_panel_workflow_version" ON "panel_workflow_versions" ("workflowId", "version")');
        await queryRunner.query('CREATE TABLE "panel_edit_audit" ("id" varchar PRIMARY KEY NOT NULL, "actorUserId" varchar NOT NULL, "teamId" varchar NOT NULL, "operation" varchar NOT NULL, "target" varchar NOT NULL, "inputDigest" varchar NOT NULL, "status" varchar NOT NULL, "createdAt" datetime NOT NULL, "completedAt" datetime)');
    }
    down(): Promise<void> {
        return Promise.reject(new Error('Panel editing records cannot be reverted.'));
    }
}
