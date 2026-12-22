import assert from 'node:assert/strict';
import {test} from 'node:test';
import {z} from 'zod';
import {
    WorkflowLlmSelectionJsonSchema,
    WorkflowResultEnvelopeJsonSchema,
    WorkflowRuntimePolicyJsonSchema,
} from '../../../src/features/workflows/engine/json-schema';
import {WorkflowLlmSelectionSchema} from '../../../src/features/workflows/engine/llm-selection';
import {
    createWorkflowResultEnvelopeSchema,
    WorkflowResultEnvelopeSchema,
    type WorkflowRuntimeMetadata,
} from '../../../src/features/workflows/engine/result-envelope';
import {
    createWorkflowRuntimePolicy,
    reduceWorkflowRuntimePolicy,
    resolveDeclaredWorkflowRuntimePolicy,
    WorkflowRuntimePolicyOverrideSchema,
} from '../../../src/features/workflows/engine/runtime-policy';

const DIGEST = `sha256:${'a'.repeat(64)}`;

const RUNTIME_METADATA: WorkflowRuntimeMetadata = {
    catalogSnapshotHash: DIGEST,
    workflowGraphHash: DIGEST,
    executionEpoch: 1,
    createdAt: '2026-07-28T10:00:00.000Z',
    startedAt: '2026-07-28T10:00:01.000Z',
    finishedAt: '2026-07-28T10:00:02.000Z',
    durationMs: 1_000,
};

void test('WorkflowResultEnvelope accepts every state and enforces terminal invariants', () => {
    const envelopeSchema = createWorkflowResultEnvelopeSchema(z.object({
        outcome: z.enum(['ok', 'partial']),
    }).strict());

    for (const status of ['queued', 'running', 'waiting', 'cancelling'] as const) {
        assert.equal(envelopeSchema.safeParse({
            runId: 'run-1',
            status,
            output: null,
            error: null,
            recovery: null,
            runtimeMetadata: RUNTIME_METADATA,
        }).success, true);
    }

    assert.equal(envelopeSchema.safeParse({
        runId: 'run-1',
        status: 'completed',
        output: {outcome: 'ok'},
        error: null,
        recovery: null,
        runtimeMetadata: RUNTIME_METADATA,
    }).success, true);
    assert.equal(envelopeSchema.safeParse({
        runId: 'run-1',
        status: 'failed',
        output: null,
        error: {
            code: 'provider_unavailable',
            category: 'provider',
            message: 'Provider is unavailable.',
            stepId: 'research',
            actionId: null,
        },
        recovery: null,
        runtimeMetadata: RUNTIME_METADATA,
    }).success, true);
    assert.equal(envelopeSchema.safeParse({
        runId: 'run-1',
        status: 'cancelled',
        output: null,
        error: {
            code: 'cancelled',
            category: 'cancelled',
            message: 'Cancelled by the caller.',
            stepId: null,
            actionId: null,
        },
        recovery: null,
        runtimeMetadata: RUNTIME_METADATA,
    }).success, true);
    assert.equal(envelopeSchema.safeParse({
        runId: 'run-1',
        status: 'recovery_required',
        output: null,
        error: {
            code: 'ambiguous_mutation',
            category: 'recovery',
            message: 'The external result is ambiguous.',
            stepId: 'publish',
            actionId: 'publish-report',
        },
        recovery: {
            reason: 'Authoritative reconciliation is required.',
            actionId: 'publish-report',
            reconciliationRequired: true,
            authoritativeLookup: 'example.getReport',
        },
        runtimeMetadata: RUNTIME_METADATA,
    }).success, true);

    assert.equal(envelopeSchema.safeParse({
        runId: 'run-1',
        status: 'completed',
        output: null,
        error: null,
        recovery: null,
        runtimeMetadata: RUNTIME_METADATA,
    }).success, false);
    const nullableEnvelopeSchema = createWorkflowResultEnvelopeSchema(z.null());
    assert.equal(nullableEnvelopeSchema.safeParse({
        runId: 'run-1',
        status: 'completed',
        output: null,
        error: null,
        recovery: null,
        runtimeMetadata: RUNTIME_METADATA,
    }).success, true);
    assert.equal(envelopeSchema.safeParse({
        runId: 'run-1',
        status: 'failed',
        output: {outcome: 'partial'},
        error: null,
        recovery: null,
        runtimeMetadata: RUNTIME_METADATA,
    }).success, false);
    assert.equal(envelopeSchema.safeParse({
        runId: 'run-1',
        status: 'recovery_required',
        output: null,
        error: {
            code: 'ambiguous_mutation',
            category: 'recovery',
            message: 'Ambiguous.',
            stepId: null,
            actionId: null,
        },
        recovery: null,
        runtimeMetadata: RUNTIME_METADATA,
    }).success, false);
});

void test('new engine envelopes reject legacy contract version fields', () => {
    const parsed = WorkflowResultEnvelopeSchema.safeParse({
        runId: 'run-1',
        status: 'running',
        output: null,
        error: null,
        recovery: null,
        runtimeMetadata: RUNTIME_METADATA,
        schemaVersion: 1,
    });
    assert.equal(parsed.success, false);

    const contractVersion = WorkflowResultEnvelopeSchema.safeParse({
        runId: 'run-1',
        status: 'running',
        output: null,
        error: null,
        recovery: null,
        runtimeMetadata: RUNTIME_METADATA,
        contractVersion: 1,
    });
    assert.equal(contractVersion.success, false);
});

void test('runtime policy defaults are unlimited and lower layers can impose limits', () => {
    const baseline = createWorkflowRuntimePolicy();
    assert.equal(baseline.limits.agentCalls, 0);
    assert.equal(baseline.limits.toolCalls, 0);
    assert.equal('functionCalls' in baseline.limits, false);
    assert.equal(baseline.limits.wallClockMs, 0);
    assert.equal(baseline.limits.parallelSteps, 0);
    assert.equal(baseline.limits.loopIterations, 0);
    assert.equal(baseline.limits.selectedItems, 0);
    assert.equal(baseline.retry.readOnlyRetries, 0);
    assert.equal(baseline.retry.agentOutputRetries, 0);
    assert.equal(baseline.retry.mutationRetries, 0);
    assert.equal(baseline.dependencyWait.maxSuspendedMs, 0);
    assert.equal(baseline.exhaustion, 'fail');

    const effective = reduceWorkflowRuntimePolicy(
        baseline,
        {
            limits: {
                agentCalls: 8,
                toolCalls: 12,
                parallelSteps: 4,
                selectedItems: 20,
            },
            retry: {readOnlyRetries: 0},
            dependencyWait: {maxSuspendedMs: 300_000},
            exhaustion: 'fail',
        },
        {
            limits: {agentCalls: 100, toolCalls: 20, parallelSteps: 16},
            retry: {readOnlyRetries: 2},
            dependencyWait: {maxSuspendedMs: 600_000},
            exhaustion: 'partial_if_supported',
        },
    );
    assert.equal(effective.limits.agentCalls, 8);
    assert.equal(effective.limits.toolCalls, 12);
    assert.equal(effective.limits.parallelSteps, 4);
    assert.equal(effective.limits.selectedItems, 20);
    assert.equal(effective.retry.readOnlyRetries, 0);
    assert.equal(effective.dependencyWait.maxSuspendedMs, 300_000);
    assert.equal(effective.exhaustion, 'fail');

    assert.equal(WorkflowRuntimePolicyOverrideSchema.safeParse({
        limits: {agentCalls: 0},
    }).success, true);
    assert.equal(WorkflowRuntimePolicyOverrideSchema.safeParse({
        limits: {agentCalls: null},
    }).success, false);
    assert.equal(WorkflowRuntimePolicyOverrideSchema.safeParse({
        limits: {toolCalls: 10_001},
    }).success, false);
    assert.equal(WorkflowRuntimePolicyOverrideSchema.safeParse({
        limits: {functionCalls: 1},
    }).success, false);
    assert.equal(WorkflowRuntimePolicyOverrideSchema.safeParse({
        dependencyWait: {maxSuspendedMs: 86_400_001},
    }).success, false);
});

void test('declared workflow retry policy can allocate bounded retries', () => {
    const declared = resolveDeclaredWorkflowRuntimePolicy({
        limits: {agentCalls: 2, contextBytes: 262_144},
        retry: {readOnlyRetries: 0, agentOutputRetries: 1},
        exhaustion: 'fail',
    });
    assert.equal(declared.limits.agentCalls, 2);
    assert.equal(declared.limits.contextBytes, 262_144);
    assert.equal(declared.retry.readOnlyRetries, 0);
    assert.equal(declared.retry.agentOutputRetries, 1);

    const reduced = reduceWorkflowRuntimePolicy(declared, {
        retry: {agentOutputRetries: 0},
    });
    assert.equal(reduced.retry.agentOutputRetries, 0);
});

void test('LLM selection accepts exact routes, profiles, and ordered candidates as exclusive forms', () => {
    assert.equal(WorkflowLlmSelectionSchema.safeParse({
        provider: 'openai',
        model: 'gpt-5.6',
        reasoningEffort: 'high',
        parameters: {temperature: 0.2, maxOutputTokens: 12_000},
    }).success, true);
    assert.equal(WorkflowLlmSelectionSchema.safeParse({
        profile: 'smart',
        reasoningEffort: 'high',
    }).success, true);
    assert.equal(WorkflowLlmSelectionSchema.safeParse({
        candidates: [
            {
                provider: 'openai',
                model: 'gpt-5.6',
                reasoningEffort: 'high',
            },
            {
                provider: 'anthropic',
                model: 'claude-opus',
                parameters: {maxTokens: 12_000},
            },
        ],
    }).success, true);

    assert.equal(WorkflowLlmSelectionSchema.safeParse({
        profile: 'smart',
        provider: 'openai',
        model: 'gpt-5.6',
    }).success, false);
    assert.equal(WorkflowLlmSelectionSchema.safeParse({
        provider: 'openai',
        model: 'gpt-5.6',
        parameters: {unknownParameter: true},
    }).success, false);
    assert.equal(WorkflowLlmSelectionSchema.safeParse({
        provider: 'openai',
        model: 'gpt-5.6',
        parameters: {apiKey: 'secret'},
    }).success, false);
    assert.equal(WorkflowLlmSelectionSchema.safeParse({
        provider: 'anthropic',
        model: 'claude-opus',
        connectionId: 'connection-1',
    }).success, false);
    assert.equal(WorkflowLlmSelectionSchema.safeParse({
        provider: 'openai',
        model: '${inputs.model}',
    }).success, false);
});

void test('engine Zod contracts use the engine Draft 2020-12 dialect without per-contract markers', () => {
    for (const artifact of [
        WorkflowResultEnvelopeJsonSchema,
        WorkflowRuntimePolicyJsonSchema,
        WorkflowLlmSelectionJsonSchema,
    ]) {
        assert.equal(artifact.jsonSchema.$schema, undefined);
        assert.equal(artifact.jsonSchema.$id, artifact.contractId);
        assert.match(artifact.schemaDigest, /^sha256:[a-f0-9]{64}$/);
        assert.match(artifact.effectiveSchemaId, /#sha256=[a-f0-9]{64}$/);
        assert.doesNotMatch(artifact.contractId, /(?:\/v[0-9]+|\.v[0-9]+)/i);
        assert.doesNotMatch(JSON.stringify(artifact.jsonSchema), /schemaVersion|contractVersion/);
    }
});
