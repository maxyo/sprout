import {type SproutMutationToolContext} from '@sprout/sdk';
import {RabbitMqConfigSchema} from '../src/contracts';
export function rabbitContext(password: string): SproutMutationToolContext {
    const config = RabbitMqConfigSchema.parse({url: 'https://rabbit.test/api/', defaultVhost: 'acme'});
    const integration = {
        provider: 'rabbitmq',
        config,
        credential: {
            authType: 'username_password' as const,
            username: 'reader',
            password,
        },
        connection: {
            ref: 'rabbitmq-main',
            packageName: '@sprout/rabbitmq',
            packageVersion: '1.0.0',
            credentialSchemaVersion: 1,
            configRevision: 'test',
        },
    };
    return {
        signal: new AbortController().signal,
        host: {invoke: async () => undefined},
        package: {
            name: '@sprout/rabbitmq',
            version: '1.0.0',
            configRevision: 'test',
        },
        integration,
        origin: {
            kind: 'workflow',
            runId: '11111111-1111-4111-8111-111111111111',
            stepId: 'rabbitmq-select',
            workflow: {
                name: 'rabbitmq-read',
                catalogSnapshotId: '22222222-2222-4222-8222-222222222222',
                stepAttemptId: '1',
                runStartedAt: '2026-08-10T00:00:00.000Z',
            },
        },
        caller: {},
        integrations: new Map([
            ['rabbitmq', {id: 'rabbitmq', invocation: integration}],
        ]),
        packageSnapshot: {
            name: '@sprout/rabbitmq',
            version: '1.0.0',
            artifactDigest: `sha256:${'0'.repeat(64)}`,
            configRevision: 'test',
        },
        action: {
            idempotencyKey: 'test-idempotency-key',
            actionSetId: 'test-action-set',
            actionId: 'rabbitmq_select',
            approvalLevel: 'none',
        },
    };
}

