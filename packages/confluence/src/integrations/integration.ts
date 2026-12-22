import {Injectable} from '@nestjs/common';
import {
    PackageIntegration,
    type SproutIntegrationConnector,
} from '@sprout/sdk';
import {
    type ConfluenceConfig,
    ConfluenceConfigSchema,
    type ConfluenceCredential,
    ConfluenceCredentialSchema,
    parseEmailAndToken,
} from './context';
import {
    CONFLUENCE_MEMORY_ENTITIES,
    CONFLUENCE_MEMORY_RELATIONS,
} from '../entities';

@PackageIntegration({
    id: 'confluence',
    label: 'Confluence',
    order: 30,
    capabilities: {pat: true},
    config: ConfluenceConfigSchema,
    credential: ConfluenceCredentialSchema,
    credentialSchemaVersion: 1,
    configSecretFields: [],
    credentialSecretFields: ['accessToken'],
    entities: CONFLUENCE_MEMORY_ENTITIES,
    relations: CONFLUENCE_MEMORY_RELATIONS,
})
@Injectable()
export class ConfluenceIntegrationProvider implements SproutIntegrationConnector<
    ConfluenceConfig,
    ConfluenceCredential
> {
    public isPatAvailable(): boolean {
        return true;
    }

    public getPatHints() {
        return {
            providerLabel: 'Confluence',
            requiresEmail: true,
            instructions:
                'Создай токен: <https://id.atlassian.com/manage-profile/security/'
                + 'api-tokens|Atlassian → API tokens>.\n'
                + 'В первое поле — твой Atlassian email, во второе — API token.\n'
                + 'Этот же token может работать и для Jira Cloud.',
        };
    }

    public validatePat(input: string) {
        const parsed = parseEmailAndToken(input);
        if (parsed === null) {
            throw new Error(
                'Ожидается `email:token` — например '
                + '`you@company.com:ATATT3xFfGF0...`.',
            );
        }
        return Promise.resolve({
            authType: 'pat_basic' as const,
            accessToken: `${parsed.email}:${parsed.token}`,
            refreshToken: null,
            expiresAt: null,
            scopes: null,
            accountId: parsed.email,
        });
    }
}
