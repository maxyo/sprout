import {Injectable, Logger} from '@nestjs/common';
import type {LlmProvider} from './auth.types';
import {LLM_API_KEY_VENDORS, parseLlmApiKey} from './llm-api-key';
import {LlmCredentialRepository} from './llm-credential.repository';
import {UserService} from '../users/user.service';
import type {LlmCredentialSource} from '../../../shared/contracts/app.types';
import {describeError} from '../../../shared/utils/error-format';

export type CredentialIdentity = {
    userId: string;
};

export type ResolvedCredential = {
    accessToken: string;
    ownerUserId: string;
    source: LlmCredentialSource;
};

export type LlmCredentialBinding = {
    ownerUserId: string;
    source: LlmCredentialSource;
};

export type SaveApiKeyResult = {ok: true} | {ok: false; error: string};

@Injectable()
export class CredentialManagerService {
    private readonly logger = new Logger(CredentialManagerService.name);

    constructor(
        private readonly credentials: LlmCredentialRepository,
        private readonly userService: UserService,
    ) {}

    async saveApiKey(
        provider: LlmProvider,
        input: string,
        identity: CredentialIdentity,
    ): Promise<SaveApiKeyResult> {
        const apiKey = parseLlmApiKey(provider, input);
        if (apiKey === null) {
            const {name, keyPrefix, keysUrl} = LLM_API_KEY_VENDORS[provider];
            return {
                ok: false,
                error: `Нужен API-ключ ${name} вида ${keyPrefix}… Создай его здесь: ${keysUrl}`,
            };
        }
        try {
            await this.credentials.saveCredential(provider, apiKey, identity.userId);
        } catch (error) {
            this.logger.warn(
                `Failed to save ${provider} API key (user=${identity.userId}): ${describeError(error)}`,
            );
            return {
                ok: false,
                error: 'Не удалось сохранить API-ключ. Попробуй ещё раз или обратись к администратору Sprout.',
            };
        }
        this.logger.log(`Saved ${provider} API key (user=${identity.userId})`);
        return {ok: true};
    }

    async deleteUserCredential(provider: LlmProvider, ownerUserId: string): Promise<void> {
        await this.credentials.deleteCredential(provider, ownerUserId);
        this.logger.log(`Deleted ${provider} credential (user=${ownerUserId})`);
    }

    async hasCredential(provider: LlmProvider, userId: string): Promise<boolean> {
        return await this.credentials.findCredential(provider, userId) !== null;
    }

    async getCredentialForUser(
        provider: LlmProvider,
        userId: string,
    ): Promise<ResolvedCredential | null> {
        const user = await this.userService.findByUserId(userId);
        if (user?.useTeamLlmQuota && user.teamId) {
            const sharedOwners = await this.userService.listLlmApiKeySharers(user.teamId);
            const sharedOwnerIds = sharedOwners.map((owner) => owner.userId);
            const candidateOwnerIds = sharedOwnerIds.filter((ownerId) => ownerId !== userId);
            if (sharedOwnerIds.includes(userId)) candidateOwnerIds.push(userId);

            for (const ownerUserId of candidateOwnerIds) {
                const source = ownerUserId === userId ? 'personal' : 'team';
                const credential = await this.resolveOwnerCredential(provider, ownerUserId, source);
                if (!credential) continue;
                if (source === 'team') {
                    this.logger.log(
                        `Using shared ${provider} credential from ${ownerUserId} for ${userId} (direction=${user.teamId})`,
                    );
                }
                return credential;
            }
        }

        return this.resolveOwnerCredential(provider, userId, 'personal');
    }

    async getCredentialForBinding(
        provider: LlmProvider,
        requestingUserId: string,
        binding: LlmCredentialBinding,
    ): Promise<ResolvedCredential | null> {
        if (binding.source === 'personal') {
            if (binding.ownerUserId !== requestingUserId) return null;
        } else {
            if (binding.ownerUserId === requestingUserId) return null;
            const user = await this.userService.findByUserId(requestingUserId);
            if (!user?.useTeamLlmQuota || !user.teamId) return null;
            const sharedOwners = await this.userService.listLlmApiKeySharers(user.teamId);
            if (!sharedOwners.some((owner) => owner.userId === binding.ownerUserId)) return null;
        }

        return this.resolveOwnerCredential(provider, binding.ownerUserId, binding.source);
    }

    private async resolveOwnerCredential(
        provider: LlmProvider,
        ownerUserId: string,
        source: LlmCredentialSource,
    ): Promise<ResolvedCredential | null> {
        const stored = await this.credentials.findCredential(provider, ownerUserId);
        return stored ? {accessToken: stored.accessToken, ownerUserId, source} : null;
    }
}
