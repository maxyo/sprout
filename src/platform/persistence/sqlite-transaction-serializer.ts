import {AsyncLocalStorage} from 'node:async_hooks';
import type {DataSource, EntityManager, QueryRunner} from 'typeorm';

type TransactionFlowStore = {tail: Promise<void>; closed: boolean};

const patchedDataSources = new WeakSet<DataSource>();
const patchedQueryRunners = new WeakSet<QueryRunner>();
const managerTransactionTails = new WeakMap<DataSource, Promise<void>>();
const windowOwnerStores = new WeakMap<QueryRunner, TransactionFlowStore | null>();
const insideSerializedTransaction = new AsyncLocalStorage<TransactionFlowStore>();

type TransactionFn = EntityManager['transaction'];

export function serializeSqliteTransactions(dataSource: DataSource): void {
    if (dataSource.options.type !== 'better-sqlite3') return;
    serializeQueryRunnerTransactionWindows(dataSource);
    if (patchedDataSources.has(dataSource)) return;
    patchedDataSources.add(dataSource);
    const manager = dataSource.manager;
    const originalTransaction: TransactionFn = manager.transaction.bind(manager);
    const invokeOriginal = originalTransaction as (...inner: unknown[]) => Promise<unknown>;
    const enqueueTopLevel = (args: Parameters<TransactionFn>): Promise<unknown> => {
        const store: TransactionFlowStore = {tail: Promise.resolve(), closed: false};
        const previous = managerTransactionTails.get(dataSource) ?? Promise.resolve();
        const result = previous
            .catch(() => undefined)
            .then(() => insideSerializedTransaction.run(store, async () => {
                try {
                    return await invokeOriginal(...args);
                } finally {
                    store.closed = true;
                    let currentTail;
                    do {
                        currentTail = store.tail;
                        await currentTail.catch(() => undefined);
                    } while (store.tail !== currentTail);
                }
            }));
        managerTransactionTails.set(dataSource, result.then(() => undefined, () => undefined));
        return result;
    };
    const serialized = ((...args: Parameters<TransactionFn>) => {
        const flowStore = insideSerializedTransaction.getStore();
        if (flowStore && !flowStore.closed) {
            const previousNested = flowStore.tail;
            const nestedResult = previousNested
                .catch(() => undefined)
                .then(() => invokeOriginal(...args));
            flowStore.tail = nestedResult.then(() => undefined, () => undefined);
            return nestedResult;
        }
        return enqueueTopLevel(args);
    }) as TransactionFn;
    manager.transaction = serialized;
    dataSource.transaction = serialized;
}

const TX_TRACE_ENABLED = process.env.SPROUT_SQLITE_TX_TRACE === '1';

function traceTransactionOp(queryRunner: QueryRunner, op: string): void {
    if (!TX_TRACE_ENABLED) return;
    const depth = (queryRunner as unknown as {transactionDepth?: number}).transactionDepth ?? -1;
    const caller = (new Error(op).stack ?? '').split('\n').slice(2, 6).join(' | ');
    console.error(`[sqlite-tx-trace] ${op} active=${String(queryRunner.isTransactionActive)} depth=${String(depth)} :: ${caller}`);
}

function serializeQueryRunnerTransactionWindows(dataSource: DataSource): void {
    const queryRunner = dataSource.createQueryRunner();
    if (patchedQueryRunners.has(queryRunner)) return;
    patchedQueryRunners.add(queryRunner);
    let windowTail: Promise<void> = Promise.resolve();
    let releaseWindow: (() => void) | null = null;
    const originalStart = queryRunner.startTransaction.bind(queryRunner);
    const originalCommit = queryRunner.commitTransaction.bind(queryRunner);
    const originalRollback = queryRunner.rollbackTransaction.bind(queryRunner);
    queryRunner.startTransaction = async (isolationLevel?: Parameters<QueryRunner['startTransaction']>[0]): Promise<void> => {
        traceTransactionOp(queryRunner, 'start');
        const flowStore = insideSerializedTransaction.getStore() ?? null;
        if (queryRunner.isTransactionActive && flowStore && windowOwnerStores.get(queryRunner) === flowStore) {
            await originalStart(isolationLevel);
            return;
        }
        const previous = windowTail;
        let releaseCurrent!: () => void;
        windowTail = new Promise<void>((resolve) => {
            releaseCurrent = resolve;
        });
        await previous;
        releaseWindow = releaseCurrent;
        windowOwnerStores.set(queryRunner, flowStore);
        try {
            await originalStart(isolationLevel);
        } catch (error) {
            releaseWindow = null;
            windowOwnerStores.delete(queryRunner);
            releaseCurrent();
            throw error;
        }
    };
    const finishWindow = async (operation: () => Promise<void>, entry: Error): Promise<void> => {
        try {
            await operation();
        } catch (error) {
            if (error instanceof Error && error.name === 'TransactionNotStartedError') {
                console.error(`[sqlite-tx-serializer] ${error.name}; caller:\n${entry.stack ?? ''}`);
            }
            throw error;
        } finally {
            if (!queryRunner.isTransactionActive && releaseWindow) {
                const release = releaseWindow;
                releaseWindow = null;
                windowOwnerStores.delete(queryRunner);
                release();
            }
        }
    };
    queryRunner.commitTransaction = () => {
        traceTransactionOp(queryRunner, 'commit');
        return finishWindow(originalCommit, new Error('commit-entry'));
    };
    queryRunner.rollbackTransaction = () => {
        traceTransactionOp(queryRunner, 'rollback');
        return finishWindow(originalRollback, new Error('rollback-entry'));
    };
}
