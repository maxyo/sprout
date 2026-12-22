import assert from 'node:assert/strict';
import test from 'node:test';
import {
    BenchChannelEventResponseSchema,
    BenchDrainResponseSchema,
    BenchFaultsResponseSchema,
    BenchSeedResponseSchema,
    BenchSnapshotResponseSchema,
    EvalConversationReplayResponseSchema,
    EvalConversationAuthorsProvisionResponseSchema,
    EvalFormationDrainResponseSchema,
    EvalFormationResponseSchema,
    EvalMemoryQueryResponseSchema,
    EvalRunResponseSchema,
    EvalTraceSchema,
} from '../src/sprout-contracts';

const NOW = '2026-09-02T10:00:00.000Z';

test('run response keeps preparation telemetry and tolerates unknown keys', () => {
    const parsed = EvalRunResponseSchema.parse({
        result: 'PostgreSQL',
        continuationId: 'cont-1',
        runId: 7,
        tokenUsage: {inputTokens: 100, cachedInputTokens: 10, outputTokens: 5},
        requestedRuntimeMode: 'configured',
        actualRuntimeMode: 'direct',
        futureField: 'ignored-but-kept',
        memoryPreparation: {
            status: 'completed',
            query: 'Atlas database',
            entities: ['Fact'],
            fields: ['title'],
            limit: 25,
            maxBytes: 4096,
            hitCount: 3,
            includedCount: 2,
            omittedCount: 1,
            candidateBytes: 900,
            injectedBytes: 500,
            hits: [{entity: 'Fact', id: 'f1', score: 0.9, included: true}],
            standingHitCount: 1,
            standingIncludedCount: 1,
            standingOmittedCount: 0,
            standingCandidateBytes: 100,
            standingInjectedBytes: 100,
            standingHits: [],
            projectionHitCount: 2,
            projectionIncludedCount: 1,
            projectionOmittedCount: 1,
            projectionCandidateBytes: 200,
            projectionInjectedBytes: 90,
            projectionHits: [{entity: 'Project', id: 'p1', score: 0.8, included: true}],
            reason: null,
        },
    });
    assert.equal(parsed.runId, 7);
    assert.equal(parsed.memoryPreparation?.omittedCount, 1);
    assert.equal(parsed.memoryPreparation?.hits[0]?.id, 'f1');
    assert.equal(parsed.memoryPreparation?.projectionHitCount, 2);
    assert.equal(parsed.memoryPreparation?.projectionHits?.[0]?.id, 'p1');
});

test('replay response accepts the bench channel envelope', () => {
    const parsed = EvalConversationReplayResponseSchema.parse({
        turnId: 't1',
        runId: 3,
        continuationId: 'cont-1',
        requestedRuntimeMode: 'configured',
        actualRuntimeMode: 'direct',
        memoryPreparation: {status: 'completed'},
        result: 'Imported response',
        tokenUsage: null,
        completion: {mode: 'importedAssistant'},
    });
    assert.equal(parsed.turnId, 't1');
    assert.equal(parsed.memoryPreparation.status, 'completed');
    assert.equal(parsed.memoryPreparation.hitCount, 0);
});

test('conversation author provision response is strict and preserves identity metadata', () => {
    const response = {
        authors: [{
            userId: 'eval:user:alice',
            teamId: 'eval:team:one',
            displayName: 'Alice',
            timezone: 'Europe/Nicosia',
            admin: true,
            identities: [{provider: 'slack', externalId: 'U123'}],
        }],
    };
    assert.deepEqual(EvalConversationAuthorsProvisionResponseSchema.parse(response), response);
    assert.equal(EvalConversationAuthorsProvisionResponseSchema.safeParse({
        ...response,
        ignored: true,
    }).success, false);
});

test('trace response defaults memoryRecall when the server is not the bench image', () => {
    const parsed = EvalTraceSchema.parse({
        run: {id: 5, status: 'completed', agent: 'bench-assistant', model: 'gpt-5.6-sol'},
        continuation: null,
        toolCalls: [{
            id: 1,
            runId: 5,
            agentName: 'bench-assistant',
            toolName: 'memory_recall',
            params: '<omitted>',
            response: '<omitted>',
            status: 'success',
            errorType: null,
            durationMs: 12,
            createdAt: NOW,
        }],
    });
    assert.deepEqual(parsed.memoryRecall, []);
    assert.equal(parsed.toolCalls[0]?.toolName, 'memory_recall');
});

test('trace response parses recall telemetry from the bench image', () => {
    const parsed = EvalTraceSchema.parse({
        run: {id: 5, status: 'completed'},
        toolCalls: [],
        memoryRecall: [{
            callIndex: 0,
            targets: [{entity: 'Fact', id: 'f1'}],
            resolved: [{entity: 'Fact', id: 'f1'}],
            missing: [],
            hits: [{entity: 'Fact', id: 'f0'}, {entity: 'Fact', id: 'f1'}],
            hitCount: 2,
            relationCount: 0,
            omitted: {hits: 0, relations: 0, contract: false},
            bytes: {response: 512, budget: 4096},
        }],
    });
    assert.equal(parsed.memoryRecall[0]?.resolved[0]?.id, 'f1');
    assert.deepEqual(parsed.memoryRecall[0]?.hits.map((hit) => hit.id), ['f0', 'f1']);
    assert.equal(parsed.memoryRecall[0]?.omitted.contract, false);
    assert.equal(parsed.continuation, null);
});

test('formation response defaults admission and phases on an older server', () => {
    const parsed = EvalFormationResponseSchema.parse({status: 'missing', sourceRunId: 9});
    assert.equal(parsed.admission, null);
    assert.deepEqual(parsed.phases, []);
    assert.deepEqual(parsed.decisions, []);
});

test('formation response parses admission and phase telemetry', () => {
    const parsed = EvalFormationResponseSchema.parse({
        status: 'completed',
        sourceRunId: 9,
        reconcileModel: 'gpt-5.6-terra',
        decisions: [{ref: 'c1', action: 'ADD'}],
        records: [{ref: 'c1', action: 'ADD', outcome: 'added'}],
        publishedEntryCount: 1,
        errorCode: null,
        admission: {
            status: 'deferred',
            reason: 'formation_capacity',
            recordedAt: NOW,
            availableAt: NOW,
        },
        phases: [{
            phase: 'extraction',
            provider: 'codex',
            model: 'gpt-5.6-luna',
            tokens: {input: 900, cachedInput: 100, output: 50},
            tokenUsageComplete: true,
            durationMs: 1200,
        }],
    });
    assert.equal(parsed.admission?.status, 'deferred');
    assert.equal(parsed.phases[0]?.model, 'gpt-5.6-luna');
    assert.equal(parsed.publishedEntryCount, 1);
    assert.equal(parsed.records[0]?.outcome, 'added');
});

test('formation drain response preserves bounded consolidation audit data', () => {
    const parsed = EvalFormationDrainResponseSchema.parse({
        now: NOW,
        consolidation: {queued: 1, scanIterations: 2},
        formation: {claimed: 1, completed: 1, failed: 0, iterations: 2},
        jobs: [{
            jobId: '00000000-0000-4000-8000-000000000042',
            sourceRunId: 9,
            conversationKey: `sha256:${'a'.repeat(64)}`,
            sourceTurnJobIds: [
                '00000000-0000-4000-8000-000000000040',
                '00000000-0000-4000-8000-000000000041',
            ],
            status: 'completed',
            consolidationModel: 'gpt-5.6-terra',
            reconcileModel: 'gpt-5.6-terra',
            sourceModel: 'gpt-5.6-sol',
            attempts: 1,
            publishedEntryCount: 2,
            errorCode: null,
            createdAt: NOW,
            finishedAt: NOW,
        }],
        jobsTruncated: false,
    });
    assert.equal(parsed.jobs[0]?.sourceTurnJobIds.length, 2);
    assert.equal(parsed.jobs[0]?.consolidationModel, 'gpt-5.6-terra');
});

test('memory query response is parsed', () => {
    const parsed = EvalMemoryQueryResponseSchema.parse({
        entries: [{
            entity: 'Fact',
            id: 'f1',
            system: {claimAttribute: 'database', sourceKind: 'formation_auto'},
            data: {title: 'Atlas: database'},
            createdAt: NOW,
            updatedAt: NOW,
        }],
        entryCount: 1,
        truncated: false,
    });
    assert.equal(parsed.entries[0]?.entity, 'Fact');
    assert.equal(parsed.entries[0]?.system.claimAttribute, 'database');
});

test('bench seed response carries an opaque recorded checkpoint', () => {
    const parsed = BenchSeedResponseSchema.parse({
        graphId: 'team-graph',
        nodes: [{ref: 'target', entity: 'Fact', id: 'f1'}],
        relations: [],
        tombstones: [],
        recordedCheckpoint: 'logical-checkpoint:000001',
    });
    assert.equal(parsed.recordedCheckpoint, 'logical-checkpoint:000001');
    assert.equal(parsed.nodes[0]?.ref, 'target');
});

test('bench snapshot response is parsed with counts', () => {
    const parsed = BenchSnapshotResponseSchema.parse({
        graphId: 'team-graph',
        capturedAt: NOW,
        recordedCheckpoint: null,
        nodes: [{
            entity: 'Fact',
            id: 'f1',
            data: {title: 'Atlas: database'},
            system: {sourceKind: 'explicit', accessCount: 0},
            meta: {version: 1, createdAt: NOW, updatedAt: NOW},
        }],
        relations: [],
        tombstones: [],
        counts: {nodes: 1, relations: 0, tombstones: 0},
    });
    assert.equal(parsed.counts.nodes, 1);
    assert.equal(parsed.nodes[0]?.system.sourceKind, 'explicit');
});

test('bench drain, faults and channel event responses are parsed', () => {
    const drain = BenchDrainResponseSchema.parse({
        admission: {reconciled: 1},
        consolidation: {queued: 1, scanIterations: 2},
        formation: {claimed: 1, completed: 1, failed: 0, iterations: 2},
        retention: {expired: 3},
        jobs: [{sourceRunId: 9, status: 'completed'}],
    });
    assert.equal(drain.formation?.completed, 1);
    assert.equal(drain.consolidation?.queued, 1);
    assert.equal(drain.retention?.expired, 3);

    const faults = BenchFaultsResponseSchema.parse({
        embedding: {mode: 'fail', failuresRemaining: 2, latencyMs: 0},
        memoryDatabase: {mode: 'healthy'},
    });
    assert.equal(faults.embedding.failuresRemaining, 2);

    const event = BenchChannelEventResponseSchema.parse({
        turnId: 't1',
        runId: 4,
        continuationId: 'cont-1',
        requestedRuntimeMode: 'configured',
        actualRuntimeMode: 'direct',
        memoryPreparation: {status: 'completed'},
        result: 'Imported response',
        tokenUsage: null,
        completion: {mode: 'importedAssistant'},
        channel: {
            kind: 'thread',
            provider: 'slack',
            channelId: 'C1',
            threadId: null,
            bound: false,
        },
    });
    assert.equal(event.channel.provider, 'slack');
    assert.equal(event.channel.bound, false);
});

test('malformed payloads still fail', () => {
    assert.throws(() => EvalFormationResponseSchema.parse({status: 'weird', sourceRunId: 1}));
    assert.throws(() => BenchSnapshotResponseSchema.parse({graphId: 'g', capturedAt: NOW}));
});
