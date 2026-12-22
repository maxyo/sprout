import assert from 'node:assert/strict';
import {test} from 'node:test';
import {z} from 'zod';
import {
    ACCESS_TOKEN_FIELD,
    CONNECTION_ALIAS_FIELD,
    IntegrationSetupError,
    IntegrationSetupService,
    PASSWORD_FIELD,
    USERNAME_FIELD,
} from '../../../src/features/integrations/core/integration-setup.service';
import type {
    IntegrationProviderRegistration,
} from '../../../src/features/integrations/core/integration-provider.types';
import type {
    IntegrationRegistryService,
} from '../../../src/features/integrations/core/integration-registry.service';

const CONFIG_SCHEMA = z.object({
    baseUrl: z.string().min(1),
    webhookToken: z.string().optional(),
    requestTimeoutMs: z.number().int().default(30_000),
}).strict();

function setup(
    overrides: Partial<IntegrationProviderRegistration> = {},
): IntegrationSetupService {
    const registration = {
        id: 'gitlab',
        label: 'GitLab',
        capabilities: {oauth: true, pat: true},
        connector: {
            getPatHints: () => ({
                providerLabel: 'GitLab',
                instructions: 'Create a token with api scope.',
                requiresEmail: false,
            }),
        },
        configSchema: CONFIG_SCHEMA,
        configSecretFields: ['webhookToken'],
        ...overrides,
    } as unknown as IntegrationProviderRegistration;
    const registry = {
        get: (provider: string) => provider === registration.id ? registration : undefined,
        getConnector: (provider: string) =>
            provider === registration.id ? registration.connector : undefined,
    } as unknown as IntegrationRegistryService;
    return new IntegrationSetupService(registry);
}

void test('the setup form asks for a connection name, config, and required token', () => {
    const form = setup().describeForm('gitlab');

    assert.equal(form.label, 'GitLab');
    assert.equal(form.instructions, 'Create a token with api scope.');
    assert.deepEqual(form.fields.map((field) => field.path), [
        CONNECTION_ALIAS_FIELD,
        'baseUrl',
        'webhookToken',
        'requestTimeoutMs',
        ACCESS_TOKEN_FIELD,
    ]);
    assert.equal(form.fields.at(-1)?.required, true);
    assert.equal(form.fields.at(-1)?.secret, true);
    assert.equal(form.fields.find((f) => f.path === 'webhookToken')?.secret, true);
});

void test('a filled form validates against the integration schema and yields its defaults', () => {
    const submission = setup().readSubmission('gitlab', new Map<string, unknown>([
        [CONNECTION_ALIAS_FIELD, 'Main GitLab'],
        ['baseUrl', 'https://gitlab.example.test'],
        [ACCESS_TOKEN_FIELD, '  token-value  '],
    ]));

    assert.deepEqual(submission.config, {
        baseUrl: 'https://gitlab.example.test',
        requestTimeoutMs: 30_000,
    });
    assert.equal(submission.connectionAlias, 'Main GitLab');
    assert.deepEqual(submission.credential, {kind: 'pat', token: 'token-value'});
});

void test('staged setup retains its generated alias when the client omits an untouched initial value', async () => {
    const service = setup({
        id: 'http-target',
        label: 'HTTP target',
        capabilities: {pat: true},
        connector: {
            getSetupBootstrapConfigPaths: () => ['baseUrl'],
            prepareSetup: async () => ({
                config: {baseUrl: 'https://service.stage.test'},
                editableConfigPaths: [],
                connectionAlias: 'service-api',
            }),
        },
    });
    const prepared = await service.prepareForm('http-target', new Map([
        ['baseUrl', 'https://service.stage.test'],
    ]));

    assert.equal(prepared.fields[0]?.path, CONNECTION_ALIAS_FIELD);
    assert.equal(prepared.fields[0]?.defaultValue, 'service-api');
    const submission = service.readPreparedSubmission(
        'http-target',
        prepared.preparationId ?? '',
        new Map([[ACCESS_TOKEN_FIELD, 'token-value']]),
    );

    assert.equal(submission.connectionAlias, 'service-api');
    assert.deepEqual(submission.config, {
        baseUrl: 'https://service.stage.test',
        requestTimeoutMs: 30_000,
    });
    assert.deepEqual(submission.credential, {kind: 'pat', token: 'token-value'});
});

void test('an empty token is rejected while OAuth setup is disabled', () => {
    assert.throws(() => setup().readSubmission('gitlab', new Map<string, unknown>([
        [CONNECTION_ALIAS_FIELD, 'Main GitLab'],
        ['baseUrl', 'https://gitlab.example.test'],
        [ACCESS_TOKEN_FIELD, '   '],
    ])), /requires a personal access token/u);
});

void test('OAuth config fields are omitted from a mixed provider form', () => {
    const service = setup({
        configSchema: z.object({
            baseUrl: z.string().min(1),
            oauthClientId: z.string().default(''),
            oauthClientSecret: z.string().default(''),
            oauth: z.object({scopes: z.array(z.string())}).optional(),
        }).strict(),
    });

    assert.deepEqual(service.describeForm('gitlab').fields.map(({path}) => path), [
        CONNECTION_ALIAS_FIELD,
        'baseUrl',
        ACCESS_TOKEN_FIELD,
    ]);
});

void test('username/password authentication is collected as an encrypted credential pair', () => {
    const service = setup({
        id: 'database',
        label: 'Database',
        capabilities: {usernamePassword: true},
        connector: {
            getUsernamePasswordHints: () => ({
                providerLabel: 'Database',
                instructions: 'Use a read-only database account.',
            }),
        },
    });
    const form = service.describeForm('database');
    assert.deepEqual(form.fields.slice(-2).map(({path}) => path), [
        USERNAME_FIELD,
        PASSWORD_FIELD,
    ]);
    assert.equal(form.fields.at(-2)?.required, true);
    assert.equal(form.fields.at(-1)?.secret, true);
    assert.equal(form.instructions, 'Use a read-only database account.');

    const submission = service.readSubmission('database', new Map<string, unknown>([
        [CONNECTION_ALIAS_FIELD, 'Reporting DB'],
        ['baseUrl', 'db.internal.test'],
        [USERNAME_FIELD, '  sprout_reader  '],
        [PASSWORD_FIELD, ' password with spaces '],
    ]));
    assert.deepEqual(submission.credential, {
        kind: 'username_password',
        username: 'sprout_reader',
        password: ' password with spaces ',
    });
    assert.throws(
        () => service.readSubmission('database', new Map<string, unknown>([
            [CONNECTION_ALIAS_FIELD, 'Reporting DB'],
            ['baseUrl', 'db.internal.test'],
            [USERNAME_FIELD, 'sprout_reader'],
        ])),
        /requires both username and password/u,
    );
});

void test('an invalid form is rejected with the field that failed', () => {
    assert.throws(
        () => setup().readSubmission('gitlab', new Map<string, unknown>([
            [CONNECTION_ALIAS_FIELD, 'Main GitLab'],
            [ACCESS_TOKEN_FIELD, 'token'],
        ])),
        (error: unknown) => error instanceof IntegrationSetupError
            && /baseUrl/u.test(error.message),
    );
});

void test('an integration without a config schema cannot be set up through a form', () => {
    assert.throws(
        () => setup({configSchema: undefined}).describeForm('gitlab'),
        (error: unknown) => error instanceof IntegrationSetupError
            && /declares no configuration schema/u.test(error.message),
    );
    assert.throws(
        () => setup().describeForm('jira' as never),
        (error: unknown) => error instanceof IntegrationSetupError,
    );
});

void test('panel OAuth setup includes provider configuration without requiring a PAT', () => {
    const service = setup({configSchema: z.object({baseUrl: z.string(), oauthClientId: z.string(), oauthClientSecret: z.string()}).strict(), configSecretFields: ['oauthClientSecret']});
    const personal = service.describeForm('gitlab');
    const team = service.describeForm('gitlab', true);
    assert.equal(personal.fields.some(field => field.path === 'oauthClientSecret'), false);
    assert.equal(team.fields.find(field => field.path === 'oauthClientSecret')?.secret, true);
    assert.equal(team.fields.find(field => field.path === ACCESS_TOKEN_FIELD)?.required, false);
    const submission = service.readSubmission('gitlab', new Map<string, unknown>([[CONNECTION_ALIAS_FIELD, 'main'], ['baseUrl', 'https://gitlab.test'], ['oauthClientId', 'public-client'], ['oauthClientSecret', 'private-client']]), {}, true);
    assert.equal(submission.credential, null);
});
