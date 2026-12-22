/**
 * Process-global fault state for the benchmark image.
 *
 * A module-level singleton, deliberately: the substituted DI bindings in
 * `features/memory/memory-bindings.ts` are constructed by Nest and must read the same
 * state that `POST /bench/faults` writes, without either side depending on the other's
 * injector.
 */

export type BenchEmbeddingFaultMode = 'healthy' | 'fail' | 'timeout';
export type BenchMemoryDatabaseFaultMode = 'healthy' | 'unavailable';

export type BenchEmbeddingFaultState = Readonly<{
    mode: BenchEmbeddingFaultMode;
    /** `null` means "until changed"; a number is decremented on each injected failure. */
    failuresRemaining: number | null;
    latencyMs: number;
}>;

export type BenchMemoryDatabaseFaultState = Readonly<{
    mode: BenchMemoryDatabaseFaultMode;
}>;

export type BenchFaultState = Readonly<{
    embedding: BenchEmbeddingFaultState;
    memoryDatabase: BenchMemoryDatabaseFaultState;
}>;

const HEALTHY: BenchFaultState = Object.freeze({
    embedding: Object.freeze({mode: 'healthy' as const, failuresRemaining: null, latencyMs: 0}),
    memoryDatabase: Object.freeze({mode: 'healthy' as const}),
});

let state: BenchFaultState = HEALTHY;

export function benchFaultState(): BenchFaultState {
    return state;
}

export function setBenchEmbeddingFault(
    update: Readonly<{
        mode: BenchEmbeddingFaultMode;
        failuresRemaining?: number | null;
        latencyMs?: number;
    }>,
): void {
    state = Object.freeze({
        embedding: Object.freeze({
            mode: update.mode,
            failuresRemaining: update.failuresRemaining ?? null,
            latencyMs: update.latencyMs ?? 0,
        }),
        memoryDatabase: state.memoryDatabase,
    });
}

export function setBenchMemoryDatabaseFault(
    update: Readonly<{mode: BenchMemoryDatabaseFaultMode}>,
): void {
    state = Object.freeze({
        embedding: state.embedding,
        memoryDatabase: Object.freeze({mode: update.mode}),
    });
}

/**
 * Consumes one injected embedding failure. Returns whether the caller should fail, and
 * flips the mode back to `healthy` once a bounded budget is exhausted, so a case can
 * assert recovery without a second request.
 */
export function consumeBenchEmbeddingFailure(): boolean {
    const embedding = state.embedding;
    if (embedding.mode === 'healthy') return false;
    if (embedding.failuresRemaining === null) return true;
    if (embedding.failuresRemaining <= 0) {
        setBenchEmbeddingFault({mode: 'healthy', failuresRemaining: null, latencyMs: 0});
        return false;
    }
    setBenchEmbeddingFault({
        mode: embedding.mode,
        failuresRemaining: embedding.failuresRemaining - 1,
        latencyMs: embedding.latencyMs,
    });
    return true;
}

export function resetBenchFaultState(): void {
    state = HEALTHY;
}
