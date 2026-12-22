import assert from 'node:assert/strict';
import Module from 'node:module';
import path from 'node:path';
import {after, before, test} from 'node:test';
import {
    MEMORY_CURATOR_VERSION,
} from '../../../src/features/memory/formation/memory-formation.contracts';
import {
    recordMemoryFormationPhase,
    resetMemoryRunTelemetry,
} from '../../../src/features/memory/telemetry/memory-run-telemetry';
import {
    serializeMemoryFormationPhaseAudit,
} from '../../../src/features/memory/formation/memory-formation-phase-telemetry';

const REPOSITORY_ROOT = path.resolve(__dirname, '../../..');
const OVERLAY_EVAL_ROOT = path.join(REPOSITORY_ROOT, 'test/eval/overlay/src/eval');
const FORMATION_MODULE_PATH = path.join(OVERLAY_EVAL_ROOT, 'eval-formation.service.ts');
const NOW = '2026-08-31T09:11:02.455Z';
const DIGEST = `sha256:${'a'.repeat(64)}`;

type ResolveFilename = (
    request: string,
    parent: NodeModule | undefined,
    isMain: boolean,
    options?: {paths?: string[]},
) => string;

type FormationRow = Readonly<{
    id: string;
    jobKind: 'turn' | 'consolidation';
    status: 'queued' | 'deferred' | 'running' | 'completed' | 'failed';
    sourceRunId: number;
    conversationKey: string | null;
    sourceTurnJobIdsJson: string;
    curatorVersion: string;
    extractionModel: string;
    reconcileModel: string;
    sourceModel: string;
    sourceReasoningEffort: string | null;
    memoryDefinitionDigest: string;
    attempts: number;
    leaseEpoch: number;
    evidenceRegistryJson: string | null;
    candidatesJson: string | null;
    decisionsJson: string | null;
    publicationPlanJson: string | null;
    phaseTelemetryJson: string | null;
    publishedEntryCount: number | null;
    errorCode: string | null;
    errorMessage: string | null;
    errorAt: Date | null;
    startedAt: Date | null;
    finishedAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
}>;

type FormationResponse = Readonly<{
    status: string;
    jobId?: string;
    evidenceRegistry?: {entries: Array<{ref: string}>};
    candidates?: Array<{
        ref: string;
        subjectRefs: readonly string[];
        observation: 'current' | 'historical' | 'recalled' | null;
        subjectKind: 'refs' | 'team' | null;
        diagnostic?: Record<string, unknown>;
    }>;
    decisions?: Array<{ref: string; action: string; reason?: string}>;
    records?: Array<{ref: string; action: string; outcome: string}>;
    admission?: {status: string; reason: string | null; availableAt: string | null} | null;
    phases?: Array<{
        modelCallCount: number;
        modelCallCountComplete: boolean;
        repairCount: number;
    }>;
}>;

type FormationModule = {
    EvalFormationService: new(
        dataSource: {
            getRepository(): {findOne(options?: unknown): Promise<FormationRow | null>};
        },
        lifecycle?: {
            noticeForSourceRun(sourceRunId: number): Promise<{
                status: 'pending' | 'deferred' | 'skipped' | 'failed';
                reason: string | null;
                recordedAt: string | null;
                availableAt: string | null;
            } | null>;
        },
    ) => {
        bySourceRunId(sourceRunId: number): Promise<FormationResponse>;
        byJobId(jobId: string): Promise<FormationResponse & {
            jobKind?: 'turn' | 'consolidation';
            phaseAuditComplete?: boolean;
            phasesTruncated?: boolean;
            conversationKey?: string | null;
            sourceTurnJobIds?: readonly string[];
        }>;
    };
};

let formationModule: FormationModule;
let restoreResolveFilename: ResolveFilename | null = null;

before(() => {
    const originalResolveFilename = (Module as typeof Module & {
        _resolveFilename: ResolveFilename;
    })._resolveFilename;
    restoreResolveFilename = originalResolveFilename;
    (Module as typeof Module & {
        _resolveFilename: ResolveFilename;
    })._resolveFilename = (request, parent, isMain, options) => {
        if (parent?.filename.startsWith(`${OVERLAY_EVAL_ROOT}${path.sep}`)) {
            const remappedRoots = [
                ['../features/', 'src/features'],
                ['../platform/', 'src/platform'],
                ['../shared/', 'src/shared'],
            ] as const;
            for (const [prefix, targetRoot] of remappedRoots) {
                if (!request.startsWith(prefix)) continue;
                return originalResolveFilename(
                    path.join(REPOSITORY_ROOT, targetRoot, request.slice(prefix.length)),
                    parent,
                    isMain,
                    options,
                );
            }
        }
        return originalResolveFilename(request, parent, isMain, options);
    };
    formationModule = require(FORMATION_MODULE_PATH) as FormationModule;
});

after(() => {
    delete require.cache[FORMATION_MODULE_PATH];
    if (restoreResolveFilename !== null) {
        (Module as typeof Module & {
            _resolveFilename: ResolveFilename;
        })._resolveFilename = restoreResolveFilename;
    }
});

void test('eval formation reads the plaintext evidence registry and returns bounded audit metadata', async (t) => {
    resetMemoryRunTelemetry();
    t.after(resetMemoryRunTelemetry);
    recordMemoryFormationPhase(42, {
        phase: 'extraction',
        provider: 'openai',
        model: 'process-local-stale-model',
        tokens: {input: 20, cachedInput: 5, output: 4},
        tokenUsageComplete: true,
        modelCallCount: 2,
        modelCallCountComplete: true,
        repairCount: 1,
        durationMs: 500,
    });
    let lookup: unknown;
    const row = completedRow();
    const service = new formationModule.EvalFormationService(
        {getRepository: () => ({findOne: async (options: unknown) => {
            lookup = options;
            return row;
        }})},
    );

    const result = await service.bySourceRunId(42);

    assert.deepEqual(lookup, {
        where: {
            sourceRunId: 42,
            jobKind: 'turn',
            curatorVersion: MEMORY_CURATOR_VERSION,
        },
        order: {createdAt: 'DESC', id: 'DESC'},
    });
    assert.equal(result.status, 'completed');
    assert.equal(result.jobId, row.id);
    assert.equal(result.evidenceRegistry?.entries[0]?.ref, 'source:m1');
    assert.deepEqual(result.candidates?.[0]?.subjectRefs, ['subject:a1']);
    assert.equal(result.candidates?.[0]?.subjectKind, 'refs');
    assert.equal(result.candidates?.[0]?.observation, 'current');
    assert.deepEqual(result.candidates?.[0]?.diagnostic?.data, {
        statement: 'The project uses PostgreSQL.',
    });
    assert.deepEqual(result.candidates?.[0]?.diagnostic?.subject, {kind: 'refs', refs: ['subject:a1']});
    assert.equal(
        Object.prototype.hasOwnProperty.call(result.candidates?.[0] ?? {}, 'data'),
        false,
    );
    assert.deepEqual(result.decisions, [
        {ref: 'fact-1', action: 'ADD'},
        {ref: 'fact-2', action: 'UPDATE', reason: 'changed'},
    ]);
    assert.deepEqual(result.records, [{ref: 'fact-1', action: 'ADD', outcome: 'added'}]);
    assert.deepEqual(result.phases, [{
        phase: 'extraction',
        provider: 'openai',
        model: 'gpt-5.6-luna',
        tokens: {input: 20, cachedInput: 5, output: 4},
        tokenUsageComplete: true,
        modelCallCount: 2,
        modelCallCountComplete: true,
        repairCount: 1,
        durationMs: 500,
    }]);
    assert.equal(result.admission?.status, 'admitted');
    assert.doesNotMatch(JSON.stringify(result), /ciphertext/u);
});

void test('formation diagnostics retain candidate relations and typed data with redaction and an explicit byte cap', async () => {
    const candidate = {
        ref: 'status', entity: 'Fact',
        data: {statement: 'The task is DONE.', validAt: '2026-08-31T09:00:00Z',
            authorization: 'Bearer private-value-marker', detail: {label: 'retained data'}},
        relations: [{relation: 'about', direction: 'out', target: {entity: 'Team', id: 'team-ref'}}],
        subject: {kind: 'team'}, observation: 'current',
    };
    const inspect = async (data: unknown) => {
        const row = {...completedRow(), publicationPlanJson: null,
            candidatesJson: JSON.stringify({candidates: [{...candidate, data}]})};
        const service = new formationModule.EvalFormationService({getRepository: () => ({findOne: async () => row})});
        return (await service.bySourceRunId(42)).candidates?.[0]?.diagnostic;
    };
    const small = await inspect(candidate.data);
    assert.equal(small?.publicationCandidateTruncated, false);
    const payload = small?.publicationCandidate as Record<string, unknown>;
    assert.deepEqual(payload.relations, candidate.relations);
    assert.match(JSON.stringify(payload), /retained data/);
    assert.match(JSON.stringify(payload), /2026-08-31T09:00:00Z/);
    assert.doesNotMatch(JSON.stringify(payload), /private-value-marker/);
    const large = await inspect({...candidate.data, detail: 'x'.repeat(9000)});
    assert.equal(large?.publicationCandidate, null);
    assert.equal(large?.publicationCandidateTruncated, true);
});

void test('exact formation lookup exposes durable job phases without source-run conflation', async () => {
    resetMemoryRunTelemetry();
    const row = completedRow();
    recordMemoryFormationPhase(row.sourceRunId, {
        phase: 'consolidation',
        provider: 'openai',
        model: 'must-not-appear',
        tokens: {input: 999, cachedInput: 0, output: 999},
        tokenUsageComplete: true,
        modelCallCount: 1,
        modelCallCountComplete: true,
        repairCount: 0,
        durationMs: 1,
    });
    let lookup: unknown;
    const service = new formationModule.EvalFormationService(
        {getRepository: () => ({findOne: async (options: unknown) => {
            lookup = options;
            return row;
        }})},
    );

    const result = await service.byJobId(row.id);

    assert.deepEqual(lookup, {where: {id: row.id}});
    assert.equal(result.jobKind, 'turn');
    assert.equal(result.phaseAuditComplete, true);
    assert.equal(result.phasesTruncated, false);
    assert.equal(result.phases?.[0]?.modelCallCount, 2);
    assert.doesNotMatch(JSON.stringify(result), /must-not-appear/u);
});

void test('exact formation lookup marks legacy null phase telemetry incomplete', async () => {
    const row = {...completedRow(), phaseTelemetryJson: null};
    const service = new formationModule.EvalFormationService(
        {getRepository: () => ({findOne: () => Promise.resolve(row)})},
    );

    const result = await service.byJobId(row.id);

    assert.equal(result.phaseAuditComplete, false);
    assert.equal(result.phasesTruncated, false);
    assert.deepEqual(result.phases, []);
});

void test('exact formation lookup reads staged candidates and decisions from its immutable plan', async () => {
    const row = {
        ...completedRow(),
        status: 'running' as const,
        candidatesJson: null,
        decisionsJson: null,
        publishedEntryCount: null,
        finishedAt: null,
    };
    const service = new formationModule.EvalFormationService(
        {getRepository: () => ({findOne: () => Promise.resolve(row)})},
    );

    const result = await service.byJobId(row.id);

    assert.deepEqual(result.candidates?.map(({ref}) => ref), ['fact-1']);
    assert.deepEqual(result.decisions, [{ref: 'fact-1', action: 'ADD'}]);
    assert.deepEqual(result.records, [{ref: 'fact-1', action: 'ADD', outcome: 'added'}]);
});

void test('eval formation recovers durable lifecycle admission after process restart', async () => {
    const requested: number[] = [];
    const service = new formationModule.EvalFormationService(
        {getRepository: () => ({findOne: () => Promise.resolve(null)})},
        {
            noticeForSourceRun(sourceRunId) {
                requested.push(sourceRunId);
                return Promise.resolve({
                    status: 'deferred',
                    reason: 'formation_retry',
                    recordedAt: '2026-08-31T09:11:02.455Z',
                    availableAt: '2026-08-31T09:12:02.455Z',
                });
            },
        },
    );

    const result = await service.bySourceRunId(43);

    assert.deepEqual(requested, [43]);
    assert.equal(result.status, 'missing');
    assert.deepEqual(result.admission, {
        status: 'deferred',
        reason: 'formation_retry',
        recordedAt: '2026-08-31T09:11:02.455Z',
        availableAt: '2026-08-31T09:12:02.455Z',
    });
});

function completedRow(): FormationRow {
    const id = '00000000-0000-4000-8000-000000000042';
    return {
        id,
        jobKind: 'turn',
        status: 'completed',
        sourceRunId: 42,
        conversationKey: null,
        sourceTurnJobIdsJson: '[]',
        curatorVersion: 'formation-v2',
        extractionModel: 'gpt-5.6-luna',
        reconcileModel: 'gpt-5.6-sol',
        sourceModel: 'gpt-5.6-sol',
        sourceReasoningEffort: 'high',
        memoryDefinitionDigest: DIGEST,
        attempts: 1,
        leaseEpoch: 1,
        evidenceRegistryJson: JSON.stringify({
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
                },
            }],
        }),
        candidatesJson: JSON.stringify({
            candidates: [{
                ref: 'fact-1',
                entity: 'Fact',
                data: {statement: 'The project uses PostgreSQL.',
                    body: 'raw-prompt-do-not-retain', credentials: {token: 'secret-do-not-retain'}},
                relations: [],
                subject: {kind: 'refs', refs: ['subject:a1']},
                evidenceRefs: ['source:m1'],
                observation: 'current',
            }],
        }),
        decisionsJson: JSON.stringify({decisions: [
            {ref: 'fact-1', action: 'ADD'},
            {ref: 'fact-2', action: 'UPDATE', reason: 'changed'},
        ]}),
        publicationPlanJson: JSON.stringify({
            version: 2,
            extracted: {candidates: [{
                ref: 'fact-1',
                entity: 'Fact',
                data: {statement: 'The project uses PostgreSQL.'},
                relations: [],
                subject: {kind: 'refs', refs: ['subject:a1']},
                evidenceRefs: ['source:m1'],
            }]},
            decisions: {decisions: [{ref: 'fact-1', action: 'ADD'}]},
            candidateCount: 1,
            droppedCandidateCount: 0,
            execution: {
                memoryDefinitionDigest: DIGEST,
                operationId: `sha256:${'c'.repeat(64)}`,
                request: {
                    candidates: [],
                    targets: {},
                    invalidate: [],
                    intent: {importance: 0.5},
                    invalidatedAt: NOW,
                },
                records: [{ref: 'fact-1', action: 'ADD', outcome: 'added'}],
            },
        }),
        phaseTelemetryJson: serializeMemoryFormationPhaseAudit({
            version: 1,
            complete: true,
            truncated: false,
            phases: [{
                jobId: id,
                jobKind: 'turn',
                attempt: 1,
                leaseEpoch: 1,
                phase: 'extraction',
                status: 'completed',
                provider: 'openai',
                model: 'gpt-5.6-luna',
                tokens: {input: 20, cachedInput: 5, output: 4},
                tokenUsageComplete: true,
                modelCallCount: 2,
                modelCallCountComplete: true,
                repairCount: 1,
                startedAt: NOW,
                finishedAt: '2026-08-31T09:11:02.955Z',
                durationMs: 500,
                errorCode: null,
            }],
        }),
        publishedEntryCount: 1,
        errorCode: null,
        errorMessage: null,
        errorAt: null,
        startedAt: new Date(NOW),
        finishedAt: new Date('2026-08-31T09:11:03.955Z'),
        createdAt: new Date(NOW),
        updatedAt: new Date('2026-08-31T09:11:03.955Z'),
    };
}
