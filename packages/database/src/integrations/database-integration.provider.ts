import {Injectable} from '@nestjs/common';
import {
    PackageIntegration,
    type SproutIntegrationConnector,
    type SproutIntegrationConnectorContext,
} from '@sprout/sdk/package';
import {
    DatabaseCredentialSchema,
    DatabaseIntegrationConfigSchema,
    type DatabaseCredential,
    type DatabaseIntegrationConfig,
} from '../contracts';
import {DatabaseClientService} from './database-client.service';

@PackageIntegration({
    id: 'database',
    label: 'Database',
    order: 70,
    capabilities: {usernamePassword: true},
    config: DatabaseIntegrationConfigSchema,
    credential: DatabaseCredentialSchema,
    credentialSchemaVersion: 1,
    configSecretFields: ['host', 'port', 'database', 'schema'],
    credentialSecretFields: ['username', 'password'],
})
@Injectable()
export class DatabaseIntegrationProvider implements SproutIntegrationConnector<
    DatabaseIntegrationConfig,
    DatabaseCredential
> {
    constructor(private readonly client: DatabaseClientService) {}

    isUsernamePasswordAvailable(
        {integration}: SproutIntegrationConnectorContext<DatabaseIntegrationConfig>,
    ): boolean {
        return DatabaseIntegrationConfigSchema.safeParse(integration.config).success;
    }

    getUsernamePasswordHints() {
        return {
            providerLabel: 'Database',
            instructions: 'Введи логин и пароль отдельного пользователя БД с правами только на чтение.',
        };
    }

    async validateUsernamePassword(
        input: Readonly<{username: string; password: string}>,
        context: SproutIntegrationConnectorContext<DatabaseIntegrationConfig>,
    ) {
        const credential = DatabaseCredentialSchema.parse({
            authType: 'username_password',
            username: input.username,
            password: input.password,
        });
        DatabaseIntegrationConfigSchema.parse(context.integration.config);
        await this.client.validateCredential(credential, context);
        return DatabaseCredentialSchema.parse({
            authType: 'username_password',
            username: credential.username,
            password: credential.password,
        });
    }
}
