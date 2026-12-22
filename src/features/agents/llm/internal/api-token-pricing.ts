import {z} from 'zod';
export const ApiTokenPriceSchema = z.object({
    provider: z.string().min(1),
    model: z.string().min(1),
    reasoningEffort: z.string().min(1).optional(),
    apiModel: z.string().min(1).optional(),
    inputUsdPerMillion: z.number().nonnegative(),
    cachedInputUsdPerMillion: z.number().nonnegative(),
    outputUsdPerMillion: z.number().nonnegative(),
    currency: z.literal('USD').default('USD'),
    version: z.string().min(1).default('config-v1'),
    effectiveFrom: z.iso.datetime().default('1970-01-01T00:00:00.000Z'),
    effectiveUntil: z.iso.datetime().optional(),
    provenance: z.string().min(1).default('runtime configuration'),
}).strict();
export const ApiTokenPricingSchema = z.array(ApiTokenPriceSchema);
export type ApiTokenPrice = z.infer<typeof ApiTokenPriceSchema>;
export const ApiTokenCostAttributionSchema = z.object({
    status: z.enum(['complete', 'fallback', 'unpriced']),
    accuracy: z.enum(['exact', 'catalog', 'unavailable']),
    currency: z.literal('USD'),
    provider: z.string().nullable(),
    model: z.string().nullable(),
    apiModel: z.string().nullable(),
    pricingVersion: z.string().nullable(),
    effectiveFrom: z.iso.datetime().nullable(),
    effectiveUntil: z.iso.datetime().nullable(),
    source: z.string().nullable(),
    fallbackReason: z.string().nullable(),
    inputCost: z.number().nonnegative().nullable(),
    cachedInputCost: z.number().nonnegative().nullable(),
    outputCost: z.number().nonnegative().nullable(),
    totalCost: z.number().nonnegative().nullable(),
}).strict();
export type ApiTokenCostAttribution = z.infer<typeof ApiTokenCostAttributionSchema>;
export type PricingCatalog = {
    provider: string;
    version: string;
    effectiveFrom: string;
    fetchedAt: string;
    source: string;
    prices: ApiTokenPrice[];
};
export interface PricingProviderAdapter {
    readonly provider: string;
    fetchCatalog(signal?: AbortSignal): Promise<PricingCatalog>;
}
const ProviderCatalogSchema = z.object({
    version: z.string().min(1),
    effective_at: z.iso.datetime(),
    models: z.array(z.object({
        id: z.string().min(1),
        input_usd_per_million: z.number().nonnegative(),
        cached_input_usd_per_million: z.number().nonnegative(),
        output_usd_per_million: z.number().nonnegative(),
        effective_until: z.iso.datetime().optional(),
    }).strict()),
}).strict();
export class HttpPricingProviderAdapter implements PricingProviderAdapter {
    constructor(
        readonly provider: string,
        private readonly endpoint: string,
        private readonly fetcher: typeof fetch = fetch,
        private readonly now: () => Date = () => new Date(),
    ) {}
    async fetchCatalog(signal?: AbortSignal): Promise<PricingCatalog> {
        const response = await this.fetcher(this.endpoint, {headers: {accept: 'application/json'}, signal});
        if (!response.ok) throw new Error(`pricing endpoint returned HTTP ${response.status}`);
        const parsed = ProviderCatalogSchema.parse(await response.json());
        return {
            provider: this.provider,
            version: parsed.version,
            effectiveFrom: parsed.effective_at,
            fetchedAt: this.now().toISOString(),
            source: this.endpoint,
            prices: parsed.models.map((model) => ApiTokenPriceSchema.parse({
                provider: this.provider,
                model: model.id,
                inputUsdPerMillion: model.input_usd_per_million,
                cachedInputUsdPerMillion: model.cached_input_usd_per_million,
                outputUsdPerMillion: model.output_usd_per_million,
                version: parsed.version,
                effectiveFrom: parsed.effective_at,
                effectiveUntil: model.effective_until,
                provenance: this.endpoint,
            })),
        };
    }
}
export class OpenAiPricingAdapter extends HttpPricingProviderAdapter {
    constructor(endpoint: string, fetcher: typeof fetch = fetch, now: () => Date = () => new Date()) {
        super('codex', endpoint, fetcher, now);
    }
}
export class AnthropicPricingAdapter extends HttpPricingProviderAdapter {
    constructor(endpoint: string, fetcher: typeof fetch = fetch, now: () => Date = () => new Date()) {
        super('claude', endpoint, fetcher, now);
    }
}
export const VERIFIED_STATIC_PRICING = ApiTokenPricingSchema.parse([
    {provider: 'codex', model: 'gpt-6-sol', apiModel: 'gpt-6-sol', inputUsdPerMillion: 2, cachedInputUsdPerMillion: 0.2, outputUsdPerMillion: 10, version: 'openai-verified-2026-09-29', effectiveFrom: '2026-09-29T00:00:00.000Z', provenance: 'https://developers.openai.com/api/docs/models/gpt-6-sol'},
    {provider: 'codex', model: 'gpt-6-luna', apiModel: 'gpt-6-luna', inputUsdPerMillion: 0.1, cachedInputUsdPerMillion: 0.01, outputUsdPerMillion: 0.5, version: 'openai-verified-2026-09-29', effectiveFrom: '2026-09-29T00:00:00.000Z', provenance: 'https://developers.openai.com/api/docs/models/gpt-6-luna'},
    {provider: 'codex', model: 'gpt-5.6-sol', apiModel: 'gpt-5.6-sol', inputUsdPerMillion: 4, cachedInputUsdPerMillion: 0.4, outputUsdPerMillion: 20, version: 'openai-2026-08-21', effectiveFrom: '2026-08-21T00:00:00.000Z', effectiveUntil: '2026-11-22T00:00:00.000Z', provenance: 'https://developers.openai.com/api/docs/models/gpt-5.6-sol'},
    {provider: 'codex', model: 'gpt-5.6-terra', apiModel: 'gpt-5.6-terra', inputUsdPerMillion: 2, cachedInputUsdPerMillion: 0.2, outputUsdPerMillion: 12, version: 'openai-2026-07-30', effectiveFrom: '2026-07-30T00:00:00.000Z', provenance: 'https://developers.openai.com/api/docs/models/gpt-5.6-terra'},
    {provider: 'codex', model: 'gpt-5.6-luna', apiModel: 'gpt-5.6-luna', inputUsdPerMillion: 0.2, cachedInputUsdPerMillion: 0.02, outputUsdPerMillion: 1.2, version: 'openai-2026-07-30', effectiveFrom: '2026-07-30T00:00:00.000Z', provenance: 'https://developers.openai.com/api/docs/models/gpt-5.6-luna'},
    {provider: 'codex', model: 'gpt-6-astra', apiModel: 'gpt-6-astra', inputUsdPerMillion: 10, cachedInputUsdPerMillion: 1, outputUsdPerMillion: 50, version: 'openai-2026-09-03', effectiveFrom: '2026-09-03T00:00:00.000Z', provenance: 'https://developers.openai.com/api/docs/models/gpt-6-astra'},
    {provider: 'codex', model: 'text-embedding-3-small', inputUsdPerMillion: 0.02, cachedInputUsdPerMillion: 0.02, outputUsdPerMillion: 0, version: 'openai-2024-01-25', effectiveFrom: '2024-01-25T00:00:00.000Z', provenance: 'https://developers.openai.com/api/docs/models/text-embedding-3-small'},
    {provider: 'codex', model: 'text-embedding-3-large', inputUsdPerMillion: 0.13, cachedInputUsdPerMillion: 0.13, outputUsdPerMillion: 0, version: 'openai-2024-01-25', effectiveFrom: '2024-01-25T00:00:00.000Z', provenance: 'https://developers.openai.com/api/docs/models/text-embedding-3-large'},
    {provider: 'codex', model: 'gpt-5', apiModel: 'gpt-5', inputUsdPerMillion: 1.25, cachedInputUsdPerMillion: 0.125, outputUsdPerMillion: 10, version: 'openai-2025-08-07', effectiveFrom: '2025-08-07T00:00:00.000Z', provenance: 'https://openai.com/api/pricing/'},
    {provider: 'codex', model: 'gpt-5-mini', apiModel: 'gpt-5-mini', inputUsdPerMillion: 0.25, cachedInputUsdPerMillion: 0.025, outputUsdPerMillion: 2, version: 'openai-2025-08-07', effectiveFrom: '2025-08-07T00:00:00.000Z', provenance: 'https://openai.com/api/pricing/'},
    {provider: 'claude', model: 'claude-sonnet-4-5', apiModel: 'claude-sonnet-4-5', inputUsdPerMillion: 3, cachedInputUsdPerMillion: 0.3, outputUsdPerMillion: 15, version: 'anthropic-2025-09-29', effectiveFrom: '2025-09-29T00:00:00.000Z', provenance: 'https://docs.anthropic.com/en/docs/about-claude/pricing'},
    {provider: 'claude', model: 'claude-haiku-4-5', apiModel: 'claude-haiku-4-5', inputUsdPerMillion: 1, cachedInputUsdPerMillion: 0.1, outputUsdPerMillion: 5, version: 'anthropic-2025-10-15', effectiveFrom: '2025-10-15T00:00:00.000Z', provenance: 'https://docs.anthropic.com/en/docs/about-claude/pricing'},
]);
export class ApiTokenPricingResolver {
    private readonly cache = new Map<string, {catalog: PricingCatalog; expiresAt: number}>();
    private readonly failures = new Map<string, {reason: string; expiresAt: number}>();
    private readonly refreshes = new Map<string, Promise<void>>();
    constructor(
        private readonly adapters: readonly PricingProviderAdapter[] = [],
        private readonly fallback: readonly ApiTokenPrice[] = VERIFIED_STATIC_PRICING,
        private readonly ttlMs = 60 * 60 * 1000,
        private readonly now: () => Date = () => new Date(),
        private readonly refreshTimeoutMs = 10_000,
        private readonly configuredFallback: readonly ApiTokenPrice[] = [],
    ) {}
    async refresh(provider: string): Promise<void> {
        const activeRefresh = this.refreshes.get(provider);
        if (activeRefresh) return activeRefresh;
        const refresh = this.performRefresh(provider);
        this.refreshes.set(provider, refresh);
        try {
            await refresh;
        } finally {
            if (this.refreshes.get(provider) === refresh) this.refreshes.delete(provider);
        }
    }
    async estimate(
        provider: string | null,
        model: string | null,
        reasoningEffort: string | null,
        usage: {inputTokens: number | null; cachedInputTokens: number | null; outputTokens: number | null},
        at = this.now(),
    ): Promise<ApiTokenCostAttribution> {
        if (usage.inputTokens === null || usage.cachedInputTokens === null || usage.outputTokens === null) {
            return unpricedAttribution(provider, model, 'token usage is incomplete; cost cannot be estimated reliably');
        }
        const completeUsage = {
            inputTokens: usage.inputTokens,
            cachedInputTokens: usage.cachedInputTokens,
            outputTokens: usage.outputTokens,
        };
        const nowMs = this.now().getTime();
        const failure = provider ? this.failures.get(provider) : undefined;
        if (provider && (!this.cache.has(provider) || (this.cache.get(provider)?.expiresAt ?? 0) <= nowMs)
            && (!failure || failure.expiresAt <= nowMs)) {
            await this.refresh(provider);
        }
        const cachedEntry = provider ? this.cache.get(provider) : undefined;
        const cached = cachedEntry && cachedEntry.expiresAt > this.now().getTime() ? cachedEntry.catalog : undefined;
        const livePrice = findApiTokenPrice(cached?.prices ?? [], provider, model, reasoningEffort, at);
        const fallbackPrice = findApiTokenPrice(this.configuredFallback, provider, model, reasoningEffort, at)
            ?? findApiTokenPrice(this.fallback, provider, model, reasoningEffort, at);
        const price = livePrice ?? fallbackPrice;
        if (!price) {
            const sourceFailure = this.failures.get(provider ?? '')?.reason;
            return unpricedAttribution(provider, model, `model is absent from available pricing catalogs${sourceFailure ? `; ${sourceFailure}` : ''}`);
        }
        const costs = calculateApiTokenCostsUsd(completeUsage, price);
        return {
            status: livePrice ? 'complete' : 'fallback',
            accuracy: livePrice ? 'exact' : 'catalog',
            currency: 'USD', provider, model, apiModel: price.apiModel ?? price.model,
            pricingVersion: price.version, effectiveFrom: price.effectiveFrom,
            effectiveUntil: price.effectiveUntil ?? null, source: price.provenance,
            fallbackReason: livePrice ? null : (this.failures.get(provider ?? '')?.reason ?? 'official pricing endpoint unavailable'),
            inputCost: costs.inputCost, cachedInputCost: costs.cachedInputCost,
            outputCost: costs.outputCost, totalCost: costs.totalCost,
        };
    }
    private async performRefresh(provider: string): Promise<void> {
        const adapter = this.adapters.find((candidate) => candidate.provider === provider);
        if (!adapter) {
            this.rememberFailure(provider, 'official pricing endpoint is not configured or available');
            return;
        }
        const controller = new AbortController();
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
            const catalog = await Promise.race([
                adapter.fetchCatalog(controller.signal),
                new Promise<never>((_resolve, reject) => {
                    timeout = setTimeout(() => {
                        controller.abort();
                        reject(new Error(`pricing catalog request timed out after ${this.refreshTimeoutMs}ms`));
                    }, this.refreshTimeoutMs);
                }),
            ]);
            this.cache.set(provider, {catalog, expiresAt: this.now().getTime() + this.ttlMs});
            this.failures.delete(provider);
        } catch (error) {
            this.cache.delete(provider);
            this.rememberFailure(provider, error instanceof Error ? error.message : String(error));
        } finally {
            if (timeout) clearTimeout(timeout);
        }
    }
    private rememberFailure(provider: string, reason: string): void {
        this.failures.set(provider, {reason, expiresAt: this.now().getTime() + this.ttlMs});
    }
}
export function parseApiTokenPricing(value: string): ApiTokenPrice[] {
    const trimmed = value.trim();
    if (!trimmed) return [];
    return ApiTokenPricingSchema.parse(JSON.parse(trimmed) as unknown);
}
export function findApiTokenPrice(prices: readonly ApiTokenPrice[], provider: string | null, model: string | null, reasoningEffort: string | null, at = new Date()): ApiTokenPrice | null {
    if (!provider || !model) return null;
    const active = (price: ApiTokenPrice): boolean => price.provider === provider && price.model === model
        && (!price.effectiveFrom || Date.parse(price.effectiveFrom) <= at.getTime())
        && (price.effectiveUntil === undefined || Date.parse(price.effectiveUntil) > at.getTime());
    const newest = (candidates: ApiTokenPrice[]): ApiTokenPrice | null => candidates
        .sort((left, right) => Date.parse(right.effectiveFrom || '1970-01-01') - Date.parse(left.effectiveFrom || '1970-01-01'))[0] ?? null;
    return newest(prices.filter((price) => active(price) && price.reasoningEffort === reasoningEffort))
        ?? newest(prices.filter((price) => active(price) && price.reasoningEffort === undefined))
        ?? null;
}
export function calculateApiTokenCostsUsd(usage: {inputTokens: number; cachedInputTokens: number; outputTokens: number}, price: ApiTokenPrice): {inputCost: number; cachedInputCost: number; outputCost: number; totalCost: number} {
    const cachedInputTokens = Math.min(usage.inputTokens, usage.cachedInputTokens);
    const inputCost = (usage.inputTokens - cachedInputTokens) * price.inputUsdPerMillion / 1_000_000;
    const cachedInputCost = cachedInputTokens * price.cachedInputUsdPerMillion / 1_000_000;
    const outputCost = usage.outputTokens * price.outputUsdPerMillion / 1_000_000;
    return {inputCost, cachedInputCost, outputCost, totalCost: roundCost(inputCost + cachedInputCost + outputCost)};
}
export function calculateApiTokenCostUsd(usage: {inputTokens: number; cachedInputTokens: number; outputTokens: number}, price: ApiTokenPrice): number {
    return calculateApiTokenCostsUsd(usage, price).totalCost;
}
function unpricedAttribution(provider: string | null, model: string | null, reason: string): ApiTokenCostAttribution {
    return {status: 'unpriced', accuracy: 'unavailable', currency: 'USD', provider, model, apiModel: null, pricingVersion: null, effectiveFrom: null, effectiveUntil: null, source: null, fallbackReason: reason, inputCost: null, cachedInputCost: null, outputCost: null, totalCost: null};
}
function roundCost(value: number): number {
    return Math.round(value * 1_000_000_000_000) / 1_000_000_000_000;
}
