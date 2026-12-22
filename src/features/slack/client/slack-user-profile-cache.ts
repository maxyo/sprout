import {BoundedCache} from '../../../shared/utils/bounded-cache';

export const DEFAULT_SLACK_USER_PROFILE_FRESHNESS_MS = 6 * 60 * 60 * 1_000;
export const DEFAULT_SLACK_USER_PROFILE_FAILURE_FRESHNESS_MS = 60 * 1_000;
export const DEFAULT_SLACK_USER_PROFILE_CACHE_SIZE = 512;

type SlackUserProfileCacheOptions = Readonly<{
    freshnessMs?: number;
    failureFreshnessMs?: number;
    maxSize?: number;
    now?: () => number;
}>;

type CacheEntry<T> = Readonly<{
    expiresAt: number;
    value: Promise<T>;
}>;

export class SlackUserProfileCache<T> {
    private readonly entries: BoundedCache<string, CacheEntry<T>>;
    private readonly freshnessMs: number;
    private readonly failureFreshnessMs: number;
    private readonly now: () => number;

    constructor(
        private readonly load: (externalUserId: string) => Promise<T>,
        options: SlackUserProfileCacheOptions = {},
    ) {
        this.entries = new BoundedCache(options.maxSize ?? DEFAULT_SLACK_USER_PROFILE_CACHE_SIZE);
        this.freshnessMs = options.freshnessMs ?? DEFAULT_SLACK_USER_PROFILE_FRESHNESS_MS;
        this.failureFreshnessMs = options.failureFreshnessMs
            ?? DEFAULT_SLACK_USER_PROFILE_FAILURE_FRESHNESS_MS;
        this.now = options.now ?? Date.now;
    }

    resolve(externalUserId: string): Promise<T> {
        const now = this.now();
        const cached = this.entries.get(externalUserId);
        if (cached !== undefined && cached.expiresAt > now) return cached.value;

        const value = this.load(externalUserId);
        const entry = {value, expiresAt: now + this.freshnessMs};
        this.entries.set(externalUserId, entry);
        void value.catch(() => {
            if (this.entries.get(externalUserId)?.value !== value) return;
            this.entries.set(externalUserId, {
                value,
                expiresAt: this.now() + this.failureFreshnessMs,
            });
        });
        return value;
    }
}
