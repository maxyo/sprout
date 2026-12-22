import {createHash} from 'node:crypto';
import {Injectable, type OnModuleDestroy} from '@nestjs/common';
import type {SproutToolContext} from '@sprout/sdk/package';
import type {DataSource} from 'typeorm';
import {
    DatabaseCredentialSchema,
    DatabaseIntegrationConfigSchema,
    type DatabaseCredential,
    type DatabaseIntegrationConfig,
} from '../contracts';
import {DatabaseDataSourceFactory} from './database-data-source.factory';
import {DatabaseOperationError, databaseOperationError} from './database-errors';

export type ResolvedDatabaseConnection = Readonly<{
    config: DatabaseIntegrationConfig;
    credential: DatabaseCredential;
    source: DataSource;
}>;

type DatabaseSourceEntry = Readonly<{
    promise: Promise<DataSource>;
}>;

@Injectable()
export class DatabaseDataSourceRegistry implements OnModuleDestroy {
    private readonly entries = new Map<string, DatabaseSourceEntry>();

    constructor(private readonly factory: DatabaseDataSourceFactory) {}

    async resolve(context: SproutToolContext): Promise<ResolvedDatabaseConnection> {
        const integration = context.integration;
        if (integration?.provider !== 'database') {
            throw new DatabaseOperationError('connect');
        }
        const config = DatabaseIntegrationConfigSchema.parse(integration.config);
        const credential = DatabaseCredentialSchema.parse(integration.credential);
        const key = sourceKey(integration.connection.ref, config, credential);
        let entry = this.entries.get(key);
        if (entry === undefined) {
            const promise = this.initialize(config, credential);
            entry = {promise};
            this.entries.set(key, entry);
            void promise.catch(() => {
                if (this.entries.get(key)?.promise === promise) this.entries.delete(key);
            });
        }
        try {
            return {config, credential, source: await entry.promise};
        } catch (error) {
            throw databaseOperationError('connect', error);
        }
    }

    async createTemporary(
        config: DatabaseIntegrationConfig,
        credential: DatabaseCredential,
    ): Promise<DataSource> {
        try {
            return await this.initialize(config, credential);
        } catch (error) {
            throw databaseOperationError('connect', error);
        }
    }

    async onModuleDestroy(): Promise<void> {
        const entries = [...this.entries.values()];
        this.entries.clear();
        await Promise.allSettled(entries.map(async ({promise}) => {
            const source = await promise;
            if (source.isInitialized) await source.destroy();
        }));
    }

    private async initialize(
        config: DatabaseIntegrationConfig,
        credential: DatabaseCredential,
    ): Promise<DataSource> {
        const source = await this.factory.create(config, credential);
        try {
            return await source.initialize();
        } catch (error) {
            if (source.isInitialized) await source.destroy().catch(() => undefined);
            throw error;
        }
    }
}

function sourceKey(
    connectionRef: string,
    config: DatabaseIntegrationConfig,
    credential: DatabaseCredential,
): string {
    const fingerprint = createHash('sha256')
        .update(JSON.stringify({config, credential}))
        .digest('hex');
    return `${connectionRef}\u0000${fingerprint}`;
}
