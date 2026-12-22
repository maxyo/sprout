import {Injectable} from '@nestjs/common';
import type {
    SproutIntegrationConnectorContext,
    SproutToolContext,
} from '@sprout/sdk/package';
import {
    DatabaseCredentialSchema,
    DatabaseIntegrationConfigSchema,
    type DatabaseIntegrationConfig,
} from '../contracts';
import {DatabaseDataSourceRegistry} from './database-data-source.registry';
import {DatabaseQueryService} from './database-query.service';
import {DatabaseReadService} from './database-read.service';

@Injectable()
export class DatabaseClientService {
    constructor(
        private readonly registry: DatabaseDataSourceRegistry,
        private readonly reader: DatabaseReadService,
        private readonly queries: DatabaseQueryService,
    ) {}

    async validateCredential(
        input: Readonly<{username: string; password: string}>,
        context: SproutIntegrationConnectorContext<DatabaseIntegrationConfig>,
    ): Promise<void> {
        const config = DatabaseIntegrationConfigSchema.parse(context.integration.config);
        const credential = DatabaseCredentialSchema.parse({
            authType: 'username_password',
            username: input.username,
            password: input.password,
        });
        const source = await this.registry.createTemporary(config, credential);
        try {
            await this.reader.ping(source, config, context.signal);
        } finally {
            if (source.isInitialized) await source.destroy().catch(() => undefined);
        }
    }

    async ping(context: SproutToolContext) {
        const {config, source} = await this.registry.resolve(context);
        return await this.reader.ping(source, config, context.signal);
    }

    async inspectSchema(input: unknown, context: SproutToolContext) {
        const {config, source} = await this.registry.resolve(context);
        return await this.reader.inspectSchema(source, config, input, context.signal);
    }

    async select(input: unknown, context: SproutToolContext) {
        const {config, source} = await this.registry.resolve(context);
        return await this.reader.select(source, config, input, context.signal);
    }

    async query(input: unknown, context: SproutToolContext) {
        const {config, credential} = await this.registry.resolve(context);
        const source = await this.registry.createTemporary({...config, poolSize: 1}, credential);
        try {
            return await this.queries.query(source, config, input, context.signal);
        } finally {
            await source.destroy().catch(() => undefined);
        }
    }
}
