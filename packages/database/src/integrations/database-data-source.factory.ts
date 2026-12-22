import {Injectable} from '@nestjs/common';
import type {DataSource, DataSourceOptions} from 'typeorm';
import type {
    DatabaseCredential,
    DatabaseIntegrationConfig,
} from '../contracts';

const DEFAULT_PORTS = {
    postgres: 5432,
    cockroachdb: 26257,
    mysql: 3306,
    mariadb: 3306,
    mssql: 1433,
    oracle: 1521,
    sap: 30015,
} as const;

export function createDatabaseDataSourceOptions(
    config: DatabaseIntegrationConfig,
    credential: DatabaseCredential,
): DataSourceOptions {
    const common = {
        database: config.database,
        dropSchema: false,
        entities: [],
        host: config.host,
        logging: false,
        maxQueryExecutionTime: config.queryTimeoutMs,
        migrations: [],
        migrationsRun: false,
        password: credential.password,
        port: config.port ?? DEFAULT_PORTS[config.driver],
        subscribers: [],
        synchronize: false,
        username: credential.username,
    };

    switch (config.driver) {
        case 'postgres':
            return {
                ...common,
                type: 'postgres',
                applicationName: 'sprout-database',
                connectTimeoutMS: config.connectionTimeoutMs,
                extra: {
                    query_timeout: config.queryTimeoutMs,
                    statement_timeout: config.queryTimeoutMs,
                },
                poolSize: config.poolSize,
                ...(config.schema === undefined ? {} : {schema: config.schema}),
                ssl: config.ssl
                    ? {rejectUnauthorized: !config.trustServerCertificate}
                    : false,
            };
        case 'cockroachdb':
            return {
                ...common,
                type: 'cockroachdb',
                applicationName: 'sprout-database',
                extra: {
                    connectionTimeoutMillis: config.connectionTimeoutMs,
                    query_timeout: config.queryTimeoutMs,
                    statement_timeout: config.queryTimeoutMs,
                },
                poolSize: config.poolSize,
                ...(config.schema === undefined ? {} : {schema: config.schema}),
                ssl: config.ssl
                    ? {rejectUnauthorized: !config.trustServerCertificate}
                    : false,
                timeTravelQueries: false,
            };
        case 'mysql':
        case 'mariadb':
            return {
                ...common,
                type: config.driver,
                bigNumberStrings: true,
                connectTimeout: config.connectionTimeoutMs,
                connectorPackage: 'mysql2',
                dateStrings: true,
                enableQueryTimeout: true,
                multipleStatements: false,
                poolSize: config.poolSize,
                ...(config.ssl
                    ? {ssl: {rejectUnauthorized: !config.trustServerCertificate}}
                    : {}),
                supportBigNumbers: true,
            };
        case 'mssql':
            return {
                ...common,
                type: 'mssql',
                connectionTimeout: config.connectionTimeoutMs,
                options: {
                    encrypt: config.ssl,
                    trustServerCertificate: config.trustServerCertificate,
                },
                pool: {max: config.poolSize},
                requestTimeout: config.queryTimeoutMs,
                ...(config.schema === undefined ? {} : {schema: config.schema}),
            };
        case 'oracle':
            return {
                ...common,
                type: 'oracle',
                extra: {
                    queueTimeout: config.connectionTimeoutMs,
                },
                poolSize: config.poolSize,
                serviceName: config.database,
            };
        case 'sap':
            return {
                ...common,
                type: 'sap',
                encrypt: config.ssl,
                extra: {
                    connectTimeout: config.connectionTimeoutMs,
                },
                poolSize: config.poolSize,
                sslValidateCertificate: !config.trustServerCertificate,
            };
    }
}

@Injectable()
export class DatabaseDataSourceFactory {
    async create(
        config: DatabaseIntegrationConfig,
        credential: DatabaseCredential,
    ): Promise<DataSource> {
        const {DataSource: DataSourceConstructor} = await import('typeorm');
        return new DataSourceConstructor(
            createDatabaseDataSourceOptions(config, credential),
        );
    }
}
