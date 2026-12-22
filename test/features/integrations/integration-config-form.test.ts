import assert from 'node:assert/strict';
import {test} from 'node:test';
import {z} from 'zod';
import {
    assembleIntegrationConfig,
    deriveIntegrationConfigFields,
    IntegrationConfigFormError,
} from '../../../src/features/integrations/core/integration-config-form';

const GITLAB_CONFIG = z.object({
    baseUrl: z.string().describe('GitLab base URL.'),
    webhookToken: z.string().optional(),
    requestTimeoutMs: z.number().int().default(30_000),
    visibility: z.enum(['private', 'public']).optional(),
    oauth: z.object({
        clientId: z.string(),
        clientSecret: z.string(),
        scopes: z.array(z.string()),
    }).optional(),
}).strict();

function fieldsByPath(
    ...args: Parameters<typeof deriveIntegrationConfigFields>
): Map<string, ReturnType<typeof deriveIntegrationConfigFields>[number]> {
    return new Map(deriveIntegrationConfigFields(...args).map((field) => [field.path, field]));
}

void test('config fields cover scalars, enums and one level of nesting', () => {
    const fields = fieldsByPath(GITLAB_CONFIG, ['webhookToken', 'oauth.clientSecret']);

    assert.deepEqual([...fields.keys()], [
        'baseUrl',
        'webhookToken',
        'requestTimeoutMs',
        'visibility',
        'oauth.clientId',
        'oauth.clientSecret',
        'oauth.scopes',
    ]);
    assert.equal(fields.get('baseUrl')?.type, 'string');
    assert.equal(fields.get('requestTimeoutMs')?.type, 'number');
    assert.equal(fields.get('visibility')?.type, 'enum');
    assert.deepEqual(fields.get('visibility')?.options, ['private', 'public']);
    assert.equal(fields.get('oauth.scopes')?.type, 'stringArray');
});

void test('a field is required only when the schema cannot do without it', () => {
    const fields = fieldsByPath(GITLAB_CONFIG);

    assert.equal(fields.get('baseUrl')?.required, true);
    assert.equal(fields.get('webhookToken')?.required, false);
    // A default makes the value optional to supply.
    assert.equal(fields.get('requestTimeoutMs')?.required, false);
    // Nested fields of an optional object are never required on their own.
    assert.equal(fields.get('oauth.clientId')?.required, false);
});

void test('declared secret fields are marked so a form can mask them', () => {
    const fields = fieldsByPath(GITLAB_CONFIG, ['webhookToken', 'oauth.clientSecret']);

    assert.equal(fields.get('webhookToken')?.secret, true);
    assert.equal(fields.get('oauth.clientSecret')?.secret, true);
    assert.equal(fields.get('baseUrl')?.secret, false);
});

void test('field descriptions and defaults carry through from the schema', () => {
    const fields = fieldsByPath(GITLAB_CONFIG);

    assert.equal(fields.get('baseUrl')?.description, 'GitLab base URL.');
    assert.equal(fields.get('requestTimeoutMs')?.defaultValue, 30_000);
    assert.equal(fields.get('webhookToken')?.description, null);
});

void test('answers reassemble into the nested object the schema expects', () => {
    const config = assembleIntegrationConfig(new Map<string, unknown>([
        ['baseUrl', 'https://gitlab.example.test'],
        ['requestTimeoutMs', 30_000],
        ['oauth.clientId', 'client'],
        ['oauth.scopes', ['api']],
        ['webhookToken', undefined],
    ]));

    assert.deepEqual(config, {
        baseUrl: 'https://gitlab.example.test',
        requestTimeoutMs: 30_000,
        oauth: {clientId: 'client', scopes: ['api']},
    });
    assert.equal(GITLAB_CONFIG.safeParse(config).success, false);
    assert.equal(
        GITLAB_CONFIG.omit({oauth: true}).safeParse({
            baseUrl: 'https://gitlab.example.test',
            requestTimeoutMs: 30_000,
        }).success,
        true,
    );
});

void test('a schema a chat form cannot fill is rejected instead of silently truncated', () => {
    assert.throws(
        () => deriveIntegrationConfigFields(z.object({
            deep: z.object({inner: z.object({value: z.string()})}),
        })),
        (error: unknown) => error instanceof IntegrationConfigFormError
            && /nests too deeply/u.test(error.message),
    );
    assert.throws(
        () => deriveIntegrationConfigFields(z.object({
            entries: z.array(z.object({value: z.string()})),
        })),
        (error: unknown) => error instanceof IntegrationConfigFormError
            && /array a chat form cannot fill/u.test(error.message),
    );
    assert.throws(
        () => deriveIntegrationConfigFields(z.string()),
        (error: unknown) => error instanceof IntegrationConfigFormError,
    );
});
