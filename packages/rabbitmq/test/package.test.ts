import 'reflect-metadata';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Test} from '@nestjs/testing';
import {
    collectSproutPackageModuleContribution, readSproutPackageModuleDescriptorProviders,
    isSproutWorkflowFailureError, type SproutToolContext,
} from '@sprout/sdk';
import {SproutIntegrationHttpRequestSchema} from '@sprout/sdk/package';
import {RabbitMqConfigSchema, RabbitMqPathSchema} from '../src/contracts';
import {RabbitMqClient, redactRabbitMqResponse} from '../src/rabbitmq-client';
import {SproutPackageModule} from '../src/main';
import {RabbitMqTools} from '../src/rabbitmq-tools';
import {rabbitContext} from './context';

void test('only read is approval-free; arbitrary API requests require critical approval', async () => {
    const module = await Test.createTestingModule({imports: [SproutPackageModule]}).compile();
    try {
        await module.init();
        const definition = collectSproutPackageModuleContribution(SproutPackageModule,
            readSproutPackageModuleDescriptorProviders(SproutPackageModule)
                .map((provider) => module.get<object>(provider, {strict: false}))).contribution;
        assert.deepEqual(definition.integrations.map(({id}) => id), ['rabbitmq']);
        assert.deepEqual(definition.tools.map(({id, effect, approvalFloor, idempotent}) =>
            ({id, effect, approvalFloor, idempotent})), [
            {id: 'rabbitmq_read', effect: 'read', approvalFloor: undefined, idempotent: true},
            {id: 'rabbitmq_request', effect: 'mutation', approvalFloor: 'critical', idempotent: false},
        ]);
    } finally { await module.close(); }
});

void test('GET stays on configured origin with Basic auth, query encoding and encoded vhost', async () => {
    const context = rabbitContext('test-secret');
    const client = new RabbitMqTools(new RabbitMqClient());
    let calls = 0;
    const host: SproutToolContext['host'] = {invoke: async ({input}) => {
        calls += 1;
        const request = SproutIntegrationHttpRequestSchema.parse(input);
        assert.equal(request.method, 'GET');
        assert.equal(request.url, 'https://rabbit.test/api/queues/%2F?page=2');
        assert.equal(request.headers.Authorization, `Basic ${Buffer.from('reader:test-secret').toString('base64')}`);
        return {status: 200, headers: {}, body: '[{"name":"q"}]'};
    }};
    const bound = {...context, host};
    const result = await client.read({path: '/api/queues/%2F', query: {page: '2'}}, bound);
    assert.equal(result.data, '[{"name":"q"}]');
    assert.equal(result.defaultVhost, 'acme');
    assert.equal(calls, 1);
    await assert.rejects(client.read({path: '/api/aliveness-test/%2F'}, bound));
    await assert.rejects(client.read({path: '/api/%2561liveness-test/%2F'}, bound));
    await assert.rejects(client.read({path: '/api/%2faliveness-test/%2F'}, bound));
    assert.throws(() => client.read({path: '/api/queues', method: 'POST'}, bound));
    assert.equal(calls, 1);
});

void test('rejects alternate origins, URL secrets and encoded traversal before dispatch', () => {
    for (const path of ['https://evil/api/', '//evil/api/', '/api/../users', '/api/%2e%2e/users', '/api/%252e%252e/users', '/api/queues?x=1', '/api/queues#x', '/api/\\evil']) {
        assert.equal(RabbitMqPathSchema.safeParse(path).success, false, path);
    }
    for (const url of ['http://rabbit.test', 'https://user:password@rabbit.test', 'https://rabbit.test/other', 'https://rabbit.test?token=x']) {
        assert.equal(RabbitMqConfigSchema.safeParse({url}).success, false);
    }
});

void test('mutation sends exact JSON once and never retries ambiguous failures', async () => {
    const context = rabbitContext('test-secret');
    const tools = new RabbitMqTools(new RabbitMqClient());
    let calls = 0;
    const host: SproutToolContext['host'] = {invoke: async ({input}) => {
        calls += 1;
        const request = SproutIntegrationHttpRequestSchema.parse(input);
        assert.equal(request.method, 'PUT');
        assert.deepEqual(JSON.parse(request.body ?? ''), {durable: true});
        throw new Error('transport failure');
    }};
    const bound = {...context, host};
    await assert.rejects(tools.request({method: 'PUT', path: '/api/queues/acme/qa', body: {durable: true}}, bound),
        (error: unknown) => isSproutWorkflowFailureError(error));
    assert.equal(calls, 1);
});

void test('responses redact nested credentials and explicitly mark bounded output', async () => {
    assert.deepEqual(redactRabbitMqResponse({users: [{password_hash: 's', name: 'n'}], value: {'src-uri': 'amqp://u:p@host'}}),
        {users: [{password_hash: '[REDACTED]', name: 'n'}], value: {'src-uri': '[REDACTED]'}});
    const context = rabbitContext('test-secret');
    const bound = {...context, host: {invoke: async () => ({status: 200, headers: {}, body: JSON.stringify({data: 'a'.repeat(40000)})})}};
    const result = await new RabbitMqTools(new RabbitMqClient()).read({path: '/api/overview'}, bound);
    assert.equal(result.truncated, true);
    assert.ok(Buffer.byteLength(result.data) <= 32768);
});
