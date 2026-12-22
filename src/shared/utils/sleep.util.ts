export function sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
    });
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<{aborted: boolean}> {
    return new Promise<{aborted: boolean}>((resolve) => {
        if (signal?.aborted) {
            resolve({aborted: true});
            return;
        }
        let onAbort: (() => void) | undefined;
        const timer = setTimeout(() => {
            if (onAbort && signal) signal.removeEventListener('abort', onAbort);
            resolve({aborted: false});
        }, ms);
        if (signal) {
            onAbort = () => {
                clearTimeout(timer);
                resolve({aborted: true});
            };
            signal.addEventListener('abort', onAbort, {once: true});
        }
    });
}
