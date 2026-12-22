import assert from 'node:assert/strict';
import test from 'node:test';
import {
    EvalFormationByJobResponseSchema,
    EvalFormationDrainJobSchema,
    EvalFormationResponseSchema,
    type EvalFormationByJobResponse,
    type EvalFormationResponse,
} from '../src/contracts';
import {
    FormationJobMonitor,
    type FormationStatusClient,
} from '../src/formation';

const NOW = '2026-08-31T09:11:02.455Z';
const LATER = '2026-08-31T09:11:03.955Z';

void test('formation monitor returns decrypted HTTP audit fields for a completed job', async () => {
    const terminal = completedResponse();
    const discovery = EvalFormationResponseSchema.parse({
        ...terminal,
        phases: terminal.phases.map((phase) => ({...phase, modelCallCount: 99})),
    });
    const monitor = new FormationJobMonitor({
        async formation() {
            return discovery;
        },
        async formationJob() {
            return exactResponse(terminal);
        },
    }, 1);

    const result = await monitor.waitForCompletion(42, 100);

    assert.equal(result.status, 'completed');
    if (result.status !== 'completed') return;
    assert.equal(result.jobId, '00000000-0000-4000-8000-000000000042');
    assert.equal(result.evidenceRegistry?.entries[0]?.ref, 'source:m1');
    const evidence = result.evidenceRegistry?.entries[0];
    assert.equal(
        evidence?.kind === 'message' ? evidence.author?.timezone : undefined,
        'Europe/Nicosia',
    );
    assert.equal(result.candidates?.[0]?.subjectRefs[0], 'subject:a1');
    assert.deepEqual(result.decisionCounts, {ADD: 1, UPDATE: 0, NOOP: 0, INVALIDATE: 0});
    assert.deepEqual(result.records, [{ref: 'fact-1', action: 'ADD', outcome: 'added'}]);
    assert.equal(result.phases[0]?.modelCallCount, 2);
    assert.equal(result.phases[0]?.modelCallCountComplete, true);
    assert.equal(result.phases[0]?.repairCount, 1);
    assert.equal(result.durationMs, 1_500);
});

void test('formation monitor treats missing with skipped admission as a terminal audit result', async () => {
    const response = EvalFormationResponseSchema.parse({
        status: 'missing',
        sourceRunId: 42,
        admission: {
            status: 'skipped',
            reason: 'agent_disabled',
            recordedAt: NOW,
            availableAt: null,
        },
        phases: [],
    });
    const monitor = new FormationJobMonitor(clientReturning(response), 1);

    const result = await monitor.waitForCompletion(42, 100);

    assert.equal(result.status, 'skipped');
    if (result.status !== 'skipped') return;
    assert.equal(result.skipReason, 'agent_disabled');
    assert.equal(result.extractedCandidates, 0);
    assert.deepEqual(result.records, []);
});

void test('formation monitor polls an initially missing job through completion', async () => {
    const responses: EvalFormationResponse[] = [
        EvalFormationResponseSchema.parse({
            status: 'missing',
            sourceRunId: 42,
            admission: null,
            phases: [],
        }),
        completedResponse(),
    ];
    const monitor = new FormationJobMonitor({
        async formation() {
            const response = responses.shift();
            if (response === undefined) throw new Error('unexpected extra poll');
            return response;
        },
        async formationJob() {
            return exactResponse(completedResponse());
        },
    }, 1);

    assert.equal((await monitor.waitForCompletion(42, 100)).status, 'completed');
});

void test('formation monitor returns the complete terminal HTTP audit for failed jobs', async () => {
    const failed = EvalFormationResponseSchema.parse({
        ...completedResponse(),
        status: 'failed',
        errorCode: 'CURATOR_FAILED',
        errorMessage: 'bad output',
    });
    const monitor = new FormationJobMonitor(clientReturning(failed), 1);

    const result = await monitor.waitForCompletion(42, 100);

    assert.equal(result.status, 'failed');
    if (result.status !== 'failed') return;
    assert.equal(result.jobId, '00000000-0000-4000-8000-000000000042');
    assert.equal(result.errorCode, 'CURATOR_FAILED');
    assert.equal(result.errorMessage, 'bad output');
    assert.equal(result.finishedAt, LATER);
    assert.equal(result.extractedCandidates, 1);
    assert.deepEqual(result.decisionCounts, {ADD: 1, UPDATE: 0, NOOP: 0, INVALIDATE: 0});
    assert.equal(result.phases[0]?.modelCallCount, 2);
    assert.equal(result.phases[0]?.repairCount, 1);
});

void test('completed exact audit permits a later publication-only lease epoch', () => {
    const completed = exactResponse(completedResponse());
    assert.equal(completed.status, 'completed');
    assert.doesNotThrow(() => EvalFormationByJobResponseSchema.parse({
        ...completed,
        leaseEpoch: completed.leaseEpoch + 1,
    }));
    assert.equal(EvalFormationByJobResponseSchema.safeParse({
        ...completed,
        leaseEpoch: completed.leaseEpoch + 1,
        phases: [...completed.phases, {
            jobId: completed.jobId,
            jobKind: 'turn',
            attempt: completed.attempts,
            leaseEpoch: completed.leaseEpoch + 1,
            phase: 'extraction',
            status: 'started',
            provider: 'openai',
            model: completed.extractionModel,
            tokens: {input: null, cachedInput: null, output: null},
            tokenUsageComplete: false,
            modelCallCount: 0,
            modelCallCountComplete: false,
            repairCount: 0,
            startedAt: LATER,
            finishedAt: null,
            durationMs: null,
            errorCode: null,
        }],
    }).success, false);
});

void test('formation endpoint error diagnostics are bounded before artifact persistence', () => {
    const responseWithoutCallCompleteness = {
        ...completedResponse(),
        phases: completedResponse().phases.map((phase) => {
            const legacyPhase: Partial<typeof phase> = {...phase};
            delete legacyPhase.modelCallCountComplete;
            return legacyPhase;
        }),
    };
    assert.equal(
        EvalFormationResponseSchema.safeParse(responseWithoutCallCompleteness).success,
        false,
    );
    assert.equal(EvalFormationResponseSchema.safeParse({
        ...completedResponse(),
        status: 'failed',
        errorCode: 'x'.repeat(129),
        errorMessage: 'failure',
    }).success, false);
    assert.equal(EvalFormationResponseSchema.safeParse({
        ...completedResponse(),
        status: 'failed',
        errorCode: 'curator_failed',
        errorMessage: 'x'.repeat(2_001),
    }).success, false);
    assert.equal(EvalFormationDrainJobSchema.safeParse({
        jobId: '00000000-0000-4000-8000-000000000042',
        sourceRunId: 42,
        conversationKey: `sha256:${'a'.repeat(64)}`,
        sourceTurnJobIds: [
            '00000000-0000-4000-8000-000000000001',
            '00000000-0000-4000-8000-000000000002',
        ],
        status: 'failed',
        consolidationModel: 'consolidation-model',
        reconcileModel: 'reconciliation-model',
        sourceModel: 'source-model',
        attempts: 1,
        publishedEntryCount: null,
        errorCode: 'x'.repeat(129),
        createdAt: NOW,
        finishedAt: LATER,
    }).success, false);
    const failedExact = exactResponse(EvalFormationResponseSchema.parse({
        ...completedResponse(),
        status: 'failed',
        errorCode: 'curator_failed',
        errorMessage: 'failure',
    }));
    assert.equal(EvalFormationByJobResponseSchema.safeParse({
        ...failedExact,
        errorCode: 'x'.repeat(129),
    }).success, false);
    assert.equal(EvalFormationByJobResponseSchema.safeParse({
        ...failedExact,
        errorMessage: 'x'.repeat(2_001),
    }).success, false);
    if (failedExact.status === 'missing') return;
    const failedPhase = failedExact.phases[0];
    assert.ok(failedPhase);
    assert.equal(EvalFormationByJobResponseSchema.safeParse({
        ...failedExact,
        phases: Array.from({length: 11}, (_, index) => ({
            ...failedPhase,
            leaseEpoch: index + 1,
        })),
    }).success, false);
});

function clientReturning(response: EvalFormationResponse): FormationStatusClient {
    return {
        async formation(sourceRunId) {
            assert.equal(sourceRunId, response.sourceRunId);
            return response;
        },
        async formationJob(jobId) {
            const exact = exactResponse(response);
            assert.equal(jobId, exact.jobId);
            return exact;
        },
    };
}

function exactResponse(response: EvalFormationResponse): EvalFormationByJobResponse {
    if (response.status === 'missing') {
        return EvalFormationByJobResponseSchema.parse({
            status: 'missing',
            jobId: '00000000-0000-4000-8000-000000000042',
        });
    }
    const failed = response.status === 'failed';
    const phase = (
        name: 'extraction' | 'reconciliation',
        status: 'completed' | 'failed',
    ) => ({
        jobId: response.jobId,
        jobKind: 'turn' as const,
        attempt: 1,
        leaseEpoch: 1,
        phase: name,
        status,
        provider: 'openai',
        model: 'gpt-5.6-sol',
        tokens: {input: 100, cachedInput: 20, output: 10},
        tokenUsageComplete: true,
        modelCallCount: name === 'extraction' ? 2 : 1,
        modelCallCountComplete: true,
        repairCount: name === 'extraction' ? 1 : 0,
        startedAt: NOW,
        finishedAt: LATER,
        durationMs: 500,
        errorCode: status === 'failed' ? 'CURATOR_FAILED' : null,
    });
    return EvalFormationByJobResponseSchema.parse({
        status: response.status,
        jobId: response.jobId,
        jobKind: 'turn',
        sourceRunId: response.sourceRunId,
        conversationKey: `sha256:${'c'.repeat(64)}`,
        sourceTurnJobIds: [],
        curatorVersion: response.curatorVersion,
        extractionModel: 'gpt-5.6-sol',
        consolidationModel: null,
        reconcileModel: response.reconcileModel,
        sourceModel: response.sourceModel,
        sourceReasoningEffort: response.sourceReasoningEffort,
        memoryDefinitionDigest: response.memoryDefinitionDigest,
        attempts: response.attempts,
        leaseEpoch: 1,
        evidenceRegistry: response.evidenceRegistry,
        candidates: response.candidates,
        decisions: response.decisions,
        records: response.records,
        publishedEntryCount: response.publishedEntryCount,
        errorCode: failed ? response.errorCode : null,
        errorMessage: failed ? response.errorMessage : null,
        errorAt: failed ? LATER : null,
        startedAt: response.startedAt,
        finishedAt: response.finishedAt,
        createdAt: NOW,
        updatedAt: LATER,
        admission: response.admission,
        phaseAuditComplete: true,
        phasesTruncated: false,
        phases: failed
            ? [phase('extraction', 'failed')]
            : [phase('extraction', 'completed'), phase('reconciliation', 'completed')],
    });
}

function completedResponse(): EvalFormationResponse {
    return EvalFormationResponseSchema.parse({
        status: 'completed',
        jobId: '00000000-0000-4000-8000-000000000042',
        sourceRunId: 42,
        curatorVersion: 'formation-v2',
        reconcileModel: 'gpt-5.6-sol',
        sourceModel: 'gpt-5.6-sol',
        sourceReasoningEffort: 'high',
        memoryDefinitionDigest: `sha256:${'a'.repeat(64)}`,
        attempts: 1,
        evidenceRegistry: {
            version: 1,
            entries: [{
                kind: 'message',
                ref: 'source:m1',
                sourceType: 'longmemeval',
                sessionId: 'session-1',
                messageId: 'message-1',
                sessionNumber: 1,
                messageNumber: 1,
                role: 'user',
                observedAt: NOW,
                contentDigest: `sha256:${'b'.repeat(64)}`,
                author: {
                    ref: 'subject:a1',
                    platform: 'longmemeval',
                    externalId: 'user-1',
                    canonicalUserId: 'user-1',
                    timezone: 'Europe/Nicosia',
                },
            }],
        },
        candidates: [{
            ref: 'fact-1',
            entity: 'Fact',
            evidenceRefs: ['source:m1'],
            subjectRefs: ['subject:a1'],
            externalEvidence: [],
        }],
        decisions: [{ref: 'fact-1', action: 'ADD'}],
        records: [{ref: 'fact-1', action: 'ADD', outcome: 'added'}],
        publishedEntryCount: 1,
        errorCode: null,
        errorMessage: null,
        startedAt: NOW,
        finishedAt: LATER,
        admission: {
            status: 'admitted',
            reason: null,
            recordedAt: NOW,
            availableAt: NOW,
        },
        phases: [{
            phase: 'extraction',
            provider: 'codex',
            model: 'gpt-5.6-sol',
            tokens: {input: 100, cachedInput: 20, output: 10},
            tokenUsageComplete: true,
            modelCallCount: 2,
            modelCallCountComplete: true,
            repairCount: 1,
            durationMs: 500,
        }],
    });
}
