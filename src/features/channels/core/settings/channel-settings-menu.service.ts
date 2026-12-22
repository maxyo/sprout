import {Injectable} from '@nestjs/common';
import type {IntegrationAuthType, IntegrationProviderId} from '@sprout/sdk';
import {PromptsBuilderService} from '../../../agents/prompts/prompts-builder.service';
import {toLlmProvider} from '../../../identity/auth/auth-provider.utils';
import {CredentialManagerService, type SaveApiKeyResult} from '../../../identity/auth/credential-manager.service';
import {IntegrationCredentialService} from '../../../identity/auth/integration-credential.service';
import {LLM_ACCESS_PROVIDERS, type LlmAccessProvider} from '../../../identity/auth/llm-access-provider';
import {UserService} from '../../../identity/users/user.service';

export type ChannelSettingsIntegration = {
    provider: IntegrationProviderId;
    connectionAlias: string;
    authType: IntegrationAuthType;
    accountId: string | null;
    expiresAt: Date | null;
};

export type ChannelSettingsState = {
    user: {
        userId: string;
        teamId: string | null;
        customPrompt: string | null;
        shareLlmApiKey: boolean;
        useTeamLlmQuota: boolean;
    };
    llmCredentials: Record<LlmAccessProvider, {hasCredential: boolean}>;
    sharedTeamCredentialCounts: Record<LlmAccessProvider, number>;
    integrations: ChannelSettingsIntegration[];
    directions: Array<{id: string; name: string}>;
};

@Injectable()
export class ChannelSettingsMenuService {
    constructor(
        private readonly users: UserService,
        private readonly credentials: CredentialManagerService,
        private readonly integrationCredentials: IntegrationCredentialService,
        private readonly prompts: PromptsBuilderService,
    ) {}

    async getState(slackUserId: string): Promise<ChannelSettingsState> {
        const existing = await this.users.findByIdentity('slack', slackUserId);
        const user = existing ?? {
            userId: slackUserId,
            teamId: null,
            customPrompt: null,
            shareLlmApiKey: false,
            useTeamLlmQuota: false,
        };
        if (existing === null) {
            return {
                user,
                llmCredentials: {
                    codex: {hasCredential: false},
                    claude: {hasCredential: false},
                },
                sharedTeamCredentialCounts: {codex: 0, claude: 0},
                integrations: [],
                directions: this.prompts.getDirections(),
            };
        }
        const [codex, claude, integrations, sharedTeamCredentialCounts] = await Promise.all([
            this.credentials.hasCredential(toLlmProvider('codex'), user.userId),
            this.credentials.hasCredential(toLlmProvider('claude'), user.userId),
            this.integrationCredentials.listConnections(slackUserId),
            this.countSharedTeamCredentials(existing.teamId),
        ]);
        return {
            user,
            llmCredentials: {
                codex: {hasCredential: codex},
                claude: {hasCredential: claude},
            },
            sharedTeamCredentialCounts,
            integrations,
            directions: this.prompts.getDirections(),
        };
    }

    async saveLlmApiKey(slackUserId: string, provider: LlmAccessProvider, apiKey: string): Promise<SaveApiKeyResult> {
        const user = await this.users.getOrCreate(slackUserId);
        return this.credentials.saveApiKey(toLlmProvider(provider), apiKey, {userId: user.userId});
    }

    async disconnectLlm(slackUserId: string, provider: LlmAccessProvider): Promise<void> {
        const user = await this.users.getOrCreate(slackUserId);
        await this.credentials.deleteUserCredential(toLlmProvider(provider), user.userId);
    }

    async setDirection(slackUserId: string, direction: string | null): Promise<void> {
        const normalized = direction === null ? null : this.resolveDirection(direction);
        if (direction !== null && normalized === null) return;
        if (normalized !== null) await this.users.setTeam(slackUserId, normalized);
    }

    async setUseTeamLlmQuota(slackUserId: string, enabled: boolean): Promise<void> {
        await this.users.setUseTeamLlmQuota(slackUserId, enabled);
    }

    async setLlmApiKeySharing(slackUserId: string, enabled: boolean): Promise<void> {
        await this.users.setLlmApiKeySharing(slackUserId, enabled);
    }

    async disconnectIntegration(slackUserId: string, provider: IntegrationProviderId): Promise<void> {
        await this.integrationCredentials.disconnect(slackUserId, provider);
    }

    private resolveDirection(value: string): string | null {
        const normalized = value.trim().toLowerCase();
        return this.prompts.getDirections()
            .find((direction) => direction.id.toLowerCase() === normalized)?.id ?? null;
    }

    private async countSharedTeamCredentials(direction: string | null): Promise<Record<LlmAccessProvider, number>> {
        if (!direction) return {codex: 0, claude: 0};
        const owners = await this.users.listLlmApiKeySharers(direction);
        const entries = await Promise.all(LLM_ACCESS_PROVIDERS.map(async (provider) => {
            const connected = await Promise.all(owners.map((owner) =>
                this.credentials.hasCredential(toLlmProvider(provider), owner.userId)
            ));
            return [provider, connected.filter(Boolean).length] as const;
        }));
        return Object.fromEntries(entries) as Record<LlmAccessProvider, number>;
    }
}
