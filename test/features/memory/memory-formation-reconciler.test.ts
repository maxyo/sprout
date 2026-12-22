import assert from 'node:assert/strict';
import {curatorValidationIssues} from '../../../src/features/memory/formation/memory-formation-curator-repair';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {
    LlmExecutor,
    LlmRunContext,
    LlmRunResult,
} from '../../../src/features/agents/llm/contracts/executor.types';
import type {RunTokenUsage} from '../../../src/shared/contracts/app.types';
import {
    isOpenAiStrictResponseSchemaSupported,
} from '../../../src/features/agents/llm/executors/api/codex.executor';
import type {
    CredentialManagerService,
} from '../../../src/features/identity/auth/credential-manager.service';
import type {MemoryCandidate} from '../../../src/features/memory/memory-candidate';
import {
    EMPTY_MEMORY_ENTRY_SYSTEM,
    type MemoryNode,
} from '../../../src/features/memory/memory.contracts';
import type {MemoryService} from '../../../src/features/memory/memory.service';
import {
    MemoryFormationReconcilerService,
    type MemoryFormationReconcileInput,
} from '../../../src/features/memory/formation/memory-formation-reconciler.service';
import {
    MEMORY_FORMATION_DECISION_JSON_SCHEMA,
    planMemoryFormationDecisions,
} from '../../../src/features/memory/formation/memory-formation-decisions';
import {
    MEMORY_FORMATION_RECONCILE_MAX_OUTPUT_BYTES,
    type MemoryFormationJob,
} from '../../../src/features/memory/formation/memory-formation.contracts';
import {
    MemoryFormationPermanentError,
} from '../../../src/features/memory/formation/memory-formation-curator.service';
import {
    MemoryFormationModelOutputError,
    memoryFormationFailedModelError,
    memoryFormationFailedModelUsage,
} from '../../../src/features/memory/formation/memory-formation-model-output';

const ACCESS_TOKEN = 'opaque-access-value-123456';
const UNSAFE_ENTRY_ID = 'sk-identifieronly12345678';

/**
 * The reconciliation phase is where the batch's safety argument lives, so what
 * it is allowed to see is asserted here as directly as the output it produces:
 * the claims, the existing entries, and no continuation.
 */

class CapturingExecutor implements LlmExecutor {
    readonly calls: Array<{prompt: string; context: LlmRunContext}> = [];
    result: LlmRunResult;
    error: Error | null = null;
    afterCall: (() => void) | null = null;

    constructor(output = '{"decisions":[{"ref":"a","action":"NOOP"}]}') {
        this.result = {output, sessionId: null};
    }

    async run(prompt: string, context: LlmRunContext): Promise<LlmRunResult> {
        this.calls.push({prompt, context});
        const attemptId = await reserveProviderDispatch(context);
        try {
            if (this.error !== null) throw this.error;
            this.afterCall?.();
            await completeProviderDispatch(context, attemptId, this.result.tokenUsage);
            return this.result;
        } catch (error) {
            if (attemptId !== null) await context.providerBudget?.chargeUnknown(attemptId);
            throw error;
        }
    }
}

async function reserveProviderDispatch(context: LlmRunContext): Promise<string | null> {
    if (context.providerBudget === undefined) return null;
    return (await context.providerBudget.reserve({
        provider: context.provider ?? null,
        model: context.model ?? null,
        reasoningEffort: context.reasoningEffort ?? null,
        mode: context.mode,
        maxInputTokens: null,
        maxOutputTokens: context.maxOutputTokens ?? null,
        retry: 0,
    })).attemptId;
}

async function completeProviderDispatch(
    context: LlmRunContext,
    attemptId: string | null,
    usage: RunTokenUsage | undefined,
): Promise<void> {
    if (attemptId === null || context.providerBudget === undefined) return;
    if (usage === undefined) {
        await context.providerBudget.chargeUnknown(attemptId);
        return;
    }
    await context.providerBudget.settle(attemptId, usage);
}

void test('the reconciliation decision schema remains strict-provider compatible', () => {
    assert.equal(
        isOpenAiStrictResponseSchemaSupported(
            MEMORY_FORMATION_DECISION_JSON_SCHEMA as Record<string, unknown>,
        ),
        true,
    );
});

class FakeCredentials {
    async getCredentialForBinding(
        _provider: 'openai' | 'anthropic',
        _requestingUserId: string,
        binding: {ownerUserId: string; source: 'personal' | 'team'},
    ) {
        return {
            accessToken: ACCESS_TOKEN,
            ownerUserId: binding.ownerUserId,
            source: binding.source,
        };
    }
}

class FakeMemory {
    constructor(private readonly refs: readonly string[] = []) {}

    async findFormationTombstonedCandidateRefs(): Promise<readonly string[]> {
        return this.refs;
    }
}

function reconciler(
    executor: LlmExecutor,
    memory: FakeMemory = new FakeMemory(),
): MemoryFormationReconcilerService {
    return new MemoryFormationReconcilerService(
        executor,
        new FakeCredentials() as unknown as CredentialManagerService,
        memory as unknown as MemoryService,
    );
}

function job(): MemoryFormationJob {
    const now = new Date('2026-08-28T09:00:00.000Z');
    return {
        id: randomUUID(),
        jobKind: 'turn',
        observationKey: 'slack:event:1',
        curatorVersion: 'memory-curator-v7',
        extractionModel: 'gpt-extract',
        reconcileModel: 'gpt-cheap',
        sourceRunId: 42,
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
                content: 'Remember this.',
                evidenceRefs: [],
                truncated: false,
            }],
            originalBytes: 14,
            storedBytes: 14,
            truncated: false,
        },
        source: {provider: 'openai', model: 'gpt-big', reasoningEffort: null, llmParameters: null},
        requestingUserId: 'user-1',
        credentialOwnerUserId: 'user-1',
        credentialSource: 'personal',
        memoryDefinitionDigest: `sha256:${'b'.repeat(64)}`,
        status: 'running',
        availableAt: now,
        attempts: 1,
        leaseEpoch: 1,
        leaseOwnerId: 'worker',
        leaseToken: randomUUID(),
        leaseExpiresAt: now,
        candidatesJson: null,
        decisionsJson: null,
        publishedEntryCount: null,
        publicationPlanJson: null,
        publicationReceiptJson: null,
        phaseTelemetry: null,
        errorCode: null,
        errorMessage: null,
        errorAt: null,
        startedAt: now,
        finishedAt: null,
        expiresAt: new Date(now.getTime() + 86_400_000),
        createdAt: now,
        updatedAt: now,
    };
}

const CLAIMS: readonly MemoryCandidate[] = [{
    ref: 'a',
    entity: 'Note',
    data: {title: 'Работает в UTC+3', body: 'Отвечает до 19:00 по московскому времени'},
    relations: [],
}];

function existingNode(overrides: Readonly<{
    id?: string;
    data?: MemoryNode['data'];
    sourceKind?: string | null;
}> = {}): MemoryNode {
    return {
        entity: 'Note',
        id: overrides.id ?? 'note-1',
        version: 1,
        system: {
            ...EMPTY_MEMORY_ENTRY_SYSTEM,
            sourceKind: overrides.sourceKind === undefined
                ? 'agent_explicit'
                : overrides.sourceKind,
        },
        data: overrides.data ?? {title: 'Работает в UTC+2'},
        createdAt: '2026-08-01T00:00:00.000Z',
        updatedAt: '2026-08-01T00:00:00.000Z',
    };
}

const EXISTING: readonly MemoryNode[] = [existingNode()];

void test('reconciliation runs with no continuation and on the model pinned to the job', async () => {
    const executor = new CapturingExecutor();
    await reconciler(executor).reconcile({
        job: job(),
        attempt: 1,
        claims: CLAIMS,
        existing: EXISTING,
        signal: new AbortController().signal,
    });

    const call = executor.calls[0];
    assert.ok(call);
    assert.deepEqual(
        call.context.continuation,
        {kind: 'disabled'},
        'phase B must explicitly disable continuation allocation',
    );
    assert.equal(call.context.model, 'gpt-cheap');
    assert.equal(call.context.provider, 'openai');
    assert.equal(call.context.mode, 'direct');
    assert.deepEqual(call.context.mcpToolNames, []);
});

void test('reconciliation preserves subjects and rejects targets recalled only for another candidate', async () => {
    const executor = new CapturingExecutor(JSON.stringify({decisions: [{
        ref: 'a', action: 'NOOP', target: {entity: 'Note', id: 'note-1'},
    }]}));
    const result = await reconciler(executor).reconcile({job: job(), attempt: 1,
        claims: [{...CLAIMS[0], subject: {kind: 'refs', refs: ['subject:bob']}}], existing: EXISTING,
        targetEligibility: new Map([['Note\u0000note-1', {candidateRefs: ['alice'], sameSlotCandidateRefs: ['alice']}]]),
        signal: new AbortController().signal});
    assert.deepEqual(result.decisions, [{ref: 'a', action: 'ADD'}]);
    assert.match(executor.calls[0]?.prompt ?? '', /subject:bob/u);
    assert.match(executor.calls[0]?.prompt ?? '', /allowedCandidates=\["alice"\]/u);
});

void test('the reconciliation prompt shows the claims and the entries, and nothing else', async () => {
    const executor = new CapturingExecutor();
    await reconciler(executor).reconcile({
        job: job(),
        attempt: 1,
        claims: CLAIMS,
        existing: EXISTING,
        signal: new AbortController().signal,
    });

    const call = executor.calls[0];
    assert.ok(call);
    assert.match(call.prompt, /NEW CLAIMS/u);
    assert.match(call.prompt, /ref=a entity=Note/u);
    assert.match(call.prompt, /Работает в UTC\+3/u);
    assert.match(call.prompt, /EXISTING ENTRIES/u);
    assert.match(call.prompt, /entity=Note id=note-1 source=agent_explicit/u);
    const system = call.context.systemPrompt ?? '';
    assert.match(system, /only UPDATE or INVALIDATE an entry whose "source" field is "formation_auto"/u);
    assert.match(system, /Russian stays Russian/u);
    assert.match(system, /You cannot see the conversation/u);
    assert.match(system, /reason="changed"/u);
    assert.match(system, /reason="wrong"/u);
    assert.match(system, /supersession versus retraction/u);
    assert.match(system, /never resolves or rewrites semantic time/u);
    assert.match(system, /Distinct real-world events remain separate/u);
    assert.match(system, /concrete reusable information the assistant gave the user/u);
    assert.match(call.prompt, /cannot resolve or patch semantic time/u);
    assert.match(call.prompt, /Return only the JSON object required by the response schema/u);
});

void test('reconciliation compares structured scalar meaning independently of claim language', async () => {
    const claim: MemoryCandidate = {
        ref: 'ru-increment',
        entity: 'Fact',
        data: {statement: 'Появилось ещё три flaky tests.'},
        relations: [],
        attribute: 'flaky-test-count',
        subject: {kind: 'team'},
        scalar: {operation: 'increment', value: 3, unit: 'count'},
    };
    const existing: MemoryNode = {
        ...existingNode({
            id: 'flaky-total',
            data: {statement: 'There are now 15 flaky tests in total.'},
            sourceKind: 'formation_auto',
        }),
        entity: 'Fact',
        system: {
            ...EMPTY_MEMORY_ENTRY_SYSTEM,
            sourceKind: 'formation_auto',
            claimAttribute: 'flaky-test-count',
            normalizedScalar: {value: 15, unit: 'count'},
        },
    };
    const executor = new CapturingExecutor(JSON.stringify({
        decisions: [{
            ref: 'ru-increment',
            action: 'UPDATE',
            target: {entity: 'Fact', id: 'flaky-total'},
            reason: 'changed',
        }],
    }));
    await reconciler(executor).reconcile({
        job: job(),
        attempt: 1,
        claims: [claim],
        existing: [existing],
        signal: new AbortController().signal,
    });

    const call = executor.calls[0];
    assert.ok(call);
    assert.match(call.prompt, /attribute="flaky-test-count"/u);
    assert.match(call.prompt, /scalar=increment\(3 count\)/u);
    assert.match(call.prompt, /scalar=15 count/u);
    assert.match(call.prompt, /structured scalar fields, regardless of the language/u);
    assert.doesNotMatch(call.context.systemPrompt ?? '', /additional, since then, or again/u);
});

void test('a tombstone deterministically answers NOOP without allocating a model call', async () => {
    const executor = new CapturingExecutor(
        '{"decisions":[{"ref":"a","action":"ADD"}]}',
    );
    const result = await reconciler(executor, new FakeMemory(['a'])).reconcile({
        job: job(),
        attempt: 1,
        claims: CLAIMS,
        existing: EXISTING,
        signal: new AbortController().signal,
    });

    assert.deepEqual(result.decisions, [{ref: 'a', action: 'NOOP'}]);
    assert.equal(result.decisionsJson, '{"decisions":[{"ref":"a","action":"NOOP"}]}');
    assert.equal(result.modelCallCount, 0);
    assert.equal(result.modelCallCountComplete, true);
    assert.equal(result.repairCount, 0);
    assert.equal(result.tokenUsage, null);
    assert.deepEqual(executor.calls, []);
});

void test('tombstoned claims and internal rows never enter a mixed reconciliation prompt', async () => {
    const executor = new CapturingExecutor(JSON.stringify({
        decisions: [
            {ref: 'forgotten', action: 'ADD'},
            {ref: 'live', action: 'ADD'},
        ],
    }));
    const claims: readonly MemoryCandidate[] = [
        {
            ref: 'forgotten',
            entity: 'Note',
            data: {title: 'FORGOTTEN-CONTENT-SENTINEL', body: 'must stay out'},
            relations: [],
        },
        {
            ref: 'live',
            entity: 'Note',
            data: {title: 'Visible candidate', body: 'safe'},
            relations: [],
        },
    ];
    const internalTombstone: MemoryNode = {
        ...existingNode({
            id: 'internal-fence',
            data: {keyDigest: 'TOMBSTONE-PAYLOAD-SENTINEL'},
        }),
        entity: 'SproutMemoryTombstone',
    };
    const result = await reconciler(
        executor,
        new FakeMemory(['forgotten']),
    ).reconcile({
        job: job(),
        attempt: 1,
        claims,
        existing: [...EXISTING, internalTombstone],
        signal: new AbortController().signal,
    });

    const call = executor.calls[0];
    assert.ok(call);
    assert.doesNotMatch(call.prompt, /FORGOTTEN-CONTENT-SENTINEL/u);
    assert.doesNotMatch(call.prompt, /TOMBSTONE-PAYLOAD-SENTINEL/u);
    assert.match(call.prompt, /Visible candidate/u);
    assert.deepEqual(result.decisions, [
        {ref: 'forgotten', action: 'NOOP'},
        {ref: 'live', action: 'ADD'},
    ]);
});

void test('reconciliation rejects model-owned semantic-time patches', async () => {
    const episode: MemoryCandidate = {
        ref: 'booking',
        entity: 'Episode',
        data: {
            title: 'Booked the Airbnb three months before the stay',
            summary: 'The booking preceded the stay by three months.',
            occurredAt: '2023-05-27T00:00:00.000Z',
            timePrecision: 'approximate',
            timeDescription: 'three months before the stay',
            participants: [],
            tags: [],
        },
        relations: [],
    };
    const executor = new CapturingExecutor(JSON.stringify({
        decisions: [{
            ref: 'booking',
            action: 'ADD',
            temporalPatch: {
                occurredAt: '2022-12-27T00:00:00.000Z',
                timePrecision: 'approximate',
                timeDescription: 'three months before the March 2023 stay',
            },
        }],
    }));

    await assert.rejects(
        reconciler(executor).reconcile({
            job: job(),
            attempt: 1,
            claims: [episode],
            existing: EXISTING,
            signal: new AbortController().signal,
        }),
        (error: unknown) => {
            const underlying = memoryFormationFailedModelError(error);
            return underlying instanceof MemoryFormationModelOutputError
                && underlying.code === 'memory_formation_reconciliation_output_invalid';
        },
    );
});

void test('unsafe legacy entries are excluded only from the model-visible prompt', async () => {
    const executor = new CapturingExecutor();
    const existing = [
        existingNode({
            id: 'legacy-access',
            data: {body: `legacy access=${ACCESS_TOKEN}`},
        }),
        existingNode({
            id: UNSAFE_ENTRY_ID,
            data: {body: 'unsafe model-visible identifier'},
        }),
        existingNode({
            id: 'legacy-truncated-uri',
            data: {
                body: `${'x'.repeat(570)} postgresql://service:opaque-password-value@db.internal/app`,
            },
        }),
        existingNode({
            id: 'safe-note',
            data: {title: 'Команда работает в UTC+3'},
        }),
    ];

    await reconciler(executor).reconcile({
        job: job(),
        attempt: 1,
        claims: CLAIMS,
        existing,
        signal: new AbortController().signal,
    });

    const prompt = executor.calls[0]?.prompt ?? '';
    assert.match(prompt, /safe-note/u);
    assert.match(prompt, /Команда работает в UTC\+3/u);
    for (const hidden of [
        'legacy-access',
        'legacy-truncated-uri',
        'opaque-password-value',
        UNSAFE_ENTRY_ID,
        ACCESS_TOKEN,
    ]) {
        assert.doesNotMatch(prompt, new RegExp(hidden, 'u'));
    }
    assert.equal(existing.length, 4, 'the caller-owned recall set must remain intact');
});

void test('any allocated reconciliation continuation is a permanent failure', async () => {
    const usage = reconciliationTokenUsage();
    const continuations = [{
        kind: 'fresh' as const,
        continuationId: 'attempt',
    }, {
        kind: 'branched' as const,
        sourceContinuationId: 'seed',
        continuationId: 'attempt',
    }];
    for (const continuation of continuations) {
        const executor = new CapturingExecutor();
        executor.result = {
            output: '{"decisions":[]}',
            sessionId: 'attempt',
            continuation,
            tokenUsage: usage,
        };

        await assert.rejects(
            reconciler(executor).reconcile({
                job: job(),
                attempt: 1,
                claims: CLAIMS,
                existing: EXISTING,
                signal: new AbortController().signal,
            }),
            (error: unknown) => {
                const underlying = memoryFormationFailedModelError(error);
                assert.ok(underlying instanceof MemoryFormationPermanentError);
                assert.equal(underlying.code, 'reconciler_continuation_allocated');
                assert.match(underlying.message, /must not allocate or inherit/u);
                assert.deepEqual(memoryFormationFailedModelUsage(error), {
                    phase: 'reconciliation',
                    tokenUsage: usage,
                    tokenUsageComplete: true,
                    modelCallCount: 1,
                    modelCallCountComplete: true,
                    repairCount: 0,
                });
                return true;
            },
        );
    }
});

void test('rejected reconciliation responses retain provider-reported usage on the safe error', async () => {
    const usage = reconciliationTokenUsage();
    for (const scenario of [
        {output: 'not-json', failure: 'invalid'},
        {
            output: '{"decisions":[{"ref":"a","action":"NOT_AN_ACTION"}]}',
            failure: 'invalid',
        },
        {
            output: 'x'.repeat(MEMORY_FORMATION_RECONCILE_MAX_OUTPUT_BYTES + 1),
            failure: 'too_large',
        },
    ]) {
        const executor = new CapturingExecutor(scenario.output);
        executor.result.tokenUsage = usage;

        await assert.rejects(
            reconciler(executor).reconcile({
                job: job(),
                attempt: 1,
                claims: CLAIMS,
                existing: EXISTING,
                signal: new AbortController().signal,
            }),
            (error: unknown) => {
                const underlying = memoryFormationFailedModelError(error);
                assert.ok(underlying instanceof MemoryFormationModelOutputError);
                assert.equal(
                    underlying.code,
                    `memory_formation_reconciliation_output_${scenario.failure}`,
                );
                assert.deepEqual(memoryFormationFailedModelUsage(error), {
                    phase: 'reconciliation',
                    tokenUsage: usage,
                    tokenUsageComplete: true,
                    modelCallCount: 1,
                    modelCallCountComplete: true,
                    repairCount: 0,
                });
                return true;
            },
        );
    }
});

void test('abort after a reconciliation response retains its usage without exposing output', async () => {
    const controller = new AbortController();
    const abort = new Error('reconciliation cancelled');
    const usage = reconciliationTokenUsage();
    const executor = new CapturingExecutor();
    executor.result.tokenUsage = usage;
    executor.afterCall = () => controller.abort(abort);

    await assert.rejects(
        reconciler(executor).reconcile({
            job: job(),
            attempt: 1,
            claims: CLAIMS,
            existing: EXISTING,
            signal: controller.signal,
        }),
        (error: unknown) => {
            assert.equal(memoryFormationFailedModelError(error), abort);
            assert.deepEqual(memoryFormationFailedModelUsage(error), {
                phase: 'reconciliation',
                tokenUsage: usage,
                tokenUsageComplete: true,
                modelCallCount: 1,
                modelCallCountComplete: true,
                repairCount: 0,
            });
            return true;
        },
    );
});

void test('an empty extraction never reaches the model at all', async () => {
    const executor = new CapturingExecutor();
    const result = await reconciler(executor).reconcile({
        job: job(),
        attempt: 1,
        claims: [],
        existing: EXISTING,
        signal: new AbortController().signal,
    });

    assert.equal(executor.calls.length, 0);
    assert.deepEqual(result.decisions, []);
    assert.equal(result.decisionsJson, '{"decisions":[]}');
    assert.equal(result.modelCallCount, 0);
    assert.equal(result.modelCallCountComplete, true);
    assert.equal(result.repairCount, 0);
});

void test('reconciliation reports an exact zero for a hook-observed preflight failure', async () => {
    const executor: LlmExecutor = {
        async run(_prompt, context) {
            const attemptId = await reserveProviderDispatch(context);
            assert.ok(attemptId);
            await context.providerBudget?.release(attemptId);
            throw new Error('provider request was not dispatched');
        },
    };

    await assert.rejects(
        reconciler(executor).reconcile({
            job: job(),
            attempt: 1,
            claims: CLAIMS,
            existing: EXISTING,
            signal: new AbortController().signal,
        }),
        (error: unknown) => {
            assert.deepEqual(memoryFormationFailedModelUsage(error), {
                phase: 'reconciliation',
                tokenUsage: null,
                tokenUsageComplete: true,
                modelCallCount: 0,
                modelCallCountComplete: true,
                repairCount: 0,
            });
            return true;
        },
    );
});

void test('reconciliation keeps reported usage but marks an uninstrumented call incomplete', async () => {
    const usage = reconciliationTokenUsage();
    const executor: LlmExecutor = {
        async run() {
            return {
                output: '{"decisions":[{"ref":"a","action":"NOOP"}]}',
                sessionId: null,
                tokenUsage: usage,
            };
        },
    };

    const result = await reconciler(executor).reconcile({
        job: job(),
        attempt: 1,
        claims: CLAIMS,
        existing: EXISTING,
        signal: new AbortController().signal,
    });

    assert.equal(result.modelCallCount, 0);
    assert.equal(result.modelCallCountComplete, false);
    assert.deepEqual(result.tokenUsage, usage);
    assert.equal(result.tokenUsageComplete, false);
});

void test('reconciliation returns settled usage when executor usage disagrees', async () => {
    const executor: LlmExecutor = {
        async run(_prompt, context) {
            const attemptId = await reserveProviderDispatch(context);
            assert.ok(attemptId);
            await context.providerBudget?.settle(attemptId, {
                inputTokens: 31,
                cachedInputTokens: 5,
                outputTokens: 8,
            });
            return {
                output: '{"decisions":[{"ref":"a","action":"NOOP"}]}',
                sessionId: null,
                tokenUsage: reconciliationTokenUsage(),
            };
        },
    };

    const result = await reconciler(executor).reconcile({
        job: job(),
        attempt: 1,
        claims: CLAIMS,
        existing: EXISTING,
        signal: new AbortController().signal,
    });

    assert.equal(result.modelCallCount, 1);
    assert.equal(result.modelCallCountComplete, true);
    assert.deepEqual(result.tokenUsage, {
        inputTokens: 31,
        cachedInputTokens: 5,
        outputTokens: 8,
    });
    assert.equal(result.tokenUsageComplete, false);
});

void test('malformed and provider-rejected model output surfaces only static safe errors', async () => {
    const opaqueToken = 'opaque-access-value-123456';
    for (const executor of [
        new CapturingExecutor(opaqueToken),
        new CapturingExecutor(JSON.stringify({
            decisions: [{ref: 'a', action: 'NOT_AN_ACTION', reason: opaqueToken}],
        })),
        Object.assign(new CapturingExecutor(), {
            error: new Error(`Provider rejected malformed output near ${opaqueToken}`),
        }),
    ]) {
        await assert.rejects(
            reconciler(executor).reconcile({
                job: job(),
                attempt: 1,
                claims: CLAIMS,
                existing: EXISTING,
                signal: new AbortController().signal,
            }),
            (error: unknown) => {
                const underlying = memoryFormationFailedModelError(error);
                assert.ok(underlying instanceof MemoryFormationModelOutputError);
                assert.match(
                    underlying.code,
                    /^memory_formation_reconciliation_output_(?:invalid|provider_failed)$/u,
                );
                assert.doesNotMatch(underlying.message, /opaque-access|opaque-acc/u);
                return true;
            },
        );
    }
});

void test('reconciliation schema failure retains safe coordinates through the usage error carrier', async () => {
    const executor = new CapturingExecutor('{"decisions":[{"ref":"a","action":"private-invalid-action"}]}');
    await assert.rejects(reconciler(executor).reconcile({job: job(), attempt: 1, claims: CLAIMS,
        existing: EXISTING, signal: new AbortController().signal}), (error: unknown) => {
        const issues = curatorValidationIssues(memoryFormationFailedModelError(error));
        assert.ok(issues?.some((issue) => issue.path.startsWith('$.decisions[0]')));
        assert.doesNotMatch(JSON.stringify(issues), /private-invalid-action/);
        return true;
    });
});

void test('decisions are validated against the contract before anything is planned', async () => {
    const executor = new CapturingExecutor(
        '{"decisions":[{"ref":"a","action":"UPDATE","target":{"entity":"Note","id":"note-1"},"reason":"changed"}]}',
    );
    const result = await reconciler(executor).reconcile({
        job: job(),
        attempt: 1,
        claims: CLAIMS,
        existing: EXISTING,
        signal: new AbortController().signal,
    });
    assert.deepEqual(result.decisions, [
        {
            ref: 'a',
            action: 'UPDATE',
            target: {entity: 'Note', id: 'note-1'},
            reason: 'changed',
        },
    ]);

    for (const invalidOutput of [
        '{"decisions":[{"ref":"a","action":"OVERWRITE"}]}',
        '{"decisions":[{"ref":"a","action":"UPDATE","target":{"entity":"Note","id":"note-1"}}]}',
        '{"decisions":[{"ref":"a","action":"INVALIDATE","target":{"entity":"Note","id":"note-1"},"reason":"obsolete"}]}',
    ]) {
        const invalid = new CapturingExecutor(invalidOutput);
        await assert.rejects(reconciler(invalid).reconcile({
            job: job(),
            attempt: 1,
            claims: CLAIMS,
            existing: EXISTING,
            signal: new AbortController().signal,
        }));
    }
});

void test('an exact-equivalent NOOP preserves its evidence-only target', async () => {
    const executor = new CapturingExecutor(
        '{"decisions":[{"ref":"a","action":"NOOP","target":{"entity":"Note","id":"note-1"}}]}',
    );
    const result = await reconciler(executor).reconcile({
        job: job(),
        attempt: 1,
        claims: CLAIMS,
        existing: [existingNode({sourceKind: 'formation_auto'})],
        signal: new AbortController().signal,
    });

    assert.deepEqual(result.decisions, [{
        ref: 'a',
        action: 'NOOP',
        target: {entity: 'Note', id: 'note-1'},
    }]);
});

void test('ADD retains an explicitly eligible slot source without changing the extracted claim', async () => {
    const claim: MemoryCandidate = {...CLAIMS[0], attribute: 'project-storage-engine:Atlas', subject: {kind: 'team'}};
    const slotSource = {entity: 'Note', id: 'note-1'};
    for (const sourceKind of ['formation_auto', 'agent_explicit']) {
        const entry: MemoryNode = {...existingNode({sourceKind}),
            system: {...EMPTY_MEMORY_ENTRY_SYSTEM, sourceKind, claimAttribute: 'storage-engine:Atlas'}};
        const executor = new CapturingExecutor(JSON.stringify({decisions: [{ref: 'a', action: 'ADD', slotSource}]}));
        const result = await reconciler(executor).reconcile({job: job(), attempt: 1, claims: [claim], existing: [entry],
            targetEligibility: new Map([['Note\u0000note-1', {candidateRefs: ['a'], sameSlotCandidateRefs: [],
                claimSlotDigest: `sha256:${'a'.repeat(64)}`}]]), signal: new AbortController().signal});
        assert.deepEqual(result.decisions, [{ref: 'a', action: 'ADD', slotSource}]);
        assert.deepEqual(JSON.parse(result.decisionsJson) as unknown, {decisions: result.decisions});
        const plan = planMemoryFormationDecisions({claims: [claim], decisions: result.decisions,
            existing: [{...slotSource, sourceKind, claimAttribute: entry.system.claimAttribute}]});
        assert.deepEqual(plan.candidates, [claim]);
        assert.deepEqual(plan.slotSources, {a: slotSource});
        assert.deepEqual(plan.targets, {});
        assert.deepEqual(plan.evidenceTargets, {});
        assert.deepEqual(plan.invalidate, []);
    }
});

void test('ADD rejects missing, unsafe, unbound and incompatible slot sources instead of publishing an unbound claim', async () => {
    const claim: MemoryCandidate = {...CLAIMS[0], attribute: 'project-storage-engine:Atlas', subject: {kind: 'team'}};
    const entry: MemoryNode = {...existingNode(), system: {...EMPTY_MEMORY_ENTRY_SYSTEM,
        sourceKind: 'agent_explicit', claimAttribute: 'storage-engine:Atlas'}};
    const eligibility = {candidateRefs: ['a'], sameSlotCandidateRefs: [], claimSlotDigest: `sha256:${'a'.repeat(64)}`};
    const input: MemoryFormationReconcileInput = {job: job(), attempt: 1, claims: [claim], existing: [entry],
        targetEligibility: new Map([['Note\u0000note-1', eligibility]]), signal: new AbortController().signal};
    const slotSource = {entity: 'Note', id: 'note-1'};
    const variants = [
        {label: 'missing entry', input: {...input, existing: []}},
        {label: 'missing eligibility', input: {...input, targetEligibility: undefined}},
        {label: 'missing candidate membership', input: {...input,
            targetEligibility: new Map([['Note\u0000note-1', {...eligibility, candidateRefs: undefined}]])}},
        {label: 'wrong candidate membership', input: {...input,
            targetEligibility: new Map([['Note\u0000note-1', {...eligibility, candidateRefs: ['other']}]])}},
        {label: 'missing slot digest', input: {...input,
            targetEligibility: new Map([['Note\u0000note-1', {...eligibility, claimSlotDigest: null}]])}},
        {label: 'cross entity', input: {...input, claims: [{...claim, entity: 'Fact'}]}},
        {label: 'missing candidate attribute', input: {...input, claims: [{...claim, attribute: undefined}]}},
        {label: 'missing candidate subject', input: {...input, claims: [{...claim, subject: undefined}]}},
        {label: 'increment', input: {...input, claims: [{...claim, scalar: {operation: 'increment', value: 1, unit: 'count'}}]}},
        {label: 'nonclaim source', input: {...input, existing: [{...entry, system: {...entry.system, claimAttribute: null}}]}},
        {label: 'filtered unsafe source', input: {...input, existing: [{...entry, data: {body: `Credential: ${ACCESS_TOKEN}`}}]}},
    ] satisfies readonly {label: string; input: MemoryFormationReconcileInput}[];
    for (const variant of variants) {
        const executor = new CapturingExecutor(JSON.stringify({decisions: [{ref: 'a', action: 'ADD', slotSource}]}));
        executor.result.tokenUsage = reconciliationTokenUsage();
        await assert.rejects(reconciler(executor).reconcile(variant.input), (error: unknown) => {
            assert.ok(memoryFormationFailedModelError(error) instanceof MemoryFormationModelOutputError, variant.label);
            assert.deepEqual(memoryFormationFailedModelUsage(error)?.tokenUsage, reconciliationTokenUsage());
            assert.doesNotMatch(error instanceof Error ? error.message : '', /Atlas|note-1|opaque-access/u);
            return true;
        });
    }
    const unsafe = new CapturingExecutor(JSON.stringify({decisions: [{ref: 'a', action: 'ADD',
        slotSource: {...slotSource, id: ACCESS_TOKEN}}]}));
    await assert.rejects(reconciler(unsafe).reconcile(input));
    const ambiguous = new CapturingExecutor(JSON.stringify({decisions: [{ref: 'a', action: 'ADD',
        slotSource, target: slotSource}]}));
    await assert.rejects(reconciler(ambiguous).reconcile(input));
});

void test('nullable or omitted ADD slot sources preserve separate named scopes without inferred binding', async () => {
    for (const slotSource of [null, undefined]) {
        const claim: MemoryCandidate = {...CLAIMS[0], attribute: 'storage-engine:OtherProject', subject: {kind: 'team'}};
        const executor = new CapturingExecutor(JSON.stringify({decisions: [{ref: 'a', action: 'ADD', slotSource}]}));
        const result = await reconciler(executor).reconcile({job: job(), attempt: 1, claims: [claim], existing: EXISTING,
            signal: new AbortController().signal});
        assert.deepEqual(result.decisions, [{ref: 'a', action: 'ADD'}]);
        assert.deepEqual(planMemoryFormationDecisions({claims: [claim], decisions: result.decisions, existing: []}).slotSources, {});
    }
});

void test('an equivalent cross-slot claim can be skipped without authorizing a targeted mutation', async () => {
    const data = {title: 'Работает в UTC+3', body: 'Отвечает до 19:00 по московскому времени'};
    const claim: MemoryCandidate = {...CLAIMS[0], data, attribute: 'working-hours', subject: {kind: 'team'}};
    for (const sourceKind of ['agent_explicit', 'formation_auto']) {
        const entry: MemoryNode = {...existingNode({sourceKind, data}),
            system: {...EMPTY_MEMORY_ENTRY_SYSTEM, sourceKind, claimAttribute: 'availability'}};
        const targetEligibility = new Map([['Note\u0000note-1', {
            candidateRefs: ['a'], sameSlotCandidateRefs: [],
        }]]);
        const executor = new CapturingExecutor(JSON.stringify({decisions: [
            {ref: 'a', action: 'NOOP', target: null},
        ]}));
        const input = {job: job(), attempt: 1, claims: [claim], existing: [entry], targetEligibility,
            signal: new AbortController().signal};
        const result = await reconciler(executor).reconcile(input);
        assert.deepEqual(result.decisions, [{ref: 'a', action: 'NOOP'}]);
        const plan = planMemoryFormationDecisions({claims: [claim], decisions: result.decisions,
            existing: [{entity: entry.entity, id: entry.id, sourceKind}]});
        assert.deepEqual(plan.candidates, []);
        assert.deepEqual(plan.targets, {});
        assert.deepEqual(plan.evidenceTargets, {});
        assert.deepEqual(plan.invalidate, []);
        assert.match(executor.calls[0]?.context.systemPrompt ?? '',
            /For an equivalent entry whose source is not formation_auto, use NOOP with target=null/u);
        assert.match(executor.calls[0]?.prompt ?? '', /equivalent entry with a different slot/u);

        const targeted = new CapturingExecutor(JSON.stringify({decisions: [{
            ref: 'a', action: 'NOOP', target: {entity: entry.entity, id: entry.id},
        }]}));
        assert.deepEqual((await reconciler(targeted).reconcile(input)).decisions,
            [{ref: 'a', action: 'ADD'}], 'cross-slot NOOP cannot attach evidence');
    }
});

void test('a cross-entity UPDATE is made additive before publication', async () => {
    const episode: MemoryCandidate = {
        ref: 'trip',
        entity: 'Episode',
        data: {
            title: 'Five-day San Francisco wedding trip',
            summary: 'The user visited San Francisco for a wedding.',
            participants: [],
            tags: [],
        },
        relations: [],
    };
    const executor = new CapturingExecutor(JSON.stringify({
        decisions: [{
            ref: 'trip',
            action: 'UPDATE',
            target: {entity: 'Fact', id: 'fact-1'},
            reason: 'changed',
            explanation: 'The entries describe the same trip.',
        }],
    }));

    const result = await reconciler(executor).reconcile({
        job: job(),
        attempt: 1,
        claims: [episode],
        existing: [{
            ...existingNode({id: 'fact-1'}),
            entity: 'Fact',
        }],
        signal: new AbortController().signal,
    });

    assert.deepEqual(result.decisions, [{
        ref: 'trip',
        action: 'ADD',
        explanation: 'The entries describe the same trip.',
    }]);
    assert.equal(result.modelCallCount, 1);
    assert.equal(result.modelCallCountComplete, true);
    assert.equal(result.repairCount, 0);
    assert.deepEqual(JSON.parse(result.decisionsJson) as unknown, {
        decisions: result.decisions,
    });
});

void test('credential values are stripped from decision explanations without retrying the batch', async () => {
    const safeExplanation = 'Запись устарела после переезда.';
    const claims: readonly MemoryCandidate[] = [
        ...CLAIMS,
        {ref: 'known', entity: 'Note', data: {title: 'Known claim'}, relations: []},
        {ref: 'new', entity: 'Note', data: {title: 'New claim'}, relations: []},
        {ref: 'safe', entity: 'Note', data: {title: 'Safe claim'}, relations: []},
    ];
    const executor = new CapturingExecutor(JSON.stringify({
        decisions: [
            {
                ref: 'a',
                action: 'UPDATE',
                target: {entity: 'Note', id: 'note-1'},
                reason: 'changed',
                explanation: `Provider returned ${ACCESS_TOKEN}`,
            },
            {ref: 'known', action: 'NOOP', explanation: `Known value: ${ACCESS_TOKEN}`},
            {ref: 'new', action: 'ADD', explanation: `New value: ${ACCESS_TOKEN}`},
            {ref: 'safe', action: 'NOOP', explanation: safeExplanation},
        ],
    }));

    const result = await reconciler(executor).reconcile({
        job: job(),
        attempt: 1,
        claims,
        existing: EXISTING,
        signal: new AbortController().signal,
    });

    assert.deepEqual(result.decisions, [
        {
            ref: 'a',
            action: 'UPDATE',
            target: {entity: 'Note', id: 'note-1'},
            reason: 'changed',
        },
        {ref: 'known', action: 'NOOP'},
        {ref: 'new', action: 'ADD'},
        {ref: 'safe', action: 'NOOP', explanation: safeExplanation},
    ]);
    assert.deepEqual(JSON.parse(result.decisionsJson) as unknown, {
        decisions: result.decisions,
    });
    assert.doesNotMatch(result.decisionsJson, new RegExp(ACCESS_TOKEN, 'u'));

    const plan = planMemoryFormationDecisions({
        claims,
        decisions: result.decisions,
        existing: [{entity: 'Note', id: 'note-1', sourceKind: 'agent_explicit'}],
    });
    assert.deepEqual(plan.candidates[0]?.relations, []);
});

void test('a batch with discarded unsafe targets fails before returning partial durable JSON', async () => {
    const claims: readonly MemoryCandidate[] = [
        ...CLAIMS,
        {ref: 'b', entity: 'Note', data: {title: 'Second claim'}, relations: []},
        {ref: 'c', entity: 'Note', data: {title: 'Third claim'}, relations: []},
    ];
    const executor = new CapturingExecutor(JSON.stringify({
        decisions: [
            {ref: 'sk-unsafe-ref-12345678', action: 'ADD'},
            {
                ref: 'a',
                action: 'UPDATE',
                target: {entity: 'Note', id: ACCESS_TOKEN},
                reason: 'changed',
            },
            {
                ref: 'b',
                action: 'INVALIDATE',
                target: {entity: 'Note', id: 'missing-safe-id'},
                reason: 'wrong',
            },
            {
                ref: 'c',
                action: 'ADD',
                target: {entity: 'Note', id: ACCESS_TOKEN},
            },
        ],
    }));

    await assert.rejects(reconciler(executor).reconcile({
        job: job(),
        attempt: 1,
        claims,
        existing: EXISTING,
        signal: new AbortController().signal,
    }), (error: unknown) => {
        const underlying = memoryFormationFailedModelError(error);
        assert.ok(underlying instanceof MemoryFormationModelOutputError);
        assert.equal(underlying.code, 'memory_formation_reconciliation_output_invalid');
        assert.doesNotMatch(underlying.message, /(?:unsafe-ref|opaque-access|missing-safe-id)/u);
        return true;
    });
});

for (const scenario of [
    {name: 'empty decisions', decisions: []},
    {name: 'partial decisions', decisions: [{ref: 'a', action: 'ADD'}]},
    {name: 'unknown reference', decisions: [{ref: 'unknown', action: 'NOOP'}]},
    {name: 'unsafe reference', decisions: [{ref: ACCESS_TOKEN, action: 'ADD'}]},
    {name: 'unknown mutation target', decisions: [
        {ref: 'a', action: 'ADD'},
        {ref: 'b', action: 'UPDATE', target: {entity: 'Note', id: 'missing'}, reason: 'changed'},
    ]},
    {name: 'unsafe mutation target', decisions: [
        {ref: 'a', action: 'ADD'},
        {ref: 'b', action: 'INVALIDATE', target: {entity: 'Note', id: ACCESS_TOKEN}, reason: 'wrong'},
    ]},
] as const) {
    void test(`reconciliation rejects ${scenario.name} with usage instead of implicit NOOP`, async () => {
        const executor = new CapturingExecutor(JSON.stringify({decisions: scenario.decisions}));
        const usage = reconciliationTokenUsage();
        executor.result.tokenUsage = usage;
        await assert.rejects(reconciler(executor).reconcile({
            job: job(),
            attempt: 1,
            claims: [...CLAIMS, {ref: 'b', entity: 'Note', data: {title: 'Second claim'}, relations: []}],
            existing: EXISTING,
            signal: new AbortController().signal,
        }), (error: unknown) => {
            const underlying = memoryFormationFailedModelError(error);
            assert.ok(underlying instanceof MemoryFormationModelOutputError);
            assert.equal(underlying.code, 'memory_formation_reconciliation_output_invalid');
            assert.equal(underlying.message, 'Memory reconciliation output was invalid.');
            assert.doesNotMatch(JSON.stringify(error), /opaque-access|unknown|missing/u);
            assert.deepEqual(memoryFormationFailedModelUsage(error), {
                phase: 'reconciliation',
                tokenUsage: usage,
                tokenUsageComplete: true,
                modelCallCount: 1,
                modelCallCountComplete: true,
                repairCount: 0,
            });
            return true;
        });
        assert.equal(executor.calls.length, 1);
    });
}

void test('explicit NOOP completes coverage while unrelated unsafe decisions are discarded', async () => {
    const executor = new CapturingExecutor(JSON.stringify({decisions: [
        {ref: ACCESS_TOKEN, action: 'ADD'},
        {ref: 'unknown', action: 'ADD'},
        {ref: 'a', action: 'NOOP', target: null},
    ]}));
    const result = await reconciler(executor).reconcile({job: job(), attempt: 1, claims: CLAIMS,
        existing: EXISTING, signal: new AbortController().signal});
    assert.deepEqual(result.decisions, [{ref: 'a', action: 'NOOP'}]);
    assert.equal(result.decisionsJson, '{"decisions":[{"ref":"a","action":"NOOP"}]}');
    assert.equal(result.repairCount, 0);
});

void test('a deterministic tombstone decision cannot conceal an omitted live claim', async () => {
    const executor = new CapturingExecutor('{"decisions":[]}');
    await assert.rejects(reconciler(executor, new FakeMemory(['forgotten'])).reconcile({
        job: job(), attempt: 1,
        claims: [...CLAIMS, {ref: 'forgotten', entity: 'Note', data: {title: 'Deleted'}, relations: []}],
        existing: EXISTING, signal: new AbortController().signal,
    }), (error: unknown) => memoryFormationFailedModelError(error) instanceof MemoryFormationModelOutputError);
    assert.equal(executor.calls.length, 1);
});

function reconciliationTokenUsage(): RunTokenUsage {
    return {
        inputTokens: 37,
        cachedInputTokens: 6,
        outputTokens: 9,
        totalTokens: 46,
        cachedInputStatus: 'actual',
        cachedInputSource: 'test_cache',
        rawUsage: {source: 'reconciliation-test'},
    };
}
