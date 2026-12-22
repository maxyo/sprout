import {createHash} from 'node:crypto';

export class ToolActionOccurrenceTracker {
    private readonly counts = new Map<string, number>();

    next(toolName: string, args: unknown): string {
        const fingerprint = toolActionFingerprint(toolName, args);
        const occurrence = this.counts.get(fingerprint) ?? 0;
        this.counts.set(fingerprint, occurrence + 1);
        return createHash('sha256')
            .update(stableJson({fingerprint, occurrence}))
            .digest('hex');
    }
}

export class ToolResultReplayFence<T> {
    private readonly pending = new Map<string, T>();
    private readonly active = new Map<string, T>();

    beginRound(): void {
        this.pending.clear();
    }

    remember(toolName: string, args: unknown, result: T): void {
        this.pending.set(toolActionFingerprint(toolName, args), result);
    }

    activate(): void {
        for (const [fingerprint, result] of this.pending) {
            this.active.set(fingerprint, result);
        }
    }

    replay(toolName: string, args: unknown): T | undefined {
        return this.active.get(toolActionFingerprint(toolName, args));
    }
}

export function toolActionFingerprint(toolName: string, args: unknown): string {
    return createHash('sha256')
        .update(stableJson({toolName, args}))
        .digest('hex');
}

function stableJson(value: unknown): string {
    if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
        return JSON.stringify(value);
    }
    if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
    if (typeof value === 'object') {
        return `{${Object.entries(value as Record<string, unknown>)
            .filter(([, child]) => child !== undefined)
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([key, child]) => `${JSON.stringify(key)}:${stableJson(child)}`)
            .join(',')}}`;
    }
    if (typeof value === 'bigint') return JSON.stringify(value.toString());
    return 'null';
}
