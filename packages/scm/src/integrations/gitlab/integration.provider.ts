import {Injectable} from '@nestjs/common';
import {
    PackageIntegration,
    SproutBoundIntegrationInvocationContext,
    type SproutIntegrationConnector,
    SproutIntegrationConnectorContext,
    SproutRepositoryAuthRequestSchema,
    SproutRepositoryAuthResultSchema,
    z,
} from '@sprout/sdk/package';
import {normalizeRepository} from './client';
import {GitLabApiService} from './gitlab-api.service';
import {
    GitLabCredentialSchema,
    GitLabIntegrationConfigSchema,
} from './schema-gitlab';
import {SCM_MEMORY_ENTITIES, SCM_MEMORY_RELATIONS} from '../../entities';

@PackageIntegration({
    id: 'gitlab',
    label: 'GitLab',
    order: 10,
    capabilities: {oauth: true, pat: true, repositoryAuth: true},
    config: GitLabIntegrationConfigSchema,
    credential: GitLabCredentialSchema,
    credentialSchemaVersion: 1,
    configSecretFields: ['oauth.clientSecret', 'webhookToken'],
    credentialSecretFields: ['accessToken', 'refreshToken'],
    entities: SCM_MEMORY_ENTITIES,
    relations: SCM_MEMORY_RELATIONS,
})
@Injectable()
export class GitLabIntegrationProvider implements SproutIntegrationConnector<
    z.infer<typeof GitLabIntegrationConfigSchema>,
    z.infer<typeof GitLabCredentialSchema>
> {
    constructor(private readonly api: GitLabApiService) {}

    getOAuthConfig(
        redirectUri: string,
        context: SproutIntegrationConnectorContext<
            z.infer<typeof GitLabIntegrationConfigSchema>
        >,
    ) {
        const config = GitLabIntegrationConfigSchema.parse(
            context.integration.config,
        );
        if (config.oauth === undefined) return null;
        const baseUrl = config.baseUrl.replace(/\/+$/u, '');
        return {
            provider: 'gitlab',
            clientId: config.oauth.clientId,
            clientSecret: config.oauth.clientSecret,
            redirectUri,
            authorizeUrl: `${baseUrl}/oauth/authorize`,
            tokenUrl: `${baseUrl}/oauth/token`,
            scopes: config.oauth.scopes,
            tokenAuth: 'body' as const,
            accountInfoUrl: `${baseUrl}/api/v4/user`,
            accountIdField: 'username',
        };
    }

    isPatAvailable(
        context: SproutIntegrationConnectorContext<
            z.infer<typeof GitLabIntegrationConfigSchema>
        >,
    ): boolean {
        return GitLabIntegrationConfigSchema.safeParse(
            context.integration.config,
        ).success;
    }

    getPatHints(
        context: SproutIntegrationConnectorContext<
            z.infer<typeof GitLabIntegrationConfigSchema>
        >,
    ) {
        const config = GitLabIntegrationConfigSchema.parse(
            context.integration.config,
        );
        const baseUrl = config.baseUrl.replace(/\/+$/u, '');
        return {
            providerLabel: 'GitLab',
            requiresEmail: false,
            tokenPlaceholder: 'glpat-...',
            instructions:
                `Создай токен: <${baseUrl}/-/user_settings/personal_access_tokens|`
                + 'GitLab → Personal Access Tokens>. Для review mutations '
                + 'нужен scope api; для read-only достаточно read_api и '
                + 'read_repository.',
        };
    }

    async validatePat(
        rawToken: string,
        context: SproutIntegrationConnectorContext<
            z.infer<typeof GitLabIntegrationConfigSchema>
        >,
    ) {
        const token = rawToken.trim();
        if (token.length === 0) throw new TypeError('Пустой GitLab token.');
        const config = GitLabIntegrationConfigSchema.parse(
            context.integration.config,
        );
        const credential = GitLabCredentialSchema.parse({
            authType: 'pat_bearer',
            accessToken: token,
            refreshToken: null,
            expiresAt: null,
            scopes: null,
            accountId: null,
        });
        const user = await this.api.create(
            config,
            credential,
            context.host,
            context.signal,
        ).currentUser();
        return {
            ...credential,
            accountId: user.username,
        };
    }

    async resolveRepositoryAuth(
        rawRequest: unknown,
        context: SproutBoundIntegrationInvocationContext<
            z.infer<typeof GitLabIntegrationConfigSchema>,
            z.infer<typeof GitLabCredentialSchema>
        >,
    ) {
        const request = SproutRepositoryAuthRequestSchema.parse(rawRequest);
        const config = GitLabIntegrationConfigSchema.parse(
            context.integration.config,
        );
        const credential = GitLabCredentialSchema.parse(
            context.integration.credential,
        );
        const baseUrl = config.baseUrl.replace(/\/+$/u, '');
        const repository = normalizeRepository(
            request.repositoryUrl,
            baseUrl,
        );
        const canonicalUrl =
            `${baseUrl}/${repository.replace(/\.git$/iu, '')}.git`;
        if (request.repositoryUrl !== canonicalUrl) {
            throw new TypeError(
                'GitLab repository auth requires the exact canonical repository URL.',
            );
        }
        const commitIdentity = request.purpose === 'commit'
            ? await this.api.create(config, credential, context.host, context.signal).commitIdentity()
            : undefined;
        return SproutRepositoryAuthResultSchema.parse({
            ...(commitIdentity === undefined ? {} : {commitIdentity}),
            kind: 'git_http',
            username: 'oauth2',
            password: credential.accessToken,
        });
    }
}
