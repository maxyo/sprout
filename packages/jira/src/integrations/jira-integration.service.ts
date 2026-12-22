import {Injectable} from '@nestjs/common';
import {
    PackageIntegration,
    type SproutIntegrationConnector,
    type SproutIntegrationConnectorContext,
} from '@sprout/sdk/package';
import {asRecord, readString} from '../domain/jira-value.utils';
import {
    JiraConfigSchema,
    JiraCredentialSchema,
    type JiraConfig,
    type JiraCredential,
} from '../contracts/integration.schemas';
import {
    JiraClientService,
    trimTrailingSlash,
} from './jira-client.service';
import {JIRA_MEMORY_ENTITIES, JIRA_MEMORY_RELATIONS} from '../entities';

function requireJiraConnectorContext(
    context: SproutIntegrationConnectorContext<JiraConfig>,
): JiraConfig {
    if (!context || !context.integration || context.integration.provider !== 'jira') {
        throw new Error('Jira connector invocation requires validated Jira package config.');
    }
    return JiraConfigSchema.parse(context.integration.config);
}

function isAtlassianCloudUrl(value: string): boolean {
    try {
        return new URL(value).hostname.toLocaleLowerCase().endsWith('.atlassian.net');
    } catch {
        return false;
    }
}

@Injectable()
@PackageIntegration({
    id: 'jira',
    label: 'Jira',
    order: 20,
    capabilities: {oauth: true, pat: true},
    config: JiraConfigSchema,
    credential: JiraCredentialSchema,
    credentialSchemaVersion: 1,
    configSecretFields: [
        'oauthClientSecret',
        'webhookToken',
    ],
    credentialSecretFields: ['accessToken', 'refreshToken'],
    entities: JIRA_MEMORY_ENTITIES,
    relations: JIRA_MEMORY_RELATIONS,
})
export class JiraIntegrationService implements SproutIntegrationConnector<
    JiraConfig,
    JiraCredential
> {
    public constructor(private readonly jira: JiraClientService) {}

    getOAuthConfig(
        redirectUri: string,
        context: SproutIntegrationConnectorContext<JiraConfig>,
    ) {
        const config = requireJiraConnectorContext(context);
        if (!config.oauthClientId || !config.oauthClientSecret) return null;
        return {
            provider: 'jira',
            clientId: config.oauthClientId,
            clientSecret: config.oauthClientSecret,
            redirectUri,
            authorizeUrl: 'https://auth.atlassian.com/authorize',
            tokenUrl: 'https://auth.atlassian.com/oauth/token',
            scopes: config.oauthScopes,
            tokenAuth: 'body' as const,
            authorizationParams: {
                audience: 'api.atlassian.com',
                prompt: 'consent',
            },
            accountInfoUrl: 'https://api.atlassian.com/oauth/token/accessible-resources',
            accountIdField: 'id',
            useProxy: true,
        };
    }

    isPatAvailable(context: SproutIntegrationConnectorContext<JiraConfig>): boolean {
        return requireJiraConnectorContext(context).url.length > 0;
    }

    getPatHints(context: SproutIntegrationConnectorContext<JiraConfig>) {
        const config = requireJiraConnectorContext(context);
        if (isAtlassianCloudUrl(config.url)) {
            return {
                providerLabel: 'Jira Cloud',
                requiresEmail: true,
                instructions:
                    'Создай токен: <https://id.atlassian.com/manage-profile/security/'
                    + 'api-tokens|Atlassian → API tokens>.\n'
                    + 'В первое поле — твой Atlassian email, во второе — только что '
                    + 'созданный token.',
            };
        }
        return {
            providerLabel: 'Jira (Server/DC)',
            requiresEmail: false,
            instructions:
                `Создай токен: <${trimTrailingSlash(config.url)}`
                + '/plugins/servlet/upm|Jira → Personal Access Tokens>.',
        };
    }

    async validatePat(
        input: string,
        context: SproutIntegrationConnectorContext<JiraConfig>,
    ) {
        const config = requireJiraConnectorContext(context);
        if (isAtlassianCloudUrl(config.url)) {
            const match = /^([^\s:]+@[^\s:]+)\s*:\s*(\S+)$/u.exec(input.trim());
            if (!match) {
                throw new Error(
                    'Ожидается `email:token` — например `you@company.com:ATATT...`.',
                );
            }
            const [, email = '', token = ''] = match;
            const credential = `${email}:${token}`;
            const myself = asRecord(await this.jira.connectorCurrentUser(context, config, {
                authType: 'pat_basic',
                accessToken: credential,
                refreshToken: null,
                expiresAt: null,
                scopes: null,
                accountId: null,
            }, 3));
            return {
                authType: 'pat_basic' as const,
                accessToken: credential,
                refreshToken: null,
                expiresAt: null,
                scopes: null,
                accountId: readString(myself.accountId) ?? email,
            };
        }
        const token = input.trim();
        if (!token) throw new Error('Пустой токен.');
        const myself = asRecord(await this.jira.connectorCurrentUser(context, config, {
            authType: 'pat_bearer',
            accessToken: token,
            refreshToken: null,
            expiresAt: null,
            scopes: null,
            accountId: null,
        }, 2));
        return {
            authType: 'pat_bearer' as const,
            accessToken: token,
            refreshToken: null,
            expiresAt: null,
            scopes: null,
            accountId: readString(myself.name) ?? readString(myself.displayName),
        };
    }
}
