import assert from 'node:assert/strict';
import {afterEach, test} from 'node:test';
import {DataSource} from 'typeorm';
import {RunEntity} from '../../../src/platform/persistence/entities/run.entity';
import {
    MemoryFormationLifecycleService,
} from '../../../src/features/memory/formation/memory-formation-lifecycle.service';
import type {
    MemoryFormationAdmissionJobState,
    MemoryFormationJobRepository,
} from '../../../src/features/memory/formation/memory-formation-job.repository';
import {
    recordMemoryFormationAdmission,
    resetMemoryRunTelemetry,
} from '../../../src/features/memory/telemetry/memory-run-telemetry';
import type {AgentRunCompletionOutboxService} from '../../../src/features/agents/runtime/agent-run-completion-outbox.service';
import {MEMORY_CURATOR_VERSION} from '../../../src/features/memory/formation/memory-formation.contracts';

afterEach(() => resetMemoryRunTelemetry());

void test('a durable deferred job remains visible when process telemetry was lost', async () => {
    const availableAt = new Date('2026-09-03T12:00:00.000Z');
    const service = lifecycleService({status: 'deferred', availableAt});

    assert.deepEqual(await service.noticeForSourceRun(145), {
        status: 'deferred',
        reason: 'formation_retry',
        recordedAt: null,
        availableAt: availableAt.toISOString(),
    });
});

void test('deferred telemetry supplies a technical capacity reason while the job is deferred', async () => {
    const availableAt = new Date('2026-09-03T12:00:00.000Z');
    recordMemoryFormationAdmission(145, {
        status: 'deferred',
        reason: 'formation_capacity',
        recordedAt: '2026-09-02T12:00:00.000Z',
        availableAt: availableAt.toISOString(),
    });
    const service = lifecycleService({status: 'deferred', availableAt});

    assert.deepEqual(await service.noticeForSourceRun(145), {
        status: 'deferred',
        reason: 'formation_capacity',
        recordedAt: '2026-09-02T12:00:00.000Z',
        availableAt: availableAt.toISOString(),
    });
});

void test('a skipped admission is visible to the immediate next turn', async () => {
    recordMemoryFormationAdmission(146, {
        status: 'skipped',
        reason: 'trivial_acknowledgement',
        recordedAt: '2026-09-02T12:00:00.000Z',
        availableAt: null,
    });
    const service = lifecycleService(null);

    assert.deepEqual(await service.noticeForSourceRun(146), {
        status: 'skipped',
        reason: 'trivial_acknowledgement',
        recordedAt: '2026-09-02T12:00:00.000Z',
        availableAt: null,
    });
});

void test('a zero-writable-catalog skip remains a stable lifecycle reason', async () => {
    recordMemoryFormationAdmission(152, {
        status: 'skipped',
        reason: 'no_writable_entities',
        recordedAt: '2026-09-03T12:00:00.000Z',
        availableAt: null,
    });
    const service = lifecycleService(null);

    assert.deepEqual(await service.noticeForSourceRun(152), {
        status: 'skipped',
        reason: 'no_writable_entities',
        recordedAt: '2026-09-03T12:00:00.000Z',
        availableAt: null,
    });
});

void test('a skipped admission remains visible after process telemetry is lost', async (t) => {
    const dataSource = await new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        entities: [RunEntity],
        synchronize: true,
    }).initialize();
    t.after(() => dataSource.destroy());
    await dataSource.getRepository(RunEntity).save({
        id: 148,
        agent: 'assistant',
        provider: 'codex',
        model: 'gpt-test',
        reasoningEffort: null,
        llmCredentialOwnerUserId: null,
        llmCredentialSource: null,
        mode: 'direct',
        sessionId: null,
        issueKey: null,
        scopeSource: 'slack',
        scopeId: 'slack:C1',
        workflowRunId: null,
        workflowName: null,
        workflowNodeId: null,
        workflowStepAttemptId: null,
        executionPhase: 'source',
        rootWorkflowName: null,
        executingWorkflowName: null,
        status: 'completed',
        errorCode: null,
        errorMessage: null,
        errorAt: null,
        parentRunId: null,
        prompt: null,
        response: null,
        inputTokens: null,
        cachedInputTokens: null,
        outputTokens: null,
        totalTokens: null,
        cachedInputStatus: null,
        cachedInputSource: null,
        tokenUsageRawJson: null,
        pricingAttributionJson: null,
        promptMetadataJson: null,
        memoryFormationAdmissionStatus: 'skipped',
        memoryFormationAdmissionReason: 'trivial_acknowledgement',
        memoryFormationAdmissionRecordedAt: new Date('2026-09-02T12:00:00.000Z'),
        memoryFormationAdmissionAvailableAt: null,
    });
    resetMemoryRunTelemetry();
    const service = new MemoryFormationLifecycleService(
        {
            findAdmissionStateBySourceRunId: () => Promise.resolve(null),
        } as unknown as MemoryFormationJobRepository,
        dataSource,
    );

    assert.deepEqual(await service.noticeForSourceRun(148), {
        status: 'skipped',
        reason: 'trivial_acknowledgement',
        recordedAt: '2026-09-02T12:00:00.000Z',
        availableAt: null,
    });
});

void test('queued and running jobs are visible as pending without exposing internals', async () => {
    for (const [status, reason] of [
        ['queued', 'formation_pending'],
        ['running', 'formation_processing'],
    ] as const) {
        const service = lifecycleService({
            status,
            availableAt: new Date('2026-09-02T13:00:00.000Z'),
        });

        assert.deepEqual(await service.noticeForSourceRun(147), {
            status: 'pending',
            reason,
            recordedAt: null,
            availableAt: null,
        });
    }
});

void test('a terminal failed job is visible through a bounded safe reason', async () => {
    const service = lifecycleService({
        status: 'failed',
        availableAt: new Date('2026-09-02T13:00:00.000Z'),
    });

    assert.deepEqual(await service.noticeForSourceRun(147), {
        status: 'failed',
        reason: 'formation_failed',
        recordedAt: null,
        availableAt: null,
    });
});

void test('a current curator replacement takes precedence over obsolete job versions', async () => {
    const calls: Array<string | undefined> = [];
    const jobs = {
        findAdmissionStateBySourceRunId(
            _sourceRunId: number,
            _manager: undefined,
            curatorVersion?: string,
        ) {
            calls.push(curatorVersion);
            return Promise.resolve(curatorVersion === MEMORY_CURATOR_VERSION
                ? {
                    status: 'queued' as const,
                    availableAt: new Date('2026-09-03T12:00:00.000Z'),
                }
                : {
                    status: 'failed' as const,
                    availableAt: new Date('2026-09-03T12:00:01.000Z'),
                });
        },
    } as unknown as MemoryFormationJobRepository;
    const service = new MemoryFormationLifecycleService(jobs);

    assert.deepEqual(await service.noticeForSourceRun(151), {
        status: 'pending',
        reason: 'formation_pending',
        recordedAt: null,
        availableAt: null,
    });
    assert.deepEqual(calls, [MEMORY_CURATOR_VERSION]);
});

void test('a completed job suppresses stale process-local deferred telemetry', async () => {
    recordMemoryFormationAdmission(147, {
        status: 'deferred',
        reason: 'formation_capacity',
        recordedAt: '2026-09-02T12:00:00.000Z',
        availableAt: '2026-09-02T13:00:00.000Z',
    });
    const service = lifecycleService({
        status: 'completed',
        availableAt: new Date('2026-09-02T13:00:00.000Z'),
    });

    assert.equal(await service.noticeForSourceRun(147), null);
});

void test('a durable outbox row remains visible after process restart before a job exists', async () => {
    const createdAt = new Date('2026-09-02T12:00:00.000Z');
    const retryAt = new Date('2026-09-02T12:01:00.000Z');
    const service = lifecycleService(null, {
        findPendingState: () => Promise.resolve({
            attempts: 2,
            availableAt: retryAt,
            createdAt,
            updatedAt: new Date('2026-09-02T12:00:30.000Z'),
        }),
    } as unknown as AgentRunCompletionOutboxService);

    assert.deepEqual(await service.noticeForSourceRun(149), {
        status: 'deferred',
        reason: 'formation_retry',
        recordedAt: '2026-09-02T12:00:30.000Z',
        availableAt: retryAt.toISOString(),
    });
});

function lifecycleService(
    state: MemoryFormationAdmissionJobState | null,
    outbox?: AgentRunCompletionOutboxService,
): MemoryFormationLifecycleService {
    const jobs = {
        findAdmissionStateBySourceRunId: () => Promise.resolve(state),
    } as unknown as MemoryFormationJobRepository;
    return new MemoryFormationLifecycleService(jobs, undefined, outbox);
}
