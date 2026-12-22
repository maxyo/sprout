import {z} from 'zod';
import {TriggerProviderSchema, TriggerTypeSchema} from './trigger-config.schema';
import type {IntegrationProviderId} from '@sprout/sdk';

const JsonObjectSchema = z.record(z.string(), z.unknown());

export type TriggerEvent = {
    provider: IntegrationProviderId;
    type: string;
    eventId?: string;
    occurredAt?: Date;
    payload: Record<string, unknown>;
    correlationKey?: string;
    receivedAt?: Date;
};

export const TriggerEventSchema = z.object({
    provider: TriggerProviderSchema,
    type: TriggerTypeSchema,
    eventId: z.string().min(1).max(240).optional(),
    occurredAt: z.coerce.date().optional(),
    payload: JsonObjectSchema.default({}),
    correlationKey: z.string().min(1).max(240).optional(),
    receivedAt: z.coerce.date().optional(),
}).strict();

export function parseTriggerEvent(input: unknown): TriggerEvent {
    return TriggerEventSchema.parse(input) as TriggerEvent;
}
