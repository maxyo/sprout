import {Injectable} from '@nestjs/common';
import {Tool, type SproutToolContext, type SproutMutationToolContext} from '@sprout/sdk';
import {
    PackageIntegration,
    type SproutIntegrationConnectorContext, z,
} from '@sprout/sdk/package';
import {RabbitMqClient} from './rabbitmq-client';
import {
    RabbitMqConfigSchema, RabbitMqCredentialSchema, RabbitMqReadInputSchema,
    RabbitMqRequestInputSchema, RabbitMqOutputSchema,
} from './contracts';

@PackageIntegration({
    id: 'rabbitmq', label: 'RabbitMQ', order: 75,
    capabilities: {usernamePassword: true},
    config: RabbitMqConfigSchema, credential: RabbitMqCredentialSchema,
    credentialSchemaVersion: 1,
    configSecretFields: [], credentialSecretFields: ['username', 'password'],
})
@Injectable()
export class RabbitMqIntegration {
    constructor(private readonly client: RabbitMqClient) {}
    isUsernamePasswordAvailable() { return true; }
    getUsernamePasswordHints() {
        return {providerLabel: 'RabbitMQ', instructions: 'Введите учётные данные RabbitMQ Management API.'};
    }
    validateUsernamePassword(input: Readonly<{username: string; password: string}>, context: SproutIntegrationConnectorContext<z.output<typeof RabbitMqConfigSchema>>) {
        return this.client.validate({authType: 'username_password', ...input}, context);
    }
}

@Injectable()
export class RabbitMqTools {
    constructor(private readonly client: RabbitMqClient) {}
    @Tool({
        name: 'rabbitmq_read', description: 'Read RabbitMQ Management API with GET, without approval. Discover vhosts, queues, exchanges, bindings, consumers, policies, permissions and metrics. Use pagination. Never consumes messages.',
        integrationIds: ['rabbitmq'], effect: 'read', idempotent: true,
        surfaces: ['agent', 'workflow'], input: RabbitMqReadInputSchema, output: RabbitMqOutputSchema,
    })
    read(input: unknown, context: SproutToolContext) {
        return this.client.invoke({...RabbitMqReadInputSchema.parse(input), method: 'GET'}, context, false);
    }
    @Tool({
        name: 'rabbitmq_request', description: 'Execute any RabbitMQ Management JSON API operation with approval: create, update, delete resources, publish/get/purge messages, manage users, permissions, policies, parameters and definitions. Outcomes may be ambiguous: do not automatically replay.',
        integrationIds: ['rabbitmq'], effect: 'mutation', idempotent: false, approvalFloor: 'critical',
        surfaces: ['agent', 'workflow'], input: RabbitMqRequestInputSchema, output: RabbitMqOutputSchema,
        redaction: {input: ['body.password', 'body.password_hash', 'body.users.*.password', 'body.users.*.password_hash', 'body.value.password', 'body.value.src-uri', 'body.value.dest-uri']},
    })
    request(input: unknown, context: SproutMutationToolContext) {
        return this.client.invoke(input, context, true);
    }
}

