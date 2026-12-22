import assert from 'node:assert/strict';
import {test} from 'node:test';
import {z} from 'zod';
import {
    IntegrationSetupDialogService,
} from '../../../src/features/integrations/core/integration-setup-dialog.service';
import {
    IntegrationSetupError,
    IntegrationSetupService,
} from '../../../src/features/integrations/core/integration-setup.service';
import type {
    IntegrationProviderRegistration,
} from '../../../src/features/integrations/core/integration-provider.types';
import type {
    IntegrationRegistryService,
} from '../../../src/features/integrations/core/integration-registry.service';

const CONFIG = z.object({
    baseUrl: z.string().min(1),
    requestTimeoutMs: z.number().int().default(30_000),
    visibility: z.enum(['private', 'public']).optional(),
}).strict();

const USER = 'telegram:42';

function dialog(): IntegrationSetupDialogService {
    const registration = {
        id: 'gitlab',
        label: 'GitLab',
        capabilities: {oauth: true, pat: true},
        connector: {},
        configSchema: CONFIG,
        configSecretFields: [],
    } as unknown as IntegrationProviderRegistration;
    const registry = {
        listProviders: () => [registration],
        get: (provider: string) => provider === 'gitlab' ? registration : undefined,
        getConnector: () => registration.connector,
    } as unknown as IntegrationRegistryService;
    return new IntegrationSetupDialogService(new IntegrationSetupService(registry));
}

function stagedDialog(): IntegrationSetupDialogService {
    const registration = {
        id: 'http-target',
        label: 'HTTP target',
        capabilities: {pat: true},
        connector: {
            getSetupBootstrapConfigPaths: () => ['swaggerUrl'],
            prepareSetup: async () => ({
                config: {
                    swaggerUrl: 'https://service.stage.test/openapi.json',
                    targetUrl: 'https://service.stage.test',
                    environment: 'staging',
                },
                editableConfigPaths: ['environment'],
                connectionAlias: 'service-api',
                patHints: {
                    providerLabel: 'Service API',
                    requiresEmail: false,
                    tokenPlaceholder: '<JWT token>',
                    instructions: 'Enter the Bearer JWT.',
                },
            }),
        },
        configSchema: z.object({
            swaggerUrl: z.string().url(),
            targetUrl: z.string().url(),
            environment: z.enum(['dev', 'staging']),
        }).strict(),
        configSecretFields: [],
    } as unknown as IntegrationProviderRegistration;
    const registry = {
        listProviders: () => [registration],
        get: (provider: string) => provider === 'http-target' ? registration : undefined,
        getConnector: () => registration.connector,
    } as unknown as IntegrationRegistryService;
    return new IntegrationSetupDialogService(new IntegrationSetupService(registry));
}

void test('the dialog asks for every field of the picked integration in order', async () => {
    const service = dialog();

    const first = service.start(USER, 'gitlab' as never);
    assert.equal(first.kind, 'prompt');
    assert.equal(first.kind === 'prompt' && first.field.path, 'connection.alias');
    assert.equal(first.kind === 'prompt' && first.total, 5);

    const second = await service.answer(USER, 'Main GitLab');
    assert.equal(second.kind === 'prompt' && second.field.path, 'baseUrl');
    assert.equal(service.isActive(USER), true);
});

void test('a finished dialog yields the validated config and the entered token', async () => {
    const service = dialog();
    service.start(USER, 'gitlab' as never);
    await service.answer(USER, 'Main GitLab');
    await service.answer(USER, 'https://gitlab.example.test');
    await service.answer(USER, '45000');
    await service.answer(USER, 'private');

    const done = await service.answer(USER, 'token-value');

    assert.equal(done.kind, 'completed');
    assert.equal(done.kind === 'completed' && done.submission.connectionAlias, 'Main GitLab');
    assert.deepEqual(done.kind === 'completed' && done.submission.config, {
        baseUrl: 'https://gitlab.example.test',
        requestTimeoutMs: 45_000,
        visibility: 'private',
    });
    assert.deepEqual(done.kind === 'completed' && done.submission.credential, {
        kind: 'pat',
        token: 'token-value',
    });
    assert.equal(service.isActive(USER), false);
});

void test('an optional field can be skipped so the schema default applies', async () => {
    const service = dialog();
    service.start(USER, 'gitlab' as never);
    await service.answer(USER, 'Main GitLab');
    await service.answer(USER, 'https://gitlab.example.test');
    await service.answer(USER, '-');
    await service.answer(USER, '-');

    await assert.rejects(
        service.answer(USER, '-'),
        (error: unknown) => error instanceof IntegrationSetupError
            && /required/u.test(error.message),
    );
});

void test('a required field cannot be skipped and a bad value is refused in place', async () => {
    const service = dialog();
    service.start(USER, 'gitlab' as never);

    await assert.rejects(
        service.answer(USER, '-'),
        (error: unknown) => error instanceof IntegrationSetupError
            && /required/u.test(error.message),
    );
    await service.answer(USER, 'Main GitLab');
    await service.answer(USER, 'https://gitlab.example.test');
    await assert.rejects(
        service.answer(USER, 'not-a-number'),
        (error: unknown) => error instanceof IntegrationSetupError
            && /must be a number/u.test(error.message),
    );
    // The failed answer does not advance the dialog.
    const retry = await service.answer(USER, '1000');
    assert.equal(retry.kind === 'prompt' && retry.field.path, 'visibility');
});

void test('an enum answer outside the allowed values is refused', async () => {
    const service = dialog();
    service.start(USER, 'gitlab' as never);
    await service.answer(USER, 'Main GitLab');
    await service.answer(USER, 'https://gitlab.example.test');
    await service.answer(USER, '1000');

    await assert.rejects(
        service.answer(USER, 'secret'),
        (error: unknown) => error instanceof IntegrationSetupError
            && /must be one of: private, public/u.test(error.message),
    );
});

void test('answering without an active dialog is refused, and cancelling ends it', async () => {
    const service = dialog();

    await assert.rejects(
        service.answer(USER, 'anything'),
        (error: unknown) => error instanceof IntegrationSetupError,
    );
    service.start(USER, 'gitlab' as never);
    service.cancel(USER);
    assert.equal(service.isActive(USER), false);
});

void test('the dialog offers the same integrations as the picker', () => {
    assert.deepEqual(dialog().listTargets(), [{provider: 'gitlab', label: 'GitLab'}]);
});

void test('staged setup asks for Swagger before inferred fields and credential', async () => {
    const service = stagedDialog();
    const first = service.start(USER, 'http-target' as never);
    assert.equal(first.kind === 'prompt' && first.field.path, 'swaggerUrl');
    assert.equal(first.kind === 'prompt' && first.total, 1);

    const alias = await service.answer(USER, 'https://service.stage.test/openapi.json');
    assert.equal(alias.kind === 'prompt' && alias.field.path, 'connection.alias');
    const environment = await service.answer(USER, '-');
    assert.equal(environment.kind === 'prompt' && environment.field.path, 'environment');
    const token = await service.answer(USER, '-');
    assert.equal(token.kind === 'prompt' && token.field.path, 'credential.accessToken');
    const completed = await service.answer(USER, 'jwt-value');
    assert.equal(completed.kind, 'completed');
    assert.deepEqual(completed.kind === 'completed' && completed.submission, {
        connectionAlias: 'service-api',
        config: {
            swaggerUrl: 'https://service.stage.test/openapi.json',
            targetUrl: 'https://service.stage.test',
            environment: 'staging',
        },
        credential: {kind: 'pat', token: 'jwt-value'},
    });
});
