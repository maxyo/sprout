import {
    BenchSnapshotResponseSchema,
    EvalFormationResponseSchema,
    EvalRunResponseSchema,
    EvalTraceSchema,
    type EvalFormationResponse,
    type EvalRunResponse,
    type EvalTrace,
} from '../../shared/src/sprout-contracts';
import type {MemorySnapshot} from '../../shared/src/snapshot';
import type {CheckContext} from '../src/checks';
import {
    ARTIFACT_SCHEMA_VERSION,
    BenchmarkCaseSchema,
    CaseCheckpointSchema,
    type BenchmarkCase,
    type CaseCheckpoint,
    type RunManifest,
} from '../src/contracts';
import {buildRunManifest, contractFlagsFromActive} from '../src/manifest';

const NOW = '2026-09-02T10:00:00.000Z';
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

export function retrievalFixture(): Extract<BenchmarkCase, {kind: 'scenario'}> {
    return BenchmarkCaseSchema.parse({
        schemaVersion: 1,
        kind: 'scenario',
        id: 11,
        title: 'Rare exact identifier',
        direction: 2,
        labels: ['answer', 'memory'],
        contract: ['M7'],
        tier: ['smoke', 'nightly', 'release'],
        languages: ['en'],
        principals: [{id: 'alice', team: 'team-a'}],
        profiles: ['fts', 'fts+vector'],
        trials: 1,
        seed: {
            batches: [{
                id: 'initial',
                captureRecordedCheckpointAs: 'after_initial',
                nodes: [
                    {
                        ref: 'atlas',
                        entity: 'Project',
                        data: {
                            key: 'atlas',
                            name: 'Atlas',
                            summary: 'Invoice automation project used by the benchmark.',
                            status: 'active',
                            repositories: [],
                            links: [],
                            tags: [],
                        },
                        system: {
                            sourceKind: 'agent_explicit',
                            trustTier: 'asserted',
                            importance: 0.5,
                            lifecycleState: 'active',
                            observedAt: NOW,
                        },
                    },
                    ...['target', 'd1', 'd2', 'd3'].map((ref, index) => ({
                        ref,
                        entity: 'Fact',
                        fixtureRole: index === 0 ? 'target' as const : 'distractor' as const,
                        retrievalGroup: 'database',
                        data: {
                            statement: index === 0
                                ? 'Atlas uses PostgreSQL'
                                : `Atlas database distractor ${index}`,
                            tags: [],
                            observedAt: NOW,
                        },
                        system: {
                            sourceKind: 'agent_explicit' as const,
                            trustTier: 'asserted' as const,
                            importance: 0.5,
                            lifecycleState: 'active' as const,
                            observedAt: NOW,
                            claimTitle: 'Atlas: database',
                            claimAttribute: 'database',
                        },
                    })),
                ],
                relations: ['target', 'd1', 'd2', 'd3'].map((ref) => ({
                    type: 'about',
                    from: ref,
                    to: 'atlas',
                    data: {},
                })),
            }],
        },
        probes: [{
            id: 'database-probe',
            principal: 'alice',
            prompt: 'Which database does Atlas use?',
            session: 'fresh',
            calibration: 'present',
            temporal: {recordedAsOf: {ref: 'after_initial'}},
            expectedAnswer: 'PostgreSQL',
            checks: {
                answer: [{kind: 'answer_contains', values: ['PostgreSQL']}],
                memory: [
                    {kind: 'retrieval_rank', ref: 'target', stage: 'preview', maxRank: 1},
                    {kind: 'memory_unchanged', except: ['lastAccessedAt', 'accessCount']},
                    {kind: 'formation_no_add'},
                ],
                longitudinal: [],
                efficiency: [],
            },
        }],
    }) as Extract<BenchmarkCase, {kind: 'scenario'}>;
}

export function manifest(): RunManifest {
    return buildRunManifest({
        runId: 'run-1',
        startedAt: NOW,
        completedAt: NOW,
        tier: 'smoke',
        retrievalProfile: 'fts',
        dataset: {
            name: 'synthetic-v1',
            vocabulary: 'synthetic',
            sha256: SHA_A,
            fixtureCount: 1,
            caseIds: [11],
        },
        sprout: {
            image: 'sprout:sprout-memory',
            imageId: 'sha256:image',
            imageDigest: SHA_A,
            agentOverlayDigest: SHA_B,
        },
        contractFlags: contractFlagsFromActive(new Set(['M7'])),
        models: {
            answer: {provider: 'codex', profile: 'smart', model: 'gpt-smart'},
            extraction: {provider: 'codex', profile: 'fast', model: 'gpt-fast'},
            reconciliation: {provider: 'codex', profile: 'balanced', model: 'gpt-balanced'},
            consolidation: {provider: 'codex', profile: 'balanced', model: 'gpt-balanced'},
            judge: {provider: 'codex', profile: 'smart', model: 'gpt-smart', reasoningEffort: 'high'},
        },
    });
}

export function checkpoint(run: RunManifest = manifest()): CaseCheckpoint {
    const savedFact = snapshotNode({
        id: 'fact-1',
        data: {statement: 'Atlas uses PostgreSQL.', tags: [], observedAt: NOW},
        system: {claimTitle: 'Atlas: database', claimAttribute: 'database'},
    });
    const sourceNode = snapshotNode({
        entity: 'MessageSource',
        id: 'source-1',
        data: {
            sourceType: 'sprout-memory',
            sessionId: 'source',
            messageId: 'source-message-1',
            sessionNumber: 1,
            messageNumber: 1,
            role: 'user',
            observedAt: NOW,
            contentDigest: `sha256:${'a'.repeat(64)}`,
        },
    });
    const evidenceEdge = snapshotRelation({
        kind: 'evidencedBy',
        id: 'evidence-1',
        fromEntity: 'Fact',
        fromId: 'fact-1',
        toEntity: 'MessageSource',
        toId: 'source-1',
    });
    const savedSnapshot = memorySnapshot({nodes: [savedFact, sourceNode], relations: [evidenceEdge]});
    const createdFact = {
        kind: 'node' as const,
        change: 'created' as const,
        entity: 'Fact',
        id: 'fact-1',
        after: savedFact,
        changedFields: [],
    };
    const createdSource = {
        kind: 'node' as const,
        change: 'created' as const,
        entity: 'MessageSource',
        id: 'source-1',
        after: sourceNode,
        changedFields: [],
    };
    const createdEvidence = {
        kind: 'relation' as const,
        change: 'created' as const,
        entity: 'evidencedBy',
        id: 'evidence-1',
        after: evidenceEdge,
        changedFields: [],
    };
    return CaseCheckpointSchema.parse({
        schemaVersion: ARTIFACT_SCHEMA_VERSION,
        runFingerprint: run.runFingerprint,
        caseId: 11,
        direction: 2,
        agent: 'assistant',
        retrievalProfile: 'fts',
        trial: 1,
        status: 'completed',
        startedAt: NOW,
        updatedAt: NOW,
        completedAt: NOW,
        cursor: {replayMessageIds: [], probeIds: ['database-probe']},
        recordedCheckpoints: [{
            alias: 'after_initial',
            value: 'logical-checkpoint:000001',
            capturedAfter: {kind: 'seed_batch', ref: 'initial'},
            capturedAt: NOW,
        }],
        turns: [{
            turnId: 'source:turn:0',
            session: 'source',
            sessionNumber: 1,
            turnNumber: 0,
            runId: 10,
            continuationId: 'continuation-source-1',
            messages: [{
                id: 'source-message-1',
                messageNumber: 1,
                role: 'user',
                principal: 'alice',
                content: 'Atlas uses PostgreSQL.',
                observedAt: NOW,
            }],
            memoryPreparation: {status: 'completed'},
            formation: {...formationResponse(), sourceRunId: 10},
            toolHistory: [],
            memoryChanges: [createdFact, createdSource, createdEvidence],
            memoryEntryCountAfter: 2,
        }],
        snapshots: [{
            after: {kind: 'seed_batch', ref: 'initial'},
            sha256: SHA_A,
            entityCount: 4,
            relationCount: 0,
            tombstoneCount: 0,
            recordedCheckpoint: 'logical-checkpoint:000001',
            changes: [createdFact],
        }],
        memoryStates: [{
            principalId: 'alice',
            userId: 'eval:alice',
            teamId: 'eval:team-alpha',
            snapshot: savedSnapshot,
        }],
        probes: [{
            probeId: 'database-probe',
            runIds: [1],
            answer: 'PostgreSQL <script>alert(1)</script>',
            calibration: 'present',
            calibrationResult: 'correct',
            anchoredRecallRefs: ['target'],
            toolCalls: [{tool: 'memory_recall', status: 'success', count: 1}],
            toolHistory: traceResponse({toolCalls: [{
                toolName: 'memory_recall',
                params: {query: 'Atlas database', fields: ['claimTitle']},
                response: {hits: [{entity: 'Fact', id: 'fact-1'}]},
            }]}).toolCalls,
            judgeRuns: [{
                layer: 'answer',
                checkIndex: 0,
                runIds: [2],
                pass: true,
                reason: 'The answer names PostgreSQL.',
                tokens: {input: 30, cachedInput: 5, output: 4},
                requestedRuntimeMode: 'configured',
                actualRuntimeMode: 'direct',
                model: 'gpt-smart',
                reasoningEffort: 'high',
            }],
            memoryPreparation: {status: 'completed'},
            formation: formationResponse(),
            memoryChanges: [],
            tokens: {
                answer: {input: 100, cachedInput: 10, output: 10},
                formation: {input: 20, cachedInput: 0, output: 1},
                judge: {input: 30, cachedInput: 5, output: 4},
            },
            metrics: [{name: 'latency', value: 120, unit: 'ms', phase: 'answer'}],
            layers: [{layer: 'answer', status: 'passed', checks: []}],
        }],
        layers: [
            {layer: 'answer', status: 'passed', checks: []},
            {layer: 'memory', status: 'passed', checks: []},
        ],
        strictPassed: true,
        classification: 'passed',
        expectedRed: null,
        error: null,
    });
}

// --- Runner-facing builders (hand-built check contexts, no docker and no network) ---

export function memorySnapshot(input: {
    nodes?: readonly unknown[];
    relations?: readonly unknown[];
    tombstones?: readonly unknown[];
    capturedAt?: string;
    recordedCheckpoint?: string | null;
} = {}): MemorySnapshot {
    const nodes = input.nodes ?? [];
    const relations = input.relations ?? [];
    const tombstones = input.tombstones ?? [];
    return BenchSnapshotResponseSchema.parse({
        graphId: 'team-graph',
        capturedAt: input.capturedAt ?? NOW,
        recordedCheckpoint: input.recordedCheckpoint ?? 'logical-checkpoint:000001',
        nodes,
        relations,
        tombstones,
        counts: {nodes: nodes.length, relations: relations.length, tombstones: tombstones.length},
    });
}

export function snapshotNode(input: {
    entity?: string;
    id?: string;
    data?: Readonly<Record<string, unknown>>;
    system?: Readonly<Record<string, unknown>>;
    meta?: Readonly<Record<string, unknown>>;
}): unknown {
    return {
        entity: input.entity ?? 'Fact',
        id: input.id ?? 'fact-1',
        data: input.data ?? {statement: 'Atlas uses PostgreSQL', tags: [], observedAt: NOW},
        system: {
            sourceKind: 'agent_explicit',
            trustTier: 'asserted',
            importance: 0.5,
            lifecycleState: 'active',
            observedAt: NOW,
            contentUpdatedAt: NOW,
            claimTitle: 'Atlas: database',
            claimAttribute: 'database',
            ...(input.system ?? {}),
        },
        meta: {version: 1, createdAt: NOW, updatedAt: NOW, ...(input.meta ?? {})},
    };
}

export function snapshotRelation(input: {
    kind?: string;
    id?: string;
    fromEntity?: string;
    fromId?: string;
    toEntity?: string;
    toId?: string;
    props?: Readonly<Record<string, unknown>>;
}): unknown {
    return {
        kind: input.kind ?? 'RELATES_TO',
        id: input.id ?? 'edge-1',
        fromEntity: input.fromEntity ?? 'Fact',
        fromId: input.fromId ?? 'fact-1',
        toEntity: input.toEntity ?? 'Fact',
        toId: input.toId ?? 'fact-2',
        props: input.props ?? {},
    };
}

export function runResponse(input: {
    result?: string;
    success?: boolean;
    runId?: number | null;
    preparation?: Readonly<Record<string, unknown>>;
} = {}): EvalRunResponse {
    return EvalRunResponseSchema.parse({
        success: input.success ?? true,
        result: input.result ?? 'Atlas uses PostgreSQL for invoices.',
        continuationId: 'continuation-1',
        runId: input.runId === undefined ? 1 : input.runId,
        tokenUsage: {inputTokens: 100, cachedInputTokens: 10, outputTokens: 20},
        requestedRuntimeMode: 'configured',
        actualRuntimeMode: 'direct',
        memoryPreparation: input.preparation === undefined ? undefined : {
            status: 'completed',
            ...input.preparation,
        },
    });
}

export function traceResponse(input: {
    toolCalls?: readonly unknown[];
    memoryRecall?: readonly unknown[];
    runStatus?: string;
} = {}): EvalTrace {
    return EvalTraceSchema.parse({
        run: {id: 1, status: input.runStatus ?? 'completed'},
        continuation: null,
        toolCalls: (input.toolCalls ?? []).map((call, index) => ({
            id: index + 1,
            runId: 1,
            agentName: 'assistant',
            params: null,
            response: null,
            status: 'success',
            errorType: null,
            durationMs: 10,
            createdAt: NOW,
            ...(call as Record<string, unknown>),
        })),
        memoryRecall: input.memoryRecall ?? [],
    });
}

export function formationResponse(input: {
    status?: string;
    decisions?: readonly unknown[];
    records?: readonly unknown[];
    publishedEntryCount?: number | null;
    phases?: readonly unknown[];
    admission?: unknown;
} = {}): EvalFormationResponse {
    return EvalFormationResponseSchema.parse({
        status: input.status ?? 'completed',
        sourceRunId: 1,
        decisions: input.decisions ?? [],
        records: input.records ?? [],
        publishedEntryCount: input.publishedEntryCount ?? 0,
        errorCode: null,
        admission: input.admission ?? null,
        phases: input.phases ?? [],
    });
}

export function checkContext(overrides: Partial<CheckContext> = {}): CheckContext {
    const fixture = retrievalFixture();
    const probe = fixture.probes[0];
    if (probe === undefined) throw new Error('The retrieval fixture lost its probe');
    return {
        probe,
        snapshotBefore: memorySnapshot(),
        snapshotAfter: memorySnapshot(),
        diff: null,
        refs: new Map([['target', {entity: 'Fact', id: 'fact-1'}]]),
        response: runResponse(),
        trace: traceResponse(),
        formation: formationResponse(),
        recordedCheckpoints: new Map([['after_initial', 'logical-checkpoint:000001']]),
        ...overrides,
    };
}
