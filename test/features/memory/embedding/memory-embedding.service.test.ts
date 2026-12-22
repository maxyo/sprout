import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    EmbeddingProviderError,
    type EmbeddingProvider,
} from '../../../../src/features/memory/embedding/embedding-provider';
import {MemoryEmbeddingService} from '../../../../src/features/memory/embedding/memory-embedding.service';
import {MemoryEmbeddingMetricsService} from '../../../../src/features/memory/embedding/memory-embedding.metrics';
import {memoryEmbeddingDigest} from '../../../../src/features/memory/embedding/memory-embedding-text';
import type {
    MetricMeasurementEvent,
    MetricOperationEvent,
    MetricsSink,
} from '../../../../src/platform/metrics/metrics-sink';
import type {AppConfig} from '../../../../src/platform/config/app.config';

const DIMENSIONS = 3;

class RecordingSink implements MetricsSink {
    readonly operations: MetricOperationEvent[] = [];
    readonly measurements: MetricMeasurementEvent[] = [];

    recordOperation(event: MetricOperationEvent): void {
        this.operations.push(event);
    }

    recordMeasurement(event: MetricMeasurementEvent): void {
        this.measurements.push(event);
    }
}

function fakeProvider(
    embed: (texts: readonly string[]) => Promise<readonly (readonly number[])[]>,
): EmbeddingProvider {
    return {model: 'fake-model', dimensions: DIMENSIONS, embed: (texts) => embed(texts)};
}

function constantProvider(onCall?: (texts: readonly string[]) => void): EmbeddingProvider {
    return fakeProvider((texts) => {
        onCall?.(texts);
        return Promise.resolve(texts.map((_text, index) => [index, index + 1, index + 2]));
    });
}

function service(
    provider: EmbeddingProvider | undefined,
    overrides: Partial<AppConfig> = {},
): Readonly<{service: MemoryEmbeddingService; sink: RecordingSink}> {
    const sink = new RecordingSink();
    const config = {
        memoryEmbeddingEnabled: provider !== undefined,
        memoryEmbeddingModel: 'fake-model',
        memoryEmbeddingDimensions: DIMENSIONS,
        memoryEmbeddingMaxInputChars: 8_000,
        memoryEmbeddingQueryCacheSize: 2,
        memoryEmbeddingQueryCacheTtlMs: 600_000,
        ...overrides,
    } as AppConfig;
    return {
        service: new MemoryEmbeddingService(
            config,
            new MemoryEmbeddingMetricsService(sink),
            provider,
        ),
        sink,
    };
}

void test('a provider failure degrades to null instead of throwing', async () => {
    // The whole contract: memory is auxiliary, so an embedding outage must be
    // unable to fail a remember or a recall.
    const {service: embeddings, sink} = service(
        fakeProvider(() => Promise.reject(new Error('provider is down'))),
    );

    assert.equal(await embeddings.embedQuery('anything'), null);
    assert.equal(await embeddings.embedDocuments(['a', 'b']), null);
    assert.deepEqual(
        sink.operations.map((event) => event.attributes['result.status']),
        ['failure', 'failure'],
    );
    assert.deepEqual(sink.operations.map((event) => event.status), ['failure', 'failure']);
});

void test('a provider returning the wrong number of vectors is treated as a failure', async () => {
    // A short array would silently pair a vector with the wrong text and a
    // digest that says it is current, which nothing downstream could detect.
    const {service: embeddings} = service(
        fakeProvider(() => Promise.resolve([[1, 2, 3]])),
    );
    assert.equal(await embeddings.embedDocuments(['a', 'b']), null);
});

void test('with embedding disabled nothing reaches the provider', async () => {
    let calls = 0;
    const {service: embeddings, sink} = service(
        constantProvider(() => {
            calls += 1;
        }),
        {memoryEmbeddingEnabled: false},
    );

    assert.equal(embeddings.enabled, false);
    assert.equal(await embeddings.embedQuery('deploy'), null);
    assert.equal(calls, 0);
    assert.equal(sink.operations[0].attributes['result.status'], 'disabled');
});

void test('with no provider bound at all the service still answers', async () => {
    const {service: embeddings} = service(undefined, {memoryEmbeddingEnabled: true});
    assert.equal(embeddings.enabled, false);
    assert.equal(await embeddings.embedQuery('deploy'), null);
});

void test('the result carries the digest of the text it was computed from', async () => {
    const {service: embeddings} = service(constantProvider());
    const result = await embeddings.embedDocuments(['  Deploy runbook  ']);
    assert.ok(result !== null);
    assert.equal(
        result[0].digest,
        memoryEmbeddingDigest('fake-model', DIMENSIONS, 8_000, 'Deploy runbook'),
    );
});

void test('the digest describes the exact bounded input handed to the provider', async () => {
    let seen: readonly string[] = [];
    const {service: embeddings} = service(constantProvider((texts) => {
        seen = [...texts];
    }), {memoryEmbeddingMaxInputChars: 5});

    const result = await embeddings.embedDocuments(['  hello beyond-limit  ']);

    assert.deepEqual(seen, ['hello']);
    assert.ok(result !== null);
    assert.equal(
        result[0].digest,
        memoryEmbeddingDigest('fake-model', DIMENSIONS, 5, 'hello'),
    );
});

void test('the same query is embedded once and served from cache afterwards', async () => {
    // The scm workflows all recall by the same repository name inside one run;
    // without this every one of them pays a proxied round trip.
    let calls = 0;
    const {service: embeddings, sink} = service(constantProvider(() => {
        calls += 1;
    }));

    const first = await embeddings.embedQuery('sprout repository');
    const second = await embeddings.embedQuery('  sprout repository  ');

    assert.deepEqual(first, second);
    assert.equal(calls, 1);
    assert.deepEqual(
        sink.operations.map((event) => event.attributes['result.status']),
        ['success', 'cached'],
    );
});

void test('queries with the same bounded provider input share one cache entry', async () => {
    let calls = 0;
    const {service: embeddings} = service(constantProvider(() => {
        calls += 1;
    }), {memoryEmbeddingMaxInputChars: 5});

    const first = await embeddings.embedQuery('hello first tail');
    const second = await embeddings.embedQuery('hello second tail');

    assert.deepEqual(first, second);
    assert.equal(calls, 1);
});

void test('an expired cache entry is re-embedded rather than served stale', async () => {
    let calls = 0;
    const {service: embeddings} = service(
        constantProvider(() => {
            calls += 1;
        }),
        {memoryEmbeddingQueryCacheTtlMs: 0},
    );

    await embeddings.embedQuery('deploy');
    await embeddings.embedQuery('deploy');

    assert.equal(calls, 2);
});

void test('the cache evicts the least recently used entry, not the oldest written', async () => {
    let calls = 0;
    const {service: embeddings} = service(
        constantProvider(() => {
            calls += 1;
        }),
        {memoryEmbeddingQueryCacheSize: 2},
    );

    await embeddings.embedQuery('a');
    await embeddings.embedQuery('b');
    // Touching "a" must make "b" the eviction candidate.
    await embeddings.embedQuery('a');
    await embeddings.embedQuery('c');
    assert.equal(calls, 3);

    await embeddings.embedQuery('a');
    assert.equal(calls, 3, '"a" should still be cached');
    await embeddings.embedQuery('b');
    assert.equal(calls, 4, '"b" should have been evicted');
});

void test('a zero-capacity cache disables memoization without breaking recall', async () => {
    let calls = 0;
    const {service: embeddings} = service(
        constantProvider(() => {
            calls += 1;
        }),
        {memoryEmbeddingQueryCacheSize: 0},
    );

    await embeddings.embedQuery('a');
    await embeddings.embedQuery('a');
    assert.equal(calls, 2);
});

void test('an empty query is answered without a provider call', async () => {
    let calls = 0;
    const {service: embeddings} = service(constantProvider(() => {
        calls += 1;
    }));
    assert.equal(await embeddings.embedQuery('   '), null);
    assert.equal(calls, 0);
});

void test('an empty document batch is an empty result, not a provider call', async () => {
    let calls = 0;
    const {service: embeddings} = service(constantProvider(() => {
        calls += 1;
    }));
    assert.deepEqual(await embeddings.embedDocuments([]), []);
    assert.equal(calls, 0);
});

void test('a cache hit is not timed, so the duration histogram stays about the network', async () => {
    const {service: embeddings, sink} = service(constantProvider());
    await embeddings.embedQuery('deploy');
    await embeddings.embedQuery('deploy');

    const durations = sink.measurements.filter((event) => event.name === 'memory.embedding.duration');
    assert.equal(durations.length, 1);
    assert.equal(durations[0].attributes['result.status'], 'success');
});

void test('provider body and memory text are excluded from the degraded warning', async () => {
    const memoryText = 'private-memory-body';
    const providerBody = 'upstream echoed private-memory-body';
    const {service: embeddings} = service(fakeProvider(() => Promise.reject(
        new EmbeddingProviderError(providerBody, 429, {requestId: 'req_safe_123'}),
    )));
    const warnings: string[] = [];
    const internals = embeddings as unknown as {logger: {warn(message: string): void}};
    internals.logger.warn = (message) => {
        warnings.push(message);
    };

    assert.equal(await embeddings.embedDocuments([memoryText]), null);

    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /HTTP 429/u);
    assert.match(warnings[0], /req_safe_123/u);
    assert.doesNotMatch(warnings[0], /private-memory-body/u);
    assert.doesNotMatch(warnings[0], /upstream echoed/u);
});
