import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {after, afterEach, before, test} from 'node:test';
import {DataSource, type EntityManager, type Repository} from 'typeorm';
import {MemoryFormationJobEntity} from '../../../src/features/memory/formation/memory-formation-job.entity';
import {
    isMemoryFormationUniqueConflict,
    MemoryFormationFenceError,
    MemoryFormationJobRepository,
} from '../../../src/features/memory/formation/memory-formation-job.repository';
import {
    MEMORY_FORMATION_RETRY_BACKOFF_MS,
    MEMORY_CURATOR_VERSION,
    type MemoryFormationEnqueueInput,
    type MemoryFormationLease,
} from '../../../src/features/memory/formation/memory-formation.contracts';
import type {
    MemoryFormationPublicationPlan,
} from '../../../src/features/memory/formation/memory-formation-publication';
import {
    MemoryFormationPhaseTelemetryError,
    serializeMemoryFormationPhaseAudit,
    settleMemoryFormationPhase,
} from '../../../src/features/memory/formation/memory-formation-phase-telemetry';
import {
    buildMemoryFormationConsolidationMaterial,
} from '../../../src/features/memory/formation/memory-formation-consolidation-material';

const BASE_TIME = new Date('2026-08-10T00:00:00.000Z');
const DIGEST = `sha256:${'a'.repeat(64)}`;

let dataSource: DataSource;
let jobs: MemoryFormationJobRepository;

before(async () => {
    dataSource = new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        entities: [MemoryFormationJobEntity],
        synchronize: true,
    });
    await dataSource.initialize();
    jobs = new MemoryFormationJobRepository(
        dataSource.getRepository(MemoryFormationJobEntity),
        dataSource,
    );
});

after(async () => {
    await dataSource.destroy();
});

afterEach(async () => {
    await dataSource.query('DELETE FROM "memory_formation_jobs"');
});

void test('queued jobs are idempotent by observation and curator version', async () => {
    const input = enqueueInput('observation-idempotent', {
        evidenceRegistry: {
            version: 1,
            entries: [{
                kind: 'message',
                ref: 'source:m1',
                sourceType: 'slack',
                sessionId: 'sensitive-session-id',
                messageId: 'sensitive-message-id',
                sessionNumber: 1,
                messageNumber: 1,
                role: 'user',
                contentDigest: `sha256:${'b'.repeat(64)}`,
            }],
        },
    });
    const inserted = await jobs.insertQueued(input);

    assert.equal(inserted.status, 'queued');
    assert.equal(inserted.availableAt.toISOString(), input.availableAt.toISOString());
    assert.deepEqual(
        await jobs.findByObservation(input.observationKey, input.curatorVersion),
        inserted,
    );
    const row = await dataSource.getRepository(MemoryFormationJobEntity)
        .findOneByOrFail({id: input.id});
    assert.match(row.evidenceRegistryJson ?? '', /sensitive-message-id/u);
    assert.match(
        row.sourceMaterialJson ?? '',
        /Remember releases on Tuesdays/u,
    );
    assert.deepEqual(inserted.evidenceRegistry, input.evidenceRegistry);
    assert.deepEqual(inserted.sourceMaterial, input.sourceMaterial);
    await assert.rejects(
        jobs.insertQueued({...input, id: randomUUID()}),
        isMemoryFormationUniqueConflict,
    );
});

void test('plaintext evidence is normalized on read', async () => {
    const input = enqueueInput('observation-legacy-evidence');
    await jobs.insertQueued(input);
    const legacy = JSON.stringify({
        version: 1,
        entries: [{
            kind: 'agent_run',
            ref: 'source:r1',
            runId: '1',
            agentName: 'assistant',
            excerpt: 'must disappear',
        }],
    });
    await dataSource.query(
        'UPDATE "memory_formation_jobs" '
        + 'SET "evidenceRegistryJson" = ? '
        + 'WHERE "id" = ?',
        [legacy, input.id],
    );

    assert.equal((await jobs.findById(input.id))?.evidenceRegistry?.entries.length, 1);
    const migrated = await dataSource.getRepository(MemoryFormationJobEntity)
        .findOneByOrFail({id: input.id});
    assert.equal(migrated.evidenceRegistryJson, legacy);
});

void test('synchronize-created tables enforce the durable job invariants', async () => {
    const input = enqueueInput('observation-checks');
    await jobs.insertQueued(input);

    for (const statement of [
        `UPDATE "memory_formation_jobs" SET "sourceRunId" = 0 WHERE "id" = ?`,
        `UPDATE "memory_formation_jobs" SET "sourceProvider" = 'invalid' WHERE "id" = ?`,
        `UPDATE "memory_formation_jobs" SET "credentialSource" = 'invalid' WHERE "id" = ?`,
        `UPDATE "memory_formation_jobs" SET "attempts" = 6 WHERE "id" = ?`,
        `UPDATE "memory_formation_jobs" SET "leaseEpoch" = -1 WHERE "id" = ?`,
        `UPDATE "memory_formation_jobs" SET "sourceLlmParametersJson" = '{' WHERE "id" = ?`,
        `UPDATE "memory_formation_jobs" SET "publicationPlanJson" = '{' WHERE "id" = ?`,
        `UPDATE "memory_formation_jobs" SET "publicationReceiptJson" = '{}' WHERE "id" = ?`,
        'UPDATE "memory_formation_jobs" SET "phaseTelemetryJson" = '
            + '\'{"version":1,"phases":[]}\' WHERE "id" = ?',
        `UPDATE "memory_formation_jobs" SET "status" = 'running' WHERE "id" = ?`,
        `UPDATE "memory_formation_jobs" SET "status" = 'completed' WHERE "id" = ?`,
        `UPDATE "memory_formation_jobs" SET "status" = 'failed' WHERE "id" = ?`,
    ]) {
        await assert.rejects(
            dataSource.query(statement, [input.id]),
            /CHECK constraint failed/u,
        );
    }
});

void test('corrupt durable phase entries fail closed without exposing their contents', async () => {
    const input = enqueueInput('observation-corrupt-phase-telemetry');
    await jobs.insertQueued(input);
    await dataSource.query(
        'UPDATE "memory_formation_jobs" SET "phaseTelemetryJson" = ? WHERE "id" = ?',
        [
            JSON.stringify({
                version: 1,
                complete: true,
                truncated: false,
                phases: [{secret: 'opaque-access-token'}],
            }),
            input.id,
        ],
    );

    await assert.rejects(
        jobs.findById(input.id),
        (error: unknown) => {
            assert.ok(error instanceof MemoryFormationPhaseTelemetryError);
            assert.equal(
                error.message,
                'Memory formation phase telemetry could not be decoded.',
            );
            assert.doesNotMatch(error.message, /opaque-access-token/u);
            return true;
        },
    );
});

void test('claim, renewal and completion are protected by the full lease fence', async () => {
    const input = enqueueInput('observation-complete', {
        availableAt: new Date(BASE_TIME.getTime() + 1_000),
    });
    await jobs.insertQueued(input);

    assert.deepEqual(await claimAt(BASE_TIME), []);
    const [claimed] = await claimAt(input.availableAt);
    assert.ok(claimed);
    assert.equal(claimed.job.attempts, 1);
    assert.equal(claimed.job.leaseEpoch, 1);

    const renewed = await jobs.renewLease(
        claimed.lease,
        new Date(input.availableAt.getTime() + 30_000),
        120_000,
    );
    await assert.rejects(
        jobs.complete(renewed, {
            candidatesJson: '{"candidates":[]}',
            decisionsJson: null,
            publishedEntryCount: null,
        }, input.availableAt),
        /requires a settled primary model phase/u,
    );
    await settlePrimaryPhase(renewed, claimed.job.jobKind, input.availableAt);
    await jobs.complete(
        renewed,
        {
            candidatesJson: JSON.stringify({candidates: []}),
            decisionsJson: JSON.stringify({decisions: []}),
            publishedEntryCount: 0,
        },
        new Date(input.availableAt.getTime() + 31_000),
    );
    const completed = await jobs.findById(input.id);
    assert.equal(completed?.status, 'completed');
    assert.equal(completed?.candidatesJson, '{"candidates":[]}');
    assert.equal(completed?.decisionsJson, '{"decisions":[]}');
    assert.equal(completed?.publishedEntryCount, 0);
    assert.equal(completed?.leaseToken, null);
    await assert.rejects(
        jobs.complete(renewed, {
            candidatesJson: '{"candidates":[]}',
            decisionsJson: null,
            publishedEntryCount: null,
        }, new Date()),
        MemoryFormationFenceError,
    );
});

void test('phase starts and settlements are durable, fenced, and reclaimed safely', async () => {
    const input = enqueueInput('observation-durable-phase-reclaim');
    await jobs.insertQueued(input);
    const [claimed] = await claimAt(BASE_TIME);
    assert.ok(claimed);
    const phaseStartedAt = new Date(BASE_TIME.getTime() + 1);

    await jobs.startPhase(claimed.lease, {
        phase: 'extraction',
        provider: 'openai',
        model: 'gpt-test-fast',
    }, phaseStartedAt);
    const running = await jobs.findById(input.id);
    assert.equal(running?.phaseTelemetry?.complete, true);
    assert.deepEqual(running?.phaseTelemetry?.phases.map(({status}) => status), ['started']);
    await assert.rejects(
        jobs.settlePhase({...claimed.lease, leaseToken: randomUUID()}, {
            phase: 'extraction',
            status: 'completed',
            tokens: {input: 2, cachedInput: 1, output: 1},
            tokenUsageComplete: true,
            modelCallCount: 1,
            modelCallCountComplete: true,
            repairCount: 0,
            errorCode: null,
        }, new Date(phaseStartedAt.getTime() + 5)),
        MemoryFormationFenceError,
    );

    const restartedJobs = new MemoryFormationJobRepository(
        dataSource.getRepository(MemoryFormationJobEntity),
        dataSource,
    );
    const reclaimAt = new Date(claimed.lease.leaseExpiresAt.getTime() + 1);
    const [reclaimed] = await restartedJobs.claimBatch({
        leaseOwnerId: 'restarted-worker',
        now: reclaimAt,
        limit: 1,
        leaseMs: 120_000,
    });

    assert.ok(reclaimed);
    assert.equal(reclaimed.lease.attempt, 2);
    assert.deepEqual(reclaimed.job.phaseTelemetry?.phases.map((phase) => ({
        attempt: phase.attempt,
        leaseEpoch: phase.leaseEpoch,
        status: phase.status,
        errorCode: phase.errorCode,
        finishedAt: phase.finishedAt,
    })), [{
        attempt: 1,
        leaseEpoch: 1,
        status: 'failed',
        errorCode: 'memory_formation_lease_expired',
        finishedAt: reclaimAt.toISOString(),
    }]);
});

void test('reclaim compare-and-swaps the phase audit before replacing an expired lease', async () => {
    const input = enqueueInput('observation-reclaim-phase-cas');
    await jobs.insertQueued(input);
    const [first] = await claimAt(BASE_TIME);
    assert.ok(first);
    await jobs.startPhase(first.lease, {
        phase: 'extraction',
        provider: 'openai',
        model: 'gpt-test-fast',
    }, BASE_TIME);
    const running = await jobs.findById(input.id);
    assert.ok(running?.phaseTelemetry);
    const settledAudit = settleMemoryFormationPhase(
        running.phaseTelemetry,
        running.jobKind,
        first.lease,
        {
            phase: 'extraction',
            status: 'completed',
            tokens: {input: 9, cachedInput: 2, output: 3},
            tokenUsageComplete: true,
            modelCallCount: 1,
            modelCallCountComplete: true,
            repairCount: 0,
            errorCode: null,
        },
        new Date(BASE_TIME.getTime() + 1),
    );
    const serializedSettlement = serializeMemoryFormationPhaseAudit(settledAudit);
    const racingJobs = new MemoryFormationJobRepository(
        dataSource.getRepository(MemoryFormationJobEntity),
        dataSource,
    );
    injectPhaseUpdateAfterClaimSelection(racingJobs, input.id, serializedSettlement);
    const reclaimAt = new Date(first.lease.leaseExpiresAt.getTime() + 1);

    assert.deepEqual(await racingJobs.claimBatch({
        leaseOwnerId: 'racing-worker',
        now: reclaimAt,
        limit: 1,
        leaseMs: 120_000,
    }), []);
    assert.deepEqual(
        (await jobs.findById(input.id))?.phaseTelemetry?.phases.map((phase) => ({
            status: phase.status,
            tokens: phase.tokens,
        })),
        [{status: 'completed', tokens: {input: 9, cachedInput: 2, output: 3}}],
    );

    const [reclaimed] = await jobs.claimBatch({
        leaseOwnerId: 'next-worker',
        now: reclaimAt,
        limit: 1,
        leaseMs: 120_000,
    });
    assert.ok(reclaimed);
    assert.equal(reclaimed.lease.attempt, 2);
    assert.equal(reclaimed.job.phaseTelemetry?.phases[0]?.status, 'completed');
});

void test('job failure atomically persists a known phase settlement fallback', async () => {
    const input = enqueueInput('observation-failed-phase-fallback');
    await jobs.insertQueued(input);
    const [claimed] = await claimAt(BASE_TIME);
    assert.ok(claimed);
    await jobs.startPhase(claimed.lease, {
        phase: 'extraction',
        provider: 'openai',
        model: 'gpt-test-fast',
    }, BASE_TIME);

    assert.equal(await jobs.fail(claimed.lease, {
        code: 'phase_settlement_unavailable',
        message: 'Retry after phase settlement storage failed.',
        retryable: true,
    }, new Date(BASE_TIME.getTime() + 1), {
        phase: 'extraction',
        status: 'failed',
        tokens: {input: 13, cachedInput: 3, output: 5},
        tokenUsageComplete: true,
        modelCallCount: 2,
        modelCallCountComplete: true,
        repairCount: 1,
        errorCode: 'phase_settlement_unavailable',
    }), 'deferred');

    const deferred = await jobs.findById(input.id);
    assert.equal(deferred?.phaseTelemetry?.phases.length, 1);
    assert.deepEqual(deferred?.phaseTelemetry?.phases[0], {
        jobId: input.id,
        jobKind: 'turn',
        attempt: 1,
        leaseEpoch: 1,
        phase: 'extraction',
        status: 'failed',
        provider: 'openai',
        model: 'gpt-test-fast',
        tokens: {input: 13, cachedInput: 3, output: 5},
        tokenUsageComplete: true,
        modelCallCount: 2,
        modelCallCountComplete: true,
        repairCount: 1,
        startedAt: BASE_TIME.toISOString(),
        finishedAt: new Date(BASE_TIME.getTime() + 1).toISOString(),
        durationMs: 1,
        errorCode: 'phase_settlement_unavailable',
    });
});

void test('publication staging requires both completed phases from the current lease', async () => {
    const input = enqueueInput('observation-phase-stage-fence');
    await jobs.insertQueued(input);
    const [claimed] = await claimAt(BASE_TIME);
    assert.ok(claimed);

    await assert.rejects(
        jobs.stagePublication(claimed.lease, publicationPlan(), BASE_TIME),
        /before both model phases settle/u,
    );
    await jobs.startPhase(claimed.lease, {
        phase: 'extraction',
        provider: 'openai',
        model: 'gpt-test-fast',
    }, BASE_TIME);
    await jobs.settlePhase(claimed.lease, {
        phase: 'extraction',
        status: 'completed',
        tokens: {input: 1, cachedInput: 0, output: 1},
        tokenUsageComplete: true,
        modelCallCount: 1,
        modelCallCountComplete: true,
        repairCount: 0,
        errorCode: null,
    }, BASE_TIME);
    await assert.rejects(
        jobs.stagePublication(claimed.lease, publicationPlan(), BASE_TIME),
        /before both model phases settle/u,
    );

    await jobs.startPhase(claimed.lease, {
        phase: 'reconciliation',
        provider: 'openai',
        model: 'gpt-test-cheap',
    }, BASE_TIME);
    await jobs.settlePhase(claimed.lease, {
        phase: 'reconciliation',
        status: 'completed',
        tokens: {input: 0, cachedInput: 0, output: 0},
        tokenUsageComplete: true,
        modelCallCount: 0,
        modelCallCountComplete: true,
        repairCount: 0,
        errorCode: null,
    }, BASE_TIME);
    await jobs.stagePublication(claimed.lease, publicationPlan(), BASE_TIME);
    assert.ok((await jobs.findById(input.id))?.publicationPlanJson);
});

void test('a stale unstaged job is durably reissued after worker restart', async () => {
    const input = enqueueInput('observation-reissue-after-restart', {
        curatorVersion: 'memory-curator-stale',
    });
    await jobs.insertQueued(input);
    const [crashedClaim] = await jobs.claimBatch({
        leaseOwnerId: 'crashed-worker',
        now: BASE_TIME,
        limit: 1,
        leaseMs: 1_000,
    });
    assert.ok(crashedClaim);

    const restartedJobs = new MemoryFormationJobRepository(
        dataSource.getRepository(MemoryFormationJobEntity),
        dataSource,
    );
    const restartTime = new Date(BASE_TIME.getTime() + 1_001);
    const [reclaimed] = await restartedJobs.claimBatch({
        leaseOwnerId: 'restarted-worker',
        now: restartTime,
        limit: 1,
        leaseMs: 120_000,
    });
    assert.ok(reclaimed);

    const currentDigest = `sha256:${'f'.repeat(64)}`;
    const reissued = await restartedJobs.reissueForCuratorVersion(reclaimed.lease, {
        curatorVersion: MEMORY_CURATOR_VERSION,
        memoryDefinitionDigest: currentDigest,
        now: restartTime,
    });

    assert.equal(reissued.created, true);
    const stale = await restartedJobs.findById(input.id);
    assert.equal(stale?.status, 'failed');
    assert.equal(stale?.errorCode, 'curator_version_superseded');
    assert.equal(stale?.finishedAt?.toISOString(), restartTime.toISOString());
    const replacement = await restartedJobs.findById(reissued.replacementJobId);
    assert.equal(replacement?.status, 'queued');
    assert.equal(replacement?.curatorVersion, MEMORY_CURATOR_VERSION);
    assert.equal(replacement?.memoryDefinitionDigest, currentDigest);
    assert.equal(replacement?.attempts, 0);
    assert.deepEqual(replacement?.sourceMaterial, reclaimed.job.sourceMaterial);
    assert.deepEqual(replacement?.evidenceRegistry, reclaimed.job.evidenceRegistry);

    const [currentClaim] = await restartedJobs.claimBatch({
        leaseOwnerId: 'current-worker',
        now: restartTime,
        limit: 1,
        leaseMs: 120_000,
    });
    assert.equal(currentClaim?.job.id, reissued.replacementJobId);
});

void test('competing stale curator jobs converge on one current-version replacement', async () => {
    const observationKey = 'observation-reissue-concurrent-versions';
    const first = enqueueInput(observationKey, {curatorVersion: 'memory-curator-v8'});
    const second = enqueueInput(observationKey, {
        id: randomUUID(),
        curatorVersion: 'memory-curator-v9',
    });
    await jobs.insertQueued(first);
    await jobs.insertQueued(second);
    const leases = [first, second].map((input, index): MemoryFormationLease => ({
        jobId: input.id,
        leaseOwnerId: `rolling-worker-${String(index + 1)}`,
        leaseToken: randomUUID(),
        leaseEpoch: 1,
        attempt: 1,
        leaseExpiresAt: new Date(BASE_TIME.getTime() + 120_000),
    }));
    for (const lease of leases) {
        await dataSource.getRepository(MemoryFormationJobEntity).update(lease.jobId, {
            status: 'running',
            attempts: lease.attempt,
            leaseEpoch: lease.leaseEpoch,
            leaseOwnerId: lease.leaseOwnerId,
            leaseToken: lease.leaseToken,
            leaseExpiresAt: lease.leaseExpiresAt,
            startedAt: BASE_TIME,
        });
    }

    const currentDigest = `sha256:${'e'.repeat(64)}`;
    const firstResult = await jobs.reissueForCuratorVersion(leases[0]!, {
        curatorVersion: MEMORY_CURATOR_VERSION,
        memoryDefinitionDigest: currentDigest,
        now: BASE_TIME,
    });
    const secondResult = await jobs.reissueForCuratorVersion(leases[1]!, {
        curatorVersion: MEMORY_CURATOR_VERSION,
        memoryDefinitionDigest: currentDigest,
        now: new Date(BASE_TIME.getTime() + 1),
    });

    assert.equal(firstResult.created, true);
    assert.equal(secondResult.created, false);
    assert.equal(secondResult.replacementJobId, firstResult.replacementJobId);
    assert.equal((await jobs.findById(first.id))?.status, 'failed');
    assert.equal((await jobs.findById(second.id))?.status, 'failed');
    assert.deepEqual(
        await jobs.findAdmissionStateBySourceRunId(
            first.sourceRunId,
            undefined,
            MEMORY_CURATOR_VERSION,
        ),
        {status: 'queued', availableAt: BASE_TIME},
    );
    assert.equal(await dataSource.getRepository(MemoryFormationJobEntity).countBy({
        observationKey,
        curatorVersion: MEMORY_CURATOR_VERSION,
    }), 1);
});

void test('consolidation treats curator replacements as one logical source turn', async () => {
    const conversationKey = `sha256:${'c'.repeat(64)}`;
    const old = enqueueInput('observation-consolidation-replaced-turn', {
        ...turnEvidence(501),
        curatorVersion: 'memory-curator-v9',
        sourceRunId: 501,
        conversationKey,
    });
    const current = enqueueInput('observation-consolidation-replaced-turn', {
        ...turnEvidence(501),
        id: randomUUID(),
        curatorVersion: MEMORY_CURATOR_VERSION,
        sourceRunId: 501,
        conversationKey,
    });
    await jobs.insertQueued(old);
    await jobs.insertQueued(current);
    for (const id of [old.id, current.id]) {
        await dataSource.getRepository(MemoryFormationJobEntity).update(id, {
            status: 'completed',
            candidatesJson: '{"candidates":[]}',
            finishedAt: BASE_TIME,
        });
    }

    const inactiveBefore = new Date('2030-01-01T00:00:00.000Z');
    assert.deepEqual(await jobs.listInactiveConversationKeys(inactiveBefore, 10), []);
    assert.deepEqual(
        (await jobs.listConversationTurns(conversationKey, 10)).map(({id}) => id),
        [current.id],
    );

    const second = enqueueInput('observation-consolidation-second-turn', {
        ...turnEvidence(502),
        id: randomUUID(),
        curatorVersion: MEMORY_CURATOR_VERSION,
        sourceRunId: 502,
        conversationKey,
    });
    await jobs.insertQueued(second);
    await dataSource.getRepository(MemoryFormationJobEntity).update(second.id, {
        status: 'completed',
        candidatesJson: '{"candidates":[]}',
        finishedAt: BASE_TIME,
    });

    const turns = await jobs.listConversationTurns(conversationKey, 10);
    assert.deepEqual(new Set(turns.map(({id}) => id)), new Set([current.id, second.id]));
    assert.deepEqual(await jobs.listInactiveConversationKeys(inactiveBefore, 10), [conversationKey]);
    assert.deepEqual(
        new Set(buildMemoryFormationConsolidationMaterial(turns)?.sourceJobIds),
        new Set([current.id, second.id]),
    );

    await jobs.insertQueued(enqueueInput('observation-consolidation-old-lineage-cover', {
        id: randomUUID(),
        jobKind: 'consolidation',
        curatorVersion: MEMORY_CURATOR_VERSION,
        sourceRunId: second.sourceRunId,
        conversationKey,
        sourceTurnJobIds: [old.id, second.id],
    }));
    assert.equal(
        await jobs.hasConsolidationCovering(
            conversationKey,
            [current.id, second.id],
        ),
        true,
    );
});

void test('a technically deferred job remains durable and becomes claimable at availableAt', async () => {
    const availableAt = new Date(BASE_TIME.getTime() + 60_000);
    const input = enqueueInput('observation-deferred', {
        sourceRunId: 145,
        status: 'deferred',
        availableAt,
    });
    await jobs.insertQueued(input);

    assert.equal((await jobs.findById(input.id))?.status, 'deferred');
    assert.deepEqual(await jobs.findAdmissionStateBySourceRunId(145), {
        status: 'deferred',
        availableAt,
    });
    assert.deepEqual(await claimAt(new Date(availableAt.getTime() - 1)), []);
    const [claimed] = await claimAt(availableAt);
    assert.ok(claimed);
    assert.equal(claimed.job.id, input.id);
    assert.equal(claimed.job.status, 'running');
    assert.equal(
        (await jobs.findAdmissionStateBySourceRunId(145))?.status,
        'running',
    );
});

void test('a staged publication plan and receipt survive reclaim and drive terminal audit', async () => {
    const input = enqueueInput('observation-staged-publication');
    await jobs.insertQueued(input);
    const [first] = await claimAt(BASE_TIME);
    assert.ok(first);
    const plan = publicationPlan();

    await settleRequiredPhases(first.lease, first.job.jobKind, BASE_TIME);
    await jobs.stagePublication(first.lease, plan, BASE_TIME);
    const stagedPhaseTelemetry = (await jobs.findById(input.id))?.phaseTelemetry;
    assert.equal(
        (await jobs.findById(input.id))?.publicationReceiptJson,
        null,
    );
    assert.equal(
        (await jobs.findById(input.id))?.candidatesJson,
        null,
        'staging must not masquerade as terminal audit',
    );
    assert.equal(await jobs.fail(first.lease, {
        code: 'simulated_crash',
        message: 'Retry after a staged plan.',
        retryable: true,
    }, BASE_TIME), 'deferred');

    const retryAt = new Date(BASE_TIME.getTime() + MEMORY_FORMATION_RETRY_BACKOFF_MS[0]);
    const [reclaimed] = await claimAt(retryAt);
    assert.ok(reclaimed);
    assert.ok(reclaimed.job.publicationPlanJson);
    assert.deepEqual(reclaimed.job.phaseTelemetry, stagedPhaseTelemetry);
    await jobs.recordPublicationReceipt(reclaimed.lease, {
        version: 1,
        entryCount: 2,
        invalidatedCount: 1,
        blockedCount: 0,
    }, retryAt);
    const staged = await jobs.findById(input.id);
    assert.ok(staged?.publicationReceiptJson);
    await jobs.completeStagedPublication(
        reclaimed.lease,
        reclaimed.job.publicationPlanJson,
        staged.publicationReceiptJson,
        new Date(retryAt.getTime() + 1),
    );

    const completed = await jobs.findById(input.id);
    assert.equal(completed?.status, 'completed');
    assert.equal(completed?.candidatesJson, JSON.stringify(plan.extracted));
    assert.equal(completed?.decisionsJson, JSON.stringify(plan.decisions));
    assert.equal(completed?.publishedEntryCount, 2);
});

void test('retry admission follows the deterministic capped backoff and stops at five attempts', async () => {
    const input = enqueueInput('observation-retries');
    await jobs.insertQueued(input);
    let availableAt = input.availableAt;

    for (let attempt = 1; attempt <= 5; attempt += 1) {
        const [claimed] = await claimAt(availableAt);
        assert.ok(claimed);
        assert.equal(claimed.lease.attempt, attempt);
        const result = await jobs.fail(claimed.lease, {
            code: 'temporary_provider_error',
            message: 'Temporary provider failure.',
            retryable: true,
        }, availableAt);

        if (attempt === 5) {
            assert.equal(result, 'failed');
            assert.equal((await jobs.findById(input.id))?.finishedAt?.toISOString(), availableAt.toISOString());
            break;
        }

        assert.equal(result, 'deferred');
        const expectedDelay = MEMORY_FORMATION_RETRY_BACKOFF_MS[attempt - 1];
        assert.ok(expectedDelay !== undefined);
        const expectedAvailableAt = new Date(availableAt.getTime() + expectedDelay);
        const deferred = await jobs.findById(input.id);
        assert.equal(deferred?.status, 'deferred');
        assert.equal(deferred?.availableAt.toISOString(), expectedAvailableAt.toISOString());
        assert.deepEqual(
            await claimAt(new Date(expectedAvailableAt.getTime() - 1)),
            [],
        );
        availableAt = expectedAvailableAt;
    }

    assert.deepEqual(await claimAt(new Date(availableAt.getTime() + 1)), []);
});

void test('staged publication recovery does not consume or exhaust the model attempt budget', async () => {
    const input = enqueueInput('observation-staged-retry-budget');
    await jobs.insertQueued(input);
    let availableAt = input.availableAt;

    for (let attempt = 1; attempt < 5; attempt += 1) {
        const [claimed] = await claimAt(availableAt);
        assert.ok(claimed);
        assert.equal(await jobs.fail(claimed.lease, {
            code: 'temporary_model_error',
            message: 'Retry the model phase.',
            retryable: true,
        }, availableAt), 'deferred');
        const queued = await jobs.findById(input.id);
        assert.ok(queued);
        availableAt = queued.availableAt;
    }

    const [fifth] = await claimAt(availableAt);
    assert.ok(fifth);
    assert.equal(fifth.lease.attempt, 5);
    await settleRequiredPhases(fifth.lease, fifth.job.jobKind, availableAt);
    await jobs.stagePublication(fifth.lease, publicationPlan(), availableAt);
    assert.equal(await jobs.fail(fifth.lease, {
        code: 'publication_interrupted',
        message: 'Retry the already staged publication.',
        retryable: true,
    }, availableAt), 'deferred');

    const queued = await jobs.findById(input.id);
    assert.ok(queued);
    const [reclaimed] = await claimAt(queued.availableAt);
    assert.ok(reclaimed);
    assert.equal(reclaimed.job.attempts, 5);
    assert.equal(reclaimed.lease.attempt, 5);
    assert.equal(reclaimed.job.publicationPlanJson, queued.publicationPlanJson);
});

void test('staged publication retries back off by lease epoch without consuming attempts', async () => {
    const input = enqueueInput('observation-staged-retry-backoff');
    await jobs.insertQueued(input);
    let now = input.availableAt;
    let [claimed] = await claimAt(now);
    assert.ok(claimed);
    await settleRequiredPhases(claimed.lease, claimed.job.jobKind, now);
    await jobs.stagePublication(claimed.lease, publicationPlan(), now);

    for (const [index, expectedDelay] of MEMORY_FORMATION_RETRY_BACKOFF_MS.entries()) {
        assert.equal(await jobs.fail(claimed.lease, {
            code: 'publication_unavailable',
            message: 'Retry the immutable plan.',
            retryable: true,
        }, now), 'deferred');
        const queued = await jobs.findById(input.id);
        assert.ok(queued);
        const expectedAt = new Date(now.getTime() + expectedDelay);
        assert.equal(queued.availableAt.toISOString(), expectedAt.toISOString());
        assert.equal(queued.attempts, 1);
        if (index === MEMORY_FORMATION_RETRY_BACKOFF_MS.length - 1) break;
        now = expectedAt;
        [claimed] = await claimAt(now);
        assert.ok(claimed);
        assert.equal(claimed.lease.attempt, 1);
        assert.equal(claimed.lease.leaseEpoch, index + 2);
    }
});

void test('an expired fifth pre-plan attempt is terminalized and cannot starve its successor', async () => {
    const firstId = '00000000-0000-4000-8000-000000000011';
    const secondId = '00000000-0000-4000-8000-000000000012';
    await jobs.insertQueued(enqueueInput('observation-exhausted-predecessor', {id: firstId}));
    await jobs.insertQueued(enqueueInput('observation-after-exhausted', {id: secondId}));
    let availableAt = BASE_TIME;

    for (let attempt = 1; attempt < 5; attempt += 1) {
        const [claimed] = await claimAt(availableAt);
        assert.ok(claimed);
        assert.equal(claimed.job.id, firstId);
        assert.equal(await jobs.fail(claimed.lease, {
            code: 'temporary_model_error',
            message: 'Retry model work.',
            retryable: true,
        }, availableAt), 'deferred');
        const queued = await jobs.findById(firstId);
        assert.ok(queued);
        availableAt = queued.availableAt;
    }

    const [fifth] = await claimAt(availableAt);
    assert.ok(fifth);
    assert.equal(fifth.job.id, firstId);
    assert.equal(fifth.lease.attempt, 5);
    const recoveryAt = new Date(fifth.lease.leaseExpiresAt.getTime() + 1);
    const [successor] = await claimAt(recoveryAt);
    assert.ok(successor);
    assert.equal(successor.job.id, secondId);
    const exhausted = await jobs.findById(firstId);
    assert.equal(exhausted?.status, 'failed');
    assert.equal(exhausted?.errorCode, 'memory_formation_attempts_exhausted');
    assert.equal(exhausted?.finishedAt?.toISOString(), recoveryAt.toISOString());
});

void test('staged publication survives its admission TTL until commit recovery settles', async () => {
    const input = enqueueInput('observation-staged-past-ttl');
    await jobs.insertQueued(input);
    await dataSource.getRepository(MemoryFormationJobEntity).update(input.id, {
        expiresAt: new Date(BASE_TIME.getTime() + 1_000),
    });
    const [first] = await claimAt(BASE_TIME);
    assert.ok(first);
    const plan = publicationPlan();
    await settleRequiredPhases(first.lease, first.job.jobKind, BASE_TIME);
    await jobs.stagePublication(first.lease, plan, BASE_TIME);

    const reclaimAt = new Date(BASE_TIME.getTime() + 120_001);
    assert.equal(await jobs.cleanupExpired(reclaimAt, 100), 0);
    const [reclaimed] = await claimAt(reclaimAt);
    assert.ok(reclaimed);
    assert.equal(reclaimed.job.id, input.id);
    assert.equal(reclaimed.lease.attempt, 1);
    await jobs.recordPublicationReceipt(reclaimed.lease, {
        version: 1,
        entryCount: 0,
        invalidatedCount: 0,
        blockedCount: 0,
    }, reclaimAt);
    const withReceipt = await jobs.findById(input.id);
    assert.ok(withReceipt?.publicationPlanJson);
    assert.ok(withReceipt.publicationReceiptJson);
    await jobs.completeStagedPublication(
        reclaimed.lease,
        withReceipt.publicationPlanJson,
        withReceipt.publicationReceiptJson,
        new Date(reclaimAt.getTime() + 1),
    );
    assert.equal((await jobs.findById(input.id))?.status, 'completed');
});

void test('an earlier staged job fences later publications for the same principal', async () => {
    const firstId = '00000000-0000-4000-8000-000000000001';
    const secondId = '00000000-0000-4000-8000-000000000002';
    await jobs.insertQueued(enqueueInput('observation-principal-first', {id: firstId}));
    await jobs.insertQueued(enqueueInput('observation-principal-second', {id: secondId}));

    const [first, unexpected] = await claimAt(BASE_TIME);
    assert.ok(first);
    assert.equal(first.job.id, firstId);
    assert.equal(unexpected, undefined, 'the later job must not overtake its predecessor');
    const plan = publicationPlan();
    await settleRequiredPhases(first.lease, first.job.jobKind, BASE_TIME);
    await jobs.stagePublication(first.lease, plan, BASE_TIME);

    const reclaimAt = new Date(BASE_TIME.getTime() + 120_001);
    const [reclaimed, overtook] = await claimAt(reclaimAt);
    assert.ok(reclaimed);
    assert.equal(reclaimed.job.id, firstId);
    assert.equal(reclaimed.lease.attempt, 1);
    assert.equal(overtook, undefined, 'the later job must remain fenced during A replay');
    await jobs.recordPublicationReceipt(reclaimed.lease, {
        version: 1,
        entryCount: 0,
        invalidatedCount: 0,
        blockedCount: 0,
    }, reclaimAt);
    const staged = await jobs.findById(firstId);
    assert.ok(staged?.publicationPlanJson);
    assert.ok(staged.publicationReceiptJson);
    await jobs.completeStagedPublication(
        reclaimed.lease,
        staged.publicationPlanJson,
        staged.publicationReceiptJson,
        reclaimAt,
    );

    const [second] = await claimAt(reclaimAt);
    assert.ok(second);
    assert.equal(second.job.id, secondId);
});

void test('overlapping consolidations are serialized by conversation across users', async () => {
    const firstId = '00000000-0000-4000-8000-000000000021';
    const secondId = '00000000-0000-4000-8000-000000000022';
    const sourceTurnIds = [
        '00000000-0000-4000-8000-000000000031',
        '00000000-0000-4000-8000-000000000032',
        '00000000-0000-4000-8000-000000000033',
    ] as const;
    const conversationKey = `sha256:${'b'.repeat(64)}`;
    await jobs.insertQueued(enqueueInput('observation-consolidation-first', {
        id: firstId,
        jobKind: 'consolidation',
        sourceRunId: 10,
        conversationKey,
        sourceTurnJobIds: sourceTurnIds.slice(0, 2),
        requestingUserId: 'user-a',
        credentialOwnerUserId: 'user-a',
    }));
    await jobs.insertQueued(enqueueInput('observation-consolidation-second', {
        id: secondId,
        jobKind: 'consolidation',
        sourceRunId: 11,
        conversationKey,
        sourceTurnJobIds: [...sourceTurnIds],
        requestingUserId: 'user-b',
        credentialOwnerUserId: 'user-b',
    }));

    const [first, overtookInBatch] = await claimAt(BASE_TIME);
    assert.ok(first);
    assert.equal(first.job.id, firstId);
    assert.equal(first.job.requestingUserId, 'user-a');
    assert.deepEqual(first.job.sourceTurnJobIds, sourceTurnIds.slice(0, 2));
    assert.equal(
        overtookInBatch,
        undefined,
        'one claim batch must not publish overlapping conversation snapshots concurrently',
    );
    assert.deepEqual(
        await jobs.claimBatch({
            leaseOwnerId: 'other-worker',
            now: BASE_TIME,
            limit: 10,
            leaseMs: 120_000,
        }),
        [],
        'a different requesting user must remain fenced while its predecessor is running',
    );

    await settlePrimaryPhase(first.lease, first.job.jobKind, BASE_TIME);
    await jobs.complete(first.lease, {
        candidatesJson: '{"candidates":[]}',
        decisionsJson: '{"decisions":[]}',
        publishedEntryCount: 0,
    }, BASE_TIME);
    const [second, duplicate] = await jobs.claimBatch({
        leaseOwnerId: 'other-worker',
        now: BASE_TIME,
        limit: 10,
        leaseMs: 120_000,
    });
    assert.ok(second);
    assert.equal(second.job.id, secondId);
    assert.equal(second.job.requestingUserId, 'user-b');
    assert.deepEqual(second.job.sourceTurnJobIds, sourceTurnIds);
    assert.equal(duplicate, undefined);
});

void test('a consolidation waits for conversation turns owned by another user', async () => {
    const turnId = '00000000-0000-4000-8000-000000000041';
    const consolidationId = '00000000-0000-4000-8000-000000000042';
    const conversationKey = `sha256:${'c'.repeat(64)}`;
    await jobs.insertQueued(enqueueInput('observation-cross-user-source-turn', {
        id: turnId,
        sourceRunId: 20,
        conversationKey,
        requestingUserId: 'source-user',
        credentialOwnerUserId: 'source-user',
    }));
    await jobs.insertQueued(enqueueInput('observation-cross-user-consolidation', {
        id: consolidationId,
        jobKind: 'consolidation',
        sourceRunId: 21,
        conversationKey,
        sourceTurnJobIds: [
            turnId,
            '00000000-0000-4000-8000-000000000043',
        ],
        requestingUserId: 'consolidation-user',
        credentialOwnerUserId: 'consolidation-user',
    }));

    const [turn, prematureConsolidation] = await claimAt(BASE_TIME);
    assert.ok(turn);
    assert.equal(turn.job.id, turnId);
    assert.equal(prematureConsolidation, undefined);
    assert.deepEqual(
        await jobs.claimBatch({
            leaseOwnerId: 'other-worker',
            now: BASE_TIME,
            limit: 10,
            leaseMs: 120_000,
        }),
        [],
        'a different requestingUserId must not let consolidation overtake a source turn',
    );

    await settlePrimaryPhase(turn.lease, turn.job.jobKind, BASE_TIME);
    await jobs.complete(turn.lease, {
        candidatesJson: '{"candidates":[]}',
        decisionsJson: '{"decisions":[]}',
        publishedEntryCount: 0,
    }, BASE_TIME);
    const [consolidation] = await jobs.claimBatch({
        leaseOwnerId: 'other-worker',
        now: BASE_TIME,
        limit: 10,
        leaseMs: 120_000,
    });
    assert.ok(consolidation);
    assert.equal(consolidation.job.id, consolidationId);
    assert.equal(consolidation.job.requestingUserId, 'consolidation-user');
});

void test('cleanup never drops waiting or running jobs and removes only expired terminal jobs', async () => {
    const input = enqueueInput('observation-cleanup');
    await jobs.insertQueued(input);
    await dataSource.getRepository(MemoryFormationJobEntity).update(input.id, {
        expiresAt: new Date(BASE_TIME.getTime() - 1),
    });
    assert.equal(await jobs.cleanupExpired(BASE_TIME, 100), 0);
    const [claimed] = await claimAt(BASE_TIME);
    assert.ok(claimed);

    assert.equal(await jobs.cleanupExpired(new Date(BASE_TIME.getTime() + 120_001), 100), 0);
    assert.ok(await jobs.findById(input.id));
    const [reclaimed] = await claimAt(new Date(BASE_TIME.getTime() + 120_001));
    assert.ok(reclaimed);
    await jobs.fail(reclaimed.lease, {
        code: 'permanent',
        message: 'Permanent failure.',
        retryable: false,
    }, new Date(BASE_TIME.getTime() + 120_001));
    await dataSource.getRepository(MemoryFormationJobEntity).update(input.id, {
        expiresAt: BASE_TIME,
    });
    assert.equal(await jobs.cleanupExpired(new Date(BASE_TIME.getTime() + 120_002), 100), 1);
    assert.equal(await jobs.findById(input.id), null);
});

function enqueueInput(
    observationKey: string,
    overrides: Partial<MemoryFormationEnqueueInput> = {},
): MemoryFormationEnqueueInput {
    const sourceContent = 'Remember releases on Tuesdays.';
    const sourceBytes = Buffer.byteLength(sourceContent, 'utf8');
    return {
        id: randomUUID(),
        jobKind: 'turn',
        observationKey,
        curatorVersion: 'memory-curator-v7',
        extractionModel: 'gpt-test-fast',
        reconcileModel: 'gpt-test-cheap',
        sourceRunId: 1,
        sourceAgentName: 'assistant',
        formationPolicy: {version: 1, enabled: true, entities: null, maxImportance: 1},
        teamId: 'team-1',
        conversationKey: null,
        sourceTurnJobIds: [],
        sourceWorkflowRunId: null,
        sourceWorkflowNodeId: null,
        sourceWorkflowStepAttemptId: null,
        sourceMaterial: {
            version: 1,
            messages: [{
                role: 'user',
                content: sourceContent,
                evidenceRefs: [],
                truncated: false,
            }],
            originalBytes: sourceBytes,
            storedBytes: sourceBytes,
            truncated: false,
        },
        source: {
            provider: 'openai',
            model: 'gpt-test',
            reasoningEffort: 'medium',
            llmParameters: null,
        },
        requestingUserId: 'user-1',
        credentialOwnerUserId: 'user-1',
        credentialSource: 'personal',
        memoryDefinitionDigest: DIGEST,
        status: 'queued',
        availableAt: BASE_TIME,
        ...overrides,
    };
}

function turnEvidence(sourceRunId: number): Partial<MemoryFormationEnqueueInput> {
    const content = `Remember source run ${String(sourceRunId)}.`;
    const bytes = Buffer.byteLength(content, 'utf8');
    return {
        sourceMaterial: {
            version: 1,
            messages: [{
                role: 'user',
                content,
                evidenceRefs: ['source:r1'],
                truncated: false,
            }],
            originalBytes: bytes,
            storedBytes: bytes,
            truncated: false,
        },
        evidenceRegistry: {
            version: 1,
            entries: [{
                kind: 'agent_run',
                ref: 'source:r1',
                runId: String(sourceRunId),
                agentName: 'assistant',
            }],
        },
    };
}

async function settleRequiredPhases(
    lease: MemoryFormationLease,
    jobKind: 'turn' | 'consolidation',
    now: Date,
): Promise<void> {
    for (const [index, phase] of [
        jobKind === 'turn' ? 'extraction' as const : 'consolidation' as const,
        'reconciliation' as const,
    ].entries()) {
        const phaseNow = new Date(now.getTime() + index);
        await jobs.startPhase(lease, {
            phase,
            provider: 'openai',
            model: phase === 'reconciliation' ? 'gpt-test-cheap' : 'gpt-test-fast',
        }, phaseNow);
        await jobs.settlePhase(lease, {
            phase,
            status: 'completed',
            tokens: phase === 'reconciliation'
                ? {input: 0, cachedInput: 0, output: 0}
                : {input: 1, cachedInput: 0, output: 1},
            tokenUsageComplete: true,
            modelCallCount: phase === 'reconciliation' ? 0 : 1,
            modelCallCountComplete: true,
            repairCount: 0,
            errorCode: null,
        }, phaseNow);
    }
}

async function settlePrimaryPhase(
    lease: MemoryFormationLease,
    jobKind: 'turn' | 'consolidation',
    now: Date,
): Promise<void> {
    const phase = jobKind === 'turn' ? 'extraction' : 'consolidation';
    await jobs.startPhase(lease, {
        phase,
        provider: 'openai',
        model: 'gpt-test-fast',
    }, now);
    await jobs.settlePhase(lease, {
        phase,
        status: 'completed',
        tokens: {input: 1, cachedInput: 0, output: 1},
        tokenUsageComplete: true,
        modelCallCount: 1,
        modelCallCountComplete: true,
        repairCount: 0,
        errorCode: null,
    }, now);
}

function publicationPlan(): MemoryFormationPublicationPlan {
    return {
        version: 2,
        extracted: {candidates: []},
        decisions: {decisions: []},
        candidateCount: 0,
        droppedCandidateCount: 0,
        execution: {
            memoryDefinitionDigest: DIGEST,
            operationId: `sha256:${'e'.repeat(64)}`,
            request: {
                candidates: [],
                targets: {},
                invalidate: [],
                intent: {
                    trustTier: 'observed',
                    confidence: 0.6,
                    importance: 0.5,
                    observedAt: BASE_TIME.toISOString(),
                },
                invalidatedAt: BASE_TIME.toISOString(),
            },
            records: [],
        },
    };
}

function injectPhaseUpdateAfterClaimSelection(
    repositoryUnderTest: MemoryFormationJobRepository,
    jobId: string,
    phaseTelemetryJson: string,
): void {
    type RepositoryAccess = {
        repository(manager?: EntityManager): Repository<MemoryFormationJobEntity>;
    };
    const access = repositoryUnderTest as unknown as RepositoryAccess;
    const originalRepository = access.repository.bind(repositoryUnderTest);
    const patched = new WeakSet<Repository<MemoryFormationJobEntity>>();
    let injected = false;
    access.repository = (manager?: EntityManager) => {
        const repository = originalRepository(manager);
        if (manager === undefined || patched.has(repository)) return repository;
        patched.add(repository);
        const createQueryBuilder = repository.createQueryBuilder.bind(repository);
        repository.createQueryBuilder = ((alias?: string) => {
            const builder = createQueryBuilder(alias);
            if (alias !== 'job') return builder;
            const getMany = builder.getMany.bind(builder);
            builder.getMany = async () => {
                const rows = await getMany();
                if (injected || !rows.some((row) => row.id === jobId)) return rows;
                injected = true;
                await createQueryBuilder()
                    .update(MemoryFormationJobEntity)
                    .set({phaseTelemetryJson})
                    .where('id = :jobId', {jobId})
                    .execute();
                return rows;
            };
            return builder;
        }) as typeof repository.createQueryBuilder;
        return repository;
    };
}

function claimAt(now: Date) {
    return jobs.claimBatch({
        leaseOwnerId: 'test-worker',
        now,
        limit: 10,
        leaseMs: 120_000,
    });
}
