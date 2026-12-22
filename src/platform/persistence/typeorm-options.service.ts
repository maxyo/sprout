import fs from 'node:fs';
import path from 'node:path';
import {Injectable} from '@nestjs/common';
import {TypeOrmModuleOptions, TypeOrmOptionsFactory} from '@nestjs/typeorm';
import {DB_ENTITIES} from './schema';
import {databaseMigrationGlob} from './migration-source';
import {AppConfig} from '../config/app.config';

@Injectable()
export class DatabaseTypeOrmOptionsService implements TypeOrmOptionsFactory {
    constructor(
        private readonly configService: AppConfig,
    ) {}

    createTypeOrmOptions(): TypeOrmModuleOptions {
        const storagePath = this.configService.storagePath;
        const resolvedPath = path.resolve(storagePath);
        fs.mkdirSync(path.dirname(resolvedPath), {recursive: true});

        return {
            type: 'better-sqlite3',
            database: resolvedPath,
            entities: DB_ENTITIES,
            migrations: [databaseMigrationGlob()],
            synchronize: false,
            migrationsRun: true,
        };
    }
}
