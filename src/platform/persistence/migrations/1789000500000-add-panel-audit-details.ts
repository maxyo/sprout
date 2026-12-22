import type {MigrationInterface, QueryRunner} from 'typeorm';

export class AddPanelAuditDetails1789000500000 implements MigrationInterface {
    name = 'AddPanelAuditDetails1789000500000';
    async up(queryRunner: QueryRunner): Promise<void> {
        if (!await queryRunner.hasColumn('panel_edit_audit', 'detailsJson')) {
            await queryRunner.query('ALTER TABLE "panel_edit_audit" ADD COLUMN "detailsJson" text');
        }
    }
    down(): Promise<void> { return Promise.reject(new Error('Operator recovery audit details cannot be discarded.')); }
}
