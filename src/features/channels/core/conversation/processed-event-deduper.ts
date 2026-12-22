import {BoundedCache} from '../../../../shared/utils/bounded-cache';

export const DEFAULT_PROCESSED_EVENT_MAX_SIZE = 5000;
export const DEFAULT_PROCESSED_EVENT_TTL_MS = 10 * 60 * 1000;

type ProcessedEventDeduperOptions = {
    maxSize?: number;
    ttlMs?: number;
    now?: () => number;
};

export class ProcessedEventDeduper {
    private readonly seen: BoundedCache<string, number>;
    private readonly ttlMs: number;
    private readonly now: () => number;

    constructor(options: ProcessedEventDeduperOptions = {}) {
        this.seen = new BoundedCache(options.maxSize ?? DEFAULT_PROCESSED_EVENT_MAX_SIZE);
        this.ttlMs = options.ttlMs ?? DEFAULT_PROCESSED_EVENT_TTL_MS;
        this.now = options.now ?? Date.now;
    }

    isDuplicate(eventId: string | null | undefined): boolean {
        if (!eventId) return false;
        const now = this.now();
        const seenAt = this.seen.get(eventId);
        this.seen.set(eventId, now);
        return typeof seenAt === 'number' && now - seenAt <= this.ttlMs;
    }
}
