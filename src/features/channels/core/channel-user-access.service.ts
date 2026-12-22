import {Injectable} from '@nestjs/common';
import {AppConfig, type AccessAllowedUserKey} from '../../../platform/config/app.config';
import type {ChannelKind} from './contracts/chat.types';

export const CHANNEL_ACCESS_DENIED_TEXT = 'Доступ к ассистенту не разрешён. Обратитесь к администратору.';

@Injectable()
export class ChannelUserAccessService {
    private readonly allowedUsers: ReadonlySet<AccessAllowedUserKey>;

    constructor(config: AppConfig) {
        this.allowedUsers = new Set(config.accessAllowedUsers.map((entry) => entry.trim() as AccessAllowedUserKey));
    }

    isEnabled(): boolean {
        return this.allowedUsers.size > 0;
    }

    isAllowed(channel: ChannelKind, externalUserId: string | null | undefined): boolean {
        if (!this.isEnabled()) return true;
        const trimmed = externalUserId?.trim();
        if (!trimmed) return false;
        return this.allowedUsers.has(this.toKey(channel, trimmed));
    }

    toKey(channel: ChannelKind, externalUserId: string): AccessAllowedUserKey {
        return `${channel}:${externalUserId.trim()}` as AccessAllowedUserKey;
    }
}
