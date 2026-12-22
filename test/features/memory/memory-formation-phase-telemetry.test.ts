import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    MemoryFormationPhaseSettlementInputSchema,
    MemoryFormationPhaseTelemetrySchema,
    emptyMemoryFormationPhaseAudit,
    startMemoryFormationPhase,
    settleMemoryFormationPhase,
    serializeMemoryFormationPhaseAudit,
} from '../../../src/features/memory/formation/memory-formation-phase-telemetry';

const TERMINAL_RECONCILIATION = {
    jobId: '00000000-0000-4000-8000-000000000001',
    jobKind: 'turn' as const,
    attempt: 1,
    leaseEpoch: 1,
    phase: 'reconciliation' as const,
    status: 'completed' as const,
    provider: 'openai',
    model: 'gpt-test',
    tokens: {input: 0, cachedInput: 0, output: 0},
    tokenUsageComplete: true,
    modelCallCount: 0,
    modelCallCountComplete: true,
    repairCount: 0,
    startedAt: '2026-09-03T08:00:00.000Z',
    finishedAt: '2026-09-03T08:00:00.001Z',
    durationMs: 1,
    errorCode: null,
};

void test('durable phase telemetry accepts an exact deterministic reconciliation zero', () => {
    assert.deepEqual(
        MemoryFormationPhaseTelemetrySchema.parse(TERMINAL_RECONCILIATION),
        TERMINAL_RECONCILIATION,
    );
});

void test('failed phase coordinates are bounded and allowlisted without weakening old telemetry', () => {
    const failed = {...TERMINAL_RECONCILIATION, status: 'failed', errorCode: 'memory_formation_reconciliation_output_invalid'};
    const issue = {path: '$.decisions[0].action', code: 'schema_invalid_value', expected: 'a declared enum or literal'};
    const parsed = MemoryFormationPhaseTelemetrySchema.parse({...failed, validationIssues: [issue]});
    assert.deepEqual(parsed.validationIssues, [issue]);
    assert.equal(MemoryFormationPhaseTelemetrySchema.parse(failed).validationIssues, undefined);
    for (const validationIssues of [
        [{...issue, message: 'raw secret'}],
        [{...issue, expected: 'raw model output'}],
        [{...issue, path: '$[raw-secret]'}],
        Array.from({length: 5}, () => issue),
    ]) assert.equal(MemoryFormationPhaseTelemetrySchema.safeParse({...failed, validationIssues}).success, false);
    assert.equal(MemoryFormationPhaseTelemetrySchema.safeParse({...TERMINAL_RECONCILIATION, validationIssues: [issue]}).success, false);
});

void test('diagnostic coordinates cannot overflow the durable audit during repeated attempts', () => {
    let audit = emptyMemoryFormationPhaseAudit();
    const issues = Array.from({length: 3}, (_, index) => ({
        path: `$.${'a'.repeat(60)}.${'b'.repeat(60)}[${index}]`,
        code: 'schema_invalid_type', expected: 'the declared field type',
    }));
    for (let attempt = 1; attempt <= 5; attempt += 1) {
        const lease = {jobId: TERMINAL_RECONCILIATION.jobId, attempt, leaseEpoch: attempt,
            leaseOwnerId: 'worker', leaseToken: 'token', leaseExpiresAt: new Date('2026-09-03T08:05:00Z')};
        for (const phase of ['extraction', 'reconciliation'] as const) {
            audit = startMemoryFormationPhase(audit, 'turn', lease, {
                phase, provider: 'p'.repeat(256), model: 'm'.repeat(256),
            }, new Date('2026-09-03T08:00:00Z'));
            assert.ok(Buffer.byteLength(serializeMemoryFormationPhaseAudit(audit)) <= 16384);
            audit = settleMemoryFormationPhase(audit, 'turn', lease, {
                phase, status: 'failed', tokens: {input: 1, cachedInput: 0, output: 1},
                tokenUsageComplete: true, modelCallCount: 1, modelCallCountComplete: true,
                repairCount: 1, errorCode: 'e'.repeat(128), validationIssues: issues,
            }, new Date('2026-09-03T08:00:01Z'));
            assert.ok(Buffer.byteLength(serializeMemoryFormationPhaseAudit(audit)) <= 16384);
        }
    }
    assert.equal(audit.phases.length, 10);
    assert.equal(audit.truncated, true);
    assert.ok(audit.phases.every((phase) => phase.status === 'failed'));
    assert.deepEqual(audit.phases[9].validationIssues, issues);
});

void test('durable phase telemetry rejects impossible exact zero-call token accounting', () => {
    for (const invalid of [
        {
            ...TERMINAL_RECONCILIATION,
            tokens: {input: 1, cachedInput: 0, output: 0},
        },
        {
            ...TERMINAL_RECONCILIATION,
            tokens: {input: null, cachedInput: null, output: null},
            tokenUsageComplete: false,
        },
    ]) {
        assert.equal(MemoryFormationPhaseTelemetrySchema.safeParse(invalid).success, false);
    }
});

void test('durable phase telemetry bounds local repair and requires a dispatch for curator success', () => {
    assert.equal(MemoryFormationPhaseTelemetrySchema.safeParse({
        ...TERMINAL_RECONCILIATION,
        repairCount: 2,
    }).success, false);
    assert.equal(MemoryFormationPhaseSettlementInputSchema.safeParse({
        phase: 'extraction',
        status: 'completed',
        tokens: {input: 0, cachedInput: 0, output: 0},
        tokenUsageComplete: true,
        modelCallCount: 0,
        modelCallCountComplete: true,
        repairCount: 0,
        errorCode: null,
    }).success, false);
});
