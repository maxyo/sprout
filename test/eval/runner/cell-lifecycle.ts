export function createSerialEvalCellRunner(): {
    run<T>(execute: () => Promise<T>): Promise<T>;
    drain(): Promise<void>;
} {
    let tail: Promise<void> = Promise.resolve();
    return {
        run<T>(execute: () => Promise<T>): Promise<T> {
            const result = tail.then(execute);
            tail = result.then(() => undefined, () => undefined);
            return result;
        },
        drain: () => tail,
    };
}

export function stopEvalFixtureOnAbort(signal: AbortSignal, stop: () => Promise<void>): {
    finish(): Promise<void>;
} {
    let pending: Promise<void> | null = null;
    const abort = (): void => {
        pending ??= Promise.resolve().then(stop);
        void pending.catch(() => undefined);
    };
    signal.addEventListener('abort', abort, {once: true});
    if (signal.aborted) abort();
    return {
        async finish(): Promise<void> {
            signal.removeEventListener('abort', abort);
            await pending;
        },
    };
}
