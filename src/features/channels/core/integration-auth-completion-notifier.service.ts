import {Injectable, Logger} from '@nestjs/common';
import {OnEvent} from '@nestjs/event-emitter';
import {ChannelRegistryService} from './channel-registry.service';
import type {ChannelKind, ChatContext} from './contracts/chat.types';
import {UserIdentityService} from '../../identity/users/user-identity.service';
import type {IntegrationAuthCompletedEvent} from '../../identity/auth/auth-callback.controller';

type NotificationTarget = {
    channel: ChannelKind;
    externalUserId: string;
};

@Injectable()
export class IntegrationAuthCompletionNotifierService {
    private readonly logger = new Logger(IntegrationAuthCompletionNotifierService.name);

    constructor(
        private readonly channels: ChannelRegistryService,
        private readonly identities: UserIdentityService,
    ) {}

    @OnEvent('integration.auth.completed')
    async onIntegrationAuthCompleted(payload: IntegrationAuthCompletedEvent): Promise<void> {
        if (!payload.userId) return;
        const target = await this.resolveTarget(payload.userId);
        if (!target) {
            this.logger.warn(`No channel identity found for OAuth completion user=${payload.userId}`);
            return;
        }
        const adapter = this.channels.tryGet(target.channel);
        if (!adapter) {
            this.logger.warn(`No ${target.channel} adapter registered for OAuth completion user=${payload.userId}`);
            return;
        }
        await adapter.client.postReply(buildDirectContext(payload.userId, target), {
            text: `✅ Интеграция ${payload.provider} подключена. Теперь задачи будут выполняться от вашего имени.`,
        });
    }

    private async resolveTarget(userId: string): Promise<NotificationTarget | null> {
        const preferred = inferPreferredChannel(userId);
        const targets = (await this.identities.listChannelsForUser(userId))
            .map((identity) => toTarget(identity.channel, identity.externalId))
            .filter((target): target is NotificationTarget => target !== null);
        return targets.find((target) => target.channel === preferred)
            ?? targets.find((target) => this.channels.has(target.channel))
            ?? fallbackTarget(userId);
    }
}

function buildDirectContext(userId: string, target: NotificationTarget): ChatContext {
    return {
        channel: target.channel,
        channelId: target.externalUserId,
        threadId: null,
        externalUserId: target.externalUserId,
        userId,
        tenantId: null,
        isDirectMessage: true,
    };
}

function toTarget(channel: string, externalUserId: string): NotificationTarget | null {
    const kind = toChannelKind(channel);
    return kind ? {channel: kind, externalUserId} : null;
}

function toChannelKind(value: string): ChannelKind | null {
    if (value === 'slack' || value === 'telegram') return value;
    return null;
}

function inferPreferredChannel(userId: string): ChannelKind {
    return userId.startsWith('telegram:') ? 'telegram' : 'slack';
}

function fallbackTarget(userId: string): NotificationTarget | null {
    if (userId.startsWith('telegram:')) {
        const externalUserId = userId.slice('telegram:'.length);
        return externalUserId ? {channel: 'telegram', externalUserId} : null;
    }
    return {channel: 'slack', externalUserId: userId};
}
