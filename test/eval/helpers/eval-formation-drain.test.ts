import assert from 'node:assert/strict';
import Module from 'node:module';
import path from 'node:path';
import {after, before, test} from 'node:test';

const REPOSITORY_ROOT = path.resolve(__dirname, '../../..');
const OVERLAY_EVAL_ROOT = path.join(REPOSITORY_ROOT, 'test/eval/overlay/src/eval');
const DRAIN_MODULE_PATH = path.join(OVERLAY_EVAL_ROOT, 'eval-formation-drain.service.ts');
const NOW = '2026-09-10T09:11:02.455Z';
const JOB_ID = '00000000-0000-4000-8000-000000000042';
const SOURCE_JOB_IDS = [
    '00000000-0000-4000-8000-000000000040',
    '00000000-0000-4000-8000-000000000041',
];

type ResolveFilename = (
    request: string,
    parent: NodeModule | undefined,
    isMain: boolean,
    options?: {paths?: string[]},
) => string;

type DrainModule = {
    EvalFormationDrainRequestSchema: {
        parse(input: unknown): DrainRequest;
        safeParse(input: unknown): {success: boolean};
    };
    EvalFormationDrainService: new(moduleRef: {
        get(token: {name?: string}, options: {strict: false}): unknown;
    }) => {
        onModuleInit(): void;
        drain(request: DrainRequest): Promise<{
            now: string;
            consolidation: {queued: number; scanIterations: number} | null;
            formation: {claimed: number; completed: number; failed: number; iterations: number} | null;
            jobs: Array<{
                jobId: string;
                sourceRunId: number;
                sourceTurnJobIds: readonly string[];
                status: string;
                consolidationModel: string;
            }>;
            jobsTruncated: boolean;
        }>;
    };
};

type DrainRequest = {
    teamId: string;
    passes: Array<'consolidation' | 'formation'>;
    now: string;
    timeoutMs: number;
};

let drainModule: DrainModule;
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
    drainModule = require(DRAIN_MODULE_PATH) as DrainModule;
});

after(() => {
    delete require.cache[DRAIN_MODULE_PATH];
    if (restoreResolveFilename !== null) {
        (Module as typeof Module & {
            _resolveFilename: ResolveFilename;
        })._resolveFilename = restoreResolveFilename;
    }
});

void test('eval drain scans every inactive page before draining production formation', async () => {
    const calls: string[] = [];
    const observedTimes: string[] = [];
    const enqueueResults = [20, 3, 0];
    const workerResults = [
        {claimed: 1, completed: 1, failed: 0},
        {claimed: 0, completed: 0, failed: 0},
    ];
    let findOptions: unknown;
    const consolidation = {
        async enqueueInactiveOnce(now: Date) {
            calls.push('consolidation');
            observedTimes.push(now.toISOString());
            return enqueueResults.shift() ?? 0;
        },
    };
    const worker = {
        async pollOnce(now: Date) {
            calls.push('formation');
            observedTimes.push(now.toISOString());
            return workerResults.shift() ?? {claimed: 0, completed: 0, failed: 0};
        },
    };
    const repository = {
        async exists() { return false; },
        async find(options: unknown) {
            findOptions = options;
            return [{
                id: JOB_ID,
                sourceRunId: 17,
                conversationKey: `sha256:${'a'.repeat(64)}`,
                sourceTurnJobIdsJson: JSON.stringify(SOURCE_JOB_IDS),
                status: 'completed',
                extractionModel: 'gpt-5.6-terra',
                reconcileModel: 'gpt-5.6-terra',
                sourceModel: 'gpt-5.6-sol',
                attempts: 1,
                publishedEntryCount: 2,
                errorCode: null,
                createdAt: new Date('2026-09-02T09:11:02.455Z'),
                finishedAt: new Date('2026-09-02T09:12:02.455Z'),
            }];
        },
    };
    const service = new drainModule.EvalFormationDrainService({
        get(token) {
            if (token.name === 'MemoryFormationConsolidationService') return consolidation;
            if (token.name === 'MemoryFormationWorkerService') return worker;
            if (token.name === 'DataSource') return {getRepository: () => repository};
            throw new Error(`Unexpected provider ${token.name ?? 'unknown'}`);
        },
    });
    service.onModuleInit();

    const response = await service.drain(drainModule.EvalFormationDrainRequestSchema.parse({
        teamId: 'eval:longmemeval:team',
        passes: ['consolidation', 'formation'],
        now: NOW,
        timeoutMs: 5_000,
    }));

    assert.deepEqual(calls, [
        'consolidation',
        'consolidation',
        'consolidation',
        'formation',
        'formation',
    ]);
    assert.deepEqual(new Set(observedTimes), new Set([NOW]));
    assert.deepEqual(response.consolidation, {queued: 23, scanIterations: 3});
    assert.deepEqual(response.formation, {claimed: 1, completed: 1, failed: 0, iterations: 2});
    assert.equal(response.jobsTruncated, false);
    assert.deepEqual(response.jobs[0], {
        jobId: JOB_ID,
        sourceRunId: 17,
        conversationKey: `sha256:${'a'.repeat(64)}`,
        sourceTurnJobIds: SOURCE_JOB_IDS,
        status: 'completed',
        consolidationModel: 'gpt-5.6-terra',
        reconcileModel: 'gpt-5.6-terra',
        sourceModel: 'gpt-5.6-sol',
        attempts: 1,
        publishedEntryCount: 2,
        errorCode: null,
        createdAt: '2026-09-02T09:11:02.455Z',
        finishedAt: '2026-09-02T09:12:02.455Z',
    });
    assert.deepEqual(findOptions, {
        where: {teamId: 'eval:longmemeval:team', jobKind: 'consolidation'},
        order: {createdAt: 'ASC', id: 'ASC'},
        take: 201,
    });
});

void test('eval drain contract requires an explicit clock and eval team', () => {
    assert.equal(drainModule.EvalFormationDrainRequestSchema.safeParse({
        teamId: 'production-team',
        passes: ['consolidation', 'formation'],
        now: NOW,
    }).success, false);
    assert.equal(drainModule.EvalFormationDrainRequestSchema.safeParse({
        teamId: 'eval:team',
        passes: ['consolidation', 'formation'],
    }).success, false);
    assert.equal(drainModule.EvalFormationDrainRequestSchema.safeParse({
        teamId: 'eval:team',
        passes: ['consolidation', 'consolidation'],
        now: NOW,
    }).success, false);
});
