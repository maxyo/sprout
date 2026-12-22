import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    MEMORY_RECALL_TELEMETRY_MAX_HITS,
    MEMORY_RUN_TELEMETRY_MAX_ENTRIES_PER_RUN,
    MEMORY_RUN_TELEMETRY_MAX_RUNS,
    readMemoryFormationTelemetry,
    readMemoryRecallTelemetry,
    recordMemoryFormationAdmission,
    recordMemoryFormationPhase,
    recordMemoryRecall,
    resetMemoryRunTelemetry,
    type MemoryRecallTelemetry,
} from '../../../src/features/memory/telemetry/memory-run-telemetry';

function recallValue(
    overrides: Partial<Omit<MemoryRecallTelemetry, 'callIndex'>> = {},
): Omit<MemoryRecallTelemetry, 'callIndex'> {
    return {
        targets: [{entity: 'Fact', id: 'fact-1'}],
        resolved: [{entity: 'Fact', id: 'fact-1'}],
        missing: [],
        hits: [{entity: 'Fact', id: 'fact-1'}],
        hitCount: 1,
        relationCount: 0,
        omitted: {hits: 0, relations: 0, contract: false},
        bytes: {response: 128, budget: 4_096},
        ...overrides,
    };
}

void test('memory run telemetry reads back a recorded admission', () => {
    resetMemoryRunTelemetry();
    recordMemoryFormationAdmission(7, {
        status: 'deferred',
        reason: 'formation_capacity',
        recordedAt: '2026-01-01T00:00:00.000Z',
        availableAt: '2026-01-01T01:00:00.000Z',
    });
    assert.deepEqual(readMemoryFormationTelemetry(7).admission, {
        status: 'deferred',
        reason: 'formation_capacity',
        recordedAt: '2026-01-01T00:00:00.000Z',
        availableAt: '2026-01-01T01:00:00.000Z',
    });
});

void test('memory run telemetry reads back recorded phases in record order', () => {
    resetMemoryRunTelemetry();
    recordMemoryFormationPhase(9, {
        phase: 'extraction',
        provider: 'openai',
        model: 'gpt-5.6-luna',
        tokens: {input: 100, cachedInput: 10, output: 20},
        tokenUsageComplete: true,
        modelCallCount: 2,
        modelCallCountComplete: true,
        repairCount: 1,
        durationMs: 250,
    });
    recordMemoryFormationPhase(9, {
        phase: 'reconciliation',
        provider: 'openai',
        model: 'gpt-5.6-terra',
        tokens: {input: 200, cachedInput: 0, output: 40},
        tokenUsageComplete: true,
        modelCallCount: 1,
        modelCallCountComplete: true,
        repairCount: 0,
        durationMs: 500,
    });
    const phases = readMemoryFormationTelemetry(9).phases;
    assert.deepEqual(
        phases.map((phase) => [
            phase.phase,
            phase.model,
            phase.modelCallCount,
            phase.modelCallCountComplete,
            phase.repairCount,
            phase.durationMs,
        ]),
        [
            ['extraction', 'gpt-5.6-luna', 2, true, 1, 250],
            ['reconciliation', 'gpt-5.6-terra', 1, true, 0, 500],
        ],
    );
});

void test('memory run telemetry assigns recall call indexes in call order', () => {
    resetMemoryRunTelemetry();
    recordMemoryRecall(11, recallValue({hitCount: 1}));
    recordMemoryRecall(11, recallValue({hitCount: 2, targets: [], resolved: []}));
    recordMemoryRecall(11, recallValue({hitCount: 3}));
    const entries = readMemoryRecallTelemetry(11);
    assert.deepEqual(
        entries.map((entry) => [entry.callIndex, entry.hitCount]),
        [[0, 1], [1, 2], [2, 3]],
    );
    assert.deepEqual(entries[1]?.targets, []);
});

void test('memory run telemetry keeps recalled hits in order and caps the list', () => {
    resetMemoryRunTelemetry();
    const hits = Array.from(
        {length: MEMORY_RECALL_TELEMETRY_MAX_HITS + 4},
        (_value, index) => ({entity: 'Fact', id: `fact-${String(index)}`}),
    );
    recordMemoryRecall(21, recallValue({hits, hitCount: hits.length}));
    const entry = readMemoryRecallTelemetry(21)[0];
    assert.equal(entry?.hits.length, MEMORY_RECALL_TELEMETRY_MAX_HITS);
    assert.equal(entry?.hits[0]?.id, 'fact-0');
    assert.equal(
        entry?.hits[MEMORY_RECALL_TELEMETRY_MAX_HITS - 1]?.id,
        `fact-${String(MEMORY_RECALL_TELEMETRY_MAX_HITS - 1)}`,
    );
});

void test('memory run telemetry drops entries past the per-run cap without throwing', () => {
    resetMemoryRunTelemetry();
    for (let index = 0; index < MEMORY_RUN_TELEMETRY_MAX_ENTRIES_PER_RUN + 5; index += 1) {
        recordMemoryRecall(13, recallValue({hitCount: index}));
        recordMemoryFormationPhase(13, {
            phase: 'extraction',
            provider: 'openai',
            model: 'gpt-5.6-luna',
            tokens: {input: index, cachedInput: 0, output: 0},
            tokenUsageComplete: true,
            modelCallCount: 1,
            modelCallCountComplete: true,
            repairCount: 0,
            durationMs: index,
        });
    }
    assert.equal(
        readMemoryRecallTelemetry(13).length,
        MEMORY_RUN_TELEMETRY_MAX_ENTRIES_PER_RUN,
    );
    assert.equal(
        readMemoryFormationTelemetry(13).phases.length,
        MEMORY_RUN_TELEMETRY_MAX_ENTRIES_PER_RUN,
    );
});

void test('memory run telemetry evicts the oldest run id past the run cap', () => {
    resetMemoryRunTelemetry();
    for (let runId = 1; runId <= MEMORY_RUN_TELEMETRY_MAX_RUNS + 2; runId += 1) {
        recordMemoryRecall(runId, recallValue());
        recordMemoryFormationAdmission(runId, {
            status: 'admitted',
            reason: null,
            recordedAt: '2026-01-01T00:00:00.000Z',
            availableAt: null,
        });
    }
    assert.deepEqual(readMemoryRecallTelemetry(1), []);
    assert.equal(readMemoryFormationTelemetry(1).admission, null);
    assert.equal(
        readMemoryRecallTelemetry(MEMORY_RUN_TELEMETRY_MAX_RUNS + 2).length,
        1,
    );
    assert.equal(
        readMemoryFormationTelemetry(MEMORY_RUN_TELEMETRY_MAX_RUNS + 2).admission?.status,
        'admitted',
    );
});

void test('memory run telemetry returns empty telemetry for an unknown run id', () => {
    resetMemoryRunTelemetry();
    assert.deepEqual(readMemoryFormationTelemetry(4_242), {admission: null, phases: []});
    assert.deepEqual(readMemoryRecallTelemetry(4_242), []);
});

void test('memory run telemetry clears everything on reset', () => {
    resetMemoryRunTelemetry();
    recordMemoryRecall(17, recallValue());
    recordMemoryFormationAdmission(17, {
        status: 'skipped',
        reason: 'duplicate',
        recordedAt: '2026-01-01T00:00:00.000Z',
        availableAt: null,
    });
    resetMemoryRunTelemetry();
    assert.deepEqual(readMemoryRecallTelemetry(17), []);
    assert.equal(readMemoryFormationTelemetry(17).admission, null);
});

void test('memory run telemetry does not hand out the internal collections', () => {
    resetMemoryRunTelemetry();
    recordMemoryRecall(19, recallValue());
    recordMemoryFormationPhase(19, {
        phase: 'extraction',
        provider: 'openai',
        model: 'gpt-5.6-luna',
        tokens: {input: 1, cachedInput: 0, output: 0},
        tokenUsageComplete: true,
        modelCallCount: 1,
        modelCallCountComplete: true,
        repairCount: 0,
        durationMs: 1,
    });
    const recalls = readMemoryRecallTelemetry(19) as MemoryRecallTelemetry[];
    assert.throws(() => recalls.push(recalls[0] as MemoryRecallTelemetry));
    const phases = readMemoryFormationTelemetry(19).phases;
    assert.throws(() => (phases as {length: number}).length = 0);
    assert.equal(readMemoryRecallTelemetry(19).length, 1);
    assert.equal(readMemoryFormationTelemetry(19).phases.length, 1);
});
