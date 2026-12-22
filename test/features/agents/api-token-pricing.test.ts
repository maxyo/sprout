import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    VERIFIED_STATIC_PRICING,
    ApiTokenPricingResolver,
    AnthropicPricingAdapter,
    calculateApiTokenCostsUsd,
    HttpPricingProviderAdapter,
    findApiTokenPrice,
    OpenAiPricingAdapter,
    type ApiTokenPrice,
    type PricingProviderAdapter,
} from '../../../src/features/agents/llm/internal/api-token-pricing';
import {RunLifecycleService} from '../../../src/features/agents/llm/run-lifecycle.service';
import type {RunRepository} from '../../../src/platform/persistence/repositories/run.repository';
import type {AppConfig} from '../../../src/platform/config/app.config';

const price: ApiTokenPrice = {
    provider: 'codex', model: 'gpt-test', apiModel: 'gpt-test-api',
    inputUsdPerMillion: 2, cachedInputUsdPerMillion: 0.5, outputUsdPerMillion: 8,
    currency: 'USD', version: 'v1', effectiveFrom: '2026-01-01T00:00:00.000Z',
    provenance: 'https://provider.example/pricing',
};

void test('verified September model catalog uses effective dates and expires the guaranteed Sol promotion', async () => {
    const resolver = new ApiTokenPricingResolver([], VERIFIED_STATIC_PRICING);
    const usage = {inputTokens: 100_000, cachedInputTokens: 50_000, outputTokens: 10_000};
    const at = new Date('2026-09-15T00:00:00.000Z');
    for (const [model, expected] of [
        ['gpt-5.6-sol', 0.42], ['gpt-5.6-terra', 0.23],
        ['gpt-5.6-luna', 0.023], ['gpt-6-astra', 1.05],
    ] as const) {
        const result = await resolver.estimate('codex', model, null, usage, at);
        assert.equal(result.totalCost, expected);
        assert.equal(result.accuracy, 'catalog');
        assert.ok(result.source?.startsWith('https://developers.openai.com/'));
    }
    assert.equal((await resolver.estimate('codex', 'gpt-6-astra', null, usage, new Date('2026-09-02T00:00:00.000Z'))).totalCost, null);
    assert.equal((await resolver.estimate('codex', 'gpt-5.6-sol', null, usage, new Date('2026-11-22T00:00:00.000Z'))).totalCost, null);
    assert.equal((await resolver.estimate('codex', 'text-embedding-3-small', null,
        {inputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 0}, at)).totalCost, 0.02);
});

void test('calculateApiTokenCostsUsd separates uncached input, cached input and output costs', () => {
    assert.deepEqual(calculateApiTokenCostsUsd({inputTokens: 100, cachedInputTokens: 25, outputTokens: 10}, price), {
        inputCost: 0.00015,
        cachedInputCost: 0.0000125,
        outputCost: 0.00008,
        totalCost: 0.0002425,
    });
});

void test('GPT-6 Sol and Luna standard fallback rates start at the verification date without rewriting historical model prices', async () => {
    const resolver = new ApiTokenPricingResolver([], VERIFIED_STATIC_PRICING);
    const at = new Date('2026-09-29T00:00:00.000Z');
    const usage = {inputTokens: 100_000, cachedInputTokens: 50_000, outputTokens: 10_000};
    for (const [model, rates, costs] of [
        ['gpt-6-sol', [2, 0.2, 10], [0.1, 0.01, 0.1, 0.21]],
        ['gpt-6-luna', [0.1, 0.01, 0.5], [0.005, 0.0005, 0.005, 0.0105]],
    ] as const) {
        const entry = findApiTokenPrice(VERIFIED_STATIC_PRICING, 'codex', model, 'medium', at);
        assert.ok(entry);
        assert.deepEqual([entry.inputUsdPerMillion, entry.cachedInputUsdPerMillion, entry.outputUsdPerMillion], rates);
        const result = await resolver.estimate('codex', model, 'medium', usage, at);
        assert.deepEqual([result.inputCost, result.cachedInputCost, result.outputCost, result.totalCost], costs);
        assert.equal(result.status, 'fallback');
        assert.equal(result.accuracy, 'catalog');
        assert.equal(result.apiModel, model);
        assert.equal(result.pricingVersion, 'openai-verified-2026-09-29');
        assert.equal(result.effectiveFrom, at.toISOString());
        assert.equal(result.source, `https://developers.openai.com/api/docs/models/${model}`);
        const beforeVerification = await resolver.estimate('codex', model, 'medium', usage, new Date(at.getTime() - 1));
        assert.equal(beforeVerification.status, 'unpriced');
        assert.equal(beforeVerification.totalCost, null);
    }
    for (const [model, expected] of [['gpt-5.6-sol', 0.42], ['gpt-5.6-luna', 0.023]] as const) {
        assert.equal((await resolver.estimate('codex', model, 'medium', usage, at)).totalCost, expected);
    }
});

void test('HttpPricingProviderAdapter parses a strict versioned official catalog', async () => {
    const adapter = new HttpPricingProviderAdapter('codex', 'https://provider.example/prices', async () => new Response(JSON.stringify({
        version: 'api-v2', effective_at: '2026-02-01T00:00:00.000Z',
        models: [{id: 'gpt-test', input_usd_per_million: 3, cached_input_usd_per_million: 1, output_usd_per_million: 9}],
    }), {status: 200, headers: {'content-type': 'application/json'}}), () => new Date('2026-02-02T00:00:00.000Z'));
    const catalog = await adapter.fetchCatalog();
    assert.equal(catalog.version, 'api-v2');
    assert.equal(catalog.prices[0]?.provenance, 'https://provider.example/prices');
    assert.equal(catalog.prices[0]?.outputUsdPerMillion, 9);
});

void test('OpenAI Codex and Anthropic Claude adapters expose provider-specific routing', () => {
    assert.equal(new OpenAiPricingAdapter('https://openai.example/prices').provider, 'codex');
    assert.equal(new AnthropicPricingAdapter('https://anthropic.example/prices').provider, 'claude');
});

void test('ApiTokenPricingResolver caches by TTL and preserves catalog version and effective time', async () => {
    let now = new Date('2026-02-02T00:00:00.000Z');
    let calls = 0;
    const adapter: PricingProviderAdapter = {
        provider: 'codex',
        async fetchCatalog() {
            calls += 1;
            const current = {...price, version: `v${calls}`};
            return {provider: 'codex', version: current.version, effectiveFrom: current.effectiveFrom, fetchedAt: now.toISOString(), source: 'official', prices: [current]};
        },
    };
    const resolver = new ApiTokenPricingResolver([adapter], [], 1000, () => now);
    const first = await resolver.estimate('codex', 'gpt-test', null, {inputTokens: 1, cachedInputTokens: 0, outputTokens: 1});
    await resolver.estimate('codex', 'gpt-test', null, {inputTokens: 1, cachedInputTokens: 0, outputTokens: 1});
    assert.equal(calls, 1);
    assert.equal(first.pricingVersion, 'v1');
    assert.equal(first.effectiveFrom, '2026-01-01T00:00:00.000Z');
    now = new Date('2026-02-02T00:00:02.000Z');
    const refreshed = await resolver.estimate('codex', 'gpt-test', null, {inputTokens: 1, cachedInputTokens: 0, outputTokens: 1});
    assert.equal(calls, 2);
    assert.equal(refreshed.pricingVersion, 'v2');
});

void test('ApiTokenPricingResolver deduplicates concurrent refreshes for a provider', async () => {
    let calls = 0;
    let release: (() => void) | undefined;
    const fetched = new Promise<void>((resolve) => {
        release = resolve;
    });
    const adapter: PricingProviderAdapter = {
        provider: 'codex',
        async fetchCatalog() {
            calls += 1;
            await fetched;
            return {provider: 'codex', version: price.version, effectiveFrom: price.effectiveFrom, fetchedAt: '2026-02-02T00:00:00.000Z', source: 'official', prices: [price]};
        },
    };
    const resolver = new ApiTokenPricingResolver([adapter], [], 1000, () => new Date('2026-02-02T00:00:00.000Z'));
    const first = resolver.refresh('codex');
    const second = resolver.refresh('codex');
    release?.();
    await Promise.all([first, second]);
    assert.equal(calls, 1);
});

void test('findApiTokenPrice selects the newest version effective at the run time', () => {
    const prices = [
        {...price, version: 'old', effectiveFrom: '2026-01-01T00:00:00.000Z'},
        {...price, version: 'current', effectiveFrom: '2026-02-01T00:00:00.000Z'},
        {...price, version: 'future', effectiveFrom: '2026-03-01T00:00:00.000Z'},
    ];
    assert.equal(findApiTokenPrice(prices, 'codex', 'gpt-test', null, new Date('2026-02-15T00:00:00.000Z'))?.version, 'current');
});

void test('ApiTokenPricingResolver estimates with the price effective at the supplied run time', async () => {
    const oldPrice = {...price, version: 'old', effectiveFrom: '2026-01-01T00:00:00.000Z', outputUsdPerMillion: 8};
    const newPrice = {...price, version: 'new', effectiveFrom: '2026-02-01T00:00:00.000Z', outputUsdPerMillion: 80};
    const resolver = new ApiTokenPricingResolver([], [oldPrice, newPrice], 1000, () => new Date('2026-02-15T00:00:00.000Z'));
    const result = await resolver.estimate(
        'codex', 'gpt-test', null,
        {inputTokens: 0, cachedInputTokens: 0, outputTokens: 10},
        new Date('2026-01-15T00:00:00.000Z'),
    );
    assert.equal(result.pricingVersion, 'old');
    assert.equal(result.outputCost, 0.00008);
});

void test('ApiTokenPricingResolver does not price incomplete token usage as complete', async () => {
    const resolver = new ApiTokenPricingResolver([], [price], 1000, () => new Date('2026-02-02T00:00:00.000Z'));
    const result = await resolver.estimate('codex', 'gpt-test', null, {inputTokens: 100, cachedInputTokens: 0, outputTokens: null});
    assert.equal(result.status, 'unpriced');
    assert.equal(result.accuracy, 'unavailable');
    assert.equal(result.inputCost, null);
    assert.equal(result.totalCost, null);
    assert.match(result.fallbackReason ?? '', /incomplete/);
});

void test('ApiTokenPricingResolver caches provider failures until TTL expires', async () => {
    let calls = 0;
    let now = new Date('2026-02-01T00:00:00.000Z');
    const adapter: PricingProviderAdapter = {provider: 'codex', async fetchCatalog() {
        calls += 1;
        throw new Error('rate limited');
    }};
    const resolver = new ApiTokenPricingResolver([adapter], [price], 1000, () => now);
    await resolver.estimate('codex', 'gpt-test', null, {inputTokens: 1, cachedInputTokens: 0, outputTokens: 0});
    await resolver.estimate('codex', 'gpt-test', null, {inputTokens: 1, cachedInputTokens: 0, outputTokens: 0});
    assert.equal(calls, 1);
    now = new Date('2026-02-01T00:00:02.000Z');
    await resolver.estimate('codex', 'gpt-test', null, {inputTokens: 1, cachedInputTokens: 0, outputTokens: 0});
    assert.equal(calls, 2);
});

void test('ApiTokenPricingResolver bounds catalog refresh time and falls back', async () => {
    const adapter: PricingProviderAdapter = {
        provider: 'codex',
        async fetchCatalog(signal) {
            return new Promise((_resolve, reject) => {
                signal?.addEventListener('abort', () => reject(new Error('aborted')), {once: true});
            });
        },
    };
    const resolver = new ApiTokenPricingResolver([adapter], [price], 1000, () => new Date('2026-02-02T00:00:00.000Z'), 5);
    const result = await resolver.estimate('codex', 'gpt-test', null, {inputTokens: 1, cachedInputTokens: 0, outputTokens: 0});
    assert.equal(result.status, 'fallback');
    assert.match(result.fallbackReason ?? '', /timed out/);
});

void test('ApiTokenPricingResolver does not use an expired catalog after refresh failure', async () => {
    let now = new Date('2026-02-01T00:00:00.000Z');
    let calls = 0;
    const adapter: PricingProviderAdapter = {
        provider: 'codex',
        async fetchCatalog() {
            calls += 1;
            if (calls > 1) throw new Error('refresh unavailable');
            return {provider: 'codex', version: price.version, effectiveFrom: price.effectiveFrom, fetchedAt: now.toISOString(), source: 'official', prices: [price]};
        },
    };
    const fallback = {...price, version: 'fallback-v1', provenance: 'verified fallback'};
    const resolver = new ApiTokenPricingResolver([adapter], [fallback], 1000, () => now);
    assert.equal((await resolver.estimate('codex', 'gpt-test', null, {inputTokens: 1, cachedInputTokens: 0, outputTokens: 0})).status, 'complete');
    now = new Date('2026-02-01T00:00:02.000Z');
    const result = await resolver.estimate('codex', 'gpt-test', null, {inputTokens: 1, cachedInputTokens: 0, outputTokens: 0});
    assert.equal(result.status, 'fallback');
    assert.equal(result.pricingVersion, 'fallback-v1');
    assert.equal(result.fallbackReason, 'refresh unavailable');
});

void test('ApiTokenPricingResolver falls back with provenance and records network, rate-limit and schema failures', async (t) => {
    for (const [name, adapter] of [
        ['network', {provider: 'codex', async fetchCatalog() { throw new Error('network unavailable'); }}],
        ['rate-limit', new HttpPricingProviderAdapter('codex', 'https://provider.example/prices', async () => new Response('', {status: 429}))],
        ['schema', new HttpPricingProviderAdapter('codex', 'https://provider.example/prices', async () => new Response('{}', {status: 200}))],
    ] satisfies Array<[string, PricingProviderAdapter]>) {
        await t.test(name, async () => {
            const resolver = new ApiTokenPricingResolver([adapter], [price], 1000, () => new Date('2026-02-02T00:00:00.000Z'));
            const result = await resolver.estimate('codex', 'gpt-test', null, {inputTokens: 1, cachedInputTokens: 0, outputTokens: 1});
            assert.equal(result.status, 'fallback');
            assert.equal(result.accuracy, 'catalog');
            assert.equal(result.source, price.provenance);
            assert.notEqual(result.fallbackReason, null);
            assert.notEqual(result.totalCost, 0);
        });
    }
});

void test('ApiTokenPricingResolver reports unknown and renamed models as unpriced without zero cost', async () => {
    const resolver = new ApiTokenPricingResolver([], [price], 1000, () => new Date('2026-02-02T00:00:00.000Z'));
    const result = await resolver.estimate('codex', 'gpt-test-renamed', null, {inputTokens: 100, cachedInputTokens: 0, outputTokens: 10});
    assert.equal(result.status, 'unpriced');
    assert.equal(result.accuracy, 'unavailable');
    assert.equal(result.totalCost, null);
    assert.match(result.fallbackReason ?? '', /absent|unavailable/);
});

void test('RunLifecycleService persists immutable pricing attribution with agent run telemetry', async () => {
    let persisted: unknown = null;
    const repository = {
        async findById() {
            return {provider: 'codex', model: 'gpt-test', reasoningEffort: null, createdAt: new Date('2026-02-01T00:00:00.000Z')};
        },
        async finishRun(...args: unknown[]) {
            persisted = args[5];
        },
    } as unknown as RunRepository;
    const service = new RunLifecycleService(repository, {llmApiTokenPricing: [price]} as AppConfig);
    const completed = await service.finishRun(
        42,
        'completed',
        'session',
        {inputTokens: 100, cachedInputTokens: 25, outputTokens: 10},
    );
    assert.equal(completed, true);
    assert.deepEqual(persisted, {
        status: 'fallback', accuracy: 'catalog', currency: 'USD', provider: 'codex', model: 'gpt-test',
        apiModel: 'gpt-test-api', pricingVersion: 'v1', effectiveFrom: '2026-01-01T00:00:00.000Z',
        effectiveUntil: null, source: 'https://provider.example/pricing',
        fallbackReason: 'official pricing endpoint is not configured or available',
        inputCost: 0.00015, cachedInputCost: 0.0000125, outputCost: 0.00008, totalCost: 0.0002425,
    });
});

void test('RunLifecycleService reports whether completion persistence succeeded', async () => {
    const repository = {
        async finishRun() {
            throw new Error('database unavailable');
        },
    } as unknown as RunRepository;
    const service = new RunLifecycleService(repository, {llmApiTokenPricing: []} as unknown as AppConfig);

    assert.equal(await service.finishRun(null, 'completed', null), false);
    assert.equal(await service.finishRun(42, 'completed', 'session'), false);
});

void test('RunLifecycleService persists an unpriced attribution for incomplete token usage', async () => {
    let persisted: unknown = null;
    const repository = {
        async findById() {
            return {provider: 'codex', model: 'gpt-test', reasoningEffort: null, createdAt: new Date('2026-02-01T00:00:00.000Z')};
        },
        async finishRun(...args: unknown[]) {
            persisted = args[5];
        },
    } as unknown as RunRepository;
    const service = new RunLifecycleService(repository, {llmApiTokenPricing: [price]} as AppConfig);
    await service.finishRun(42, 'completed', 'session', {inputTokens: 100, cachedInputTokens: 0, outputTokens: null});
    assert.equal((persisted as {status: string}).status, 'unpriced');
    assert.equal((persisted as {totalCost: number | null}).totalCost, null);
});

void test('RunLifecycleService gives configured pricing priority over the static fallback catalog', async () => {
    let persisted: unknown = null;
    const configured = {...price, model: 'gpt-5', apiModel: 'configured-gpt-5', effectiveFrom: '1970-01-01T00:00:00.000Z'};
    const repository = {
        async findById() {
            return {provider: 'codex', model: 'gpt-5', reasoningEffort: null, createdAt: new Date('2026-02-01T00:00:00.000Z')};
        },
        async finishRun(...args: unknown[]) {
            persisted = args[5];
        },
    } as unknown as RunRepository;
    const service = new RunLifecycleService(repository, {llmApiTokenPricing: [configured]} as AppConfig);
    await service.finishRun(42, 'completed', null, {inputTokens: 1, cachedInputTokens: 0, outputTokens: 0});
    assert.equal((persisted as {apiModel: string}).apiModel, 'configured-gpt-5');
    assert.equal((persisted as {pricingVersion: string}).pricingVersion, 'v1');
});

void test('RunLifecycleService retains static pricing history before a configured version becomes effective', async () => {
    let persisted: unknown = null;
    const configured = {
        ...price,
        model: 'gpt-5',
        apiModel: 'future-gpt-5',
        version: 'future-v1',
        effectiveFrom: '2027-01-01T00:00:00.000Z',
    };
    const repository = {
        async findById() {
            return {provider: 'codex', model: 'gpt-5', reasoningEffort: null, createdAt: new Date('2026-02-01T00:00:00.000Z')};
        },
        async finishRun(...args: unknown[]) {
            persisted = args[5];
        },
    } as unknown as RunRepository;
    const service = new RunLifecycleService(repository, {llmApiTokenPricing: [configured]} as AppConfig);
    await service.finishRun(42, 'completed', null, {inputTokens: 1, cachedInputTokens: 0, outputTokens: 0});
    assert.equal((persisted as {apiModel: string}).apiModel, 'gpt-5');
    assert.equal((persisted as {pricingVersion: string}).pricingVersion, 'openai-2025-08-07');
});
