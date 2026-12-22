import {Inject, Injectable, Logger, Optional} from '@nestjs/common';
import {AppConfig} from '../../../platform/config/app.config';
import {
    EMBEDDING_PROVIDER,
    embeddingProviderFailureDetails,
    EmbeddingProviderError,
    type EmbeddingProvider,
    type EmbeddingRequestOptions,
} from './embedding-provider';
import {memoryEmbeddingDigest, memoryEmbeddingInput} from './memory-embedding-text';
import {MemoryEmbeddingMetricsService} from './memory-embedding.metrics';

export type MemoryEmbeddingVector = readonly number[];

/** A vector plus the digest of the text it was computed from. */
export type MemoryEmbeddingResult = Readonly<{
    vector: MemoryEmbeddingVector;
    digest: string;
}>;

const WARN_INTERVAL_MS = 60_000;

/**
 * The only surface the rest of memory touches, and the only place a provider
 * failure is allowed to exist.
 *
 * It never throws. A missing key, a dead provider, a timeout, a malformed
 * response — all of them return `null`, record a metric and let the caller
 * continue: recall degrades to its lexical leg, and a write is stored without a
 * vector rather than being lost. Memory is auxiliary, and an embedding outage
 * must not be able to fail a remember.
 */
@Injectable()
export class MemoryEmbeddingService {
    private readonly logger = new Logger(MemoryEmbeddingService.name);
    private readonly queryCache = new Map<string, Readonly<{
        result: MemoryEmbeddingResult;
        expiresAt: number;
    }>>();
    private lastWarnAt = 0;

    constructor(
        private readonly config: AppConfig,
        private readonly metrics: MemoryEmbeddingMetricsService,
        @Optional() @Inject(EMBEDDING_PROVIDER) private readonly provider?: EmbeddingProvider,
    ) {}

    /** True when a vector leg can be attempted at all. */
    get enabled(): boolean {
        return this.config.memoryEmbeddingEnabled && this.provider !== undefined;
    }

    get model(): string {
        return this.provider?.model ?? this.config.memoryEmbeddingModel;
    }

    get dimensions(): number {
        return this.provider?.dimensions ?? this.config.memoryEmbeddingDimensions;
    }

    get maxInputChars(): number {
        return this.config.memoryEmbeddingMaxInputChars;
    }

    digestOf(text: string): string {
        return memoryEmbeddingDigest(this.model, this.dimensions, this.maxInputChars, text);
    }

    /**
     * Embeds one recall query, memoized.
     *
     * The cache is not a micro-optimization. The scm workflows all recall by the
     * same repository name inside one run, and without it every one of them pays
     * a proxied round trip on the hot path before the store is ever touched.
     */
    async embedQuery(
        text: string,
        options?: EmbeddingRequestOptions,
    ): Promise<MemoryEmbeddingResult | null> {
        if (text.trim().length === 0) return null;
        const providerInput = memoryEmbeddingInput(text, this.maxInputChars);
        const key = this.digestOf(providerInput);
        const cached = this.readCache(key);
        if (cached !== null) {
            this.metrics.record({
                outcome: 'cached',
                kind: 'query',
                textCount: 1,
                durationMs: 0,
            });
            return cached;
        }
        const embedded = await this.embed([providerInput], 'query', options);
        if (embedded === null) return null;
        const result = embedded[0];
        this.writeCache(key, result);
        return result;
    }

    /**
     * Embeds a batch of record texts. Returns `null` for the whole batch on
     * failure rather than a partially filled array: a caller that wrote some
     * vectors and not others would have no way to tell which digests it may
     * store, and a half-written batch is the shape that produces a stale vector.
     */
    async embedDocuments(
        texts: readonly string[],
        options?: EmbeddingRequestOptions,
    ): Promise<readonly MemoryEmbeddingResult[] | null> {
        if (texts.length === 0) return Object.freeze([]);
        return this.embed(texts, 'document', options);
    }

    private async embed(
        texts: readonly string[],
        kind: 'query' | 'document',
        options: EmbeddingRequestOptions | undefined,
    ): Promise<readonly MemoryEmbeddingResult[] | null> {
        const provider = this.provider;
        if (!this.config.memoryEmbeddingEnabled || provider === undefined) {
            this.metrics.record({
                outcome: 'disabled',
                kind,
                textCount: texts.length,
                durationMs: 0,
            });
            return null;
        }
        const startedAt = Date.now();
        try {
            const providerInputs = texts.map(
                (text) => memoryEmbeddingInput(text, this.maxInputChars),
            );
            const vectors = await provider.embed(providerInputs, options);
            if (vectors.length !== providerInputs.length) {
                throw new Error(
                    `provider returned ${vectors.length} vectors for ${providerInputs.length} inputs`,
                );
            }
            this.metrics.record({
                outcome: 'success',
                kind,
                textCount: texts.length,
                durationMs: Date.now() - startedAt,
            });
            return Object.freeze(vectors.map((vector, index) => Object.freeze({
                vector,
                digest: this.digestOf(providerInputs[index]),
            })));
        } catch (error) {
            if (options?.signal?.aborted === true) return null;
            this.metrics.record({
                outcome: 'failure',
                kind,
                textCount: texts.length,
                durationMs: Date.now() - startedAt,
                errorType: errorType(error),
            });
            this.warnThrottled(error);
            return null;
        }
    }

    private readCache(key: string): MemoryEmbeddingResult | null {
        const entry = this.queryCache.get(key);
        if (entry === undefined) return null;
        if (entry.expiresAt <= Date.now()) {
            this.queryCache.delete(key);
            return null;
        }
        // Re-inserting moves the key to the end of the Map's insertion order,
        // which is what makes the eviction below least-recently-used.
        this.queryCache.delete(key);
        this.queryCache.set(key, entry);
        return entry.result;
    }

    private writeCache(key: string, result: MemoryEmbeddingResult): void {
        const capacity = Math.max(0, this.config.memoryEmbeddingQueryCacheSize);
        if (capacity === 0) return;
        this.queryCache.set(key, {
            result,
            expiresAt: Date.now() + Math.max(0, this.config.memoryEmbeddingQueryCacheTtlMs),
        });
        while (this.queryCache.size > capacity) {
            const oldest = this.queryCache.keys().next();
            if (oldest.done === true) break;
            this.queryCache.delete(oldest.value);
        }
    }

    /**
     * A failing provider fails on every write and every recall. Logging each one
     * would bury the rest of the runtime's output, so the first is logged and
     * the next minute of them is not.
     */
    private warnThrottled(error: unknown): void {
        const now = Date.now();
        if (now - this.lastWarnAt < WARN_INTERVAL_MS) return;
        this.lastWarnAt = now;
        this.logger.warn(
            'Memory embedding failed; recall degrades to lexical search and writes are '
            + `stored without a vector (${embeddingProviderFailureDetails(error)}).`,
        );
    }
}

function errorType(error: unknown): string {
    if (error instanceof EmbeddingProviderError) return 'EmbeddingProviderError';
    if (error instanceof Error) return 'Error';
    return typeof error;
}
