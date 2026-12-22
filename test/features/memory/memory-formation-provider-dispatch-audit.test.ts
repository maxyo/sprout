import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    MemoryFormationProviderDispatchAudit,
    memoryFormationAuditedTokenUsage,
} from '../../../src/features/memory/formation/memory-formation-provider-dispatch-audit';

const USAGE = {
    inputTokens: 11,
    cachedInputTokens: 2,
    outputTokens: 3,
};

void test('provider dispatch audit counts every settled and unknown physical attempt', async () => {
    const audit = new MemoryFormationProviderDispatchAudit();

    await audit.observe(async (hooks) => {
        const settled = await hooks.reserve(reservation(0));
        await hooks.settle(settled.attemptId, USAGE);
        const unknown = await hooks.reserve(reservation(1));
        assert.notEqual(unknown.attemptId, settled.attemptId);
        await hooks.chargeUnknown(unknown.attemptId);
    });

    assert.deepEqual(audit.snapshot(), {
        modelCallCount: 2,
        modelCallCountComplete: true,
        tokenUsageComplete: false,
        settledTokenUsage: USAGE,
    });
});

void test('a released reservation is an exact pre-dispatch zero', async () => {
    const audit = new MemoryFormationProviderDispatchAudit();
    const preflight = new Error('preflight rejected');

    await assert.rejects(
        audit.observe(async (hooks) => {
            const reserved = await hooks.reserve(reservation(0));
            await hooks.release(reserved.attemptId);
            throw preflight;
        }),
        (error: unknown) => error === preflight,
    );

    assert.deepEqual(audit.snapshot(), {
        modelCallCount: 0,
        modelCallCountComplete: true,
        tokenUsageComplete: true,
        settledTokenUsage: null,
    });
});

void test('a logical model call that never drives hooks remains a lower bound', async () => {
    const audit = new MemoryFormationProviderDispatchAudit();

    await audit.observe(async () => 'synthetic result');

    assert.deepEqual(audit.snapshot(), {
        modelCallCount: 0,
        modelCallCountComplete: false,
        tokenUsageComplete: false,
        settledTokenUsage: null,
    });
});

void test('pending and invalid terminal hooks are no-throw and fail the audit closed', async () => {
    const audit = new MemoryFormationProviderDispatchAudit();

    await audit.observe(async (hooks) => {
        await hooks.reserve(reservation(0));
        await hooks.settle('unknown-attempt', USAGE);
        await hooks.release('unknown-attempt');
        await hooks.chargeUnknown('unknown-attempt');
    });

    assert.deepEqual(audit.snapshot(), {
        modelCallCount: 0,
        modelCallCountComplete: false,
        tokenUsageComplete: false,
        settledTokenUsage: null,
    });
});

void test('audited usage prefers the settled lower bound when reported totals disagree', async () => {
    const audit = new MemoryFormationProviderDispatchAudit();

    await audit.observe(async (hooks) => {
        const reserved = await hooks.reserve(reservation(0));
        await hooks.settle(reserved.attemptId, USAGE);
    });

    assert.deepEqual(
        memoryFormationAuditedTokenUsage(
            {...USAGE, inputTokens: USAGE.inputTokens + 1},
            audit.snapshot(),
        ),
        {
            tokenUsage: USAGE,
            tokenUsageComplete: false,
        },
    );
});

function reservation(retry: number) {
    return {
        provider: 'openai',
        model: 'gpt-test',
        reasoningEffort: null,
        mode: 'direct' as const,
        maxInputTokens: null,
        maxOutputTokens: 100,
        retry,
    };
}
