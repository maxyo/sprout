import fs from 'node:fs';
import path from 'node:path';
import {DataSource} from 'typeorm';
import {DB_ENTITIES} from './schema';
import {databaseMigrationGlob} from './migration-source';

export async function initDataSource(dbPath: string): Promise<DataSource> {
    const resolvedPath = path.resolve(dbPath);
    fs.mkdirSync(path.dirname(resolvedPath), {recursive: true});

    const dataSource = new DataSource({
        type: 'better-sqlite3',
        database: resolvedPath,
        entities: DB_ENTITIES,
        migrations: [databaseMigrationGlob()],
        synchronize: false,
        migrationsRun: true,
    });

    await dataSource.initialize();
    return dataSource;
}
