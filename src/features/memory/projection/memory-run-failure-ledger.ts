/**
 * Counts how often one workflow has failed the same way.
 *
 * In process and bounded, on purpose. The alternative — asking the graph
 * whether this failure was seen before — costs a full-text query on the hot
 * path of every failing run and makes the answer depend on retrieval, which is
 * the wrong thing for a counter to depend on. The customer's fixed decision for
 * this batch is that a projection carries no delivery guarantee at all, so
 * losing a *count* to a restart is strictly milder than the loss that was
 * already accepted: the lesson is written one failure later, never wrongly.
 *
 * Durability of the lesson itself does not depend on this: the `RunLesson` is
 * keyed by the failure signature, so however often the threshold is crossed the
 * writes converge on one entry.
 */
export type MemoryRunFailureObservation = Readonly<{
    /** How many times this signature has been seen since the process started. */
    occurrences: number;
    /** The most recent run ids, newest last, capped for the contract's array. */
    runIds: readonly string[];
}>;

const DEFAULT_MAX_SIGNATURES = 512;
const DEFAULT_MAX_RUN_IDS = 8;

export class MemoryRunFailureLedger {
    private readonly entries = new Map<string, {occurrences: number; runIds: string[]}>();

    constructor(
        private readonly maxSignatures: number = DEFAULT_MAX_SIGNATURES,
        private readonly maxRunIds: number = DEFAULT_MAX_RUN_IDS,
    ) {}

    /**
     * Records one failure and returns what is known about its signature.
     *
     * Re-observing a run id does not advance the count: the same terminal event
     * delivered twice is one failure, and a projection that counted it twice
     * would mint a lesson out of a redelivery.
     */
    observe(signature: string, runId: string): MemoryRunFailureObservation {
        const existing = this.entries.get(signature);
        if (existing !== undefined) {
            this.entries.delete(signature);
            if (!existing.runIds.includes(runId)) {
                existing.occurrences += 1;
                existing.runIds.push(runId);
                if (existing.runIds.length > this.maxRunIds) existing.runIds.shift();
            }
            this.entries.set(signature, existing);
            return frozen(existing);
        }
        const created = {occurrences: 1, runIds: [runId]};
        this.entries.set(signature, created);
        this.evict();
        return frozen(created);
    }

    get size(): number {
        return this.entries.size;
    }

    /** Least-recently-observed signatures go first; the map preserves order. */
    private evict(): void {
        while (this.entries.size > this.maxSignatures) {
            const oldest = this.entries.keys().next();
            if (oldest.done === true) return;
            this.entries.delete(oldest.value);
        }
    }
}

function frozen(
    entry: Readonly<{occurrences: number; runIds: readonly string[]}>,
): MemoryRunFailureObservation {
    return Object.freeze({
        occurrences: entry.occurrences,
        runIds: Object.freeze([...entry.runIds]),
    });
}
