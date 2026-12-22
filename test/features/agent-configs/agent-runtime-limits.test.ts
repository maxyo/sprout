import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    AgentConfigSchema,
    AgentRuntimeLimitsSchema,
} from '../../../src/features/agent-configs/schemas/agent-config.schema';

void test('agent-local runtime limits are optional positive immutable bounds', () => {
    assert.deepEqual(AgentRuntimeLimitsSchema.parse({}), {});
    assert.deepEqual(AgentRuntimeLimitsSchema.parse({
        maxAttempts: 2,
        maxMcpToolCalls: 8,
        maxToolIterations: 32,
        maxInputBytes: 1024,
        maxStructuredOutputBytes: 2048,
        maxWallClockMs: 30_000,
    }), {
        maxAttempts: 2,
        maxMcpToolCalls: 8,
        maxToolIterations: 32,
        maxInputBytes: 1024,
        maxStructuredOutputBytes: 2048,
        maxWallClockMs: 30_000,
    });
    assert.equal(AgentRuntimeLimitsSchema.safeParse({maxAttempts: 0}).success, false);
    assert.equal(AgentRuntimeLimitsSchema.safeParse({maxMcpToolCalls: 1.5}).success, false);
    assert.equal(AgentRuntimeLimitsSchema.safeParse({maxToolIterations: 0}).success, false);
    assert.equal(AgentRuntimeLimitsSchema.safeParse({maxToolIterations: 1.5}).success, false);
    assert.equal(AgentRuntimeLimitsSchema.safeParse({maxToolIterations: 65}).success, false);
});

void test('direct and managed agent configs both preserve runtime limits', () => {
    const base = {
        schemaVersion: 2 as const,
        name: 'bounded-agent',
        identity: {
            description: 'A bounded test agent.',
            task: 'Return a structured result.',
        },
        tools: [],
        requiredIntegrations: [],
    };
    const direct = AgentConfigSchema.parse({
        ...base,
        runtime: {mode: 'direct', limits: {maxAttempts: 2, maxToolIterations: 64}},
    });
    const managed = AgentConfigSchema.parse({
        ...base,
        runtime: {
            mode: 'agent',
            limits: {maxWallClockMs: 10_000},
        },
    });

    assert.equal(direct.runtime.limits?.maxAttempts, 2);
    assert.equal(direct.runtime.limits?.maxToolIterations, 64);
    assert.equal(managed.runtime.limits?.maxWallClockMs, 10_000);
});

void test('maxToolIterations is available only for the direct API runtime', () => {
    assert.equal(AgentConfigSchema.safeParse({
        schemaVersion: 2,
        name: 'managed-agent',
        identity: {
            description: 'A managed test agent.',
            task: 'Return a structured result.',
        },
        runtime: {
            mode: 'agent',
            limits: {maxToolIterations: 32},
        },
    }).success, false);
});
