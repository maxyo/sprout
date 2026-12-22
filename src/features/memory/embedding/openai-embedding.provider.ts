import {Injectable, Logger, Optional} from '@nestjs/common';
import {InjectDataSource} from '@nestjs/typeorm';
import {DataSource} from 'typeorm';
import type {Dispatcher} from 'undici';
import {z} from 'zod';
import {AppConfig} from '../../../platform/config/app.config';
import {getRetryPolicy} from '../../../platform/config/config.helpers';
import {createProxyDispatcher} from '../../../shared/utils/http-proxy';
import {isLikelyTransientError, withRetry} from '../../../shared/utils/retry.utils';
import {abortableSleep} from '../../../shared/utils/sleep.util';
import {
    embeddingProviderFailureDetails,
    EmbeddingProviderError,
    safeEmbeddingRequestId,
    type EmbeddingProvider,
    type EmbeddingRequestOptions,
} from './embedding-provider';
import {memoryEmbeddingInput} from './memory-embedding-text';
import {
    finishEmbeddingUsage, startEmbeddingUsage, type EmbeddingProviderUsage,
} from '../../../platform/persistence/embedding-usage';

const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

/**
 * The response is validated rather than trusted, and the `index` field is the
 * reason: the API documents no ordering guarantee for the `data` array, so the
 * only safe way to line a vector up with its input is the index the server
 * echoes back.
 */
const OpenAiEmbeddingItemSchema = z.looseObject({
    index: z.number().int().nonnegative(),
    embedding: z.array(z.number()).min(1).max(8_192),
});
const OpenAiEmbeddingsResponseSchema = z.looseObject({
    data: z.array(OpenAiEmbeddingItemSchema).min(1).max(2_048),
    model: z.string().min(1).max(512).optional(),
});

const OpenAiEmbeddingUsageSchema = z.object({
    model: z.string().optional(),
    usage: z.object({
        prompt_tokens: z.number().int().nonnegative().optional(),
        total_tokens: z.number().int().nonnegative().optional(),
    }).optional(),
});

export type OpenAiEmbeddingClientParams = Readonly<{
    apiKey: string;
    apiUrl: string;
    model: string;
    dimensions: number;
    timeoutMs: number;
    proxyDispatcher: Dispatcher | undefined;
    responseBodyByteLimit?: number;
    fetch?: typeof fetch;
}>;

/**
 * One HTTP call to the OpenAI embeddings endpoint, modelled on
 * `AnthropicMessagesClient`: the proxy dispatcher is supplied rather than built
 * per call, and the timeout is a distinguishable abort reason so a deadline is
 * never reported as a network fault.
 */
export class OpenAiEmbeddingClient {
    private readonly fetcher: typeof fetch;

    constructor(private readonly params: OpenAiEmbeddingClientParams) {
        this.fetcher = params.fetch ?? globalThis.fetch.bind(globalThis);
    }

    async embedBatch(
        inputs: readonly string[],
        signal: AbortSignal | undefined,
        onUsage?: (usage: EmbeddingProviderUsage) => void,
    ): Promise<readonly (readonly number[])[]> {
        const controller = new AbortController();
        const onAbort = (): void => {
            controller.abort(signal?.reason);
        };
        signal?.addEventListener('abort', onAbort, {once: true});
        const timeoutError = new EmbeddingProviderError(
            `Embedding request timed out after ${this.params.timeoutMs}ms.`,
            null,
            {retryable: true},
        );
        const timeout = setTimeout(() => {
            controller.abort(timeoutError);
        }, this.params.timeoutMs);
        try {
            if (signal?.aborted === true) throw abortedEmbeddingRequestError();
            const init: RequestInit & {dispatcher?: Dispatcher} = {
                method: 'POST',
                headers: {
                    accept: 'application/json',
                    'content-type': 'application/json',
                    authorization: `Bearer ${this.params.apiKey}`,
                },
                body: JSON.stringify({
                    model: this.params.model,
                    dimensions: this.params.dimensions,
                    input: inputs,
                    encoding_format: 'float',
                }),
                signal: controller.signal,
                ...(this.params.proxyDispatcher === undefined
                    ? {}
                    : {dispatcher: this.params.proxyDispatcher}),
            };
            try {
                const response = await this.fetcher(this.params.apiUrl, init);
                const requestId = embeddingResponseRequestId(response);
                const bodyText = await readCapped(
                    response,
                    this.params.responseBodyByteLimit ?? MAX_RESPONSE_BYTES,
                );
                if (!response.ok) {
                    throw embeddingResponseError(
                        'Embedding request failed',
                        response.status,
                        requestId,
                    );
                }
                return this.parse(inputs.length, bodyText, response.status, requestId, onUsage);
            } catch (error) {
                if (controller.signal.reason === timeoutError) throw timeoutError;
                if (controller.signal.aborted) throw abortedEmbeddingRequestError();
                if (error instanceof EmbeddingProviderError) throw error;
                throw new EmbeddingProviderError(
                    'Embedding request failed because of a transport error.',
                    null,
                    {retryable: true},
                );
            }
        } finally {
            clearTimeout(timeout);
            signal?.removeEventListener('abort', onAbort);
        }
    }

    private parse(
        expected: number,
        bodyText: string,
        status: number,
        requestId: string | null,
        onUsage?: (usage: EmbeddingProviderUsage) => void,
    ): readonly (readonly number[])[] {
        let body: unknown;
        try {
            body = JSON.parse(bodyText);
        } catch {
            throw embeddingResponseError(
                'Embedding response was not valid JSON',
                status,
                requestId,
            );
        }
        const reportedUsage = OpenAiEmbeddingUsageSchema.safeParse(body);
        if (reportedUsage.success) {
            onUsage?.({
                inputTokens: reportedUsage.data.usage?.prompt_tokens ?? reportedUsage.data.usage?.total_tokens ?? null,
                model: reportedUsage.data.model ?? null,
            });
        }
        const parsed = OpenAiEmbeddingsResponseSchema.safeParse(body);
        if (!parsed.success) {
            throw embeddingResponseError(
                'Embedding response did not match the expected shape',
                status,
                requestId,
            );
        }
        const byIndex = new Map<number, readonly number[]>();
        for (const item of parsed.data.data) {
            if (item.index >= expected) {
                throw embeddingResponseError(
                    `Embedding response contains unexpected input ${item.index} of ${expected}`,
                    status,
                    requestId,
                );
            }
            if (byIndex.has(item.index)) {
                throw embeddingResponseError(
                    `Embedding response contains duplicate input ${item.index}`,
                    status,
                    requestId,
                );
            }
            if (item.embedding.length !== this.params.dimensions) {
                throw embeddingResponseError(
                    `Embedding for input ${item.index} has ${item.embedding.length} dimensions, `
                    + `expected ${this.params.dimensions}`,
                    status,
                    requestId,
                );
            }
            byIndex.set(item.index, Object.freeze([...item.embedding]));
        }
        const ordered: (readonly number[])[] = [];
        for (let index = 0; index < expected; index += 1) {
            const vector = byIndex.get(index);
            if (vector === undefined) {
                throw embeddingResponseError(
                    `Embedding response is missing input ${index} of ${expected}`,
                    status,
                    requestId,
                );
            }
            ordered.push(vector);
        }
        return Object.freeze(ordered);
    }
}

export type OpenAiEmbeddingClientFactory = (
    params: OpenAiEmbeddingClientParams,
) => Pick<OpenAiEmbeddingClient, 'embedBatch'>;

@Injectable()
export class OpenAiEmbeddingProvider implements EmbeddingProvider {
    private readonly logger = new Logger(OpenAiEmbeddingProvider.name);
    private readonly proxyDispatcher: Dispatcher | undefined;
    private readonly client: Pick<OpenAiEmbeddingClient, 'embedBatch'>;

    readonly model: string;
    readonly dimensions: number;

    constructor(
        private readonly config: AppConfig,
        @Optional() clientFactory?: OpenAiEmbeddingClientFactory,
        @Optional() @InjectDataSource() private readonly dataSource?: DataSource,
    ) {
        const factory = clientFactory
            ?? ((params: OpenAiEmbeddingClientParams) => new OpenAiEmbeddingClient(params));
        this.model = config.memoryEmbeddingModel;
        this.dimensions = config.memoryEmbeddingDimensions;
        // Built once: a dispatcher per request leaks a connection pool per call.
        this.proxyDispatcher = createProxyDispatcher(config.proxyUrl);
        this.client = factory({
            apiKey: config.memoryEmbeddingApiKey.reveal(),
            apiUrl: config.memoryEmbeddingApiUrl,
            model: this.model,
            dimensions: this.dimensions,
            timeoutMs: config.memoryEmbeddingTimeoutMs,
            proxyDispatcher: this.proxyDispatcher,
        });
    }

    async embed(
        texts: readonly string[],
        options?: EmbeddingRequestOptions,
    ): Promise<readonly (readonly number[])[]> {
        if (texts.length === 0) return Object.freeze([]);
        const batchSize = Math.max(1, this.config.memoryEmbeddingBatchSize);
        const maxChars = Math.max(1, this.config.memoryEmbeddingMaxInputChars);
        const retryPolicy = getRetryPolicy(this.config);
        const vectors: (readonly number[])[] = [];
        for (let start = 0; start < texts.length; start += batchSize) {
            const batch = texts
                .slice(start, start + batchSize)
                // The endpoint rejects an empty string outright, and a document
                // longer than the context window is a hard error rather than a
                // truncation, so both are handled before the request.
                .map((text) => memoryEmbeddingInput(text, maxChars));
            let embedded: readonly (readonly number[])[];
            try {
                embedded = await withRetry(
                    async () => {
                        const usageId = this.dataSource === undefined ? null
                            : await startEmbeddingUsage(this.dataSource, this.model, options?.attribution);
                        let usage: EmbeddingProviderUsage | null = null;
                        let failed = true;
                        try {
                            const result = await this.client.embedBatch(batch, options?.signal, (value) => { usage = value; });
                            failed = false;
                            return result;
                        } finally {
                            if (this.dataSource !== undefined && usageId !== null) {
                                await finishEmbeddingUsage(this.dataSource, usageId, usage, failed);
                            }
                        }
                    },
                    {
                        ...retryPolicy,
                        shouldRetry: (error) => isRetryableEmbeddingError(error),
                        onRetry: ({attempt, maxAttempts, delayMs, error}) => {
                            this.logger.warn(
                                `Embedding request attempt ${attempt}/${maxAttempts} failed `
                                + `(${embeddingProviderFailureDetails(error)}); `
                                + `retrying in ${delayMs}ms.`,
                            );
                        },
                        sleep: async (delayMs) => {
                            const {aborted} = await abortableSleep(delayMs, options?.signal);
                            if (aborted) throw abortedEmbeddingRequestError();
                        },
                    },
                );
            } catch (error) {
                throw sanitizedEmbeddingProviderError(error);
            }
            if (embedded.length !== batch.length) {
                throw new EmbeddingProviderError(
                    `Embedding batch returned ${embedded.length} vectors for ${batch.length} inputs.`,
                );
            }
            vectors.push(...embedded);
        }
        return Object.freeze(vectors);
    }
}

/**
 * Retries the transport and the provider's own overload signals only. A 4xx
 * other than 429 is a request we built wrong, and repeating it burns the
 * caller's deadline for nothing.
 */
export function isRetryableEmbeddingError(error: unknown): boolean {
    if (error instanceof EmbeddingProviderError) {
        if (error.retryable !== null) return error.retryable;
        if (error.status === null) return isLikelyTransientError(error);
        return error.status === 408 || error.status === 409 || error.status === 429
            || error.status >= 500;
    }
    if (error instanceof Error && error.name === 'AbortError') return false;
    return isLikelyTransientError(error);
}

async function readCapped(response: Response, maxBytes: number): Promise<string> {
    const byteLimit = Math.max(1, Math.trunc(maxBytes));
    const requestId = embeddingResponseRequestId(response);
    const declaredLength = responseContentLength(response.headers);
    if (declaredLength !== null && declaredLength > byteLimit) {
        cancelResponseBody(response.body);
        throw embeddingResponseError(
            'Embedding response exceeded the configured byte limit',
            response.status,
            requestId,
            false,
        );
    }
    if (response.body === null) return '';

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const parts: string[] = [];
    let bytesRead = 0;
    try {
        for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            bytesRead += chunk.value.byteLength;
            if (bytesRead > byteLimit) {
                cancelResponseReader(reader);
                throw embeddingResponseError(
                    'Embedding response exceeded the configured byte limit',
                    response.status,
                    requestId,
                    false,
                );
            }
            parts.push(decoder.decode(chunk.value, {stream: true}));
        }
        parts.push(decoder.decode());
        return parts.join('');
    } catch (error) {
        if (error instanceof EmbeddingProviderError) throw error;
        throw embeddingResponseError(
            'Embedding response body could not be read',
            response.status,
            requestId,
            true,
        );
    } finally {
        reader.releaseLock();
    }
}

function responseContentLength(headers: Headers): number | null {
    const raw = headers.get('content-length');
    if (raw === null || !/^\d+$/u.test(raw)) return null;
    const value = Number(raw);
    return Number.isSafeInteger(value) ? value : null;
}

function cancelResponseBody(body: ReadableStream<Uint8Array> | null): void {
    if (body === null) return;
    void body.cancel().catch(() => undefined);
}

function cancelResponseReader(
    reader: ReadableStreamDefaultReader<Uint8Array>,
): void {
    void reader.cancel().catch(() => undefined);
}

function embeddingResponseRequestId(response: Response): string | null {
    return safeEmbeddingRequestId(
        response.headers.get('x-request-id') ?? response.headers.get('request-id'),
    );
}

function embeddingResponseError(
    summary: string,
    status: number,
    requestId: string | null,
    retryable: boolean | null = null,
): EmbeddingProviderError {
    const request = requestId === null ? '' : `, request id ${requestId}`;
    return new EmbeddingProviderError(
        `${summary} (HTTP ${String(status)}${request}).`,
        status,
        {requestId, retryable},
    );
}

function abortedEmbeddingRequestError(): EmbeddingProviderError {
    return new EmbeddingProviderError(
        'Embedding request was aborted.',
        null,
        {retryable: false},
    );
}

function sanitizedEmbeddingProviderError(error: unknown): EmbeddingProviderError {
    if (error instanceof EmbeddingProviderError) {
        return new EmbeddingProviderError(
            `Embedding provider request failed ${embeddingProviderFailureDetails(error)}.`,
            error.status,
            {requestId: error.requestId, retryable: error.retryable},
        );
    }
    return new EmbeddingProviderError(
        'Embedding provider request failed without HTTP status.',
        null,
        {retryable: false},
    );
}
