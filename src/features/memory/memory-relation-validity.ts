import type {MemoryStoreEdge} from './memory-store.types';

const INACTIVE_ASSERTION_STATUSES: readonly string[] = Object.freeze([
    'retracted',
    'superseded',
]);

/** Whether an edge's asserted world-time window is active at one stable instant. */
export function isLiveMemoryRelationAssertion(
    edge: MemoryStoreEdge,
    now: number = Date.now(),
): boolean {
    const status = edge.status;
    if (
        typeof status === 'string'
        && INACTIVE_ASSERTION_STATUSES.includes(status)
    ) return false;

    const from = optionalInstant(edge.validFrom);
    const until = optionalInstant(edge.validUntil);
    if (from === 'invalid' || until === 'invalid') return false;
    if (typeof from === 'number' && from > now) return false;
    return typeof until !== 'number' || until > now;
}

function optionalInstant(value: unknown): number | null | 'invalid' {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string' || value.length === 0) return 'invalid';
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 'invalid';
}
