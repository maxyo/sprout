import 'reflect-metadata';
import assert from 'node:assert/strict';
import {after, afterEach, before, beforeEach, test} from 'node:test';
import {EventEmitter2} from '@nestjs/event-emitter';
import {DataSource} from 'typeorm';
import {AgentConversationBindingEntity} from '../../../src/features/agents/llm/sessions/agent-conversation-binding.entity';
import {
    AgentConversationBindingRepository,
    AgentConversationBusyError,
    AgentConversationFenceError,
} from '../../../src/features/agents/llm/sessions/agent-conversation-binding.repository';
import {
    AGENT_CONVERSATION_SESSION_TTL_MS,
    AGENT_CONVERSATION_BINDING_REVOKED_EVENT,
    AgentConversationBindingUnavailableError,
    AgentConversationSessionService,
    agentConversationTeamKey,
    workflowMasterConversationScopeId,
    type AgentConversationBindingRevokedEvent,
    type AgentConversationRunContext,
} from '../../../src/features/agents/llm/sessions/agent-conversation-session.service';
import type {LlmContinuationStore} from '../../../src/features/agents/llm/sessions/llm-continuation.store';
import {serializeSqliteTransactions} from '../../../src/platform/persistence/sqlite-transaction-serializer';

const BASE_TIME = new Date('2026-08-11T00:00:00.000Z');
const KEY = {
    callerAgent: 'assistant',
    principalUserId: 'canonical-user',
    teamId: ' Core Platform ',
    targetAgent: 'workflow-master',
} as const;

let dataSource: DataSource;
let bindings: AgentConversationBindingRepository;
let revoked: string[];
let bindingEvents: AgentConversationBindingRevokedEvent[];
let sessions: AgentConversationSessionService;

before(async () => {
    dataSource = new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        entities: [AgentConversationBindingEntity],
        synchronize: true,
    });
    await dataSource.initialize();
    serializeSqliteTransactions(dataSource);
    bindings = new AgentConversationBindingRepository(
        dataSource.getRepository(AgentConversationBindingEntity),
    );
});

after(async () => {
    await dataSource.destroy();
});

beforeEach(() => {
    revoked = [];
    bindingEvents = [];
    const continuations = {
        async revoke(id: string) {
            revoked.push(id);
        },
    } as unknown as LlmContinuationStore;
    const events = new EventEmitter2();
    events.on(
        AGENT_CONVERSATION_BINDING_REVOKED_EVENT,
        (event: AgentConversationBindingRevokedEvent) => bindingEvents.push(event),
    );
    sessions = new AgentConversationSessionService(bindings, continuations, events);
});

afterEach(async () => {
    await dataSource.query('DELETE FROM "agent_conversation_bindings"');
});

void test('binding repository serializes turns and fences stale head updates', async () => {
    const key = persistedKey();
    const first = await bindings.acquire({
        ...key,
        now: BASE_TIME,
        leaseMs: 60_000,
        sessionTtlMs: AGENT_CONVERSATION_SESSION_TTL_MS,
    });

    await assert.rejects(
        bindings.acquire({
            ...key,
            now: new Date(BASE_TIME.getTime() + 1_000),
            leaseMs: 60_000,
            sessionTtlMs: AGENT_CONVERSATION_SESSION_TTL_MS,
        }),
        AgentConversationBusyError,
    );

    const advanced = await bindings.advanceHead(
        first,
        'continuation-1',
        new Date(BASE_TIME.getTime() + 2_000),
        new Date(BASE_TIME.getTime() + AGENT_CONVERSATION_SESSION_TTL_MS),
    );
    assert.equal(advanced.revision, 1);
    assert.equal(advanced.headContinuationId, 'continuation-1');

    const second = await bindings.acquire({
        ...key,
        now: new Date(BASE_TIME.getTime() + 3_000),
        leaseMs: 60_000,
        sessionTtlMs: AGENT_CONVERSATION_SESSION_TTL_MS,
    });
    assert.equal(second.bindingId, first.bindingId);
    assert.equal(second.revision, 1);
    assert.equal(second.headContinuationId, 'continuation-1');

    await assert.rejects(
        bindings.advanceHead(
            first,
            'stale-sibling',
            new Date(BASE_TIME.getTime() + 4_000),
            new Date(BASE_TIME.getTime() + AGENT_CONVERSATION_SESSION_TTL_MS),
        ),
        AgentConversationFenceError,
    );
    await bindings.releaseLease(second);
});

void test('head advance waits for an unrelated transaction rollback', async () => {
    const lease = await bindings.acquire({
        ...persistedKey(),
        now: BASE_TIME,
        leaseMs: 60_000,
        sessionTtlMs: AGENT_CONVERSATION_SESSION_TTL_MS,
    });
    const transactionStarted = deferred();
    const rollbackGate = deferred();
    const unrelatedTransaction = bindings.transaction(async (manager) => {
        await manager.query('SELECT 1');
        transactionStarted.resolve();
        await rollbackGate.promise;
        throw new Error('unrelated rollback');
    });
    const rollbackAssertion = assert.rejects(
        unrelatedTransaction,
        /unrelated rollback/u,
    );
    await transactionStarted.promise;

    let advanceSettled = false;
    const advancing = bindings.advanceHead(
        lease,
        'serialized-head',
        new Date(BASE_TIME.getTime() + 1_000),
        new Date(BASE_TIME.getTime() + AGENT_CONVERSATION_SESSION_TTL_MS),
    ).finally(() => {
        advanceSettled = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(advanceSettled, false);

    rollbackGate.resolve();
    await rollbackAssertion;
    const advanced = await advancing;
    assert.equal(advanced.headContinuationId, 'serialized-head');
    assert.equal(
        (await bindings.findById(lease.bindingId))?.headContinuationId,
        'serialized-head',
    );
});

void test('binding lookup cannot observe a rolled-back phantom head', async () => {
    const lease = await bindings.acquire({
        ...persistedKey(),
        now: BASE_TIME,
        leaseMs: 60_000,
        sessionTtlMs: AGENT_CONVERSATION_SESSION_TTL_MS,
    });
    const transactionStarted = deferred();
    const rollbackGate = deferred();
    const unrelatedTransaction = bindings.transaction(async (manager) => {
        await manager.getRepository(AgentConversationBindingEntity).createQueryBuilder()
            .update(AgentConversationBindingEntity)
            .set({headContinuationId: 'phantom-head'})
            .where('id = :id', {id: lease.bindingId})
            .execute();
        transactionStarted.resolve();
        await rollbackGate.promise;
        throw new Error('phantom rollback');
    });
    const rollbackAssertion = assert.rejects(
        unrelatedTransaction,
        /phantom rollback/u,
    );
    await transactionStarted.promise;

    let lookupSettled = false;
    const lookup = bindings.findById(lease.bindingId).finally(() => {
        lookupSettled = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(lookupSettled, false);

    rollbackGate.resolve();
    await rollbackAssertion;
    assert.equal((await lookup)?.headContinuationId, null);
    await bindings.releaseLease(lease);
});

void test('binding lifecycle rotation fences a stale lease from a replacement scope row', async () => {
    const key = persistedKey();
    const stale = await bindings.acquire({
        ...key,
        now: BASE_TIME,
        leaseMs: 60_000,
        sessionTtlMs: AGENT_CONVERSATION_SESSION_TTL_MS,
    });
    assert.equal(
        await bindings.deleteLeased(stale, new Date(BASE_TIME.getTime() + 1_000)),
        true,
    );
    const replacement = await bindings.acquire({
        ...key,
        now: new Date(BASE_TIME.getTime() + 2_000),
        leaseMs: 60_000,
        sessionTtlMs: AGENT_CONVERSATION_SESSION_TTL_MS,
    });
    assert.notEqual(replacement.bindingId, stale.bindingId);

    await assert.rejects(
        bindings.advanceHead(
            stale,
            'stale-head',
            new Date(BASE_TIME.getTime() + 3_000),
            new Date(BASE_TIME.getTime() + AGENT_CONVERSATION_SESSION_TTL_MS),
        ),
        AgentConversationFenceError,
    );
    await bindings.releaseLease(replacement);
});

void test('managed session advances one durable head and failed turns do not advance it', async () => {
    const contexts: AgentConversationRunContext[] = [];
    await sessions.run(KEY, async (context) => {
        contexts.push(context);
        return {
            status: 'completed',
            sessionId: 'continuation-1',
            continuation: {kind: 'fresh', continuationId: 'continuation-1'} as const,
        };
    });

    const firstContext = contexts[0];
    assert.ok(firstContext);
    assert.equal(firstContext.headContinuationId, null);
    assert.match(firstContext.scopeId, /^agent-conversation:[0-9a-f-]{36}$/u);
    assert.deepEqual(firstContext.expiryPolicy, {
        mode: 'sliding',
        ttlMs: AGENT_CONVERSATION_SESSION_TTL_MS,
    });
    const afterFirst = await sessions.resolveActiveBinding(KEY);
    assert.ok(afterFirst);
    assert.equal(afterFirst.revision, 1);

    await sessions.run(KEY, async (context) => {
        assert.equal(context.headContinuationId, 'continuation-1');
        return {
            status: 'failed',
            sessionId: 'failed-child',
            continuation: {
                kind: 'branched',
                sourceContinuationId: 'continuation-1',
                continuationId: 'failed-child',
            } as const,
        };
    });
    assert.deepEqual(revoked, ['failed-child']);
    assert.equal((await sessions.resolveActiveBinding(KEY))?.revision, 1);

    await sessions.run(KEY, async (context) => ({
        status: 'completed',
        sessionId: 'continuation-2',
        continuation: {
            kind: 'branched',
            sourceContinuationId: context.headContinuationId ?? '',
            continuationId: 'continuation-2',
        } as const,
    }));
    assert.equal((await sessions.resolveActiveBinding(KEY))?.revision, 2);
});

void test('managed session rotates an incompatible head and retries once as fresh', async () => {
    await sessions.run(KEY, async () => ({
        status: 'completed',
        sessionId: 'incompatible-head',
        continuation: {kind: 'fresh', continuationId: 'incompatible-head'} as const,
    }));
    const previous = await sessions.resolveActiveBinding(KEY);
    assert.ok(previous);
    const contexts: AgentConversationRunContext[] = [];

    const result = await sessions.run(KEY, async (context) => {
        contexts.push(context);
        if (context.headContinuationId !== null) {
            return {
                status: 'failed',
                sessionId: null,
                continuation: {kind: 'none'} as const,
                failureKind: 'continuation_compatibility' as const,
            };
        }
        return {
            status: 'completed',
            sessionId: 'fresh-after-rotation',
            continuation: {kind: 'fresh', continuationId: 'fresh-after-rotation'} as const,
        };
    });

    assert.equal(result.status, 'completed');
    assert.equal(contexts.length, 2);
    assert.equal(contexts[0]?.headContinuationId, 'incompatible-head');
    assert.equal(contexts[1]?.headContinuationId, null);
    assert.notEqual(contexts[1]?.binding.id, previous.id);
    assert.deepEqual(revoked, ['incompatible-head']);
    assert.deepEqual(bindingEvents, [{bindingId: previous.id, reason: 'incompatible'}]);
    assert.equal((await sessions.resolveActiveBinding(KEY))?.revision, 1);
});

void test('managed session does not loop when a fresh retry is also incompatible', async () => {
    await sessions.run(KEY, async () => ({
        status: 'completed',
        sessionId: 'incompatible-head',
        continuation: {kind: 'fresh', continuationId: 'incompatible-head'} as const,
    }));
    let attempts = 0;

    const result = await sessions.run(KEY, async () => {
        attempts += 1;
        return {
            status: 'failed',
            sessionId: null,
            continuation: {kind: 'none'} as const,
            failureKind: 'continuation_compatibility' as const,
        };
    });

    assert.equal(result.status, 'failed');
    assert.equal(attempts, 2);
    assert.deepEqual(revoked, ['incompatible-head']);
    assert.equal((await sessions.resolveActiveBinding(KEY))?.revision, 0);
});

void test('a new service instance resumes the persisted binding head', async () => {
    await sessions.run(KEY, async () => ({
        status: 'completed',
        sessionId: 'before-restart-head',
        continuation: {kind: 'fresh', continuationId: 'before-restart-head'} as const,
    }));
    const restartedContinuations = {
        async revoke(id: string) {
            revoked.push(id);
        },
    } as unknown as LlmContinuationStore;
    const restarted = new AgentConversationSessionService(bindings, restartedContinuations);

    await restarted.run(KEY, async (context) => {
        assert.equal(context.headContinuationId, 'before-restart-head');
        return {
            status: 'completed',
            sessionId: 'after-restart-head',
            continuation: {
                kind: 'branched',
                sourceContinuationId: 'before-restart-head',
                continuationId: 'after-restart-head',
            } as const,
        };
    });
    assert.equal((await restarted.resolveActiveBinding(KEY))?.revision, 2);
});

void test('reset revokes the head, rotates binding identity and rejects stale references', async () => {
    await sessions.run(KEY, async () => ({
        status: 'completed',
        sessionId: 'continuation-before-reset',
        continuation: {kind: 'fresh', continuationId: 'continuation-before-reset'} as const,
    }));
    const previous = await sessions.resolveActiveBinding(KEY);
    assert.ok(previous);
    assert.deepEqual(
        await sessions.assertActiveBinding({...KEY, bindingId: previous.id}),
        previous,
    );

    assert.equal(await sessions.reset(KEY), true);
    assert.deepEqual(revoked, ['continuation-before-reset']);
    assert.deepEqual(bindingEvents, [{bindingId: previous.id, reason: 'reset'}]);
    assert.equal(await sessions.resolveActiveBinding(KEY), null);
    await assert.rejects(
        sessions.assertActiveBinding({...KEY, bindingId: previous.id}),
        AgentConversationBindingUnavailableError,
    );

    let nextBindingId = '';
    await sessions.run(KEY, async (context) => {
        nextBindingId = context.binding.id;
        return {
            status: 'completed',
            sessionId: 'continuation-after-reset',
            continuation: {kind: 'fresh', continuationId: 'continuation-after-reset'} as const,
        };
    });
    assert.notEqual(nextBindingId, previous.id);
});

void test('a failed reset transaction releases its lease without deleting the binding', async () => {
    const now = new Date();
    const seeded = await bindings.acquire({
        ...persistedKey(),
        now,
        leaseMs: 60_000,
        sessionTtlMs: AGENT_CONVERSATION_SESSION_TTL_MS,
    });
    await bindings.advanceHead(
        seeded,
        'reset-failure-head',
        new Date(now.getTime() + 1),
        new Date(now.getTime() + AGENT_CONVERSATION_SESSION_TTL_MS),
    );
    const failingContinuations = {
        async revoke() {
            throw new Error('revocation write failed');
        },
    } as unknown as LlmContinuationStore;
    const failingSessions = new AgentConversationSessionService(bindings, failingContinuations);

    await assert.rejects(failingSessions.reset(KEY), /revocation write failed/u);
    const recovered = await bindings.acquire({
        ...persistedKey(),
        now: new Date(now.getTime() + 2),
        leaseMs: 60_000,
        sessionTtlMs: AGENT_CONVERSATION_SESSION_TTL_MS,
    });
    assert.equal(recovered.bindingId, seeded.bindingId);
    assert.equal(recovered.headContinuationId, 'reset-failure-head');
    await bindings.releaseLease(recovered);
});

void test('cleanup removes expired idle bindings before continuation GC and revokes their heads', async () => {
    const lease = await bindings.acquire({
        ...persistedKey(),
        now: BASE_TIME,
        leaseMs: 1_000,
        sessionTtlMs: 5_000,
    });
    await bindings.advanceHead(
        lease,
        'expired-head',
        new Date(BASE_TIME.getTime() + 100),
        new Date(BASE_TIME.getTime() + 5_000),
    );

    assert.equal(await sessions.cleanupExpired({
        now: new Date(BASE_TIME.getTime() + 5_001),
        limit: 10,
    }), 1);
    assert.deepEqual(revoked, ['expired-head']);
    assert.deepEqual(bindingEvents, [{bindingId: lease.bindingId, reason: 'expired'}]);
    assert.equal(await bindings.findById(lease.bindingId), null);
});

void test('a lazy expiry rotation revokes the previous head and publishes the old binding id', async () => {
    const expiredAt = new Date(Date.now() - 5_000);
    const oldLease = await bindings.acquire({
        ...persistedKey(),
        now: new Date(expiredAt.getTime() - 2_000),
        leaseMs: 1_000,
        sessionTtlMs: 1_000,
    });
    await bindings.advanceHead(
        oldLease,
        'lazy-expired-head',
        new Date(expiredAt.getTime() - 1_500),
        expiredAt,
    );

    let newBindingId = '';
    await sessions.run(KEY, async (context) => {
        newBindingId = context.binding.id;
        return {
            status: 'completed',
            sessionId: 'lazy-fresh-head',
            continuation: {kind: 'fresh', continuationId: 'lazy-fresh-head'} as const,
        };
    });

    assert.notEqual(newBindingId, oldLease.bindingId);
    assert.deepEqual(revoked, ['lazy-expired-head']);
    assert.deepEqual(bindingEvents, [{bindingId: oldLease.bindingId, reason: 'expired'}]);
});

void test('lazy expiry rotation rolls back when displaced head revocation fails', async () => {
    const expiredAt = new Date(Date.now() - 5_000);
    const oldLease = await bindings.acquire({
        ...persistedKey(),
        now: new Date(expiredAt.getTime() - 2_000),
        leaseMs: 1_000,
        sessionTtlMs: 1_000,
    });
    await bindings.advanceHead(
        oldLease,
        'rollback-expired-head',
        new Date(expiredAt.getTime() - 1_500),
        expiredAt,
    );
    let receivedTransactionManager = false;
    const failingContinuations = {
        async revoke(_id: string, options?: {manager?: unknown}) {
            receivedTransactionManager = options?.manager !== undefined;
            throw new Error('displaced revocation failed');
        },
    } as unknown as LlmContinuationStore;
    const failingSessions = new AgentConversationSessionService(bindings, failingContinuations);
    let executeCalled = false;

    await assert.rejects(
        failingSessions.run(KEY, async () => {
            executeCalled = true;
            return {
                status: 'completed',
                sessionId: 'must-not-run',
                continuation: {kind: 'fresh', continuationId: 'must-not-run'} as const,
            };
        }),
        /displaced revocation failed/u,
    );
    assert.equal(receivedTransactionManager, true);
    assert.equal(executeCalled, false);
    const retained = await bindings.findById(oldLease.bindingId);
    assert.equal(retained?.headContinuationId, 'rollback-expired-head');
    assert.equal(retained?.leaseToken, null);

    let replacementBindingId = '';
    await sessions.run(KEY, async (context) => {
        replacementBindingId = context.binding.id;
        return {
            status: 'completed',
            sessionId: 'replacement-head',
            continuation: {kind: 'fresh', continuationId: 'replacement-head'} as const,
        };
    });
    assert.notEqual(replacementBindingId, oldLease.bindingId);
    assert.deepEqual(revoked, ['rollback-expired-head']);
    assert.deepEqual(bindingEvents, [{bindingId: oldLease.bindingId, reason: 'expired'}]);
    assert.equal(await bindings.findById(oldLease.bindingId), null);
});

void test('binding lookups fail closed across canonical users and normalized teams', async () => {
    let ownerScopeId = '';
    await sessions.run(KEY, async (context) => {
        ownerScopeId = context.scopeId;
        return {
            status: 'completed',
            sessionId: 'owner-head',
            continuation: {kind: 'fresh', continuationId: 'owner-head'} as const,
        };
    });
    const ownerBinding = await sessions.resolveActiveBinding(KEY);
    assert.ok(ownerBinding);

    const otherUserKey = {...KEY, principalUserId: 'other-user'};
    const otherTeamKey = {...KEY, teamId: 'another-team'};
    assert.equal(await sessions.resolveActiveBinding(otherUserKey), null);
    assert.equal(await sessions.resolveActiveBinding(otherTeamKey), null);
    await assert.rejects(
        sessions.assertActiveBinding({...otherUserKey, bindingId: ownerBinding.id}),
        AgentConversationBindingUnavailableError,
    );
    await assert.rejects(
        sessions.assertActiveBinding({...otherTeamKey, bindingId: ownerBinding.id}),
        AgentConversationBindingUnavailableError,
    );

    let otherUserScopeId = '';
    await sessions.run(otherUserKey, async (context) => {
        otherUserScopeId = context.scopeId;
        return {
            status: 'completed',
            sessionId: 'other-user-head',
            continuation: {kind: 'fresh', continuationId: 'other-user-head'} as const,
        };
    });
    assert.notEqual(otherUserScopeId, ownerScopeId);
    assert.notEqual(
        (await sessions.resolveActiveBinding(otherUserKey))?.id,
        ownerBinding.id,
    );
});

void test('invocation proof requires the exact active binding scope', async () => {
    let managedScopeId = '';
    await sessions.run(KEY, async (context) => {
        managedScopeId = context.scopeId;
        assert.deepEqual(
            await sessions.assertBoundInvocation(KEY, context.scopeId),
            context.binding,
        );
        return {
            status: 'completed',
            sessionId: 'invocation-proof-head',
            continuation: {kind: 'fresh', continuationId: 'invocation-proof-head'} as const,
        };
    });

    assert.deepEqual(
        await sessions.assertBoundInvocation(KEY, managedScopeId),
        await sessions.resolveActiveBinding(KEY),
    );
    await assert.rejects(
        sessions.assertBoundInvocation(KEY, 'subagent:workflow-master'),
        AgentConversationBindingUnavailableError,
    );
    await assert.rejects(
        sessions.assertBoundInvocation(KEY, 'schedule:123:workflow-master'),
        AgentConversationBindingUnavailableError,
    );
    await assert.rejects(
        sessions.assertBoundInvocation({...KEY, principalUserId: 'other-user'}, managedScopeId),
        AgentConversationBindingUnavailableError,
    );
});

void test('team keys are channel-neutral, normalized and distinguish personal scope', () => {
    assert.equal(agentConversationTeamKey(' Core Platform '), 'team:Core Platform');
    assert.equal(agentConversationTeamKey(null), 'personal');
    assert.equal(agentConversationTeamKey(undefined), 'personal');
    assert.notEqual(agentConversationTeamKey('personal'), agentConversationTeamKey(null));
    assert.notEqual(agentConversationTeamKey('A'), agentConversationTeamKey('a'));
    assert.notEqual(agentConversationTeamKey('x  y'), agentConversationTeamKey('x y'));
    assert.equal(
        workflowMasterConversationScopeId('62ac596e-42ec-4773-947d-66ff03b5306a'),
        'agent-conversation:62ac596e-42ec-4773-947d-66ff03b5306a',
    );
    assert.throws(() => workflowMasterConversationScopeId('model-controlled-scope'));
});

function persistedKey() {
    return {
        callerAgent: KEY.callerAgent,
        principalUserId: KEY.principalUserId,
        teamKey: agentConversationTeamKey(KEY.teamId),
        targetAgent: KEY.targetAgent,
    };
}

function deferred(): Readonly<{promise: Promise<void>; resolve: () => void}> {
    let resolvePromise!: () => void;
    const promise = new Promise<void>((resolve) => {
        resolvePromise = resolve;
    });
    return {promise, resolve: resolvePromise};
}
