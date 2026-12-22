import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {defineEntity} from '@sprout/sdk';
import {DataSource} from 'typeorm';
import {z} from 'zod';
import type {AppConfig} from '../../../src/platform/config/app.config';
import type {MetricsSink} from '../../../src/platform/metrics/metrics-sink';
import {MemoryFormationConsolidationService} from '../../../src/features/memory/formation/memory-formation-consolidation.service';
import {memoryFormationConversationKey} from '../../../src/features/memory/formation/memory-formation-conversation';
import {MemoryFormationJobEntity} from '../../../src/features/memory/formation/memory-formation-job.entity';
import {MemoryFormationJobRepository} from '../../../src/features/memory/formation/memory-formation-job.repository';
import {MemoryFormationMetricsService} from '../../../src/features/memory/formation/memory-formation-metrics.service';
import {snapshotMemoryFormationPolicy} from '../../../src/features/memory/formation/memory-formation-policy';
import type {MemoryEntityRegistryService} from '../../../src/features/memory/memory-entity-registry.service';
import type {MemoryGraphDefinitions} from '../../../src/features/memory/memory-graph-definitions';
import {buildEntityDefinition} from '../../../src/features/memory/memory-graph-schema';

const DIGEST = `sha256:${'a'.repeat(64)}`;
const COORDINATES = {
    teamId: 'team-1',
    agentName: 'assistant',
    scopeSource: 'slack' as const,
    scopeId: 'slack:channel-1:thread-1',
};

void test('inactive completed turns enqueue one durable idempotent consolidation job', async (t) => {
    const fixture = await createFixture();
    t.after(async () => fixture.dataSource.destroy());
    const conversationKey = memoryFormationConversationKey(COORDINATES);
    await insertTurn(fixture.jobs, conversationKey, 1, 'Сначала сравнили Atlas и Borealis.');
    await insertTurn(fixture.jobs, conversationKey, 2, 'Выбрали Atlas из-за цены.');
    await insertTurn(fixture.jobs, conversationKey, 3, 'PostgreSQL остаётся основным хранилищем.');
    await completeAllTurnJobs(fixture.jobs, 3);
    const old = new Date(Date.now() - 10_000);
    await fixture.dataSource.getRepository(MemoryFormationJobEntity)
        .createQueryBuilder()
        .update()
        .set({createdAt: old, updatedAt: old})
        .where('jobKind = :jobKind', {jobKind: 'turn'})
        .execute();

    const first = await fixture.service.enqueueInactiveOnce(new Date());
    const afterRestart = createService(fixture);
    const second = await afterRestart.enqueueInactiveOnce(new Date());

    assert.equal(first, 1);
    assert.equal(second, 0);
    assert.deepEqual(
        await fixture.jobs.listInactiveConversationKeys(new Date(), 20),
        [],
        'covered conversations must not monopolize later bounded scans',
    );
    const rows = await fixture.dataSource.getRepository(MemoryFormationJobEntity).find({
        where: {jobKind: 'consolidation'},
    });
    assert.equal(rows.length, 1);
    const job = await fixture.jobs.findById(rows[0]?.id ?? '');
    assert.ok(job);
    assert.equal(job.conversationKey, conversationKey);
    assert.equal(job.extractionModel, 'gpt-consolidate');
    assert.equal(job.reconcileModel, 'gpt-reconcile');
    assert.equal(job.sourceTurnJobIds.length, 3);
    assert.equal(job.sourceMaterial?.messages.length, 3);
    assert.deepEqual(
        job.sourceMaterial?.messages.map(({turnIndex}) => turnIndex),
        [1, 2, 3],
    );

    await fixture.dataSource.getRepository(MemoryFormationJobEntity).update(
        {id: job.id},
        {status: 'failed', finishedAt: new Date()},
    );
    assert.deepEqual(
        await fixture.jobs.listInactiveConversationKeys(new Date(), 20),
        [],
        'a terminally failed snapshot exhausted its durable retries and must not hot-loop',
    );

    await fixture.dataSource.getRepository(MemoryFormationJobEntity).delete({
        jobKind: 'turn',
        sourceRunId: 1,
    });
    assert.deepEqual(await fixture.jobs.listInactiveConversationKeys(new Date(), 20), []);
    assert.equal(await afterRestart.enqueueInactiveOnce(new Date()), 0);
    assert.equal(await fixture.dataSource.getRepository(MemoryFormationJobEntity).count({
        where: {jobKind: 'consolidation'},
    }), 1, 'expiry of an already covered source turn must not create a second consolidation');
});

void test('explicit session close enqueues consolidation without waiting for turn jobs', async (t) => {
    const fixture = await createFixture();
    t.after(async () => fixture.dataSource.destroy());
    const conversationKey = memoryFormationConversationKey(COORDINATES);
    await insertTurn(fixture.jobs, conversationKey, 1, 'Первый кусок решения.');
    await insertTurn(fixture.jobs, conversationKey, 2, 'Второй кусок решения.');
    await fixture.dataSource.getRepository(MemoryFormationJobEntity).update(
        {jobKind: 'turn', sourceRunId: 2},
        {requestingUserId: 'user-2', credentialOwnerUserId: 'user-2'},
    );

    await fixture.service.onSessionCleared({
        agentName: COORDINATES.agentName,
        scopeId: COORDINATES.scopeId,
        scopeSource: COORDINATES.scopeSource,
        teamId: COORDINATES.teamId,
    });

    const sharedCreatedAt = new Date('2026-01-01T00:00:00.000Z');
    await fixture.dataSource.getRepository(MemoryFormationJobEntity)
        .createQueryBuilder()
        .update()
        .set({createdAt: sharedCreatedAt})
        .execute();
    await fixture.dataSource.getRepository(MemoryFormationJobEntity)
        .createQueryBuilder()
        .update()
        .set({id: '00000000-0000-4000-8000-000000000001'})
        .where('jobKind = :jobKind', {jobKind: 'consolidation'})
        .execute();

    assert.equal(await fixture.dataSource.getRepository(MemoryFormationJobEntity).count({
        where: {jobKind: 'consolidation'},
    }), 1);
    const claimed = await fixture.jobs.claimBatch({
        leaseOwnerId: 'test-worker',
        now: new Date(),
        limit: 10,
        leaseMs: 60_000,
    });
    assert.equal(claimed.length, 2);
    assert.ok(claimed.every(({job}) => job.jobKind === 'turn'));
});

void test('inactivity does not race ahead of unfinished turn formation', async (t) => {
    const fixture = await createFixture();
    t.after(async () => fixture.dataSource.destroy());
    const conversationKey = memoryFormationConversationKey(COORDINATES);
    await insertTurn(fixture.jobs, conversationKey, 1, 'Первый кусок решения.');
    await insertTurn(fixture.jobs, conversationKey, 2, 'Второй кусок решения.');
    const old = new Date(Date.now() - 10_000);
    await fixture.dataSource.getRepository(MemoryFormationJobEntity)
        .createQueryBuilder()
        .update()
        .set({createdAt: old, updatedAt: old})
        .where('jobKind = :jobKind', {jobKind: 'turn'})
        .execute();

    assert.equal(await fixture.service.enqueueInactiveOnce(new Date()), 0);
    assert.equal(await fixture.dataSource.getRepository(MemoryFormationJobEntity).count({
        where: {jobKind: 'consolidation'},
    }), 0);
});

void test('a read-only policy intersection creates no consolidation job', async (t) => {
    const fixture = await createFixture();
    t.after(async () => fixture.dataSource.destroy());
    const conversationKey = memoryFormationConversationKey(COORDINATES);
    await insertTurn(
        fixture.jobs,
        conversationKey,
        1,
        'Сначала зафиксировали рабочую заметку.',
        ['FormationNote', 'FormationProjection'],
    );
    await insertTurn(
        fixture.jobs,
        conversationKey,
        2,
        'Затем осталась только системная проекция.',
        ['FormationProjection'],
    );
    await completeAllTurnJobs(fixture.jobs, 2);
    await ageTurnJobs(fixture.dataSource);
    const service = createService({
        ...fixture,
        definitions: definitionsWithReadOnlyProjection(),
    });

    assert.equal(await service.enqueueInactiveOnce(new Date()), 0);
    assert.equal(await fixture.dataSource.getRepository(MemoryFormationJobEntity).count({
        where: {jobKind: 'consolidation'},
    }), 0);
});

void test('a later turn reopens an already consolidated conversation', async (t) => {
    const fixture = await createFixture();
    t.after(async () => fixture.dataSource.destroy());
    const conversationKey = memoryFormationConversationKey(COORDINATES);
    await insertTurn(fixture.jobs, conversationKey, 1, 'Первый кусок решения.');
    await insertTurn(fixture.jobs, conversationKey, 2, 'Второй кусок решения.');
    await completeAllTurnJobs(fixture.jobs, 2);
    await ageTurnJobs(fixture.dataSource);
    assert.equal(await fixture.service.enqueueInactiveOnce(new Date()), 1);
    await fixture.dataSource.getRepository(MemoryFormationJobEntity).update(
        {jobKind: 'consolidation'},
        {status: 'failed', finishedAt: new Date()},
    );

    await insertTurn(fixture.jobs, conversationKey, 3, 'После паузы решение уточнили.');
    await completeAllTurnJobs(fixture.jobs, 1);
    await ageTurnJobs(fixture.dataSource);

    assert.deepEqual(
        await fixture.jobs.listInactiveConversationKeys(new Date(), 20),
        [conversationKey],
    );
    assert.equal(await fixture.service.enqueueInactiveOnce(new Date()), 1);
    assert.equal(await fixture.dataSource.getRepository(MemoryFormationJobEntity).count({
        where: {jobKind: 'consolidation'},
    }), 2);
});

type Fixture = Readonly<{
    dataSource: DataSource;
    jobs: MemoryFormationJobRepository;
    service: MemoryFormationConsolidationService;
    definitions: MemoryGraphDefinitions;
}>;

async function createFixture(): Promise<Fixture> {
    const dataSource = await new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        entities: [MemoryFormationJobEntity],
        synchronize: true,
    }).initialize();
    const jobs = new MemoryFormationJobRepository(
        dataSource.getRepository(MemoryFormationJobEntity),
        dataSource,
    );
    const fixture = {
        dataSource,
        jobs,
        definitions: activeDefinitions(),
    };
    return {...fixture, service: createService(fixture)};
}

function createService(
    fixture: Pick<Fixture, 'dataSource' | 'jobs' | 'definitions'>,
): MemoryFormationConsolidationService {
    const config = {
        memoryEnabled: true,
        memoryFormationMode: 'auto',
        memoryFormationConsolidationInactivityMs: 1_000,
        memoryFormationConsolidationModelOpenai: 'gpt-consolidate',
        memoryFormationConsolidationModelAnthropic: '',
        memoryFormationReconcileModelOpenai: 'gpt-reconcile',
        memoryFormationReconcileModelAnthropic: '',
    } as AppConfig;
    return new MemoryFormationConsolidationService(
        config,
        fixture.dataSource,
        fixture.jobs,
        {collect: () => fixture.definitions} as unknown as MemoryEntityRegistryService,
        new MemoryFormationMetricsService(sink()),
    );
}

async function insertTurn(
    jobs: MemoryFormationJobRepository,
    conversationKey: string,
    sourceRunId: number,
    content: string,
    formationEntities?: readonly string[],
): Promise<void> {
    const bytes = Buffer.byteLength(content, 'utf8');
    await jobs.insertQueued({
        id: randomUUID(),
        jobKind: 'turn',
        observationKey: `turn:${sourceRunId}`,
        curatorVersion: 'memory-curator-v7',
        extractionModel: 'gpt-fast',
        reconcileModel: 'gpt-reconcile',
        sourceRunId,
        sourceAgentName: 'assistant',
        formationPolicy: snapshotMemoryFormationPolicy({
            read: true,
            write: true,
            formation: true,
            maxImportance: 1,
            ...(formationEntities === undefined ? {} : {entities: [...formationEntities]}),
        }),
        teamId: COORDINATES.teamId,
        conversationKey,
        sourceWorkflowRunId: null,
        sourceWorkflowNodeId: null,
        sourceWorkflowStepAttemptId: null,
        sourceMaterial: {
            version: 1,
            messages: [{
                role: 'user',
                content,
                evidenceRefs: ['source:m1'],
                truncated: false,
            }],
            originalBytes: bytes,
            storedBytes: bytes,
            truncated: false,
        },
        evidenceRegistry: {
            version: 1,
            entries: [{
                kind: 'message',
                ref: 'source:m1',
                sourceType: 'slack',
                sessionId: 'thread-1',
                messageId: `message-${sourceRunId}`,
                sessionNumber: 1,
                messageNumber: sourceRunId,
                role: 'user',
                contentDigest: sha256(content),
                author: {
                    ref: 'subject:a1',
                    platform: 'slack',
                    externalId: 'U1',
                    canonicalUserId: 'user-1',
                },
            }],
        },
        source: {
            provider: 'openai',
            model: 'gpt-source',
            reasoningEffort: 'medium',
            llmParameters: null,
        },
        requestingUserId: 'user-1',
        credentialOwnerUserId: 'user-1',
        credentialSource: 'personal',
        memoryDefinitionDigest: DIGEST,
        status: 'queued',
        availableAt: new Date(),
    });
}

async function completeAllTurnJobs(
    jobs: MemoryFormationJobRepository,
    count: number,
): Promise<void> {
    for (let index = 0; index < count; index += 1) {
        const [claimed] = await jobs.claimBatch({
            leaseOwnerId: 'test-worker',
            now: new Date(),
            limit: 10,
            leaseMs: 60_000,
        });
        assert.ok(claimed);
        const phaseNow = new Date();
        await jobs.startPhase(claimed.lease, {
            phase: 'extraction',
            provider: 'openai',
            model: claimed.job.extractionModel,
        }, phaseNow);
        await jobs.settlePhase(claimed.lease, {
            phase: 'extraction',
            status: 'completed',
            tokens: {input: 1, cachedInput: 0, output: 1},
            tokenUsageComplete: true,
            modelCallCount: 1,
            modelCallCountComplete: true,
            repairCount: 0,
            errorCode: null,
        }, phaseNow);
        await jobs.complete(claimed.lease, {
            candidatesJson: '{"candidates":[]}',
            decisionsJson: null,
            publishedEntryCount: null,
        }, new Date());
    }
}

async function ageTurnJobs(dataSource: DataSource): Promise<void> {
    const old = new Date(Date.now() - 10_000);
    await dataSource.getRepository(MemoryFormationJobEntity)
        .createQueryBuilder()
        .update()
        .set({createdAt: old, updatedAt: old})
        .where('jobKind = :jobKind', {jobKind: 'turn'})
        .execute();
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

function sink(): MetricsSink {
    return {recordOperation: () => undefined, recordMeasurement: () => undefined};
}

function sha256(value: string): string {
    return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}
