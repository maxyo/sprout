/**
 * The provider boundary for memory embeddings.
 *
 * Deliberately narrow: one batched call, no streaming, no per-call model
 * selection. `model` and `dimensions` are properties of the provider rather
 * than parameters because both are baked into the stored digest, and
 * `dimensions` is additionally fixed by the graph schema — changing it is an
 * `EmbeddingDimensionChangedError` and a `reembedVectorField`, never a request
 * option.
 */
import type {EmbeddingUsageAttribution} from '../../../platform/persistence/embedding-usage';

export type EmbeddingRequestOptions = Readonly<{
    signal?: AbortSignal;
    attribution?: EmbeddingUsageAttribution;
}>;

export interface EmbeddingProvider {
    /** Identifies the model in the stored digest, so a model swap is detectable. */
    readonly model: string;
    /** Must equal the dimension count the graph schema declares for the slot. */
    readonly dimensions: number;
    /**
     * Embeds every input, in order. Implementations may batch internally but
     * must return one vector per input at the same index, and must throw rather
     * than return a short or misaligned array — the caller writes the result
     * next to a digest and cannot detect a silent mismatch afterwards.
     */
    embed(
        texts: readonly string[],
        options?: EmbeddingRequestOptions,
    ): Promise<readonly (readonly number[])[]>;
}

export const EMBEDDING_PROVIDER = Symbol('EMBEDDING_PROVIDER');

export type EmbeddingProviderErrorOptions = Readonly<{
    requestId?: string | null;
    retryable?: boolean | null;
}>;

/** Provider-boundary failure carrying only log-safe transport metadata. */
export class EmbeddingProviderError extends Error {
    readonly code = 'memory_embedding_provider_failed' as const;
    readonly status: number | null;
    readonly requestId: string | null;
    readonly retryable: boolean | null;

    constructor(
        message: string,
        status: number | null = null,
        options: EmbeddingProviderErrorOptions = {},
    ) {
        super(message);
        this.name = 'EmbeddingProviderError';
        this.status = status;
        this.requestId = safeEmbeddingRequestId(options.requestId);
        this.retryable = options.retryable ?? null;
    }
}

/** Only this conservative subset may cross the provider boundary into logs. */
export function safeEmbeddingRequestId(value: string | null | undefined): string | null {
    const normalized = value?.trim();
    if (normalized === undefined || normalized.length === 0) return null;
    return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(normalized) ? normalized : null;
}

/** A body-free/log-safe description of an embedding failure. */
export function embeddingProviderFailureDetails(error: unknown): string {
    if (!(error instanceof EmbeddingProviderError)) return 'without HTTP status';
    const status = error.status === null
        ? 'without HTTP status'
        : `with HTTP ${String(error.status)}`;
    return error.requestId === null ? status : `${status}, request id ${error.requestId}`;
}
