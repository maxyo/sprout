import {Logger} from '@nestjs/common';

export class PendingStore<T, Meta extends object = object> {
    private readonly entries = new Map<string, {resolve: (value: T | null) => void; meta: Meta; timer: ReturnType<typeof setTimeout>}>();
    private readonly logger: Logger;

    constructor(name: string) {
        this.logger = new Logger(`PendingStore(${name})`);
    }

    waitFor(id: string, meta: Meta, timeoutMs: number, onTimeout?: (meta: Meta) => void): Promise<T | null> {
        return new Promise<T | null>((resolve) => {
            const timer = setTimeout(() => {
                if (!this.entries.has(id)) return;
                this.entries.delete(id);
                try {
                    onTimeout?.(meta);
                } catch (error) {
                    this.logger.warn(`onTimeout handler failed for id=${id.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`);
                }
                resolve(null);
            }, timeoutMs);
            if (typeof timer.unref === 'function') timer.unref();
            this.entries.set(id, {resolve, meta, timer});
        });
    }

    resolve(id: string, value: T): boolean {
        const entry = this.entries.get(id);
        if (!entry) return false;
        clearTimeout(entry.timer);
        this.entries.delete(id);
        entry.resolve(value);
        return true;
    }

    cancel(id: string, value: T | null = null): boolean {
        const entry = this.entries.get(id);
        if (!entry) return false;
        clearTimeout(entry.timer);
        this.entries.delete(id);
        entry.resolve(value);
        return true;
    }

    getMeta(id: string): Meta | undefined {
        return this.entries.get(id)?.meta;
    }

    has(id: string): boolean {
        return this.entries.has(id);
    }

    delete(id: string): void {
        const entry = this.entries.get(id);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.entries.delete(id);
    }
}
