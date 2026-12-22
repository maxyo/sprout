import assert from 'node:assert/strict';
import Module from 'node:module';
import path from 'node:path';
import {after, before, test} from 'node:test';

const REPOSITORY_ROOT = path.resolve(__dirname, '../../..');
const OVERLAY_EVAL_ROOT = path.join(REPOSITORY_ROOT, 'test/eval/overlay/src/eval');
const SERVICE_MODULE_PATH = path.join(
    OVERLAY_EVAL_ROOT,
    'eval-workflow-storage-retention.service.ts',
);

type RetentionService = {
    onModuleInit(): void;
    onModuleDestroy(): Promise<void>;
    register(userId: string, rootRunId: string): void;
    release(userId: string, rootRunId: string): Promise<void>;
};
type RetentionConstructor = new (storages: never, workflowRuns: never) => RetentionService;
type ResolveFilename = (
    request: string,
    parent: NodeModule | undefined,
    isMain: boolean,
    options?: {paths?: string[]},
) => string;

let EvalWorkflowStorageRetentionService: RetentionConstructor;
let restoreResolveFilename: ResolveFilename | null = null;

before(() => {
    const moduleWithResolver = Module as typeof Module & {_resolveFilename: ResolveFilename};
    const originalResolveFilename = moduleWithResolver._resolveFilename;
    restoreResolveFilename = originalResolveFilename;
    moduleWithResolver._resolveFilename = (request, parent, isMain, options) => {
        if (parent?.filename.startsWith(`${OVERLAY_EVAL_ROOT}${path.sep}`)) {
            const remappedRoots = [
                ['../features/', 'src/features'],
                ['../platform/', 'src/platform'],
                ['../shared/', 'src/shared'],
            ] as const;
            for (const [prefix, targetRoot] of remappedRoots) {
                if (!request.startsWith(prefix)) continue;
                const rewrittenRequest = path.join(
                    REPOSITORY_ROOT,
                    targetRoot,
                    request.slice(prefix.length),
                );
                return originalResolveFilename(rewrittenRequest, parent, isMain, options);
            }
        }
        return originalResolveFilename(request, parent, isMain, options);
    };
    const module = require(SERVICE_MODULE_PATH) as {
        EvalWorkflowStorageRetentionService: RetentionConstructor;
    };
    EvalWorkflowStorageRetentionService = module.EvalWorkflowStorageRetentionService;
});

after(() => {
    delete require.cache[SERVICE_MODULE_PATH];
    if (restoreResolveFilename !== null) {
        (Module as typeof Module & {_resolveFilename: ResolveFilename})._resolveFilename =
            restoreResolveFilename;
    }
});

void test('retains registered eval workflow cleanup and flushes terminal descendants on release', async () => {
    const cleanupCalls: string[] = [];
    const storage = {
        cleanupWorkflowStorages: async (runId: string) => {
            cleanupCalls.push(runId);
            return {requested: 1, deleted: 1, pending: 0};
        },
    };
    const runs = {
        findOne: async () => ({id: 'root', ownerUserId: 'eval:trial', createdByUserId: 'eval:trial'}),
        find: async () => [{id: 'root'}, {id: 'child'}],
    };
    const service = new EvalWorkflowStorageRetentionService(storage as never, runs as never);
    service.onModuleInit();
    service.register('eval:trial', 'root');

    assert.deepEqual(await storage.cleanupWorkflowStorages('root'), {
        requested: 0,
        deleted: 0,
        pending: 0,
    });
    assert.deepEqual(cleanupCalls, []);

    await service.release('eval:other', 'root');
    assert.deepEqual(cleanupCalls, []);
    await service.release('eval:trial', 'root');
    assert.deepEqual(cleanupCalls, ['root', 'child']);
    await service.onModuleDestroy();
});

void test('does not retain non-eval users or release a mismatched root', async () => {
    const cleanupCalls: string[] = [];
    const storage = {
        cleanupWorkflowStorages: async (runId: string) => {
            cleanupCalls.push(runId);
            return {requested: 1, deleted: 1, pending: 0};
        },
    };
    const runs = {
        findOne: async () => ({id: 'root', ownerUserId: 'eval:trial', createdByUserId: 'eval:trial'}),
        find: async () => [{id: 'root'}],
    };
    const service = new EvalWorkflowStorageRetentionService(storage as never, runs as never);
    service.onModuleInit();
    assert.throws(() => service.register('user:ordinary', 'root'), /eval user/u);
    service.register('eval:trial', 'root');
    await service.release('eval:trial', 'other-root');
    assert.deepEqual(cleanupCalls, []);
    await service.onModuleDestroy();
});

void test('flushes terminal runs and continues after one cleanup failure', async () => {
    const cleanupCalls: string[] = [];
    const storage = {
        cleanupWorkflowStorages: async (runId: string) => {
            cleanupCalls.push(runId);
            if (runId === 'failed-cleanup') throw new Error('backend unavailable');
            return {requested: 1, deleted: 1, pending: 0};
        },
    };
    const runs = {
        findOne: async () => ({id: 'foreign', ownerUserId: 'user:other', createdByUserId: 'user:other'}),
        find: async () => [{id: 'failed-cleanup'}, {id: 'terminal'}],
    };
    const service = new EvalWorkflowStorageRetentionService(storage as never, runs as never);
    service.onModuleInit();
    service.register('eval:trial', 'root');

    assert.deepEqual(await storage.cleanupWorkflowStorages('foreign'), {
        requested: 1,
        deleted: 1,
        pending: 0,
    });
    await service.release('eval:trial', 'root');
    assert.deepEqual(cleanupCalls, ['foreign', 'failed-cleanup', 'terminal']);
    await service.onModuleDestroy();
});

void test('TTL sweep flushes terminal eval runs without a cleanup event', async (t) => {
    const start = Date.parse('2026-09-06T00:00:00.000Z');
    t.mock.timers.enable({apis: ['Date', 'setInterval'], now: start});
    const cleanupCalls: string[] = [];
    const rows = [
        {id: 'root', ownerUserId: 'eval:trial', createdByUserId: 'eval:trial', status: 'completed'},
        {id: 'child-failed', ownerUserId: 'eval:trial', createdByUserId: 'root-user', status: 'failed'},
        {id: 'child-cancelled', ownerUserId: 'other-user', createdByUserId: 'eval:trial', status: 'cancelled'},
        {id: 'running', ownerUserId: 'eval:trial', createdByUserId: 'eval:trial', status: 'running'},
        {
            id: 'recovery',
            ownerUserId: 'eval:trial',
            createdByUserId: 'eval:trial',
            status: 'recovery_required',
        },
        {id: 'foreign', ownerUserId: 'other-user', createdByUserId: 'other-user', status: 'completed'},
    ] as const;
    type Where = {
        id?: string;
        ownerUserId?: string;
        createdByUserId?: string;
        status?: string;
    };
    let capturedWhere: readonly Where[] | undefined;
    const storage = {
        cleanupWorkflowStorages: async (runId: string) => {
            cleanupCalls.push(runId);
            return {requested: 1, deleted: 1, pending: 0};
        },
    };
    const runs = {
        findOne: async () => undefined,
        find: async ({where}: {where: readonly Where[]}) => {
            capturedWhere = where;
            return rows.filter((row) => where.some((clause) =>
                Object.entries(clause).every(([key, value]) =>
                    row[key as keyof typeof row] === value,
                )
            ));
        },
    };
    const service = new EvalWorkflowStorageRetentionService(storage as never, runs as never);
    service.onModuleInit();
    service.register('eval:trial', 'root');

    t.mock.timers.tick(2 * 60 * 60 * 1_000);
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.deepEqual(cleanupCalls, ['root', 'child-failed', 'child-cancelled']);
    assert.ok(capturedWhere);
    assert.equal(capturedWhere.length, 12);
    assert.ok(capturedWhere.every((clause) =>
        clause.status === 'completed'
        || clause.status === 'failed'
        || clause.status === 'cancelled',
    ));
    assert.ok(capturedWhere.every((clause) =>
        clause.ownerUserId === 'eval:trial' || clause.createdByUserId === 'eval:trial',
    ));
    assert.equal(capturedWhere.some((clause) => clause.status === 'running'), false);
    assert.equal(capturedWhere.some((clause) => clause.status === 'recovery_required'), false);
    await service.onModuleDestroy();
});

void test('release wins a pending retention lookup and does not leave cleanup retained', async () => {
    const cleanupCalls: string[] = [];
    let findOneStarted!: () => void;
    let resolveFindOne!: (run: {
        id: string;
        ownerUserId: string;
        createdByUserId: string;
    }) => void;
    const findOneReady = new Promise<void>((resolve) => {
        findOneStarted = resolve;
    });
    const findOneResult = new Promise<{
        id: string;
        ownerUserId: string;
        createdByUserId: string;
    }>((resolve) => {
        resolveFindOne = resolve;
    });
    const storage = {
        cleanupWorkflowStorages: async (runId: string) => {
            cleanupCalls.push(runId);
            return {requested: 1, deleted: 1, pending: 0};
        },
    };
    const runs = {
        findOne: async () => {
            findOneStarted();
            return findOneResult;
        },
        find: async () => [{id: 'root'}],
    };
    const service = new EvalWorkflowStorageRetentionService(storage as never, runs as never);
    service.onModuleInit();
    service.register('eval:trial', 'root');

    const eventCleanup = storage.cleanupWorkflowStorages('root');
    await findOneReady;
    const release = service.release('eval:trial', 'root');
    await release;
    assert.deepEqual(cleanupCalls, ['root']);

    resolveFindOne({
        id: 'root',
        ownerUserId: 'eval:trial',
        createdByUserId: 'eval:trial',
    });
    await eventCleanup;
    assert.deepEqual(cleanupCalls, ['root', 'root']);
    await service.onModuleDestroy();
});
