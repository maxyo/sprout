/**
 * Vocabulary and result shapes for the retention pass.
 *
 * Retention is the only part of memory that writes without a caller. Everything
 * it may do is named here so the service cannot quietly grow a sixth pass or a
 * reason nobody can grep for.
 */

/** The independently gated passes, in the order a tick runs them. */
export const MEMORY_RETENTION_PASSES = [
    'live_observation_ttl',
    'quarantine',
    'contradiction',
    'dedup',
] as const;

export type MemoryRetentionPass = typeof MEMORY_RETENTION_PASSES[number];

/**
 * What gets written into `sproutInvalidatedReason`. Prefixed so an entry retired
 * by the background pass is distinguishable from one a person asked to forget:
 * the two mean different things when someone later asks why a fact vanished.
 */
export const MEMORY_RETENTION_REASON: Readonly<Record<MemoryRetentionPass, string>> = Object.freeze({
    live_observation_ttl: 'retention:live_observation_ttl',
    quarantine: 'retention:quarantine',
    contradiction: 'retention:contradiction',
    dedup: 'retention:duplicate',
});

/**
 * Why a contradiction was left standing. Every one of these is a deliberate
 * refusal to act, and each is counted: a rising `tie` share means the ranking
 * signals are not discriminating.
 */
export const MEMORY_CONTRADICTION_OUTCOMES = [
    'resolved',
    'tie',
    'protected',
    'stale_edge',
    'fanout_limited',
] as const;

export type MemoryContradictionOutcome = typeof MEMORY_CONTRADICTION_OUTCOMES[number];

export type MemoryRetentionPassReport = Readonly<{
    pass: MemoryRetentionPass;
    /** Nodes read from the store, whether or not anything happened to them. */
    examined: number;
    invalidated: number;
    /** The share of the per-tick node budget this pass was allowed. */
    budget: number;
    /** True when the pass stopped because it ran out of budget, not out of work. */
    exhausted: boolean;
}>;

export type MemoryRetentionSkipReason = 'disabled' | 'reentrant' | 'unavailable' | 'failed';

export type MemoryRetentionReport = Readonly<{
    ran: boolean;
    skipped: MemoryRetentionSkipReason | null;
    passes: readonly MemoryRetentionPassReport[];
    /** Contradictions deliberately left standing, by reason. */
    contradictions: Readonly<Record<MemoryContradictionOutcome, number>>;
    durationMs: number;
}>;

export const EMPTY_CONTRADICTION_OUTCOMES: Readonly<Record<MemoryContradictionOutcome, number>> =
    Object.freeze({
        resolved: 0,
        tie: 0,
        protected: 0,
        stale_edge: 0,
        fanout_limited: 0,
    });

export function skippedRetentionReport(
    skipped: MemoryRetentionSkipReason,
    durationMs = 0,
): MemoryRetentionReport {
    return Object.freeze({
        ran: false,
        skipped,
        passes: Object.freeze([]),
        contradictions: EMPTY_CONTRADICTION_OUTCOMES,
        durationMs,
    });
}

/**
 * The per-tick read allowance, handed to one pass at a time.
 *
 * A budget bounds *reads*, not writes, because a read is what retention cannot
 * avoid: every pass has to look at rows to decide, and an unbounded scan on a
 * large graph would hold the single SQLite writer for the length of a full table
 * walk. Writes are bounded transitively — nothing can be invalidated that was
 * not first examined.
 */
export class MemoryRetentionBudget {
    private left: number;

    constructor(total: number) {
        this.left = Number.isFinite(total) ? Math.max(0, Math.floor(total)) : 0;
    }

    get remaining(): number {
        return this.left;
    }

    get exhausted(): boolean {
        return this.left <= 0;
    }

    /** How many rows the next read may ask for, never more than what is left. */
    request(pageSize: number): number {
        if (!Number.isFinite(pageSize) || pageSize <= 0) return 0;
        return Math.min(this.left, Math.floor(pageSize));
    }

    spend(count: number): void {
        if (!Number.isFinite(count) || count <= 0) return;
        this.left = Math.max(0, this.left - Math.floor(count));
    }
}
