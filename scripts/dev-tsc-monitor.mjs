export function monitorTypeScriptCompilation(
    child,
    onSuccessfulCompilation,
    timeoutMs = 60_000,
) {
    let output = '';
    let initialSettled = false;
    let resolveInitial;
    let rejectInitial;
    const initial = new Promise((resolve, reject) => {
        resolveInitial = resolve;
        rejectInitial = reject;
    });
    const rejectInitialCompilation = (error) => {
        if (initialSettled) return;
        initialSettled = true;
        clearTimeout(timeout);
        rejectInitial(error);
    };
    const timeout = setTimeout(() => {
        rejectInitialCompilation(
            new Error('timed out waiting for the initial TypeScript compilation'),
        );
    }, timeoutMs);
    const onData = (chunk) => {
        output = `${output}${chunk}`;
        const statusPattern = /Found (\d+) errors?\. Watching for file changes\./gu;
        let match;
        let consumedCharacters = 0;
        while ((match = statusPattern.exec(output)) !== null) {
            consumedCharacters = statusPattern.lastIndex;
            const errorCount = Number(match[1]);
            if (errorCount === 0) {
                try {
                    onSuccessfulCompilation();
                } catch (error) {
                    const failure = error instanceof Error
                        ? error
                        : new Error(String(error));
                    if (!initialSettled) {
                        rejectInitialCompilation(failure);
                    } else {
                        console.error(
                            `[dev] failed to verify TypeScript output: ${failure.message}`,
                        );
                        child.kill('SIGTERM');
                    }
                    return;
                }
                if (!initialSettled) {
                    initialSettled = true;
                    clearTimeout(timeout);
                    resolveInitial();
                }
            } else if (!initialSettled) {
                rejectInitialCompilation(
                    new Error(
                        `initial TypeScript compilation found ${errorCount} error(s)`,
                    ),
                );
            }
        }
        output = output.slice(consumedCharacters).slice(-8_192);
    };
    child.stdout.on('data', onData);
    child.once('error', rejectInitialCompilation);
    child.once('exit', (code, signal) => rejectInitialCompilation(
        new Error(
            `tsc --watch exited before the initial compilation `
            + `(code=${code} signal=${signal})`,
        ),
    ));
    return initial;
}
