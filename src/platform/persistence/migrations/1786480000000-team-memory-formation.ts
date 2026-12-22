import {TableColumn, TableIndex, type MigrationInterface, type QueryRunner} from 'typeorm';

export class TeamMemoryFormation1786480000000 implements MigrationInterface {
    name = 'TeamMemoryFormation1786480000000';

    async up(queryRunner: QueryRunner): Promise<void> {
        if (!await queryRunner.hasTable('memory_formation_jobs')) return;
        if (await queryRunner.hasColumn('memory_formation_jobs', 'teamId')) return;

        const unassigned = await queryRunner.query(`
            SELECT "id" FROM "memory_formation_jobs"
            WHERE "sourceTeamId" IS NULL OR TRIM("sourceTeamId") = ''
            ORDER BY "createdAt" LIMIT 20
        `) as Array<{id: string}>;
        if (unassigned.length > 0) {
            throw new Error(
                `memory_formation_team_required: ${unassigned.map((row) => row.id).join(', ')}`,
            );
        }

        const table = await queryRunner.getTable('memory_formation_jobs');
        const oldIndex = table?.indices.find(
            (index) => index.name === 'IDX_memory_formation_jobs_admission_scope',
        );
        if (oldIndex !== undefined) await queryRunner.dropIndex('memory_formation_jobs', oldIndex);
        await queryRunner.renameColumn('memory_formation_jobs', 'sourceTeamId', 'teamId');
        await queryRunner.dropColumn('memory_formation_jobs', 'sourceScopeId');
        await queryRunner.changeColumn(
            'memory_formation_jobs',
            'teamId',
            new TableColumn({name: 'teamId', type: 'varchar', isNullable: false}),
        );
        await queryRunner.createIndex(
            'memory_formation_jobs',
            new TableIndex({
                name: 'IDX_memory_formation_jobs_admission_team',
                columnNames: ['teamId', 'createdAt'],
            }),
        );
    }

    down(): Promise<void> {
        return Promise.reject(new Error('TeamMemoryFormation1786480000000 is irreversible.'));
    }
}
