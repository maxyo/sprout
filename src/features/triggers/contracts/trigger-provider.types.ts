import type {TriggerConfig} from './trigger-config.schema';
import type {TriggerEvent} from './trigger-event.schema';

export type TriggerProviderMatch = {
    matched: boolean;
    reason?: string;
    eventId?: string;
    correlationKey?: string;
    payload?: Record<string, unknown>;
};

export interface TriggerProviderAdapter {
    readonly provider: string;
    normalizeEvent?(event: TriggerEvent): TriggerEvent | Promise<TriggerEvent>;
    matches(config: TriggerConfig, event: TriggerEvent): TriggerProviderMatch | Promise<TriggerProviderMatch>;
}
