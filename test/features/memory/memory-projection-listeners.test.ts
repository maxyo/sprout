import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createStoreWithSchema} from '@nicia-ai/typegraph';
import {createSqliteBackend} from '@nicia-ai/typegraph/adapters/drizzle/sqlite';
import {defineGraph} from '@nicia-ai/typegraph/core';
import type {SproutEntity, SproutRelation} from '@sprout/sdk';
import Database from 'better-sqlite3';
import {drizzle} from 'drizzle-orm/better-sqlite3';
import {DataSource} from 'typeorm';
import {TokenCipherService} from '../../../src/features/identity/auth/token-cipher.service';
import {initializeMemoryHistoryDatabase} from '../../../src/features/memory/history/memory-history.database';
import {MemoryHistoryService} from '../../../src/features/memory/history/memory-history.service';
import {
    KNOWLEDGE_ENTITIES,
} from '../../../packages/core/src/entities/knowledge-entities';
import {
    KNOWLEDGE_RELATIONS,
} from '../../../packages/core/src/entities/knowledge-relations';
import type {AgentConfigService} from '../../../src/features/agent-configs/agent-config.service';
import type {McpToolContext} from '../../../src/features/mcp/contracts/mcp-tool.types';
import {MemoryAccessStampService} from '../../../src/features/memory/memory-access-stamp.service';
import type {MemoryNode} from '../../../src/features/memory/memory.contracts';
import {buildMemoryGraphConfig} from '../../../src/features/memory/memory-graph-definitions';
import type {MemoryGraphService} from '../../../src/features/memory/memory-graph.service';
import {
    buildEntityDefinition,
    buildRelationDefinition,
    type MemoryEntityDefinition,
    type MemoryRelationDefinition,
} from '../../../src/features/memory/memory-graph-schema';
import type {MemoryStore} from '../../../src/features/memory/memory-store.types';
import {MemoryService} from '../../../src/features/memory/memory.service';
import {
    MemoryApprovalProjectionListener,
} from '../../../src/features/memory/projection/memory-approval-projection.listener';
import {
    MemoryProjectionMetricsService,
} from '../../../src/features/memory/projection/memory-projection.metrics';
import type {
    ApprovalComment,
    MemoryProjectionSourceService,
    RunLaunch,
    ScheduleRecord,
} from '../../../src/features/memory/projection/memory-projection-sources';
import {
    MemoryProjectionWriterService,
} from '../../../src/features/memory/projection/memory-projection.writer';
import {
    MemoryRunProjectionListener,
} from '../../../src/features/memory/projection/memory-run-projection.listener';
import {
    MemoryScheduleProjectionListener,
} from '../../../src/features/memory/projection/memory-schedule-projection.listener';
import {
    MemoryTriggerProjectionListener,
} from '../../../src/features/memory/projection/memory-trigger-projection.listener';
import {MemoryExpansionService} from '../../../src/features/memory/retrieval/memory-expansion.service';
import {MemoryRetrievalService} from '../../../src/features/memory/retrieval/memory-retrieval.service';
import {MemoryUserContextService} from '../../../src/features/memory/retrieval/memory-user-context.service';
import {MemoryStandingContextService} from '../../../src/features/memory/retrieval/memory-standing-context.service';
import type {AppConfig} from '../../../src/platform/config/app.config';
import type {
    MetricMeasurementEvent,
    MetricOperationEvent,
    MetricsSink,
} from '../../../src/platform/metrics/metrics-sink';
import type {WorkflowRunEventPayload} from '../../../src/features/workflows/runtime/workflow-run-events';
import {FULL_ACCESS_POLICY, memoryEmbeddingService, memoryTestConfig} from './memory-harness';

const READER_AGENT = 'projection-reader';

/**
 * The listeners over a real store holding the real knowledge kinds.
 *
 * A store is built here rather than through `createHarness` because the taps
 * write the typed knowledge kinds; the shared harness registers `Note`,
 * `Ticket` and `relatesTo`, so it cannot exercise their real contracts.
 */

type ProjectionHarness = Readonly<{
    memory: MemoryService;
    store: MemoryStore;
    close(): void;
}>;

async function createProjectionStore(): Promise<ProjectionHarness> {
    const entities = new Map<string, MemoryEntityDefinition>();
    for (const descriptor of KNOWLEDGE_ENTITIES as readonly SproutEntity[]) {
        entities.set(
            descriptor.name,
            buildEntityDefinition('@sprout/core', descriptor, () => undefined),
        );
    }
    const relations = new Map<string, MemoryRelationDefinition>();
    for (const descriptor of KNOWLEDGE_RELATIONS as readonly SproutRelation[]) {
        // A relation whose endpoint kinds are declared outside this file's
        // entity set (`memberOf` names `Project`) cannot be built here; the
        // runtime registers the whole core package and has them all.
        const endpoints = [...descriptor.from, ...descriptor.to];
        if (!endpoints.every((endpoint) => entities.has(endpoint))) continue;
        relations.set(descriptor.name, buildRelationDefinition('@sprout/core', descriptor, entities));
    }
    const graph = defineGraph({
        id: 'sprout_memory_projection_test',
        ...buildMemoryGraphConfig({activationDigest: 'test', entities, relations}),
    });
    const database = new Database(':memory:');
    initializeMemoryHistoryDatabase(database);
    const [store] = await createStoreWithSchema(graph, createSqliteBackend(drizzle(database)));
    await (store as unknown as MemoryStore).materializeIndexes();

    const graphService = {
        historyDatabase: () => database,
        requireForTeam: () => Promise.resolve({
            activationDigest: 'test',
            definitions: {activationDigest: 'test', entities, relations},
            store: store as unknown as MemoryStore,
            vectorEnabled: false,
        }),
    } as unknown as MemoryGraphService;
    const config = memoryTestConfig({
        memoryRetentionLiveObservationTtlMs: 100 * 365 * 24 * 60 * 60 * 1_000,
    });
    const memory = new MemoryService(
        graphService,
        config,
        // Only the read-back assertions need a policy: `neighbors` resolves one
        // per calling agent. Nothing the listeners write goes through it — the
        // writer states a workflow origin and no agent at all.
        {
            byName: (name: string) => name === READER_AGENT
                ? {memory: FULL_ACCESS_POLICY}
                : undefined,
        } as unknown as AgentConfigService,
        new MemoryRetrievalService(config),
        new MemoryExpansionService(config),
        new MemoryUserContextService(),
        new MemoryStandingContextService(),
        memoryEmbeddingService(),
        new MemoryAccessStampService(config),
        undefined,
        new MemoryHistoryService(graphService, new DataSource({type: 'better-sqlite3', database: ':memory:'}), new TokenCipherService(config)),
    );
    return {memory, store: store as unknown as MemoryStore, close: () => database.close()};
}

class RecordingSink implements MetricsSink {
    readonly operations: MetricOperationEvent[] = [];
    readonly measurements: MetricMeasurementEvent[] = [];

    recordOperation(event: MetricOperationEvent): void {
        this.operations.push(event);
    }

    recordMeasurement(event: MetricMeasurementEvent): void {
        this.measurements.push(event);
    }
}

function projectionConfig(overrides: Partial<AppConfig> = {}): AppConfig {
    return memoryTestConfig({
        memoryProjectionWorkflowRuns: false,
        memoryProjectionApprovals: false,
        memoryProjectionTriggers: false,
        memoryProjectionSchedules: false,
        memoryProjectionRepeatedFailureThreshold: 2,
        ...overrides,
    });
}

function fakeSources(overrides: Partial<{
    commentedApprovals: (runId: string) => Promise<readonly ApprovalComment[]>;
    runLaunch: (runId: string) => Promise<RunLaunch | null>;
    schedule: (scheduleId: string) => Promise<ScheduleRecord | null>;
}> = {}): MemoryProjectionSourceService {
    return {
        commentedApprovals: overrides.commentedApprovals ?? (async () => []),
        runLaunch: overrides.runLaunch ?? (async () => null),
        schedule: overrides.schedule ?? (async () => null),
    } as unknown as MemoryProjectionSourceService;
}

function runEvent(overrides: Partial<WorkflowRunEventPayload> = {}): WorkflowRunEventPayload {
    return {
        type: 'workflow.run.completed',
        workflowRunId: 'run-1',
        workflowName: 'nightly-report',
        status: 'completed',
        scope: 'team',
        ownerUserId: null,
        direction: 'team-1',
        createdByUserId: 'user-1',
        triggerAncestry: [],
        startedAt: '2026-08-28T10:00:00.000Z',
        finishedAt: '2026-08-28T10:00:12.000Z',
        updatedAt: '2026-08-28T10:00:12.000Z',
        output: {ok: true},
        error: null,
        pendingPrompt: null,
        ...overrides,
    };
}

function failedEvent(error: string, runId: string): WorkflowRunEventPayload {
    return runEvent({
        type: 'workflow.run.failed',
        status: 'failed',
        workflowRunId: runId,
        error,
        output: null,
    });
}

const TEAM_READER: McpToolContext = {agentName: READER_AGENT, teamId: 'team-1'};

async function read(
    memory: MemoryService,
    entity: string,
    context: McpToolContext = TEAM_READER,
): Promise<readonly MemoryNode[]> {
    return memory.listForWorkflow({entities: [entity], limit: 50}, context);
}

void test('every projection listener is off by default and writes nothing', async () => {
    const harness = await createProjectionStore();
    try {
        const sink = new RecordingSink();
        const metrics = new MemoryProjectionMetricsService(sink);
        const writer = new MemoryProjectionWriterService(harness.memory, metrics);
        const config = projectionConfig();
        const sources = fakeSources({
            commentedApprovals: async () => [approvalComment()],
            runLaunch: async () => ({
                callerContext: {scheduleId: 'sched-1', trigger: jiraTrigger()},
                inputs: {alertName: 'API latency'},
            }),
            schedule: async () => scheduleRecord(),
        });

        const payload = runEvent();
        await new MemoryRunProjectionListener(config, writer, metrics).onCompleted(payload);
        await new MemoryApprovalProjectionListener(config, writer, sources, metrics)
            .onCompleted(payload);
        await new MemoryTriggerProjectionListener(config, writer, sources, metrics)
            .onCompleted(payload);
        await new MemoryScheduleProjectionListener(config, writer, sources, metrics)
            .onCompleted(payload);

        for (const entity of ['Episode', 'RunLesson', 'Decision', 'Incident', 'AutomationIntent']) {
            assert.deepEqual(await read(harness.memory, entity), []);
        }
        assert.deepEqual(sink.operations, []);
        assert.deepEqual(sink.measurements, []);
    } finally {
        harness.close();
    }
});

void test('a completed run becomes one Episode in its team graph stamped sourceKind "projection"', async () => {
    const harness = await createProjectionStore();
    try {
        const sink = new RecordingSink();
        const metrics = new MemoryProjectionMetricsService(sink);
        const listener = new MemoryRunProjectionListener(
            projectionConfig({memoryProjectionWorkflowRuns: true}),
            new MemoryProjectionWriterService(harness.memory, metrics),
            metrics,
        );

        await listener.onCompleted(runEvent());
        const episodes = await read(harness.memory, 'Episode');
        assert.equal(episodes.length, 1);
        const episode = episodes[0];
        assert.ok(episode !== undefined);
        assert.equal(episode.system.sourceKind, 'projection');
        assert.notEqual(episode.system.sourceKind, 'agent_explicit');
        assert.equal(episode.system.trustTier, 'observed');
        assert.equal(episode.system.volatility, 'stable');
        assert.equal(episode.system.importance, 0.2);
        assert.equal(episode.data.runId, 'run-1');
        assert.deepEqual(await read(harness.memory, 'RunLesson'), []);

        // Redelivery of the same terminal event is a durable no-op.
        await listener.onCompleted(runEvent());
        assert.equal((await read(harness.memory, 'Episode')).length, 1);
        const actions = sink.measurements
            .filter((event) => event.name === 'memory.projection.entry')
            .map((event) => event.attributes.action);
        assert.deepEqual(actions, ['created', 'found']);
    } finally {
        harness.close();
    }
});

void test('a personal run without a canonical team is skipped', async () => {
    const harness = await createProjectionStore();
    try {
        const metrics = new MemoryProjectionMetricsService(new RecordingSink());
        const listener = new MemoryRunProjectionListener(
            projectionConfig({memoryProjectionWorkflowRuns: true}),
            new MemoryProjectionWriterService(harness.memory, metrics),
            metrics,
        );
        await listener.onCompleted(runEvent({
            scope: 'personal',
            ownerUserId: 'user-9',
            direction: null,
        }));

        assert.deepEqual(await read(harness.memory, 'Episode'), []);
    } finally {
        harness.close();
    }
});

void test('a run with neither an owner nor a team is skipped rather than failing', async () => {
    const harness = await createProjectionStore();
    try {
        const sink = new RecordingSink();
        const metrics = new MemoryProjectionMetricsService(sink);
        const listener = new MemoryRunProjectionListener(
            projectionConfig({memoryProjectionWorkflowRuns: true}),
            new MemoryProjectionWriterService(harness.memory, metrics),
            metrics,
        );
        await listener.onCompleted(runEvent({
            ownerUserId: null,
            direction: null,
            createdByUserId: '',
        }));

        assert.deepEqual(sink.operations, []);
        assert.deepEqual(
            sink.measurements.map((event) => [event.name, event.attributes.reason]),
            [['memory.projection.skipped', 'no_team']],
        );
    } finally {
        harness.close();
    }
});

void test('a repeated identical failure produces exactly one RunLesson with bounded run evidence', async () => {
    const harness = await createProjectionStore();
    try {
        const sink = new RecordingSink();
        const metrics = new MemoryProjectionMetricsService(sink);
        const listener = new MemoryRunProjectionListener(
            projectionConfig({memoryProjectionWorkflowRuns: true}),
            new MemoryProjectionWriterService(harness.memory, metrics),
            metrics,
        );
        const message = 'Step "publish" failed: connection refused after 3 attempts';

        await listener.onFailed(failedEvent(message, 'run-a'));
        assert.deepEqual(await read(harness.memory, 'RunLesson'), []);

        await listener.onFailed(failedEvent(message.replace('3', '7'), 'run-b'));
        await listener.onFailed(failedEvent(message.replace('3', '11'), 'run-c'));

        const lessons = await read(harness.memory, 'RunLesson');
        assert.equal(lessons.length, 1);
        assert.deepEqual(lessons[0]?.data.runIds, ['run-a', 'run-b', 'run-c']);
        assert.equal(lessons[0]?.system.sourceKind, 'projection');
        assert.equal(lessons[0]?.system.importance, 0.25);
        assert.equal((await read(harness.memory, 'Episode')).length, 3);

        // Redelivery is a no-op: the projection retry key and natural lesson
        // key converge independently of the engine-owned evidence edges.
        await listener.onFailed(failedEvent(message.replace('3', '11'), 'run-c'));
        assert.equal((await read(harness.memory, 'RunLesson')).length, 1);

        // A different failure in the same workflow is a different lesson.
        await listener.onFailed(failedEvent('Step "publish" hit a quota limit', 'run-d'));
        await listener.onFailed(failedEvent('Step "publish" hit a quota limit', 'run-e'));
        assert.equal((await read(harness.memory, 'RunLesson')).length, 2);
    } finally {
        harness.close();
    }
});

void test('a listener never throws into the emitter and counts the failure instead', async () => {
    const harness = await createProjectionStore();
    try {
        const sink = new RecordingSink();
        const metrics = new MemoryProjectionMetricsService(sink);
        const broken = {
            rememberForProjection: () => Promise.reject(new Error('graph is unavailable')),
        } as unknown as MemoryService;
        const listener = new MemoryRunProjectionListener(
            projectionConfig({memoryProjectionWorkflowRuns: true}),
            new MemoryProjectionWriterService(broken, metrics),
            metrics,
        );

        await assert.doesNotReject(listener.onCompleted(runEvent()));
        assert.deepEqual(
            sink.operations.map((event) => [event.name, event.status]),
            [['memory.projection.write', 'failure']],
        );

        // A source that throws is caught by the guard, not by the emitter.
        const sources = fakeSources({
            runLaunch: () => Promise.reject(new Error('database is gone')),
        });
        const scheduleListener = new MemoryScheduleProjectionListener(
            projectionConfig({memoryProjectionSchedules: true}),
            new MemoryProjectionWriterService(harness.memory, metrics),
            sources,
            metrics,
        );
        await assert.doesNotReject(scheduleListener.onFailed(runEvent()));
        assert.equal(sink.operations.length, 2);
    } finally {
        harness.close();
    }
});

void test('projection privacy guard drops a whole batch before it reaches memory', async () => {
    const sink = new RecordingSink();
    const metrics = new MemoryProjectionMetricsService(sink);
    let writes = 0;
    const memory = {
        rememberForProjection: () => {
            writes += 1;
            return Promise.resolve({entries: [], relations: []});
        },
    } as unknown as MemoryService;
    const writer = new MemoryProjectionWriterService(memory, metrics);

    const entries = await writer.write({
        listener: 'workflow_runs',
        source: {
            workflowName: 'deploy',
            runId: 'run-secret',
            stepId: 'memory-projection/workflow-run',
            userId: 'user-1',
            teamId: null,
        },
        candidates: [{
            ref: 'episode',
            entity: 'Episode',
            data: {
                summary: 'Failed to connect to postgres://sprout:super-secret@db.internal/app',
            },
            relations: [],
        }],
    });

    assert.deepEqual(entries, []);
    assert.equal(writes, 0);
    assert.ok(sink.measurements.some((event) =>
        event.name === 'memory.projection.skipped'
        && event.attributes?.reason === 'unsafe_content'
    ));
});

void test('a bare approval is never remembered and a commented one becomes a dated Decision', async () => {
    const harness = await createProjectionStore();
    try {
        const sink = new RecordingSink();
        const metrics = new MemoryProjectionMetricsService(sink);
        const writer = new MemoryProjectionWriterService(harness.memory, metrics);
        const config = projectionConfig({memoryProjectionApprovals: true});

        // `commentedApprovals` returns nothing for a resolution without a
        // comment, so a bare approve or deny cannot reach the graph at all.
        await new MemoryApprovalProjectionListener(config, writer, fakeSources(), metrics)
            .onCompleted(runEvent());
        assert.deepEqual(await read(harness.memory, 'Decision'), []);

        const listener = new MemoryApprovalProjectionListener(
            config,
            writer,
            fakeSources({commentedApprovals: async () => [approvalComment()]}),
            metrics,
        );
        await listener.onCompleted(runEvent());
        const decisions = await read(harness.memory, 'Decision');
        assert.equal(decisions.length, 1);
        const statement = decisions[0]?.data.statement;
        assert.equal(typeof statement, 'string');
        assert.match(String(statement), /Only merge after the release branch is cut\./u);
        assert.match(String(statement), /not authorization for any future action/u);
        assert.equal(decisions[0]?.system.sourceKind, 'projection');
        assert.equal(decisions[0]?.system.importance, 0.25);
        assert.match(decisions[0]?.system.claimAttribute ?? '', /^approval-decision-/u);

        await listener.onCompleted(runEvent());
        assert.equal((await read(harness.memory, 'Decision')).length, 1);
    } finally {
        harness.close();
    }
});

void test('a jira webhook becomes an Episode, and an unknown provider is skipped', async () => {
    const harness = await createProjectionStore();
    try {
        const sink = new RecordingSink();
        const metrics = new MemoryProjectionMetricsService(sink);
        const writer = new MemoryProjectionWriterService(harness.memory, metrics);
        const config = projectionConfig({memoryProjectionTriggers: true});

        await new MemoryTriggerProjectionListener(config, writer, fakeSources({
            runLaunch: async () => ({
                callerContext: {
                    trigger: {
                        id: 'trigger-jira',
                        provider: 'jira',
                        type: 'jira.issue.transitioned',
                        correlationId: 'jira.issue.transitioned:evt-1',
                        eventId: 'evt-1',
                    },
                },
                inputs: {issueKey: 'SPR-123', summary: 'moved to In Review'},
            }),
        }), metrics).onCompleted(runEvent());

        const episodes = await read(harness.memory, 'Episode');
        assert.equal(episodes.length, 1);
        assert.equal(episodes[0]?.system.volatility, 'stable');
        assert.ok(Array.isArray(episodes[0]?.data.tags));
        assert.ok((episodes[0]?.data.tags as string[]).includes('SPR-123'));
        // No Task, no repository record: the tracker owns the live state.
        assert.deepEqual(await read(harness.memory, 'Incident'), []);

        await new MemoryTriggerProjectionListener(config, writer, fakeSources({
            runLaunch: async () => ({
                callerContext: {
                    trigger: {
                        id: 'trigger-x',
                        provider: 'telegram',
                        type: 'telegram.message',
                        correlationId: 'c',
                        eventId: 'e',
                    },
                },
                inputs: {},
            }),
        }), metrics).onCompleted(runEvent({workflowRunId: 'run-9'}));
        assert.equal((await read(harness.memory, 'Episode')).length, 1);
        assert.ok(sink.measurements.some((event) =>
            event.name === 'memory.projection.skipped'
            && event.attributes.reason === 'unsupported_source'));
    } finally {
        harness.close();
    }
});

void test('a scheduled run refreshes one AutomationIntent whose status is a dated observation', async () => {
    const harness = await createProjectionStore();
    try {
        const metrics = new MemoryProjectionMetricsService(new RecordingSink());
        const writer = new MemoryProjectionWriterService(harness.memory, metrics);
        const config = projectionConfig({memoryProjectionSchedules: true});
        const sources = fakeSources({
            runLaunch: async () => ({
                callerContext: {scheduleId: 'sched-1', scheduleKind: 'cron'},
                inputs: {},
            }),
            schedule: async () => scheduleRecord(),
        });
        const listener = new MemoryScheduleProjectionListener(config, writer, sources, metrics);

        await listener.onCompleted(runEvent({workflowRunId: 'run-1'}));
        await listener.onCompleted(runEvent({workflowRunId: 'run-2'}));

        const intents = await read(harness.memory, 'AutomationIntent');
        assert.equal(intents.length, 1);
        assert.equal(intents[0]?.data.statusRaw, 'active');
        assert.equal(intents[0]?.data.mechanism, 'schedule');
        assert.equal(intents[0]?.system.volatility, 'live');
        assert.equal(intents[0]?.system.sourceKind, 'projection');
        assert.equal(intents[0]?.system.importance, 0.25);
        assert.equal(typeof intents[0]?.data.observedAt, 'string');

        // A run that did not come from a schedule writes nothing.
        await new MemoryScheduleProjectionListener(config, writer, fakeSources({
            runLaunch: async () => ({callerContext: {}, inputs: {}}),
        }), metrics).onCompleted(runEvent({workflowRunId: 'run-3'}));
        assert.equal((await read(harness.memory, 'AutomationIntent')).length, 1);
    } finally {
        harness.close();
    }
});

function approvalComment(): ApprovalComment {
    return {
        waitRequestId: 'wait-1',
        workflowName: 'nightly-report',
        subject: 'the tool "scm_merge"',
        decision: 'rejected',
        comment: 'Only merge after the release branch is cut.',
        actor: 'maxim',
        resolvedAt: '2026-08-28T10:00:05.000Z',
        approvalLevel: 'critical',
    };
}

function jiraTrigger(): Record<string, unknown> {
    return {
        id: 'trigger-jira',
        provider: 'jira',
        type: 'jira.issue.updated',
        correlationId: 'jira.issue:1:fingerprint-9',
        eventId: 'evt-1',
    };
}

function scheduleRecord(): ScheduleRecord {
    return {
        id: 'sched-1',
        name: 'Nightly report',
        workflowName: 'nightly-report',
        scheduleKind: 'cron',
        cronExpression: '0 3 * * *',
        timezone: 'Europe/Moscow',
        intervalSeconds: null,
        status: 'active',
    };
}
