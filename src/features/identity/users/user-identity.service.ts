import {Injectable, Logger} from '@nestjs/common';
import {InjectRepository} from '@nestjs/typeorm';
import {Repository} from 'typeorm';
import {UserIdentityEntity} from './entities/user-identity.entity';

export type ChannelName = 'slack' | 'telegram';

@Injectable()
export class UserIdentityService {
    private readonly logger = new Logger(UserIdentityService.name);

    constructor(
        @InjectRepository(UserIdentityEntity)
        private readonly repo: Repository<UserIdentityEntity>,
    ) {}

    canonicalUserId(channel: ChannelName, externalId: string): string {
        return channel === 'slack' ? externalId : `${channel}:${externalId}`;
    }

    async resolveUserId(channel: ChannelName, externalId: string): Promise<string | null> {
        const row = await this.repo.findOne({where: {channel, externalId}});
        return row?.userId ?? null;
    }

    async ensureIdentity(channel: ChannelName, externalId: string): Promise<string> {
        const existing = await this.repo.findOne({where: {channel, externalId}});
        if (existing) return existing.userId;
        const userId = this.canonicalUserId(channel, externalId);
        await this.repo
            .createQueryBuilder()
            .insert()
            .into(UserIdentityEntity)
            .values({channel, externalId, userId})
            .orIgnore()
            .execute();
        this.logger.log(`Linked identity ${channel}:${externalId} → userId=${userId}`);
        return userId;
    }

    async listChannelsForUser(userId: string): Promise<UserIdentityEntity[]> {
        return this.repo.find({where: {userId}});
    }

    async findExternalIdForChannel(userId: string, channel: ChannelName): Promise<string | null> {
        const row = await this.repo.findOne({where: {userId, channel}});
        return row?.externalId ?? null;
    }
}
