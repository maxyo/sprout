export type TerminationSignal = 'SIGINT' | 'SIGTERM';

export class ProcessTerminationError extends Error {
    constructor(readonly signal: TerminationSignal) {
        super(`Benchmark interrupted by ${signal}`);
        this.name = 'ProcessTerminationError';
    }
}

/* eslint-disable no-unused-vars */
export type SignalProcess = Readonly<{
    pid: number;
    on(signal: TerminationSignal, listener: () => void): unknown;
    removeListener(signal: TerminationSignal, listener: () => void): unknown;
    kill(pid: number, signal: TerminationSignal): unknown;
}> & {exitCode?: string | number | null};

type AbortOperation<T> = (signal: AbortSignal) => Promise<T>;
/* eslint-enable no-unused-vars */

export async function withProcessTermination<T>(
    operation: AbortOperation<T>,
    signalProcess: SignalProcess = process,
): Promise<T> {
    const controller = new AbortController();
    let received: TerminationSignal | null = null;
    const operationPromise = Promise.resolve().then(() => operation(controller.signal));
    const handlers: Record<TerminationSignal, () => void> = {
        SIGINT: () => terminate('SIGINT'),
        SIGTERM: () => terminate('SIGTERM'),
    };
    const dispose = (): void => {
        signalProcess.removeListener('SIGINT', handlers.SIGINT);
        signalProcess.removeListener('SIGTERM', handlers.SIGTERM);
    };
    const terminate = (signal: TerminationSignal): void => {
        if (received !== null) {
            dispose();
            signalSelf(signalProcess, signal);
            return;
        }
        received = signal;
        controller.abort(new ProcessTerminationError(signal));
        void operationPromise.catch(() => undefined).finally(() => {
            dispose();
            signalSelf(signalProcess, signal);
        });
    };
    signalProcess.on('SIGINT', handlers.SIGINT);
    signalProcess.on('SIGTERM', handlers.SIGTERM);
    try {
        return await operationPromise;
    } finally {
        if (received === null) dispose();
    }
}

function signalSelf(signalProcess: SignalProcess, signal: TerminationSignal): void {
    try {
        signalProcess.kill(signalProcess.pid, signal);
    } catch {
        signalProcess.exitCode = signal === 'SIGINT' ? 130 : 143;
    }
}

export function abortTerminationSignal(signal: AbortSignal): TerminationSignal {
    return signal.reason instanceof ProcessTerminationError
        ? signal.reason.signal
        : 'SIGTERM';
}

export function throwIfAborted(signal: AbortSignal | undefined): void {
    if (signal?.aborted !== true) return;
    if (signal.reason instanceof Error) throw signal.reason;
    throw new Error('Benchmark operation aborted');
}

export function createRetryableCleanup(operation: () => Promise<void>): () => Promise<void> {
    let completed = false;
    let pending: Promise<void> | null = null;
    return (): Promise<void> => {
        if (completed) return Promise.resolve();
        if (pending !== null) return pending;
        pending = operation().then(
            () => {
                completed = true;
                pending = null;
            },
            (error: unknown) => {
                pending = null;
                throw error;
            },
        );
        return pending;
    };
}
