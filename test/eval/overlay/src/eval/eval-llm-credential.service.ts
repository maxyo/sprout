import {Injectable} from '@nestjs/common';
import {toLlmProvider} from '../features/identity/auth/auth-provider.utils';
import {CredentialManagerService} from '../features/identity/auth/credential-manager.service';
import type {LlmProvider, StoredCredential} from '../features/identity/auth/auth.types';
import {LlmCredentialRepository} from '../features/identity/auth/llm-credential.repository';
import {UserService} from '../features/identity/users/user.service';
import {TeamService} from '../features/identity/users/team.service';
import type {
    EvalCredentialKind,
    EvalCredentialReference,
    EvalCredentialSeedRequest,
    EvalRuntimeMode,
} from './eval-request-contracts';

type SeededProvider = {
    credentialKind: EvalCredentialKind;
    runtimeMode: EvalRuntimeMode;
    ownerUserId: string;
};

export type EvalCredentialSeedResponse = {
    provider: EvalCredentialSeedRequest['provider'];
    credentialKind: EvalCredentialKind;
    ownerUserId: string;
    seeded: 'created' | 'existing';
};

export type EvalCredentialBindingResponse = {
    provider: EvalCredentialReference['provider'];
    ownerUserId: string;
    source: 'personal';
};

@Injectable()
export class EvalLlmCredentialService {
    private readonly seededProviders = new Map<LlmProvider, SeededProvider>();
    private readonly providerOperations = new Map<LlmProvider, Promise<void>>();

    constructor(
        private readonly credentials: LlmCredentialRepository,
        private readonly credentialManager: CredentialManagerService,
        private readonly users: UserService,
        private readonly teams: TeamService,
    ) {}

    async seed(request: EvalCredentialSeedRequest): Promise<EvalCredentialSeedResponse> {
        const provider = toLlmProvider(request.provider);
        return this.runExclusive(provider, async () => {
            const ownerUserId = credentialOwnerUserId(provider);
            const seeded = this.seededProviders.get(provider);
            if (seeded !== undefined) {
                this.assertSeedMatches(seeded, request);
                await this.requireStoredCredential(provider, seeded);
                return {
                    provider: request.provider,
                    credentialKind: seeded.credentialKind,
                    ownerUserId,
                    seeded: 'existing',
                };
            }

            await this.configureCredentialOwner(provider, ownerUserId);
            await this.credentials.saveCredential(provider, request.accessToken, ownerUserId);
            this.seededProviders.set(provider, {
                credentialKind: request.credentialKind,
                runtimeMode: request.runtimeMode,
                ownerUserId,
            });
            return {
                provider: request.provider,
                credentialKind: request.credentialKind,
                ownerUserId,
                seeded: 'created',
            };
        });
    }

    async preparePrincipal(
        reference: EvalCredentialReference,
        principalUserId: string,
        principalTeamId?: string,
    ): Promise<EvalCredentialBindingResponse> {
        const provider = toLlmProvider(reference.provider);
        return this.runExclusive(provider, async () => {
            const seeded = this.seededProviders.get(provider);
            if (seeded === undefined) {
                throw new Error(
                    `Eval ${provider} credentials are not seeded; call POST /eval/credentials `
                    + 'after container readiness and before dispatch.',
                );
            }
            this.assertSeedMatches(seeded, reference);
            if (isCredentialOwnerUserId(principalUserId)) {
                throw new Error('Eval execution principals must be distinct from stable credential owners.');
            }

            const stored = await this.requireStoredCredential(provider, seeded);
            await this.configureExecutionPrincipal(
                principalUserId,
                principalTeamId ?? credentialOwnerTeamId(provider),
                stored,
            );
            const resolved = await this.credentialManager.getCredentialForUser(
                provider,
                principalUserId,
            );
            if (
                resolved === null
                || resolved.source !== 'personal'
                || resolved.ownerUserId !== principalUserId
            ) {
                throw new Error(
                    `Eval ${provider} credential did not resolve as a principal-bound copy `
                    + `for principal "${principalUserId}".`,
                );
            }
            return {
                provider: reference.provider,
                ownerUserId: principalUserId,
                source: 'personal',
            };
        });
    }

    private async requireStoredCredential(
        provider: LlmProvider,
        seeded: SeededProvider,
    ): Promise<StoredCredential> {
        const stored = await this.credentials.findCredential(provider, seeded.ownerUserId);
        if (stored === null) {
            throw new Error(`Eval ${provider} credential owner row is missing after it was seeded.`);
        }
        return stored;
    }

    private async configureCredentialOwner(
        provider: LlmProvider,
        ownerUserId: string,
    ): Promise<void> {
        const teamId = credentialOwnerTeamId(provider);
        await this.teams.ensureSystemTeam(teamId);
        await this.users.getOrCreateCanonical(ownerUserId, undefined, teamId);
        await this.users.setUseTeamLlmQuota(ownerUserId, false);
        await this.users.setLlmApiKeySharing(ownerUserId, false);
    }

    private async configureExecutionPrincipal(
        principalUserId: string,
        teamId: string,
        credential: StoredCredential,
    ): Promise<void> {
        await this.teams.ensureSystemTeam(teamId);
        await this.users.getOrCreateCanonical(principalUserId, undefined, teamId);
        await this.users.setLlmApiKeySharing(principalUserId, false);
        await this.users.setUseTeamLlmQuota(principalUserId, false);
        await this.credentials.saveCredential(
            credential.provider,
            credential.accessToken,
            principalUserId,
        );
    }

    private assertSeedMatches(
        seeded: SeededProvider,
        reference: EvalCredentialReference,
    ): void {
        if (
            seeded.credentialKind !== reference.credentialKind
            || seeded.runtimeMode !== reference.runtimeMode
        ) {
            throw new Error(
                `Eval credential reference for ${reference.provider} does not match the `
                + 'provider seed established for this container.',
            );
        }
    }

    private runExclusive<T>(provider: LlmProvider, operation: () => Promise<T>): Promise<T> {
        const previous = this.providerOperations.get(provider) ?? Promise.resolve();
        const result = previous.then(operation);
        const settled = result.then(() => undefined, () => undefined);
        this.providerOperations.set(provider, settled);
        void settled.finally(() => {
            if (this.providerOperations.get(provider) === settled) {
                this.providerOperations.delete(provider);
            }
        });
        return result;
    }
}

export function credentialOwnerUserId(provider: LlmProvider): string {
    return `eval:credential-owner:${provider}`;
}

export function credentialOwnerTeamId(provider: LlmProvider): string {
    return `sprout-eval-credential-owner:${provider}`;
}

function isCredentialOwnerUserId(userId: string): boolean {
    return userId === credentialOwnerUserId('anthropic')
        || userId === credentialOwnerUserId('openai');
}
