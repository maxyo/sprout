import {Injectable, Logger} from '@nestjs/common';
import type {IntegrationProviderId as IntegrationProvider} from '@sprout/sdk';
import {AppConfig} from '../../../platform/config/app.config';
import type {
    IntegrationOAuthConfig,
    IntegrationStartAuthResult,
    IntegrationTokenSet,
} from './integration-oauth.types';
import type {IntegrationConnectorConfig} from '../../integrations/core';
import {generateState} from './oauth-state.utils';
import {createProxyDispatcher} from '../../../shared/utils/http-proxy';
import type {Dispatcher} from 'undici';
import {describeError} from '../../../shared/utils/error-format';
import {trimTrailingSlash} from '../../../shared/utils/string.utils';
import {buildOAuthAuthorizationUrl, postOAuthForm, resolveExpiresAt} from './oauth-http.utils';
import {IntegrationRegistryService} from '../../integrations/core';
import {OAuthTokenError} from './oauth-token-error';

@Injectable()
export class IntegrationOAuthService {
    private readonly logger = new Logger(IntegrationOAuthService.name);
    private readonly proxyDispatcher: Dispatcher | undefined;

    constructor(
        private readonly configService: AppConfig,
        private readonly registry: IntegrationRegistryService,
    ) {
        this.proxyDispatcher = createProxyDispatcher(configService.proxyUrl);
    }

    private dispatcherFor(config: IntegrationOAuthConfig): Dispatcher | undefined {
        return config.useProxy ? this.proxyDispatcher : undefined;
    }

    isProviderConfigured(
        provider: IntegrationProvider,
        integrationConfig: IntegrationConnectorConfig,
    ): boolean {
        return this.getRuntimeConfig(provider, integrationConfig) !== null;
    }

    buildAuthUrl(
        provider: IntegrationProvider,
        state: string,
        integrationConfig: IntegrationConnectorConfig,
    ): IntegrationStartAuthResult {
        const config = this.requireRuntimeConfig(provider, integrationConfig);
        const params: Record<string, string> = {
            client_id: config.clientId,
            redirect_uri: config.redirectUri,
            response_type: 'code',
            scope: config.scopes.join(' '),
            state,
            ...(config.authorizationParams ?? {}),
        };
        return {
            provider,
            authUrl: buildOAuthAuthorizationUrl(config.authorizeUrl, params),
            state,
        };
    }

    newState(): string {
        return generateState();
    }

    async exchangeCode(
        provider: IntegrationProvider,
        code: string,
        integrationConfig: IntegrationConnectorConfig,
    ): Promise<IntegrationTokenSet> {
        const config = this.requireRuntimeConfig(provider, integrationConfig);
        const body: Record<string, string> = {
            grant_type: 'authorization_code',
            code,
            redirect_uri: config.redirectUri,
        };
        const tokens = await this.requestToken(config, body);
        return this.enrichWithAccountInfo(config, tokens);
    }

    async refreshToken(
        provider: IntegrationProvider,
        refreshToken: string,
        integrationConfig: IntegrationConnectorConfig,
    ): Promise<IntegrationTokenSet> {
        const config = this.requireRuntimeConfig(provider, integrationConfig);
        const body: Record<string, string> = {
            grant_type: 'refresh_token',
            refresh_token: refreshToken,
        };
        return this.requestToken(config, body);
    }

    private getRuntimeConfig(
        provider: IntegrationProvider,
        integrationConfig: IntegrationConnectorConfig,
    ): IntegrationOAuthConfig | null {
        const redirectBase = this.configService.oauthRedirectBaseUrl;
        if (!redirectBase) {
            return null;
        }
        const redirectUri = buildRedirectUri(redirectBase);
        return this.registry.getConnector(provider)?.getOAuthConfig?.(
            redirectUri,
            integrationConfig,
        ) ?? null;
    }

    private requireRuntimeConfig(
        provider: IntegrationProvider,
        integrationConfig: IntegrationConnectorConfig,
    ): IntegrationOAuthConfig {
        const config = this.getRuntimeConfig(provider, integrationConfig);
        if (!config) {
            throw new Error(`${provider} OAuth is not configured.`);
        }
        return config;
    }

    private async requestToken(
        config: IntegrationOAuthConfig,
        body: Record<string, string>,
    ): Promise<IntegrationTokenSet> {
        const payload: Record<string, string> = {...body};
        const extraHeaders: Record<string, string> = {};
        if (config.tokenAuth === 'basic') {
            extraHeaders.Authorization = `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString('base64')}`;
        } else {
            payload.client_id = config.clientId;
            payload.client_secret = config.clientSecret;
        }

        const parsed = await postOAuthForm(config.tokenUrl, payload, {
            dispatcher: this.dispatcherFor(config),
            extraHeaders,
            providerLabel: `${config.provider} OAuth`,
        });
        if (parsed.error) {
            const errorCode = typeof parsed.error === 'string' ? parsed.error : 'unknown_error';
            const errorDesc = typeof parsed.error_description === 'string' ? parsed.error_description : '';
            throw new OAuthTokenError(
                errorCode,
                `${config.provider} OAuth error: ${errorCode} ${errorDesc}`.trim(),
            );
        }
        const accessToken = typeof parsed.access_token === 'string' ? parsed.access_token : '';
        if (!accessToken) {
            throw new Error(`${config.provider} OAuth response missing access_token`);
        }
        const refreshToken = typeof parsed.refresh_token === 'string' ? parsed.refresh_token : null;
        const expiresAt = resolveExpiresAt(parsed);
        const scope = typeof parsed.scope === 'string' ? parsed.scope : null;
        return {accessToken, refreshToken, expiresAt, scope, accountId: null};
    }

    private async enrichWithAccountInfo(
        config: IntegrationOAuthConfig,
        tokens: IntegrationTokenSet,
    ): Promise<IntegrationTokenSet> {
        if (!config.accountInfoUrl || !config.accountIdField) return tokens;
        try {
            const response = await fetch(config.accountInfoUrl, {
                headers: {
                    Authorization: `Bearer ${tokens.accessToken}`,
                    Accept: 'application/json',
                    'User-Agent': 'sprout/1.0',
                },
                dispatcher: this.dispatcherFor(config),
            } as RequestInit);
            if (!response.ok) {
                this.logger.warn(
                    `Account info fetch for ${config.provider} failed: HTTP ${response.status}`,
                );
                return tokens;
            }
            const payload = (await response.json()) as unknown;
            const accountId = extractAccountId(payload, config.accountIdField);
            if (accountId) {
                return {...tokens, accountId};
            }
        } catch (error) {
            this.logger.warn(
                `Account info fetch for ${config.provider} (${config.accountInfoUrl}) failed: ${describeError(error)}`,
            );
        }
        return tokens;
    }
}

function buildRedirectUri(baseUrl: string): string {
    const trimmed = trimTrailingSlash(baseUrl);
    return `${trimmed}/auth/integrations/callback`;
}

function extractAccountId(payload: unknown, field: string): string | null {
    if (Array.isArray(payload)) {
        const first: unknown = payload[0];
        if (first && typeof first === 'object') {
            const value = (first as Record<string, unknown>)[field];
            if (typeof value === 'string' && value.trim().length > 0) return value.trim();
        }
        return null;
    }
    if (payload && typeof payload === 'object') {
        const value = (payload as Record<string, unknown>)[field];
        if (typeof value === 'string' && value.trim().length > 0) return value.trim();
        if (typeof value === 'number') return String(value);
    }
    return null;
}
