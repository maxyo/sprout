import {stableSha256} from '@sprout/core/domain';

export {stableSha256};

export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
