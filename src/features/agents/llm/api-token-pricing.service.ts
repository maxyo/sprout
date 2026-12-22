import {Injectable} from '@nestjs/common';
import {AppConfig} from '../../../platform/config/app.config';
import type {RunTokenUsage} from '../../../shared/contracts/app.types';
import {
    AnthropicPricingAdapter,
    ApiTokenPricingResolver,
    OpenAiPricingAdapter,
    VERIFIED_STATIC_PRICING,
    type ApiTokenCostAttribution,
    type PricingProviderAdapter,
} from './internal/api-token-pricing';

@Injectable()
export class ApiTokenPricingService {
    private readonly resolver: ApiTokenPricingResolver;

    public constructor(config: AppConfig) {
        const adapters: PricingProviderAdapter[] = [];
        if (config.llmOpenAiPricingUrl) {
            adapters.push(new OpenAiPricingAdapter(config.llmOpenAiPricingUrl));
        }
        if (config.llmAnthropicPricingUrl) {
            adapters.push(new AnthropicPricingAdapter(config.llmAnthropicPricingUrl));
        }
        this.resolver = new ApiTokenPricingResolver(
            adapters,
            VERIFIED_STATIC_PRICING,
            config.llmPricingCacheTtlMs,
            undefined,
            undefined,
            config.llmApiTokenPricing,
        );
    }

    estimate(
        provider: string | null,
        model: string | null,
        reasoningEffort: string | null,
        usage: RunTokenUsage,
        at?: Date,
    ): Promise<ApiTokenCostAttribution> {
        return this.resolver.estimate(provider, model, reasoningEffort, usage, at);
    }
}
