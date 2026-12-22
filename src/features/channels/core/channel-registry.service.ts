import {Injectable, Logger} from '@nestjs/common';
import {AgentMetricsService} from '../../../platform/metrics/agent-metrics.service';
import type {
    ChannelUserProfile,
    ChannelAdapter,
    ChannelKind,
    ChatChannelClient,
    ChatContext,
    ChatHistoryMessage,
    OutgoingMessage,
    PrivateFile,
} from './contracts/chat.types';

@Injectable()
export class ChannelRegistryService {
    private readonly logger = new Logger(ChannelRegistryService.name);
    private readonly adapters = new Map<ChannelKind, ChannelAdapter>();

    constructor(private readonly metrics: AgentMetricsService) {}

    register(adapter: ChannelAdapter): void {
        if (this.adapters.has(adapter.kind)) {
            this.logger.warn(`Channel adapter "${adapter.kind}" is already registered; replacing.`);
        }
        this.adapters.set(adapter.kind, this.withDeliveryMetrics(adapter));
        this.logger.log(`Registered channel adapter: ${adapter.kind}`);
    }

    has(kind: ChannelKind): boolean {
        return this.adapters.has(kind);
    }

    get(kind: ChannelKind): ChannelAdapter {
        const adapter = this.adapters.get(kind);
        if (!adapter) {
            throw new Error(`No channel adapter registered for "${kind}".`);
        }
        return adapter;
    }

    tryGet(kind: ChannelKind): ChannelAdapter | null {
        return this.adapters.get(kind) ?? null;
    }

    list(): ChannelAdapter[] {
        return Array.from(this.adapters.values());
    }

    private withDeliveryMetrics(adapter: ChannelAdapter): ChannelAdapter {
        return {
            ...adapter,
            client: new MeteredChannelClient(adapter.kind, adapter.client, this.metrics),
        };
    }
}

class MeteredChannelClient implements ChatChannelClient {
    constructor(
        private readonly kind: ChannelKind,
        private readonly inner: ChatChannelClient,
        private readonly metrics: AgentMetricsService,
    ) {}

    async postReply(ctx: ChatContext, msg: OutgoingMessage): Promise<{messageId: string | null}> {
        try {
            const result = await this.inner.postReply(ctx, msg);
            this.record('reply', 'success');
            return result;
        } catch (error) {
            this.record('reply', 'failure', error);
            throw error;
        }
    }

    async postPrivate(ctx: ChatContext, msg: OutgoingMessage): Promise<{messageId: string | null}> {
        try {
            const result = await this.inner.postPrivate(ctx, msg);
            this.record('private', 'success');
            return result;
        } catch (error) {
            this.record('private', 'failure', error);
            throw error;
        }
    }

    async postPrivateFile(ctx: ChatContext, file: PrivateFile): Promise<void> {
        try {
            if (this.inner.postPrivateFile === undefined) {
                throw new Error(`Channel "${this.kind}" does not support private file delivery.`);
            }
            await this.inner.postPrivateFile(ctx, file);
            this.record('private_file', 'success');
        } catch (error) {
            this.record('private_file', 'failure', error);
            throw error;
        }
    }

    async updateMessage(channelId: string, messageId: string, msg: OutgoingMessage): Promise<void> {
        try {
            await this.inner.updateMessage(channelId, messageId, msg);
            this.record('update', 'success');
        } catch (error) {
            this.record('update', 'failure', error);
            throw error;
        }
    }

    fetchHistory(ctx: ChatContext, limit?: number): Promise<ChatHistoryMessage[]> {
        return this.inner.fetchHistory?.(ctx, limit) ?? Promise.resolve([]);
    }

    sendTyping(channelId: string): Promise<void> {
        return this.inner.sendTyping?.(channelId) ?? Promise.resolve();
    }

    resolveUserProfile(externalUserId: string): Promise<ChannelUserProfile> {
        return this.inner.resolveUserProfile(externalUserId);
    }

    private record(deliveryType: string, status: 'success' | 'failure', error?: unknown): void {
        this.metrics.recordChannelDelivery({
            channel: this.kind,
            deliveryType,
            status,
            errorType: error ? errorType(error) : undefined,
        });
    }
}

function errorType(error: unknown): string {
    return error instanceof Error && error.name ? error.name : 'error';
}
