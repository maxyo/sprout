import {Injectable, OnModuleDestroy} from '@nestjs/common';

@Injectable()
export class SchedulerRegistryService implements OnModuleDestroy {
    private readonly intervals = new Map<string, NodeJS.Timeout>();
    private readonly timeouts = new Map<string, NodeJS.Timeout>();
    private readonly heartbeats = new Map<string, {lastTickAt: Date; lastSuccessAt: Date | null}>();

    addInterval(name: string, interval: NodeJS.Timeout): void {
        if (this.intervals.has(name)) {
            throw new Error(`Interval "${name}" is already registered.`);
        }
        this.intervals.set(name, interval);
    }

    deleteInterval(name: string): void {
        const interval = this.intervals.get(name);
        if (!interval) return;
        clearInterval(interval);
        this.intervals.delete(name);
    }

    addTimeout(name: string, timeout: NodeJS.Timeout): void {
        if (this.timeouts.has(name)) {
            throw new Error(`Timeout "${name}" is already registered.`);
        }
        this.timeouts.set(name, timeout);
    }

    deleteTimeout(name: string): void {
        const timeout = this.timeouts.get(name);
        if (!timeout) return;
        clearTimeout(timeout);
        this.timeouts.delete(name);
    }

    doesExist(type: 'interval' | 'timeout', name: string): boolean {
        if (type === 'timeout') return this.timeouts.has(name);
        return this.intervals.has(name);
    }

    recordHeartbeat(name: string, succeeded: boolean, at: Date = new Date()): void {
        const current = this.heartbeats.get(name);
        this.heartbeats.set(name, {
            lastTickAt: at,
            lastSuccessAt: succeeded ? at : current?.lastSuccessAt ?? null,
        });
    }

    getHeartbeat(name: string): {lastTickAt: Date; lastSuccessAt: Date | null} | null {
        const heartbeat = this.heartbeats.get(name);
        return heartbeat
            ? {lastTickAt: new Date(heartbeat.lastTickAt), lastSuccessAt: heartbeat.lastSuccessAt && new Date(heartbeat.lastSuccessAt)}
            : null;
    }

    onModuleDestroy(): void {
        for (const interval of this.intervals.values()) {
            clearInterval(interval);
        }
        this.intervals.clear();
        for (const timeout of this.timeouts.values()) {
            clearTimeout(timeout);
        }
        this.timeouts.clear();
        this.heartbeats.clear();
    }
}
