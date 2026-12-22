import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {afterEach, test} from 'node:test';
import {defineEntity} from '@sprout/sdk';
import {DataSource} from 'typeorm';
import {z} from 'zod';
import type {AppConfig} from '../../../src/platform/config/app.config';
import {RunEntity} from '../../../src/platform/persistence/entities/run.entity';
import type {MetricsSink} from '../../../src/platform/metrics/metrics-sink';
import type {AgentRunCompletedEvent} from '../../../src/features/agents/runtime/agent-run-lifecycle';
import type {MemoryEntityRegistryService} from '../../../src/features/memory/memory-entity-registry.service';
import {MemoryFormationCoordinatorService} from '../../../src/features/memory/formation/memory-formation-coordinator.service';
import {memoryFormationConversationKey} from '../../../src/features/memory/formation/memory-formation-conversation';
import {MemoryFormationJobEntity} from '../../../src/features/memory/formation/memory-formation-job.entity';
import {MemoryFormationJobRepository} from '../../../src/features/memory/formation/memory-formation-job.repository';
import {MemoryFormationMetricsService} from '../../../src/features/memory/formation/memory-formation-metrics.service';
import {MEMORY_CURATOR_VERSION} from '../../../src/features/memory/formation/memory-formation.contracts';
import type {MemoryGraphDefinitions} from '../../../src/features/memory/memory-graph-definitions';
import {buildEntityDefinition} from '../../../src/features/memory/memory-graph-schema';
import {AgentRunCompletionOutboxEntity} from '../../../src/features/agents/runtime/agent-run-completion-outbox.entity';
import {AgentRunCompletionOutboxService} from '../../../src/features/agents/runtime/agent-run-completion-outbox.service';
import {
    readMemoryFormationTelemetry,
    resetMemoryRunTelemetry,
} from '../../../src/features/memory/telemetry/memory-run-telemetry';

const DIGEST = `sha256:${'a'.repeat(64)}`;

afterEach(() => resetMemoryRunTelemetry());

void test('enabled non-workflow siblings form separate jobs while each completion replay stays idempotent', async (t) => {
    const fixture = await createFixture();
    t.after(async () => fixture.dataSource.destroy());
    const coordinator = createCoordinator({...fixture, mode: 'shadow', sink: sink(), config: {memoryFormationSubagentRuns: true}});
    const shared = completionEvent();
    for (const observation of [null, shared.completionObservation]) {
        const firstRunId = observation === null ? 401 : 501;
        const first = completionEvent({runId: firstRunId, rootRunId: 400, parentRunId: 400, completionObservation: observation});
        const second = {...first, runId: firstRunId + 1};
        await coordinator.onAgentRunCompleted(first);
        await coordinator.onAgentRunCompleted(second);
        await coordinator.onAgentRunCompleted(first);
        const one = await fixture.jobs.findByObservation(`run:root:400:agent-run:${firstRunId}`, MEMORY_CURATOR_VERSION);
        const two = await fixture.jobs.findByObservation(`run:root:400:agent-run:${firstRunId + 1}`, MEMORY_CURATOR_VERSION);
        assert.ok(one);
        assert.ok(two);
        assert.notEqual(one.id, two.id);
    }
    assert.equal(await fixture.dataSource.getRepository(MemoryFormationJobEntity).count(), 4);
});

void test('completion stores plaintext role-preserving material and is idempotent', async (t) => {
    const fixture = await createFixture();
    t.after(async () => fixture.dataSource.destroy());
    const statuses: string[] = [];
    const coordinator = createCoordinator({
        ...fixture,
        mode: 'shadow',
        sink: sink((event) => statuses.push(event.attributes['result.status'] ?? '')),
    });
    const event = completionEvent();

    await coordinator.onAgentRunCompleted(event);
    await coordinator.onAgentRunCompleted(event);

    const observation = event.completionObservation;
    assert.ok(observation);
    const job = await fixture.jobs.findByObservation(
        observation.observationKey,
        MEMORY_CURATOR_VERSION,
    );
    assert.ok(job);
    assert.equal(job.jobKind, 'turn');
    assert.equal(job.conversationKey, memoryFormationConversationKey({
        teamId: 'team-1',
        agentName: 'assistant',
        scopeSource: 'slack',
        scopeId: 'slack:channel:thread',
    }));
    assert.equal(job.sourceMaterial?.messages[0]?.role, 'user');
    assert.equal(job.sourceMaterial?.messages[0]?.content, event.turn.userText);
    assert.equal(job.sourceMaterial?.messages[1]?.role, 'assistant');
    assert.equal(job.sourceMaterial?.messages[1]?.content, event.turn.outputText);
    assert.deepEqual(job.formationPolicy, event.formationPolicy);
    const row = await fixture.dataSource.getRepository(MemoryFormationJobEntity)
        .findOneByOrFail({id: job.id});
    assert.deepEqual(JSON.parse(row.evidenceRegistryJson ?? ''), {version: 1, entries: []});
    assert.equal(row.sourceMaterialJson?.includes(event.turn.userText), true);
    assert.deepEqual(statuses, ['queued', 'duplicate']);
});

void test('admission uses an enabled source-run policy after the agent registry changes', async (t) => {
    const fixture = await createFixture();
    t.after(async () => fixture.dataSource.destroy());
    const event = completionEvent({
        runId: 104,
        agentName: 'agent-no-longer-in-current-registry',
        formationPolicy: {
            version: 1,
            enabled: true,
            entities: ['FormationNote'],
            maxImportance: 0.4,
        },
    });

    await createCoordinator({...fixture, mode: 'auto', sink: sink()})
        .onAgentRunCompleted(event);

    const job = await fixture.jobs.findByObservation(
        event.completionObservation?.observationKey ?? '',
        MEMORY_CURATOR_VERSION,
    );
    assert.ok(job);
    assert.deepEqual(job.formationPolicy, event.formationPolicy);
});

void test('admission cannot enable a source run whose immutable policy opted out', async (t) => {
    const fixture = await createFixture();
    t.after(async () => fixture.dataSource.destroy());
    const event = completionEvent({
        runId: 105,
        formationPolicy: {version: 1, enabled: false, entities: [], maxImportance: 0},
    });

    await createCoordinator({...fixture, mode: 'auto', sink: sink()})
        .onAgentRunCompleted(event);

    assert.equal(await fixture.jobs.findByObservation(
        event.completionObservation?.observationKey ?? '',
        MEMORY_CURATOR_VERSION,
    ), null);
    assert.equal(readMemoryFormationTelemetry(event.runId).admission?.status, 'skipped');
    assert.equal(readMemoryFormationTelemetry(event.runId).admission?.reason, 'agent_not_admitted');
});

void test('an allowlist with only model-read-only entities is skipped before job creation', async (t) => {
    const fixture = await createFixture();
    t.after(async () => fixture.dataSource.destroy());
    const event = completionEvent({
        runId: 109,
        formationPolicy: {
            version: 1,
            enabled: true,
            entities: ['FormationProjection'],
            maxImportance: 1,
        },
    });
    await fixture.dataSource.getRepository(RunEntity).save({
        id: event.runId,
        agent: event.agentName,
        mode: 'direct',
        status: 'completed',
    });
    await saveOutbox(fixture, event);

    await createCoordinator({
        ...fixture,
        mode: 'auto',
        sink: sink(),
        definitions: definitionsWithReadOnlyProjection(),
    }).onAgentRunCompleted(event);

    assert.equal(await fixture.dataSource.getRepository(MemoryFormationJobEntity).count(), 0);
    assert.equal(await fixture.dataSource.getRepository(AgentRunCompletionOutboxEntity)
        .findOneBy({runId: event.runId}), null);
    const admission = readMemoryFormationTelemetry(event.runId).admission;
    assert.ok(admission);
    assert.equal(admission.status, 'skipped');
    assert.equal(admission.reason, 'no_writable_entities');
    assert.match(admission.recordedAt, /^\d{4}-\d{2}-\d{2}T/u);
    assert.equal(admission.availableAt, null);
    const run = await fixture.dataSource.getRepository(RunEntity).findOneByOrFail({
        id: event.runId,
    });
    assert.equal(run.memoryFormationAdmissionStatus, 'skipped');
    assert.equal(run.memoryFormationAdmissionReason, 'no_writable_entities');
});

void test('a legacy durable completion without a policy snapshot fails closed', async (t) => {
    const fixture = await createFixture();
    t.after(async () => fixture.dataSource.destroy());
    const event = completionEvent({runId: 108});
    const {formationPolicy: _formationPolicy, ...legacyEvent} = event;
    await fixture.dataSource.getRepository(AgentRunCompletionOutboxEntity).save({
        runId: event.runId,
        payloadJson: JSON.stringify(legacyEvent),
        attempts: 0,
        availableAt: new Date('2026-09-02T12:00:00.000Z'),
        lastError: null,
    });

    const coordinator = createCoordinator({...fixture, mode: 'auto', sink: sink()});
    assert.equal(await coordinator.reconcilePendingOnce(
        new Date('2026-09-02T12:00:01.000Z'),
    ), 1);

    assert.equal(await fixture.jobs.findByObservation(
        event.completionObservation?.observationKey ?? '',
        MEMORY_CURATOR_VERSION,
    ), null);
    assert.equal(await fixture.dataSource.getRepository(AgentRunCompletionOutboxEntity)
        .findOneBy({runId: event.runId}), null);
    assert.equal(readMemoryFormationTelemetry(event.runId).admission?.status, 'skipped');
    assert.equal(readMemoryFormationTelemetry(event.runId).admission?.reason, 'agent_not_admitted');
});

void test('short durable user turns are always admitted without a length setting', async (t) => {
    const fixture = await createFixture();
    t.after(async () => fixture.dataSource.destroy());
    const event = completionEvent({
        runId: 106,
        turn: {userText: 'Мой ник в GitHub — mx-ivan', outputText: ''},
    });

    await createCoordinator({...fixture, mode: 'auto', sink: sink()})
        .onAgentRunCompleted(event);

    assert.ok(await fixture.jobs.findByObservation(
        event.completionObservation?.observationKey ?? '',
        MEMORY_CURATOR_VERSION,
    ));
    const admission = readMemoryFormationTelemetry(106).admission;
    assert.ok(admission);
    assert.equal(admission.status, 'admitted');
    assert.equal(admission.reason, null);
    assert.match(admission.recordedAt, /^\d{4}-\d{2}-\d{2}T/u);
    assert.equal(admission.availableAt, null);
});

void test('a substantive assistant-only imported turn is queued', async (t) => {
    const fixture = await createFixture();
    t.after(async () => fixture.dataSource.destroy());
    const event = completionEvent({
        runId: 107,
        turn: {
            userText: '',
            outputText: 'The Atlas database is hosted in eu-west-1 and rotates weekly.',
        },
    });

    await createCoordinator({...fixture, mode: 'auto', sink: sink()})
        .onAgentRunCompleted(event);

    const job = await fixture.jobs.findByObservation(
        event.completionObservation?.observationKey ?? '',
        MEMORY_CURATOR_VERSION,
    );
    assert.ok(job);
    assert.equal(job.status, 'queued');
    assert.deepEqual(
        job.sourceMaterial?.messages.map((message) => message.role),
        ['assistant'],
    );
    assert.equal(readMemoryFormationTelemetry(107).admission?.status, 'admitted');
});

void test('forty-one eligible turns from one user and team are all queued', async (t) => {
    const fixture = await createFixture();
    t.after(async () => fixture.dataSource.destroy());
    const statuses: string[] = [];
    const coordinator = createCoordinator({
        ...fixture,
        mode: 'auto',
        sink: sink((event) => {
            statuses.push(event.attributes['result.status'] ?? '');
        }),
    });
    const events = Array.from({length: 41}, (_unused, index) => completionEvent({
        runId: 200 + index,
    }));
    for (const event of events) await coordinator.onAgentRunCompleted(event);

    const lastEvent = events.at(-1);
    assert.ok(lastEvent);
    const lastJob = await fixture.jobs.findByObservation(
        lastEvent.completionObservation?.observationKey ?? '',
        MEMORY_CURATOR_VERSION,
    );
    assert.ok(lastJob);
    assert.equal(lastJob.status, 'queued');
    assert.ok(
        Math.abs(lastJob.availableAt.getTime() - lastJob.createdAt.getTime()) < 1_000,
        'queued work must be immediately available rather than delayed to a quota window',
    );
    assert.equal(statuses.length, 41);
    assert.ok(statuses.every((status) => status === 'queued'));
    const admission = readMemoryFormationTelemetry(lastEvent.runId).admission;
    assert.ok(admission);
    assert.equal(admission.status, 'admitted');
    assert.equal(admission.reason, null);
    assert.match(admission.recordedAt, /^\d{4}-\d{2}-\d{2}T/u);
    assert.equal(admission.availableAt, null);
});

void test('extraction and reconciliation model bindings are resolved independently', async (t) => {
    const fixture = await createFixture();
    t.after(async () => fixture.dataSource.destroy());
    const event = completionEvent();
    await createCoordinator({
        ...fixture,
        mode: 'shadow',
        config: {
            memoryFormationExtractionModelOpenai: 'gpt-fast',
            memoryFormationReconcileModelOpenai: 'gpt-balanced',
        },
        sink: sink(),
    }).onAgentRunCompleted(event);

    const job = await fixture.jobs.findByObservation(
        event.completionObservation?.observationKey ?? '',
        MEMORY_CURATOR_VERSION,
    );
    assert.equal(job?.source.model, 'gpt-source');
    assert.equal(job?.extractionModel, 'gpt-fast');
    assert.equal(job?.reconcileModel, 'gpt-balanced');
});

void test('workflow jobs admit non-forkable runs and use exact step-attempt identity', async (t) => {
    const fixture = await createFixture();
    t.after(async () => fixture.dataSource.destroy());
    const first = completionEvent({
        runId: 51,
        workflowRunId: 'workflow-1',
        workflowNodeId: 'deploy',
        workflowStepAttemptId: 2,
        completionObservation: null,
        continuationForkable: false,
    });
    const second = completionEvent({
        runId: 52,
        workflowRunId: 'workflow-1',
        workflowNodeId: 'deploy',
        workflowStepAttemptId: 3,
        completionObservation: null,
        continuationForkable: false,
    });
    const coordinator = createCoordinator({
        ...fixture,
        mode: 'shadow',
        config: {memoryFormationWorkflowRuns: true},
        sink: sink(),
    });

    await coordinator.onAgentRunCompleted(first);
    await coordinator.onAgentRunCompleted(second);

    assert.equal(await fixture.dataSource.getRepository(MemoryFormationJobEntity).count(), 2);
    const firstJob = await fixture.jobs.findByObservation(
        'workflow:run:workflow-1:node:deploy:step-attempt:2:agent-run:51',
        MEMORY_CURATOR_VERSION,
    );
    assert.equal(firstJob?.sourceWorkflowStepAttemptId, 2);
});

void test('empty and trivial turns are skipped before opening a transaction', async () => {
    const effects = {transactions: 0, inserts: 0};
    const dataSource = {
        async transaction(): Promise<never> {
            effects.transactions += 1;
            throw new Error('text admission must run before the transaction');
        },
    } as unknown as DataSource;
    const jobs = {
        async insertQueued(): Promise<void> {
            effects.inserts += 1;
        },
    } as unknown as MemoryFormationJobRepository;
    const coordinator = createCoordinator({
        dataSource,
        jobs,
        mode: 'auto',
        sink: sink(),
    });

    await coordinator.onAgentRunCompleted(completionEvent({
        runId: 160,
        turn: {userText: '', outputText: ''},
    }));
    await coordinator.onAgentRunCompleted(completionEvent({
        runId: 161,
        turn: {userText: 'спасибо', outputText: 'Пожалуйста.'},
    }));
    await coordinator.onAgentRunCompleted(completionEvent({
        runId: 163,
        turn: {userText: '', outputText: 'Thanks!'},
    }));

    assert.deepEqual(effects, {transactions: 0, inserts: 0});
    assert.equal(readMemoryFormationTelemetry(160).admission?.status, 'skipped');
    assert.equal(readMemoryFormationTelemetry(160).admission?.reason, 'empty_turn');
    assert.equal(readMemoryFormationTelemetry(161).admission?.status, 'skipped');
    assert.equal(
        readMemoryFormationTelemetry(161).admission?.reason,
        'trivial_acknowledgement',
    );
    assert.equal(readMemoryFormationTelemetry(163).admission?.status, 'skipped');
    assert.equal(
        readMemoryFormationTelemetry(163).admission?.reason,
        'trivial_acknowledgement',
    );
});

void test('a genuine skipped admission is persisted on the source run', async (t) => {
    const fixture = await createFixture();
    t.after(async () => fixture.dataSource.destroy());
    await fixture.dataSource.getRepository(RunEntity).save({
        id: 164,
        agent: 'assistant',
        mode: 'direct',
        executionPhase: 'source',
        status: 'completed',
    });

    await createCoordinator({...fixture, mode: 'auto', sink: sink()})
        .onAgentRunCompleted(completionEvent({
            runId: 164,
            turn: {userText: 'thanks', outputText: 'You are welcome.'},
        }));

    const run = await fixture.dataSource.getRepository(RunEntity).findOneByOrFail({id: 164});
    assert.equal(run.memoryFormationAdmissionStatus, 'skipped');
    assert.equal(run.memoryFormationAdmissionReason, 'trivial_acknowledgement');
    assert.ok(run.memoryFormationAdmissionRecordedAt instanceof Date);
    assert.equal(run.memoryFormationAdmissionAvailableAt, null);
});

void test('a failed admission transaction never publishes a false lifecycle status', async () => {
    const dataSource = {
        async transaction(
            work: (manager: object) => Promise<unknown>,
        ): Promise<never> {
            await work({});
            throw new Error('simulated commit failure');
        },
    } as unknown as DataSource;
    const jobs = {
        findByObservation: () => Promise.resolve(null),
        insertQueued: () => Promise.resolve(undefined),
    } as unknown as MemoryFormationJobRepository;
    const statuses: string[] = [];
    const coordinator = createCoordinator({
        dataSource,
        jobs,
        mode: 'auto',
        sink: sink((event) => statuses.push(event.attributes['result.status'] ?? '')),
    });

    await coordinator.onAgentRunCompleted(completionEvent({runId: 162}));

    assert.equal(readMemoryFormationTelemetry(162).admission, null);
    assert.deepEqual(statuses, ['failure']);
});

void test('admission and duplicate recovery clear a stale deferred run marker', async (t) => {
    const fixture = await createFixture();
    t.after(async () => fixture.dataSource.destroy());
    const event = completionEvent({runId: 165});
    const runs = fixture.dataSource.getRepository(RunEntity);
    await runs.save({
        id: event.runId,
        agent: event.agentName,
        mode: 'direct',
        status: 'completed',
        memoryFormationAdmissionStatus: 'deferred',
        memoryFormationAdmissionReason: 'formation_retry',
        memoryFormationAdmissionRecordedAt: new Date('2026-09-02T12:00:00.000Z'),
        memoryFormationAdmissionAvailableAt: new Date('2026-09-02T12:01:00.000Z'),
    });
    await saveOutbox(fixture, event);
    const coordinator = createCoordinator({...fixture, mode: 'auto', sink: sink()});

    await coordinator.onAgentRunCompleted(event);
    let run = await runs.findOneByOrFail({id: event.runId});
    assert.equal(run.memoryFormationAdmissionStatus, null);
    assert.equal(await fixture.dataSource.getRepository(AgentRunCompletionOutboxEntity)
        .findOneBy({runId: event.runId}), null);

    await runs.update(event.runId, {
        memoryFormationAdmissionStatus: 'deferred',
        memoryFormationAdmissionReason: 'formation_retry',
        memoryFormationAdmissionRecordedAt: new Date('2026-09-02T12:02:00.000Z'),
        memoryFormationAdmissionAvailableAt: new Date('2026-09-02T12:03:00.000Z'),
    });
    await saveOutbox(fixture, event);
    resetMemoryRunTelemetry();
    await coordinator.onAgentRunCompleted(event);

    run = await runs.findOneByOrFail({id: event.runId});
    assert.equal(run.memoryFormationAdmissionStatus, null);
    assert.equal(readMemoryFormationTelemetry(event.runId).admission?.status, 'admitted');
    assert.equal(readMemoryFormationTelemetry(event.runId).admission?.reason, 'duplicate');
});

void test('outbox settlement failure does not masquerade as formation deferral', async (t) => {
    const fixture = await createFixture();
    t.after(async () => fixture.dataSource.destroy());
    const event = completionEvent({runId: 166});
    await fixture.dataSource.getRepository(RunEntity).save({
        id: event.runId,
        agent: event.agentName,
        mode: 'direct',
        status: 'completed',
    });
    let retries = 0;
    const outbox = {
        remove: () => Promise.reject(new Error('settlement unavailable')),
        recordFailure: () => {
            retries += 1;
            return Promise.resolve(new Date('2026-09-02T12:01:00.000Z'));
        },
    } as unknown as AgentRunCompletionOutboxService;

    await createCoordinator({
        dataSource: fixture.dataSource,
        jobs: fixture.jobs,
        completionOutbox: outbox,
        mode: 'auto',
        sink: sink(),
    }).onAgentRunCompleted(event);

    assert.equal(retries, 1);
    assert.equal(readMemoryFormationTelemetry(event.runId).admission?.status, 'admitted');
    assert.equal(
        (await fixture.dataSource.getRepository(RunEntity).findOneByOrFail({id: event.runId}))
            .memoryFormationAdmissionStatus,
        null,
    );
});

void test('failed admission atomically defers the durable outbox and source run', async (t) => {
    const fixture = await createFixture();
    t.after(async () => fixture.dataSource.destroy());
    const event = completionEvent({runId: 167});
    await fixture.dataSource.getRepository(RunEntity).save({
        id: event.runId,
        agent: event.agentName,
        mode: 'direct',
        status: 'completed',
    });
    await saveOutbox(fixture, event);
    const jobs = {
        findByObservation: () => Promise.reject(new Error('catalog temporarily unavailable')),
        findAdmissionStateBySourceRunId: () => Promise.resolve(null),
    } as unknown as MemoryFormationJobRepository;

    await createCoordinator({
        dataSource: fixture.dataSource,
        jobs,
        completionOutbox: fixture.completionOutbox,
        mode: 'auto',
        sink: sink(),
    }).onAgentRunCompleted(event);

    const durableOutbox = await fixture.dataSource.getRepository(AgentRunCompletionOutboxEntity)
        .findOneByOrFail({runId: event.runId});
    const run = await fixture.dataSource.getRepository(RunEntity).findOneByOrFail({id: event.runId});
    assert.equal(durableOutbox.attempts, 1);
    assert.equal(run.memoryFormationAdmissionStatus, 'deferred');
    assert.equal(run.memoryFormationAdmissionReason, 'formation_retry');
    assert.equal(
        run.memoryFormationAdmissionAvailableAt?.toISOString(),
        durableOutbox.availableAt.toISOString(),
    );
});

void test('disabled formation leaves an existing durable outbox pending', async (t) => {
    const fixture = await createFixture();
    t.after(async () => fixture.dataSource.destroy());
    const event = completionEvent({runId: 168});
    await saveOutbox(fixture, event);
    const coordinator = createCoordinator({...fixture, mode: 'off', sink: sink()});

    coordinator.onApplicationBootstrap();
    assert.equal(await coordinator.reconcilePendingOnce(), 0);
    assert.ok(await fixture.dataSource.getRepository(AgentRunCompletionOutboxEntity)
        .findOneBy({runId: event.runId}));
    await coordinator.onModuleDestroy();
});

void test('concurrent outbox retry writers advance attempts through CAS', async (t) => {
    const fixture = await createFixture();
    t.after(async () => fixture.dataSource.destroy());
    const event = completionEvent({runId: 169});
    await saveOutbox(fixture, event);

    await Promise.all([
        fixture.completionOutbox.recordFailure(event.runId, new Error('first')),
        fixture.completionOutbox.recordFailure(event.runId, new Error('second')),
    ]);

    assert.equal(
        (await fixture.dataSource.getRepository(AgentRunCompletionOutboxEntity)
            .findOneByOrFail({runId: event.runId})).attempts,
        2,
    );
});

void test('terminal job success clears a legacy stale run marker transactionally', async (t) => {
    const fixture = await createFixture();
    t.after(async () => fixture.dataSource.destroy());
    const event = completionEvent({runId: 170});
    const runs = fixture.dataSource.getRepository(RunEntity);
    await runs.save({
        id: event.runId,
        agent: event.agentName,
        mode: 'direct',
        status: 'completed',
    });
    await createCoordinator({...fixture, mode: 'shadow', sink: sink()})
        .onAgentRunCompleted(event);
    await runs.update(event.runId, {
        memoryFormationAdmissionStatus: 'deferred',
        memoryFormationAdmissionReason: 'formation_retry',
        memoryFormationAdmissionRecordedAt: new Date(),
        memoryFormationAdmissionAvailableAt: new Date(),
    });
    const [claimed] = await fixture.jobs.claimBatch({
        leaseOwnerId: 'terminal-clear-test',
        now: new Date(Date.now() + 1_000),
        limit: 1,
        leaseMs: 60_000,
    });
    assert.ok(claimed);

    const phaseNow = new Date();
    await fixture.jobs.startPhase(claimed.lease, {
        phase: 'extraction',
        provider: 'openai',
        model: claimed.job.extractionModel,
    }, phaseNow);
    await fixture.jobs.settlePhase(claimed.lease, {
        phase: 'extraction',
        status: 'completed',
        tokens: {input: 1, cachedInput: 0, output: 1},
        tokenUsageComplete: true,
        modelCallCount: 1,
        modelCallCountComplete: true,
        repairCount: 0,
        errorCode: null,
    }, phaseNow);
    await fixture.jobs.complete(claimed.lease, {
        candidatesJson: '{"candidates":[]}',
        decisionsJson: null,
        publishedEntryCount: null,
    }, new Date());

    assert.equal(
        (await runs.findOneByOrFail({id: event.runId})).memoryFormationAdmissionStatus,
        null,
    );
});

type Fixture = Readonly<{
    dataSource: DataSource;
    jobs: MemoryFormationJobRepository;
    completionOutbox: AgentRunCompletionOutboxService;
}>;

async function createFixture(): Promise<Fixture> {
    const dataSource = await new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        entities: [MemoryFormationJobEntity, RunEntity, AgentRunCompletionOutboxEntity],
        synchronize: true,
    }).initialize();
    return {
        dataSource,
        jobs: new MemoryFormationJobRepository(
            dataSource.getRepository(MemoryFormationJobEntity),
            dataSource,
        ),
        completionOutbox: new AgentRunCompletionOutboxService(
            dataSource.getRepository(AgentRunCompletionOutboxEntity),
        ),
    };
}

function createCoordinator(input: Pick<Fixture, 'dataSource' | 'jobs'> & Readonly<{
    mode: 'off' | 'shadow' | 'auto';
    sink: MetricsSink;
    config?: Partial<AppConfig>;
    completionOutbox?: AgentRunCompletionOutboxService;
    definitions?: MemoryGraphDefinitions;
}>): MemoryFormationCoordinatorService {
    const definitions = input.definitions ?? activeDefinitions();
    return new MemoryFormationCoordinatorService(
        {
            memoryEnabled: true,
            memoryFormationMode: input.mode,
            memoryFormationSubagentRuns: false,
            memoryFormationWorkflowRuns: false,
            memoryFormationExtractionModelOpenai: '',
            memoryFormationExtractionModelAnthropic: '',
            memoryFormationReconcileModelOpenai: '',
            memoryFormationReconcileModelAnthropic: '',
            ...input.config,
        } as AppConfig,
        input.dataSource,
        input.jobs,
        {collect: () => definitions} as unknown as MemoryEntityRegistryService,
        new MemoryFormationMetricsService(input.sink),
        input.completionOutbox,
    );
}

function activeDefinitions(): MemoryGraphDefinitions {
    const note = buildEntityDefinition(
        '@sprout/test',
        defineEntity({
            id: 'sprout://entities/formation-note',
            name: 'FormationNote',
            description: 'A test formation note.',
            schema: z.object({text: z.string()}).strict(),
        }),
        () => undefined,
    );
    return {
        activationDigest: 'test-activation',
        entities: new Map([[note.name, note]]),
        relations: new Map(),
    };
}

function definitionsWithReadOnlyProjection(): MemoryGraphDefinitions {
    const active = activeDefinitions();
    const projection = buildEntityDefinition(
        '@sprout/test',
        defineEntity({
            id: 'sprout://entities/formation-projection',
            name: 'FormationProjection',
            description: 'A test engine-owned projection.',
            schema: z.object({text: z.string()}).strict(),
            model: {visibility: 'visible', write: 'denied'},
        }),
        () => undefined,
    );
    return {
        activationDigest: 'test-activation-with-projection',
        entities: new Map([...active.entities, [projection.name, projection]]),
        relations: new Map(),
    };
}

function completionEvent(
    overrides: Partial<AgentRunCompletedEvent> = {},
): AgentRunCompletedEvent {
    return {
        runId: 42,
        rootRunId: 42,
        agentName: 'assistant',
        mode: 'direct',
        parentRunId: null,
        workflowRunId: null,
        scopeId: 'slack:channel:thread',
        scopeSource: 'slack',
        principalUserId: 'user-1',
        continuationId: randomUUID(),
        continuationState: {stateDigest: DIGEST},
        continuationForkable: true,
        turn: {
            userText: 'Запомни: я работаю в UTC+3.',
            outputText: 'Принял.',
        },
        provider: 'openai',
        model: 'gpt-source',
        reasoningEffort: 'medium',
        llmParameters: null,
        teamId: 'team-1',
        formationPolicy: {version: 1, enabled: true, entities: null, maxImportance: 1},
        llmCredentialOwnerUserId: 'user-1',
        llmCredentialSource: 'personal',
        completionObservation: {
            observationKey: `slack:event:${randomUUID()}`,
            channel: 'slack',
            scopeId: 'slack:channel:thread',
            messageId: randomUUID(),
            eventId: randomUUID(),
            channelId: 'channel-1',
            threadId: 'thread-1',
            externalUserId: 'external-user-1',
            userId: 'user-1',
            tenantId: 'tenant-1',
            isDirectMessage: false,
        },
        ...overrides,
    };
}

async function saveOutbox(fixture: Fixture, event: AgentRunCompletedEvent): Promise<void> {
    await fixture.dataSource.getRepository(AgentRunCompletionOutboxEntity).save({
        runId: event.runId,
        payloadJson: fixture.completionOutbox.serialize(event),
        attempts: 0,
        availableAt: new Date('2026-09-02T12:00:00.000Z'),
        lastError: null,
    });
}

function sink(
    operation: MetricsSink['recordOperation'] = () => undefined,
): MetricsSink {
    return {recordOperation: operation, recordMeasurement: () => undefined};
}
