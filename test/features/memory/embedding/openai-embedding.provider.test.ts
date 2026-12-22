import assert from 'node:assert/strict';
import {test} from 'node:test';
import {EmbeddingProviderError} from '../../../../src/features/memory/embedding/embedding-provider';
import {
    isRetryableEmbeddingError,
    OpenAiEmbeddingClient,
    OpenAiEmbeddingProvider,
    type OpenAiEmbeddingClientParams,
} from '../../../../src/features/memory/embedding/openai-embedding.provider';
import type {AppConfig} from '../../../../src/platform/config/app.config';
import {Secret} from '../../../../src/platform/config/config-value';

const DIMENSIONS = 4;

function providerConfig(overrides: Partial<AppConfig> = {}): AppConfig {
    return {
        proxyUrl: '',
        memoryEmbeddingApiKey: new Secret('test-key'),
        memoryEmbeddingApiUrl: 'https://embeddings.test/v1/embeddings',
        memoryEmbeddingModel: 'text-embedding-3-small',
        memoryEmbeddingDimensions: DIMENSIONS,
        memoryEmbeddingTimeoutMs: 50,
        memoryEmbeddingBatchSize: 2,
        memoryEmbeddingMaxInputChars: 12,
        llmRetryMaxAttempts: 3,
        llmRetryInitialDelayMs: 0,
        llmRetryMaxDelayMs: 0,
        llmRetryBackoffMultiplier: 1,
        llmRetryJitterRatio: 0,
        ...overrides,
    } as AppConfig;
}

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: {'content-type': 'application/json'},
    });
}

function vector(seed: number): number[] {
    return Array.from({length: DIMENSIONS}, (_unused, index) => seed + index);
}

function clientParams(
    overrides: Partial<OpenAiEmbeddingClientParams> = {},
): OpenAiEmbeddingClientParams {
    return {
        apiKey: 'test-key',
        apiUrl: 'https://embeddings.test/v1/embeddings',
        model: 'text-embedding-3-small',
        dimensions: DIMENSIONS,
        timeoutMs: 50,
        proxyDispatcher: undefined,
        ...overrides,
    };
}

void test('vectors are returned in input order even when the response is not', async () => {
    // The API documents no ordering guarantee for `data`, so the echoed `index`
    // is the only thing that lines a vector up with the text it describes.
    const client = new OpenAiEmbeddingClient(clientParams({
        fetch: () => Promise.resolve(jsonResponse({
            data: [
                {index: 2, embedding: vector(200)},
                {index: 0, embedding: vector(0)},
                {index: 1, embedding: vector(100)},
            ],
        })),
    }));

    const vectors = await client.embedBatch(['a', 'b', 'c'], undefined);

    assert.deepEqual(vectors.map((entry) => entry[0]), [0, 100, 200]);
});

void test('a response missing one of the inputs is an error, not a short array', async () => {
    const client = new OpenAiEmbeddingClient(clientParams({
        fetch: () => Promise.resolve(jsonResponse({data: [{index: 0, embedding: vector(0)}]})),
    }));

    await assert.rejects(
        () => client.embedBatch(['a', 'b'], undefined),
        (error: unknown) => error instanceof EmbeddingProviderError
            && error.message.includes('missing input 1 of 2'),
    );
});

void test('duplicate and out-of-range response indices are rejected', async () => {
    for (const data of [
        [
            {index: 0, embedding: vector(0)},
            {index: 0, embedding: vector(100)},
        ],
        [
            {index: 0, embedding: vector(0)},
            {index: 2, embedding: vector(200)},
        ],
    ]) {
        const client = new OpenAiEmbeddingClient(clientParams({
            fetch: () => Promise.resolve(jsonResponse({data})),
        }));

        await assert.rejects(
            () => client.embedBatch(['a', 'b'], undefined),
            (error: unknown) => error instanceof EmbeddingProviderError
                && /(?:duplicate|unexpected) input/u.test(error.message),
        );
    }
});

void test('a vector of the wrong width is rejected rather than stored', async () => {
    // The slot's width is fixed at schema time; writing a shorter vector would
    // be an EmbeddingDimensionChangedError deep inside the store.
    const client = new OpenAiEmbeddingClient(clientParams({
        fetch: () => Promise.resolve(jsonResponse({data: [{index: 0, embedding: [1, 2]}]})),
    }));

    await assert.rejects(
        () => client.embedBatch(['a'], undefined),
        (error: unknown) => error instanceof EmbeddingProviderError
            && error.message.includes('2 dimensions, expected 4'),
    );
});

void test('a non-JSON body and a malformed body both surface as provider errors', async () => {
    const notJson = new OpenAiEmbeddingClient(clientParams({
        fetch: () => Promise.resolve(new Response('<html>gateway</html>', {status: 200})),
    }));
    await assert.rejects(
        () => notJson.embedBatch(['a'], undefined),
        (error: unknown) => error instanceof EmbeddingProviderError,
    );

    const malformed = new OpenAiEmbeddingClient(clientParams({
        fetch: () => Promise.resolve(jsonResponse({data: [{index: 0}]})),
    }));
    await assert.rejects(
        () => malformed.embedBatch(['a'], undefined),
        (error: unknown) => error instanceof EmbeddingProviderError,
    );
});

void test('an HTTP failure carries its status so the retry policy can read it', async () => {
    const providerBody = 'provider echoed private-memory-text';
    const client = new OpenAiEmbeddingClient(clientParams({
        fetch: () => Promise.resolve(new Response(providerBody, {
            status: 429,
            headers: {'x-request-id': 'req_safe_123'},
        })),
    }));

    await assert.rejects(
        () => client.embedBatch(['private-memory-text'], undefined),
        (error: unknown) => error instanceof EmbeddingProviderError
            && error.status === 429
            && error.requestId === 'req_safe_123'
            && error.message.includes('HTTP 429')
            && error.message.includes('req_safe_123')
            && !error.message.includes(providerBody)
            && !error.message.includes('private-memory-text'),
    );
});

void test('an oversized streamed response is cancelled before the overflow chunk is buffered', async () => {
    const encoder = new TextEncoder();
    let pull = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
        pull: (controller) => {
            pull += 1;
            controller.enqueue(encoder.encode(pull === 1 ? '1234' : 'provider-secret'));
        },
        cancel: () => {
            cancelled = true;
        },
    });
    const client = new OpenAiEmbeddingClient(clientParams({
        responseBodyByteLimit: 4,
        fetch: () => Promise.resolve(new Response(body, {
            status: 200,
            headers: {'x-request-id': 'req_stream_1'},
        })),
    }));

    await assert.rejects(
        () => client.embedBatch(['private-memory-text'], undefined),
        (error: unknown) => error instanceof EmbeddingProviderError
            && error.status === 200
            && error.requestId === 'req_stream_1'
            && !error.message.includes('provider-secret')
            && !error.message.includes('private-memory-text'),
    );
    assert.equal(cancelled, true);
});

void test('a transport error is replaced with a body-free provider error', async () => {
    const client = new OpenAiEmbeddingClient(clientParams({
        fetch: () => Promise.reject(new Error('network echoed private-memory-text')),
    }));

    await assert.rejects(
        () => client.embedBatch(['private-memory-text'], undefined),
        (error: unknown) => error instanceof EmbeddingProviderError
            && error.retryable === true
            && !error.message.includes('private-memory-text')
            && !error.message.includes('network echoed'),
    );
});

void test('the request carries the model, the dimensions and the key', async () => {
    let seen: Readonly<{url: string; body: unknown; auth: string | null}> | null = null;
    const client = new OpenAiEmbeddingClient(clientParams({
        fetch: (url, init) => {
            const request = init as RequestInit;
            seen = {
                url: String(url),
                body: JSON.parse(String(request.body)) as unknown,
                auth: new Headers(request.headers).get('authorization'),
            };
            return Promise.resolve(jsonResponse({data: [{index: 0, embedding: vector(0)}]}));
        },
    }));

    await client.embedBatch(['hello'], undefined);

    assert.deepEqual(seen, {
        url: 'https://embeddings.test/v1/embeddings',
        body: {
            model: 'text-embedding-3-small',
            dimensions: DIMENSIONS,
            input: ['hello'],
            encoding_format: 'float',
        },
        auth: 'Bearer test-key',
    });
});

void test('our own deadline is reported as a timeout, not as a transport fault', async () => {
    const client = new OpenAiEmbeddingClient(clientParams({
        timeoutMs: 10,
        fetch: (_url, init) => new Promise((_resolve, reject) => {
            (init as RequestInit).signal?.addEventListener('abort', () => {
                reject(new Error('The operation was aborted'));
            });
        }),
    }));

    await assert.rejects(
        () => client.embedBatch(['a'], undefined),
        (error: unknown) => error instanceof EmbeddingProviderError
            && error.message.includes('timed out after 10ms'),
    );
});

void test('the provider batches by the configured size and preserves overall order', async () => {
    const batches: string[][] = [];
    const provider = new OpenAiEmbeddingProvider(providerConfig(), () => ({
        embedBatch: (inputs) => {
            batches.push([...inputs]);
            return Promise.resolve(inputs.map((_input, index) => vector(batches.length * 10 + index)));
        },
    }));

    const vectors = await provider.embed(['a', 'b', 'c', 'd', 'e']);

    assert.deepEqual(batches, [['a', 'b'], ['c', 'd'], ['e']]);
    assert.deepEqual(vectors.map((entry) => entry[0]), [10, 11, 20, 21, 30]);
});

void test('an over-long input is truncated and an empty one is never sent as ""', async () => {
    // The endpoint rejects an empty string outright, and an over-length input is
    // a hard error rather than a silent truncation, so both are handled here.
    let seen: readonly string[] = [];
    const provider = new OpenAiEmbeddingProvider(providerConfig(), () => ({
        embedBatch: (inputs) => {
            seen = [...inputs];
            return Promise.resolve(inputs.map(() => vector(0)));
        },
    }));

    await provider.embed(['   ', 'a'.repeat(50)]);

    assert.deepEqual(seen, [' ', 'a'.repeat(12)]);
});

void test('a transient failure is retried and a bad request is not', async () => {
    let attempts = 0;
    const flaky = new OpenAiEmbeddingProvider(providerConfig(), () => ({
        embedBatch: (inputs) => {
            attempts += 1;
            if (attempts === 1) return Promise.reject(new EmbeddingProviderError('boom', 503));
            return Promise.resolve(inputs.map(() => vector(7)));
        },
    }));
    const vectors = await flaky.embed(['a']);
    assert.equal(attempts, 2);
    assert.equal(vectors[0][0], 7);

    let badRequestAttempts = 0;
    const bad = new OpenAiEmbeddingProvider(providerConfig(), () => ({
        embedBatch: () => {
            badRequestAttempts += 1;
            return Promise.reject(new EmbeddingProviderError('bad model', 400));
        },
    }));
    await assert.rejects(() => bad.embed(['a']));
    assert.equal(badRequestAttempts, 1);
});

void test('cancellation interrupts retry backoff without another provider call', async () => {
    const controller = new AbortController();
    let attempts = 0;
    const provider = new OpenAiEmbeddingProvider(providerConfig({
        llmRetryInitialDelayMs: 10_000,
        llmRetryMaxDelayMs: 10_000,
    }), () => ({
        embedBatch: () => {
            attempts += 1;
            queueMicrotask(() => controller.abort());
            return Promise.reject(new EmbeddingProviderError('temporary overload', 503));
        },
    }));
    const startedAt = Date.now();

    await assert.rejects(
        () => provider.embed(['a'], {signal: controller.signal}),
        (error: unknown) => error instanceof EmbeddingProviderError
            && /request failed/u.test(error.message),
    );

    assert.equal(attempts, 1);
    assert.ok(Date.now() - startedAt < 5_000, 'abort must not wait for the 10 second backoff');
});

void test('retry logs and the final error expose only status and a safe request id', async () => {
    const secret = 'private-memory-text';
    const provider = new OpenAiEmbeddingProvider(providerConfig(), () => ({
        embedBatch: () => Promise.reject(new EmbeddingProviderError(
            `provider echoed ${secret}`,
            503,
            {requestId: 'req_retry_1'},
        )),
    }));
    const warnings: string[] = [];
    const internals = provider as unknown as {logger: {warn(message: string): void}};
    internals.logger.warn = (message) => {
        warnings.push(message);
    };

    await assert.rejects(
        () => provider.embed([secret]),
        (error: unknown) => error instanceof EmbeddingProviderError
            && error.status === 503
            && error.requestId === 'req_retry_1'
            && !error.message.includes(secret)
            && !error.message.includes('provider echoed'),
    );
    assert.equal(warnings.length, 2);
    for (const warning of warnings) {
        assert.match(warning, /HTTP 503/u);
        assert.match(warning, /req_retry_1/u);
        assert.doesNotMatch(warning, /private-memory-text/u);
        assert.doesNotMatch(warning, /provider echoed/u);
    }
});

void test('the retry predicate separates overload from malformed request', () => {
    assert.equal(isRetryableEmbeddingError(new EmbeddingProviderError('x', 429)), true);
    assert.equal(isRetryableEmbeddingError(new EmbeddingProviderError('x', 500)), true);
    assert.equal(isRetryableEmbeddingError(new EmbeddingProviderError('x', 400)), false);
    assert.equal(isRetryableEmbeddingError(new EmbeddingProviderError('x', 401)), false);
    assert.equal(isRetryableEmbeddingError(new EmbeddingProviderError('socket hang up')), true);
    const aborted = new Error('aborted');
    aborted.name = 'AbortError';
    assert.equal(isRetryableEmbeddingError(aborted), false);
    assert.equal(
        new EmbeddingProviderError('x', 500, {requestId: 'unsafe request id\nmemory'}).requestId,
        null,
    );
});

void test('embedding nothing costs no provider call', async () => {
    let calls = 0;
    const provider = new OpenAiEmbeddingProvider(providerConfig(), () => ({
        embedBatch: () => {
            calls += 1;
            return Promise.resolve([]);
        },
    }));
    assert.deepEqual(await provider.embed([]), []);
    assert.equal(calls, 0);
});
