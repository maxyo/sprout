import assert from 'node:assert/strict';
import path from 'node:path';
import {test} from 'node:test';
import {
    UnauthorizedException,
    UnprocessableEntityException,
} from '@nestjs/common';
import {z} from 'zod';
import {
    JIRA_TRIGGER_TYPES,
    NormalizedJiraEventSchema,
    jiraTriggerEventSchema,
    type JiraNormalizedWebhookEvent,
} from '../../../packages/jira/src/contracts/webhook.schemas';
import {
    JiraWebhookAdapter,
} from '../../../packages/jira/src/webhooks/jira-webhook.service';
import {
    loadWorkflowPackage,
} from '../../../src/features/workflows/catalog/workflow-package-discovery';
import {
    materializePackageModuleRegistries,
} from '../../../src/features/workflows/catalog/package-module-loader';
import {
    PackageHostCapabilityRegistry,
    type PackageHostCapabilityAdapter,
} from '../../../src/features/workflows/runtime/package-host-capability-registry.service';
import {PackageRuntimeRegistryService} from '../../../src/features/workflows/catalog/package-runtime-registry.service';
import {PackageRuntimeBridgeService} from '../../../src/features/workflows/runtime/package-runtime-bridge.service';
import {PackageWebhookHostService} from '../../../src/features/workflows/runtime/package-webhook-host.service';
import {
    parseTriggerConfig,
    type TriggerConfig,
} from '../../../src/features/triggers/contracts/trigger-config.schema';
import {TriggerAuditService} from '../../../src/features/triggers/runtime/trigger-audit.service';
import {TriggerDispatcherService} from '../../../src/features/triggers/runtime/trigger-dispatcher.service';
import {InMemoryTriggerIdempotencyStore} from '../../../src/features/triggers/runtime/trigger-idempotency.service';
import type {
    TriggerWorkflowRunRequest,
    TriggerWorkflowRunResult,
    TriggerWorkflowRunner,
} from '../../../src/features/triggers/runtime/trigger-workflow-runner';

const CALENDAR_PACKAGE_ROOT = path.resolve('packages/calendar');

class StubWorkflowRunner implements TriggerWorkflowRunner {
    public readonly calls: TriggerWorkflowRunRequest[] = [];

    async run(request: TriggerWorkflowRunRequest): Promise<TriggerWorkflowRunResult> {
        this.calls.push(request);
        return {
            workflowName: request.trigger.workflow.name,
            workflowRunId: `workflow-run-${this.calls.length}`,
            envelope: {
                runId: `workflow-run-${this.calls.length}`,
                status: 'completed',
                output: {ok: true},
                error: null,
                recovery: null,
                runtimeMetadata: {
                    catalogSnapshotHash: `sha256:${'a'.repeat(64)}`,
                    workflowGraphHash: `sha256:${'b'.repeat(64)}`,
                    executionEpoch: 1,
                    createdAt: '2026-07-30T00:00:00.000Z',
                    startedAt: '2026-07-30T00:00:00.000Z',
                    finishedAt: '2026-07-30T00:00:01.000Z',
                    durationMs: 1_000,
                },
            },
        };
    }
}

function exampleConfig() {
    return {
        url: 'https://example.example.test',
        httpTimeoutMs: 12_000,
        readRetry: {
            maxAttempts: 3,
            initialDelayMs: 0,
            maxDelayMs: 0,
            backoffMultiplier: 2,
            jitterRatio: 0,
        },
        webhookToken: 'webhook-secret',
    };
}

function alertPayload(): Record<string, unknown> {
    return {
        receiver: 'sprout',
        status: 'firing',
        orgId: 1,
        groupKey: 'group-1',
        commonLabels: {severity: 'critical'},
        alerts: [
            {
                status: 'firing',
                labels: {alertname: 'HighLatency', rule_uid: 'rule-123'},
                startsAt: '2026-06-24T05:00:00Z',
                fingerprint: 'fingerprint-1',
            },
            {
                status: 'resolved',
                labels: {alertname: 'DatabaseErrors', rule_uid: 'rule-456'},
                startsAt: '2026-06-24T04:00:00Z',
                endsAt: '2026-06-24T05:05:00Z',
                fingerprint: 'fingerprint-2',
            },
        ],
    };
}

function trigger(type: string, provider = 'example'): TriggerConfig {
    return parseTriggerConfig({
        id: `package-${type.replace(/\./gu, '-')}`,
        type,
        provider,
        owner: {teamId: 'delivery', userId: 'U123'},
        enabled: true,
        workflow: {name: `workflow-${type}`},
        inputMapping: {},
        filters: [],
        retryPolicy: {maxAttempts: 1, backoffMs: 0, retryOn: ['workflow_error']},
    });
}

function createSubject(): {
    bridge: PackageRuntimeBridgeService;
    service: PackageWebhookHostService;
    setPersistedTriggers: (configs: readonly TriggerConfig[]) => void;
    runner: StubWorkflowRunner;
} {
    const registries = calendarRegistries();
    const runtime = new PackageRuntimeRegistryService();
    const capabilities = new PackageHostCapabilityRegistry();
    capabilities.register(httpCapabilityAdapter());
    const bridge = new PackageRuntimeBridgeService(
        runtime,
        capabilities,
        {
            resolveBoundCredential: async () => null,
        } as never,
        registryStub(),
        registryStub(),
        registryStub(),
        integrationRegistryStub(),
        {
            register: () => undefined,
        } as never,
        {
            record: () => undefined,
        } as never,
    );
    bridge.activate(registries);

    const runner = new StubWorkflowRunner();
    const dispatcher = new TriggerDispatcherService(
        new TriggerAuditService(),
        {recordTriggerDispatch: () => undefined} as never,
        runner,
        new InMemoryTriggerIdempotencyStore(),
    );
    let persistedTriggers: readonly TriggerConfig[] = [];
    const service = new PackageWebhookHostService(bridge, {
        ingestExternalEvent: (event: unknown) => dispatcher.ingest(event, persistedTriggers),
    } as never, webhookConnections());
    return {
        bridge,
        service,
        setPersistedTriggers: (configs) => {
            persistedTriggers = configs;
        },
        runner,
    };
}

function createWebhookSubject(mixedUnsupported = false): {
    service: PackageWebhookHostService;
    setPersistedTriggers: (configs: readonly TriggerConfig[]) => void;
    runner: StubWorkflowRunner;
} {
    const runner = new StubWorkflowRunner();
    const dispatcher = new TriggerDispatcherService(
        new TriggerAuditService(),
        {recordTriggerDispatch: () => undefined} as never,
        runner,
        new InMemoryTriggerIdempotencyStore(),
    );
    let persistedTriggers: readonly TriggerConfig[] = [];
    const webhookEvent = z.object({
        provider: z.literal('example'),
        type: z.enum(['example.alert.firing', 'example.alert.resolved']),
        eventId: z.string(),
        correlationKey: z.string(),
        headers: z.record(z.string(), z.string()),
        auth: z.string(),
        payload: z.object({fingerprint: z.string()}),
    }).strict();
    const bridge = {
        activeWebhookDescriptors: (provider: string) => provider === 'example'
            ? [{
                packageName: '@sprout/example',
                descriptor: {
                    id: 'example.webhook.alerts',
                    provider: 'example',
                    verifyAndNormalize: (request: {
                        headers: Readonly<Record<string, string | readonly string[] | undefined>>;
                        body: Uint8Array;
                    }) => {
                        const supplied = request.headers['x-example-webhook-token'];
                        const token = typeof supplied === 'string' ? supplied : supplied?.[0];
                        if (token !== 'webhook-secret') {
                            throw new Error('Webhook authentication failed.');
                        }
                        const payload = JSON.parse(new TextDecoder().decode(request.body)) as {
                            alerts?: Array<{fingerprint?: string; status?: string}>;
                        };
                        const events = (payload.alerts ?? []).map((alert, index) => ({
                            provider: 'example' as const,
                            type: alert.status === 'resolved'
                                ? 'example.alert.resolved' as const
                                : 'example.alert.firing' as const,
                            eventId: alert.fingerprint ?? `event-${index}`,
                            correlationKey: `example:${alert.fingerprint ?? index}`,
                            headers: {'x-example-webhook-token': token},
                            auth: token,
                            payload: {fingerprint: alert.fingerprint ?? `event-${index}`},
                        }));
                        return mixedUnsupported && events.length > 0
                            ? [
                                events[0],
                                {...events[0], type: 'example.alert.unsupported'},
                            ]
                            : events;
                    },
                },
            }]
            : [],
        activeTriggerDescriptors: (provider: string) => provider === 'example'
            ? ['example.alert.firing', 'example.alert.resolved'].map((id) => ({
                packageName: '@sprout/example',
                descriptor: {
                    id,
                    provider: 'example',
                    event: webhookEvent.refine((event) => event.type === id),
                    idempotencyKey: (event: z.output<typeof webhookEvent>) => event.eventId,
                },
            }))
            : [],
        webhookContext: () => ({}),
    } as never;
    const service = new PackageWebhookHostService(bridge, {
        ingestExternalEvent: (event: unknown) => dispatcher.ingest(event, persistedTriggers),
    } as never, webhookConnections());
    return {
        service,
        setPersistedTriggers: (configs) => {
            persistedTriggers = configs;
        },
        runner,
    };
}

function createJiraWebhookSubject(): {
    service: PackageWebhookHostService;
    setPersistedTriggers: (configs: readonly TriggerConfig[]) => void;
    runner: StubWorkflowRunner;
} {
    const adapter = new JiraWebhookAdapter();
    const bridge = {
        activeWebhookDescriptors: (provider: string) => provider === 'jira'
            ? [{
                packageName: '@sprout/jira',
                descriptor: {
                    id: 'jira.webhook',
                    provider: 'jira',
                    event: NormalizedJiraEventSchema,
                    verifyAndNormalize: adapter.verifyAndNormalize.bind(adapter),
                },
            }]
            : [],
        activeTriggerDescriptors: (provider: string) => provider === 'jira'
            ? JIRA_TRIGGER_TYPES.map((id) => ({
                packageName: '@sprout/jira',
                descriptor: {
                    id,
                    provider: 'jira',
                    event: jiraTriggerEventSchema(id),
                    idempotencyKey: (event: JiraNormalizedWebhookEvent) =>
                        adapter.idempotencyKey(event),
                },
            }))
            : [],
        webhookContext: () => ({
            integration: {
                provider: 'jira',
                config: {
                    url: 'https://jira.example.test',
                    oauthClientId: '',
                    oauthClientSecret: '',
                    oauthScopes: [],
                    webhookToken: 'webhook-secret',
                    httpTimeoutMs: 30_000,
                },
            },
        }),
    } as never;

    const runner = new StubWorkflowRunner();
    const dispatcher = new TriggerDispatcherService(
        new TriggerAuditService(),
        {recordTriggerDispatch: () => undefined} as never,
        runner,
        new InMemoryTriggerIdempotencyStore(),
    );
    let persistedTriggers: readonly TriggerConfig[] = [];
    const service = new PackageWebhookHostService(bridge, {
        ingestExternalEvent: (event: unknown) => dispatcher.ingest(event, persistedTriggers),
    } as never, webhookConnections());
    return {
        service,
        setPersistedTriggers: (configs) => {
            persistedTriggers = configs;
        },
        runner,
    };
}

let cachedCalendarRegistries:
    ReturnType<typeof materializePackageModuleRegistries>
    | undefined;

function calendarRegistries(): ReturnType<typeof materializePackageModuleRegistries> {
    cachedCalendarRegistries ??= materializePackageModuleRegistries([
        loadWorkflowPackage(CALENDAR_PACKAGE_ROOT),
    ]);
    return cachedCalendarRegistries;
}

const WEBHOOK_CONNECTION_REF = 'connection-example-1';
const JIRA_WEBHOOK_CONNECTION_REF = 'connection-jira-1';

// The delivery names its connection in the path, and the host reads that
// connection's config to verify the signature.
function webhookConnections(): never {
    return {
        findWebhookConnectionConfig: (provider: string, connectionRef: string) =>
            Promise.resolve(
                provider === 'example' && connectionRef === WEBHOOK_CONNECTION_REF
                    ? exampleConfig()
                    : provider === 'jira' && connectionRef === JIRA_WEBHOOK_CONNECTION_REF
                        ? {
                            url: 'https://jira.example.test',
                            oauthClientId: '',
                            oauthClientSecret: '',
                            oauthScopes: [],
                            webhookToken: 'webhook-secret',
                            httpTimeoutMs: 30_000,
                        }
                    : null,
            ),
    } as never;
}

function httpCapabilityAdapter(): PackageHostCapabilityAdapter {
    return {
        capability: 'integration.http',
        contextAccess: {integration: true},
        invoke: async () => ({status: 200, headers: {}, body: ''}),
    };
}

function registryStub(): never {
    return {
        setPackageDelegate: () => undefined,
        assertPackageNamesAvailable: () => undefined,
    } as never;
}

function integrationRegistryStub(): never {
    return {
        activate: () => undefined,
    } as never;
}

void test('Package runtime bridge exposes an integration whose config comes from its connection', () => {
    const {bridge} = createSubject();
    const integration = bridge.activeIntegrationDescriptors().find(
        ({descriptor}) => descriptor.id === 'google',
    );
    assert.ok(integration);

    assert.equal(integration.packageName, '@sprout/calendar');
    assert.equal(
        integration.connectionPackageBinding?.packageName,
        '@sprout/calendar',
    );
    // The binding revision digests the config schema, not any config value: the
    // host holds no integration config of its own any more.
    assert.equal(
        integration.connectionPackageBinding?.configRevision,
        integration.schemas.config?.schemaDigest,
    );
});

void test('Generic package webhook host dispatches Example package triggers with package idempotency event ids', async () => {
    const {service, setPersistedTriggers, runner} = createWebhookSubject();
    setPersistedTriggers([
        trigger('example.alert.firing'),
        trigger('example.alert.resolved'),
    ]);

    const result = await service.ingest(
        'example',
        WEBHOOK_CONNECTION_REF,
        {
            Authorization: ['Bearer webhook-secret'],
            'X-Example-Webhook-Token': ['webhook-secret'],
            'X-Request-Id': 'request-1',
            'X-Ignored': undefined,
        },
        Buffer.from(JSON.stringify(alertPayload()), 'utf8'),
    );

    assert.equal(result.provider, 'example');
    assert.equal(result.webhooks.length, 1);
    assert.equal(result.webhooks[0]?.packageName, '@sprout/example');
    assert.deepEqual(
        result.webhooks[0]?.events.map((event) => event.type),
        ['example.alert.firing', 'example.alert.resolved'],
    );
    const firstDispatch = result.webhooks[0]?.events[0]?.dispatches[0];
    assert.ok(firstDispatch);
    assert.equal(
        firstDispatch.idempotencyKey.endsWith(`:${result.webhooks[0]?.events[0]?.eventId}`),
        true,
    );
    assert.equal(runner.calls.length, 2);
    assert.equal(triggerType(runner.calls[0]), 'example.alert.firing');
    assert.equal(triggerType(runner.calls[1]), 'example.alert.resolved');
});

void test('Generic package webhook host fails closed on webhook authentication errors', async () => {
    const {service, setPersistedTriggers, runner} = createWebhookSubject();
    setPersistedTriggers([trigger('example.alert.firing')]);

    await assert.rejects(
        service.ingest(
            'example',
            WEBHOOK_CONNECTION_REF,
            {
                Authorization: 'Bearer wrong-token',
                'X-Example-Webhook-Token': 'wrong-token',
            },
            Buffer.from(JSON.stringify(alertPayload()), 'utf8'),
        ),
        UnauthorizedException,
    );
    assert.equal(runner.calls.length, 0);
});

void test('Jira issue_created webhook dispatches exactly its matching trigger', async () => {
    const {service, setPersistedTriggers, runner} = createJiraWebhookSubject();
    setPersistedTriggers([trigger('jira.issue.created', 'jira')]);

    const result = await service.ingest(
        'jira',
        JIRA_WEBHOOK_CONNECTION_REF,
        {
            'x-jira-webhook-token': 'webhook-secret',
            'x-atlassian-webhook-identifier': 'jira-event-1',
        },
        Buffer.from(JSON.stringify({
            webhookEvent: 'jira:issue_created',
            timestamp: Date.parse('2026-08-10T08:00:00.000Z'),
            issue: {
                id: '10001',
                key: 'PAY-42',
                fields: {
                    summary: 'Ship package runtime',
                    project: {id: '10', key: 'PAY', name: 'Payments'},
                    status: {id: '1', name: 'Open'},
                    priority: {id: '2', name: 'High'},
                    labels: [],
                },
            },
        }), 'utf8'),
    );

    assert.deepEqual(
        result.webhooks.flatMap(({events}) => events.map(({type}) => type)),
        ['jira.issue.created'],
    );
    assert.equal(runner.calls.length, 1);
    assert.equal(triggerType(runner.calls[0]), 'jira.issue.created');
});

void test('Webhook batch validation rejects a later unsupported event before dispatch', async () => {
    const {service, setPersistedTriggers, runner} = createWebhookSubject(true);
    setPersistedTriggers([trigger('example.alert.firing')]);

    await assert.rejects(
        service.ingest(
            'example',
            WEBHOOK_CONNECTION_REF,
            {'x-example-webhook-token': 'webhook-secret'},
            Buffer.from(JSON.stringify(alertPayload()), 'utf8'),
        ),
        UnprocessableEntityException,
    );
    assert.equal(runner.calls.length, 0);
});

function triggerType(
    request: TriggerWorkflowRunRequest | undefined,
): string | undefined {
    const triggerContext = request?.context.trigger;
    return isRecord(triggerContext) && typeof triggerContext.type === 'string'
        ? triggerContext.type
        : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
