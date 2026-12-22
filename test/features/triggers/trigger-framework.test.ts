import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DataSource} from 'typeorm';
import {parseTriggerConfig} from '../../../src/features/triggers/contracts/trigger-config.schema';
import {TriggerAuditEntity} from '../../../src/features/triggers/entities/trigger-audit.entity';
import {TriggerAuditService} from '../../../src/features/triggers/runtime/trigger-audit.service';
import {
    TriggerDispatcherService,
    type TriggerIngestResult,
} from '../../../src/features/triggers/runtime/trigger-dispatcher.service';
import {InMemoryTriggerIdempotencyStore} from '../../../src/features/triggers/runtime/trigger-idempotency.service';
import type {
    TriggerWorkflowRunner,
    TriggerWorkflowRunRequest,
    TriggerWorkflowRunResult,
} from '../../../src/features/triggers/runtime/trigger-workflow-runner';
import {DefaultTriggerWorkflowRunner} from '../../../src/features/triggers/runtime/trigger-workflow-runner';
import type {AgentMetricsService} from '../../../src/platform/metrics/agent-metrics.service';
import type {TriggerConfig} from '../../../src/features/triggers/contracts/trigger-config.schema';
import type {
    WorkflowEngineLaunchRequest,
    WorkflowEngineLaunchService,
} from '../../../src/features/workflows/engine/workflow-engine-launch.service';

type TriggerContext = {provider?: string; eventId?: string; owner?: {teamId?: string}; correlationId?: string; ancestry?: string[]};
type TriggerWorkflowContext = {trigger: TriggerContext};
type TestTriggerDispatcher = {
    registerTrigger(config: TriggerConfig): void;
    ingest(input: unknown): Promise<TriggerIngestResult>;
};

class StubWorkflowRunner implements TriggerWorkflowRunner {
    calls: TriggerWorkflowRunRequest[] = [];
    failuresBeforeSuccess = 0;
    delayMs = 0;
    failureFactory: (() => Error) | null = null;

    async run(request: TriggerWorkflowRunRequest): Promise<TriggerWorkflowRunResult> {
        this.calls.push(request);
        if (this.delayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, this.delayMs));
        }
        if (this.failuresBeforeSuccess > 0) {
            this.failuresBeforeSuccess -= 1;
            throw this.failureFactory ? this.failureFactory() : new Error('transient dispatch failure');
        }
        return {
            workflowName: request.trigger.workflow.name,
            workflowRunId: `run-${this.calls.length}`,
            envelope: queuedEnvelope(`run-${this.calls.length}`),
        };
    }
}

function queuedEnvelope(runId: string): TriggerWorkflowRunResult['envelope'] {
    return {
        runId,
        status: 'queued',
        output: null,
        error: null,
        recovery: null,
        runtimeMetadata: {
            catalogSnapshotHash: `sha256:${'1'.repeat(64)}`,
            workflowGraphHash: `sha256:${'2'.repeat(64)}`,
            executionEpoch: 0,
            createdAt: '2026-01-01T00:00:00.000Z',
            startedAt: null,
            finishedAt: null,
            durationMs: null,
        },
    };
}

function triggerMetrics(): AgentMetricsService {
    return {recordTriggerDispatch: () => undefined} as unknown as AgentMetricsService;
}

function baseTrigger(overrides: Partial<TriggerConfig> = {}): TriggerConfig {
    return parseTriggerConfig({
        id: 'jira-issue-created',
        type: 'issue.created',
        provider: 'jira',
        owner: {teamId: 'core', userId: 'U1'},
        enabled: true,
        workflow: {name: 'triggered-workflow'},
        inputMapping: {
            ticket: {path: 'payload.issue.key'},
            summary: {template: '${payload.issue.key}: ${payload.issue.summary}'},
            mode: {literal: 'event'},
        },
        filters: [{path: 'payload.issue.fields.project.key', op: 'equals', value: 'AGENT'}],
        retryPolicy: {maxAttempts: 1, backoffMs: 0, retryOn: ['dispatch_error']},
        ...overrides,
    });
}

function subject(runner = new StubWorkflowRunner()): {
    audit: TriggerAuditService;
    runner: StubWorkflowRunner;
    dispatcher: TestTriggerDispatcher;
} {
    const audit = new TriggerAuditService();
    const source = new TriggerDispatcherService(audit, triggerMetrics(), runner, new InMemoryTriggerIdempotencyStore());
    const configs: TriggerConfig[] = [];
    const dispatcher: TestTriggerDispatcher = {
        registerTrigger(config) {
            configs.push(config);
        },
        ingest(input) {
            return source.ingest(input, configs);
        },
    };
    return {audit, runner, dispatcher};
}

const event = {
    provider: 'jira',
    type: 'issue.created',
    eventId: 'evt-1',
    payload: {
        issue: {
            key: 'AGENT-55',
            summary: 'Implement triggers',
            fields: {project: {key: 'AGENT'}},
        },
    },
};

void test('trigger config model validates provider, owner, workflow ref, mapping, filters and retry policy', () => {
    const config = baseTrigger({
        credentials: {
            jira: {source: 'team', alias: 'delivery-jira', scope: 'issue:write', fallback: 'none'},
        },
    });
    assert.equal(config.provider, 'jira');
    assert.equal(config.owner.teamId, 'core');
    assert.equal(config.enabled, true);
    assert.equal(config.retryPolicy.maxAttempts, 1);
    assert.equal(config.credentials?.jira.alias, 'delivery-jira');
});

void test('trigger config accepts only a literal workflow name', () => {
    assert.throws(
        () => parseTriggerConfig({
            ...baseTrigger(),
            workflow: {name: 'triggered-workflow', id: 'legacy-id'},
        }),
        /id/u,
    );
    assert.throws(
        () => parseTriggerConfig({
            ...baseTrigger(),
            workflow: {config: {name: 'inline'}},
        }),
        /config/u,
    );
});

void test('ingestion maps a credential-free payload and records a credential-free audit envelope', async () => {
    const {audit, dispatcher, runner} = subject();
    dispatcher.registerTrigger(baseTrigger({
        credentials: {
            jira: {source: 'team', alias: 'delivery-jira', scope: 'issue:write', fallback: 'user'},
        },
    }));
    const result = await dispatcher.ingest(event);
    assert.equal(result.dispatches[0]?.status, 'dispatched');
    assert.equal(runner.calls.length, 1);
    assert.deepEqual(runner.calls[0]?.inputs, {
        ticket: 'AGENT-55',
        summary: 'AGENT-55: Implement triggers',
        mode: 'event',
    });
    assert.equal(runner.calls[0]?.correlationId, 'jira-issue-created:evt-1');
    assert.equal((runner.calls[0]?.context as TriggerWorkflowContext | undefined)?.trigger.provider, 'jira');
    assert.equal((runner.calls[0]?.context as TriggerWorkflowContext | undefined)?.trigger.eventId, 'evt-1');
    assert.equal(
        'owner' in ((runner.calls[0]?.context as TriggerWorkflowContext | undefined)?.trigger ?? {}),
        false,
    );
    const records = await audit.list();
    assert.equal(records.at(-1)?.workflowRunId, 'run-1');
    const serialized = JSON.stringify(records);
    assert.doesNotMatch(serialized, /headers|auth/u);
    assert.match(serialized, /delivery-jira/);
});

void test('trigger audit persists across service instances without request credential envelopes', async () => {
    const dataSource = new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        synchronize: true,
        entities: [TriggerAuditEntity],
    });
    await dataSource.initialize();
    try {
        const firstAudit = new TriggerAuditService(dataSource.getRepository(TriggerAuditEntity));
        const firstDispatcher = new TriggerDispatcherService(
            firstAudit,
            triggerMetrics(),
            new StubWorkflowRunner(),
            new InMemoryTriggerIdempotencyStore(),
        );

        await firstDispatcher.ingest(event, [baseTrigger()]);

        const restoredAudit = new TriggerAuditService(dataSource.getRepository(TriggerAuditEntity));
        const records = await restoredAudit.list();
        const serialized = JSON.stringify(records);

        assert.equal(records.some((record) => record.status === 'dispatched' && record.workflowRunId === 'run-1'), true);
        assert.doesNotMatch(serialized, /headers|auth/u);
    } finally {
        await dataSource.destroy();
    }
});

void test('trigger audit retention purges records older than the durable retention window', async () => {
    const dataSource = new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        synchronize: true,
        entities: [TriggerAuditEntity],
    });
    await dataSource.initialize();
    try {
        const audit = new TriggerAuditService(dataSource.getRepository(TriggerAuditEntity));
        await audit.write({
            triggerId: 'old',
            provider: 'jira',
            type: 'issue.created',
            status: 'received',
            eventId: 'old-event',
            idempotencyKey: 'old-key',
            correlationId: 'old-correlation',
            attempts: 0,
        });
        await dataSource.getRepository(TriggerAuditEntity).update(
            {triggerId: 'old'},
            {createdAt: new Date('2025-01-01T00:00:00.000Z')},
        );

        const deleted = await audit.purgeExpired(new Date('2025-02-15T00:00:00.000Z'));
        const records = await audit.list();

        assert.equal(deleted, 1);
        assert.equal(records.length, 0);
    } finally {
        await dataSource.destroy();
    }
});

void test('workflow context receives resolved fallback event id when provider event id is absent', async () => {
    const {dispatcher, runner} = subject();
    dispatcher.registerTrigger(baseTrigger());
    const result = await dispatcher.ingest({
        ...event,
        eventId: undefined,
        correlationKey: 'provider-correlation-1',
    });
    assert.equal(result.eventId, 'provider-correlation-1');
    assert.equal(result.dispatches[0]?.eventId, 'provider-correlation-1');
    assert.equal((runner.calls[0]?.context as TriggerWorkflowContext | undefined)?.trigger.eventId, 'provider-correlation-1');
});

void test('disabled triggers are audited but do not run workflow', async () => {
    const {dispatcher, runner} = subject();
    dispatcher.registerTrigger(baseTrigger({enabled: false}));
    const result = await dispatcher.ingest(event);
    assert.equal(result.dispatches[0]?.status, 'disabled');
    assert.equal(runner.calls.length, 0);
});

void test('filters reject events before workflow dispatch and keep decision audit', async () => {
    const {dispatcher, runner} = subject();
    dispatcher.registerTrigger(baseTrigger());
    const result = await dispatcher.ingest({
        ...event,
        eventId: 'evt-filtered',
        payload: {
            issue: {
                key: 'OPS-1',
                summary: 'skip',
                fields: {project: {key: 'OPS'}},
            },
        },
    });
    assert.equal(result.dispatches[0]?.status, 'filtered');
    assert.equal(result.dispatches[0]?.audit.filters?.[0]?.matched, false);
    assert.equal(runner.calls.length, 0);
});

void test('idempotency deduplicates repeated provider events after first workflow run', async () => {
    const {dispatcher, runner} = subject();
    dispatcher.registerTrigger(baseTrigger());
    const first = await dispatcher.ingest(event);
    const second = await dispatcher.ingest(event);
    assert.equal(first.dispatches[0]?.status, 'dispatched');
    assert.equal(second.dispatches[0]?.status, 'duplicate');
    assert.equal(runner.calls.length, 1);
});

void test('idempotency reserves provider events before dispatch to suppress concurrent duplicates', async () => {
    const runner = new StubWorkflowRunner();
    runner.delayMs = 20;
    const {dispatcher} = subject(runner);
    dispatcher.registerTrigger(baseTrigger());
    const [first, second] = await Promise.all([dispatcher.ingest(event), dispatcher.ingest(event)]);
    const statuses = [first.dispatches[0]?.status, second.dispatches[0]?.status].sort();
    assert.deepEqual(statuses, ['dispatched', 'duplicate']);
    assert.equal(runner.calls.length, 1);
});

void test('dry-run mode evaluates matching, filtering and mapping without side effects', async () => {
    const {dispatcher, runner} = subject();
    dispatcher.registerTrigger(baseTrigger({dryRun: true}));
    const result = await dispatcher.ingest(event);
    assert.equal(result.dispatches[0]?.status, 'dry_run');
    assert.equal(result.dispatches[0]?.mappedInputs?.ticket, 'AGENT-55');
    assert.equal(runner.calls.length, 0);
});

void test('dispatcher accepts package-normalized events without a provider adapter registry', async () => {
    const {dispatcher, runner} = subject();
    dispatcher.registerTrigger(baseTrigger());
    const result = await dispatcher.ingest({
        provider: 'jira',
        type: 'issue.created',
        eventId: 'normalized-id',
        correlationKey: 'webhook:normalized-id',
        payload: {
            issue: {
                key: 'AGENT-55',
                summary: 'Normalized payload',
                fields: {project: {key: 'AGENT'}},
            },
        },
    });
    assert.equal(result.dispatches[0]?.status, 'dispatched');
    assert.equal(result.dispatches[0]?.correlationId, 'webhook:normalized-id');
    assert.equal(runner.calls[0]?.inputs.summary, 'AGENT-55: Normalized payload');
});

void test('workflow event mapping reads the explicit result-envelope output path', async () => {
    const {dispatcher, runner} = subject();
    dispatcher.registerTrigger(baseTrigger({
        id: 'workflow-improvement-schedule',
        provider: 'workflow',
        type: 'workflow.run.completed',
        inputMapping: {
            analysisReport: {path: 'payload.output.analysisReport'},
            workflowRepository: {literal: 'platform/sprout'},
        },
        filters: [{path: 'payload.workflowName', op: 'equals', value: 'analyze-workflow-runs'}],
    }));

    await dispatcher.ingest({
        provider: 'workflow',
        type: 'workflow.run.completed',
        eventId: 'analysis-run-1',
        payload: {
            type: 'workflow.run.completed',
            workflowRunId: 'analysis-run-1',
            workflowName: 'analyze-workflow-runs',
            status: 'completed',
            scope: 'team',
            ownerUserId: null,
            direction: 'core',
            createdByUserId: 'U1',
            startedAt: '2026-01-01T00:00:00.000Z',
            finishedAt: '2026-01-01T00:01:00.000Z',
            updatedAt: '2026-01-01T00:01:00.000Z',
            output: {analysisReport: {decision: 'improve', findingsCount: 1}},
            error: null,
            pendingPrompt: null,
            triggerAncestry: [],
        },
    });

    assert.equal(runner.calls.length, 1);
    assert.deepEqual(runner.calls[0]?.inputs, {
        analysisReport: {decision: 'improve', findingsCount: 1},
        workflowRepository: 'platform/sprout',
    });
});

void test('trigger admission rejects credential paths and unsupported regular expressions', () => {
    assert.throws(() => parseTriggerConfig({
        ...baseTrigger(),
        filters: [{path: 'headers.authorization', op: 'exists'}],
    }), /cannot read headers or auth/u);
    assert.throws(() => parseTriggerConfig({
        ...baseTrigger(),
        filters: [{path: 'payload.issue.summary', op: 'matches', pattern: '(?=secret)'}],
    }), /Unsupported trigger regex pattern/u);
});

void test('trigger regex matching remains bounded for pathological values', async () => {
    const {dispatcher, runner} = subject();
    dispatcher.registerTrigger(baseTrigger({
        filters: [{path: 'payload.issue.summary', op: 'matches', pattern: '^(a+)+$'}],
    }));
    const result = await dispatcher.ingest({
        ...event,
        eventId: 'regex-bounded',
        payload: {
            issue: {
                key: 'AGENT-55',
                summary: `${'a'.repeat(16 * 1024 - 1)}!`,
                fields: {project: {key: 'AGENT'}},
            },
        },
    });

    assert.equal(result.dispatches[0]?.status, 'filtered');
    assert.equal(runner.calls.length, 0);
});

void test('trigger dispatcher rejects cycle and depth violations before launching a workflow', async () => {
    const {dispatcher, runner} = subject();
    const config = baseTrigger({id: 'schedule:loop', provider: 'workflow'});
    dispatcher.registerTrigger(config);

    const cycle = await dispatcher.ingest({
        provider: 'workflow',
        type: 'issue.created',
        eventId: 'cycle-1',
        payload: {triggerAncestry: ['schedule:loop']},
    });
    const depth = await dispatcher.ingest({
        provider: 'workflow',
        type: 'issue.created',
        eventId: 'depth-1',
        payload: {triggerAncestry: Array.from({length: 16}, (_, index) => `schedule:${index}`)},
    });

    assert.equal(cycle.dispatches[0]?.status, 'failed');
    assert.equal(cycle.dispatches[0]?.audit.reason, 'trigger_cycle_detected');
    assert.equal(depth.dispatches[0]?.status, 'failed');
    assert.equal(depth.dispatches[0]?.audit.reason, 'trigger_depth_exceeded');
    assert.equal(runner.calls.length, 0);
});

void test('retry policy retries dispatch failures and reports attempts', async () => {
    const runner = new StubWorkflowRunner();
    runner.failuresBeforeSuccess = 1;
    runner.failureFactory = () => Object.assign(new Error('workflow step crashed'), {status: 500});
    const {dispatcher} = subject(runner);
    dispatcher.registerTrigger(baseTrigger({
        retryPolicy: {maxAttempts: 2, backoffMs: 0, retryOn: ['workflow_error']},
    }));
    const result = await dispatcher.ingest(event);
    assert.equal(result.dispatches[0]?.status, 'dispatched');
    assert.equal(result.dispatches[0]?.audit.attempts, 2);
    assert.equal(runner.calls.length, 2);
});

void test('retry policy does not retry workflow errors when retryOn excludes workflow_error', async () => {
    const runner = new StubWorkflowRunner();
    runner.failuresBeforeSuccess = 2;
    runner.failureFactory = () => Object.assign(new Error('workflow step crashed'), {status: 500});
    const {dispatcher} = subject(runner);
    dispatcher.registerTrigger(baseTrigger({
        retryPolicy: {maxAttempts: 3, backoffMs: 0, retryOn: ['dispatch_error']},
    }));
    const result = await dispatcher.ingest(event);
    assert.equal(result.dispatches[0]?.status, 'failed');
    assert.equal(result.dispatches[0]?.audit.attempts, 1);
    assert.equal(runner.calls.length, 1);
    const duplicate = await dispatcher.ingest(event);
    assert.equal(duplicate.dispatches[0]?.status, 'duplicate');
    assert.equal(runner.calls.length, 1);
});

void test('retry policy does not retry deterministic validation failures', async () => {
    const runner = new StubWorkflowRunner();
    runner.failuresBeforeSuccess = 3;
    runner.failureFactory = () => new Error('input validation failed: ticket is required');
    const {dispatcher} = subject(runner);
    dispatcher.registerTrigger(baseTrigger({
        retryPolicy: {maxAttempts: 3, backoffMs: 0, retryOn: ['dispatch_error', 'workflow_error']},
    }));
    const result = await dispatcher.ingest(event);
    assert.equal(result.dispatches[0]?.status, 'failed');
    assert.equal(result.dispatches[0]?.audit.attempts, 1);
    assert.equal(runner.calls.length, 1);
});

void test('retry policy does not retry authentication failures', async () => {
    const runner = new StubWorkflowRunner();
    runner.failuresBeforeSuccess = 3;
    runner.failureFactory = () => new Error('GitLab authentication failed');
    const {dispatcher} = subject(runner);
    dispatcher.registerTrigger(baseTrigger({
        retryPolicy: {maxAttempts: 3, backoffMs: 0, retryOn: ['dispatch_error', 'workflow_error']},
    }));
    const result = await dispatcher.ingest(event);
    assert.equal(result.dispatches[0]?.status, 'failed');
    assert.equal(result.dispatches[0]?.audit.attempts, 1);
    assert.equal(runner.calls.length, 1);
});

void test('retry policy does not retry schema mismatch failures', async () => {
    const runner = new StubWorkflowRunner();
    runner.failuresBeforeSuccess = 3;
    runner.failureFactory = () => new Error('response did not match schema');
    const {dispatcher} = subject(runner);
    dispatcher.registerTrigger(baseTrigger({
        retryPolicy: {maxAttempts: 3, backoffMs: 0, retryOn: ['dispatch_error', 'workflow_error']},
    }));
    const result = await dispatcher.ingest(event);
    assert.equal(result.dispatches[0]?.status, 'failed');
    assert.equal(runner.calls.length, 1);
});

void test('retry policy classifies transient network failures as dispatch_error and retries', async () => {
    const runner = new StubWorkflowRunner();
    runner.failuresBeforeSuccess = 1;
    runner.failureFactory = () => new Error('ETIMEDOUT: connection timed out');
    const {dispatcher} = subject(runner);
    dispatcher.registerTrigger(baseTrigger({
        retryPolicy: {maxAttempts: 3, backoffMs: 0, retryOn: ['dispatch_error']},
    }));
    const result = await dispatcher.ingest(event);
    assert.equal(result.dispatches[0]?.status, 'dispatched');
    assert.equal(result.dispatches[0]?.audit.attempts, 2);
    assert.equal(runner.calls.length, 2);
});

void test('retry policy classifies 5xx http failures as workflow_error and retries', async () => {
    const runner = new StubWorkflowRunner();
    runner.failuresBeforeSuccess = 1;
    runner.failureFactory = () => Object.assign(new Error('upstream failure'), {status: 503});
    const {dispatcher} = subject(runner);
    dispatcher.registerTrigger(baseTrigger({
        retryPolicy: {maxAttempts: 2, backoffMs: 0, retryOn: ['workflow_error']},
    }));
    const result = await dispatcher.ingest(event);
    assert.equal(result.dispatches[0]?.status, 'dispatched');
    assert.equal(result.dispatches[0]?.audit.attempts, 2);
    assert.equal(runner.calls.length, 2);
});

void test('retry policy applies exponential backoff using backoffMs as the base', async () => {
    const runner = new StubWorkflowRunner();
    runner.failuresBeforeSuccess = 2;
    runner.failureFactory = () => new Error('transient dispatch failure');
    const {dispatcher} = subject(runner);
    dispatcher.registerTrigger(baseTrigger({
        retryPolicy: {maxAttempts: 3, backoffMs: 10, retryOn: ['dispatch_error']},
    }));
    const startedAt = Date.now();
    const result = await dispatcher.ingest(event);
    const elapsed = Date.now() - startedAt;
    assert.equal(result.dispatches[0]?.status, 'dispatched');
    assert.equal(runner.calls.length, 3);
    assert.ok(
        elapsed >= 25,
        `expected two exponential backoff delays near 10 + 20 ms, elapsed=${elapsed}`,
    );
});

void test('default trigger workflow runner queues a literal catalog name with owner and credentials', async () => {
    const calls: WorkflowEngineLaunchRequest[] = [];
    const runner = triggerWorkflowRunner(calls);
    const trigger = baseTrigger({
        credentials: {
            jira: {source: 'team', alias: 'delivery-jira', scope: 'issue:write', fallback: 'none'},
        },
        workflow: {name: 'team-trigger-workflow'},
    });
    const result = await runner.run({
        trigger,
        inputs: {ticket: 'AGENT-55'},
        correlationId: 'jira-issue-created:evt-1',
        context: {
            trigger: {
                eventId: 'evt-1',
                owner: trigger.owner,
            },
            userId: 'U1',
            teamId: 'core',
        },
    });
    assert.equal(result.workflowName, 'team-trigger-workflow');
    assert.equal(result.envelope.status, 'queued');
    assert.equal(result.workflowRunId, result.envelope.runId);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.workflowName, 'team-trigger-workflow');
    assert.equal(calls[0]?.userId, 'U1');
    assert.equal(calls[0]?.teamId, 'core');
    assert.equal(calls[0]?.connectionBindings?.jira?.alias, 'delivery-jira');
    assert.equal(calls[0]?.destination, null);
    const triggerContext = calls[0]?.context?.trigger as TriggerContext | undefined;
    assert.equal(triggerContext?.eventId, 'evt-1');
    assert.equal(triggerContext?.correlationId, 'jira-issue-created:evt-1');
    assert.equal('owner' in (triggerContext ?? {}), false);
    assert.equal('userId' in (calls[0]?.context ?? {}), false);
    assert.equal('teamId' in (calls[0]?.context ?? {}), false);
    assert.match(calls[0]?.idempotencyScope ?? '', /^trigger:sha256:[a-f0-9]{64}$/u);
    assert.match(calls[0]?.idempotencyKey ?? '', /^sha256:[a-f0-9]{64}$/u);
});

void test('default trigger workflow runner scopes idempotency by trigger identity', async () => {
    const calls: WorkflowEngineLaunchRequest[] = [];
    const runner = triggerWorkflowRunner(calls);
    await runner.run({
        trigger: baseTrigger({id: 'first:trigger'}),
        inputs: {ticket: 'AGENT-55'},
        correlationId: 'workflow-run-1:workflow.run.completed',
        context: {trigger: {eventId: 'evt-1'}, userId: 'U1', teamId: 'core'},
    });
    await runner.run({
        trigger: baseTrigger({id: 'second:trigger'}),
        inputs: {ticket: 'AGENT-55'},
        correlationId: 'workflow-run-1:workflow.run.completed',
        context: {trigger: {eventId: 'evt-1'}, userId: 'U1', teamId: 'core'},
    });
    assert.notEqual(calls[0]?.idempotencyScope, calls[1]?.idempotencyScope);
    assert.equal(calls[0]?.idempotencyKey, calls[1]?.idempotencyKey);
});

void test('trigger config rejects a team-only owner before workflow admission', () => {
    assert.throws(
        () => parseTriggerConfig({
            ...baseTrigger(),
            owner: {teamId: 'core'},
        }),
        /userId/u,
    );
});

function triggerWorkflowRunner(
    calls: WorkflowEngineLaunchRequest[],
): DefaultTriggerWorkflowRunner {
    const engine = {
        async launch(request: WorkflowEngineLaunchRequest) {
            calls.push(request);
            return {
                workflowName: request.workflowName,
                workflowConfigId: 'workflow-config-1',
                catalogSnapshotId: 'catalog-1',
                acceptedInputs: request.inputs,
                runtimePolicy: {},
                modelDecisions: [],
                envelope: queuedEnvelope(`engine-run-${calls.length}`),
            };
        },
    } as unknown as WorkflowEngineLaunchService;
    return new DefaultTriggerWorkflowRunner(engine);
}
