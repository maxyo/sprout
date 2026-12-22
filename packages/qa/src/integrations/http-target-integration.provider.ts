import {Injectable} from '@nestjs/common';
import {
    PackageIntegration,
    SPROUT_INTEGRATION_HTTP_CAPABILITY,
    SPROUT_INTEGRATION_HTTP_OPERATION,
    SproutIntegrationHttpRequestSchema,
    SproutIntegrationHttpResponseSchema,
    type SproutIntegrationConnector,
    type SproutIntegrationConnectorContext,
    type SproutIntegrationTokenCredential,
    type SproutIntegrationSetupPreparation,
} from '@sprout/sdk/package';
import {
    HttpTargetBootstrapConfigSchema,
    HttpTargetConfigSchema,
    HttpTargetCredentialSchema,
    type HttpTargetConfig,
    type HttpTargetCredential,
} from '../contracts/http-target';
import {OpenApiCatalogService} from './openapi-catalog.service';

@PackageIntegration({
    id: 'http-target',
    label: 'HTTP test target',
    order: 90,
    capabilities: {pat: true},
    config: HttpTargetConfigSchema,
    credential: HttpTargetCredentialSchema,
    credentialSchemaVersion: 2,
    /**
     * Deliberately empty, and it must stay that way. The host derives its
     * destination allow-list by walking this config after stripping the fields
     * named here — so listing `swaggerUrl` or `targetUrl` would silently make
     * the validated destinations unavailable to the host HTTP capability.
     */
    configSecretFields: [],
    credentialSecretFields: ['accessToken'],
})
@Injectable()
export class HttpTargetIntegrationProvider implements SproutIntegrationConnector<
    HttpTargetConfig,
    HttpTargetCredential
> {
    constructor(private readonly openapi: OpenApiCatalogService) {}

    getSetupBootstrapConfigPaths(): readonly string[] {
        return ['swaggerUrl'];
    }

    async prepareSetup(
        input: Readonly<Record<string, unknown>>,
        context: SproutIntegrationConnectorContext<Readonly<Record<string, unknown>>>,
    ): Promise<SproutIntegrationSetupPreparation> {
        const {swaggerUrl} = HttpTargetBootstrapConfigSchema.parse(input);
        const catalog = await this.openapi.loadFromSwagger(swaggerUrl, 15_000, context.host);
        const bearer = catalog.securitySchemes.find((candidate) =>
            candidate.type.toLowerCase() === 'http'
            && candidate.scheme?.toLowerCase() === 'bearer'
        );
        if (bearer === undefined) {
            const declared = catalog.securitySchemes.map(({name, type, scheme}) =>
                `${name} (${scheme ?? type})`
            ).join(', ');
            throw new Error(
                declared.length === 0
                    ? 'Swagger не объявляет Bearer authentication в securitySchemes.'
                    : `Swagger не объявляет Bearer authentication; найдены: ${declared}.`,
            );
        }
        const targetUrl = catalog.servers[0] ?? new URL(swaggerUrl).origin;
        const environment = inferEnvironment([swaggerUrl, targetUrl, catalog.title].join(' '));
        const label = catalog.title.trim() || new URL(targetUrl).hostname;
        return {
            config: HttpTargetConfigSchema.parse({
                label,
                environment,
                swaggerUrl,
                targetUrl,
                httpTimeoutMs: 15_000,
            }),
            editableConfigPaths: ['environment'],
            connectionAlias: connectionAlias(label),
            patHints: {
                providerLabel: label,
                requiresEmail: false,
                tokenPlaceholder: bearer.bearerFormat === null
                    ? '<Bearer token>'
                    : `<${bearer.bearerFormat} token>`,
                instructions: `Swagger объявляет Bearer-схему "${bearer.name}"`
                    + (bearer.bearerFormat === null ? '.' : ` формата ${bearer.bearerFormat}.`)
                    + ' Введи токен для выбранного непроизводственного окружения.',
            },
        };
    }

    isPatAvailable(
        {integration}: SproutIntegrationConnectorContext<HttpTargetConfig>,
    ): boolean {
        return HttpTargetConfigSchema.safeParse(integration.config).success;
    }

    getPatHints(
        {integration}: SproutIntegrationConnectorContext<HttpTargetConfig>,
    ) {
        const parsed = HttpTargetConfigSchema.safeParse(integration.config);
        const label = parsed.success ? parsed.data.label : 'the target system';
        return {
            providerLabel: 'HTTP test target',
            requiresEmail: false,
            tokenPlaceholder: '<test-environment token>',
            instructions: `Выдай токен, которым тестировщик обращается к ${label}. `
                + 'Права должны соответствовать тому, что сессии разрешено делать: '
                + 'для read-only запусков используй токен только на чтение, а '
                + 'writesEnabled оставь выключенным.',
        };
    }

    /**
     * An arbitrary service has no universal "who am I" endpoint, so this proves
     * only what it can: that the first base URL answers and does not reject the
     * token outright. Anything more specific would be a guess about a system
     * this package knows nothing about.
     */
    async validatePat(
        input: string,
        context: SproutIntegrationConnectorContext<HttpTargetConfig>,
    ): Promise<SproutIntegrationTokenCredential> {
        const token = input.trim();
        if (token.length === 0) throw new Error('Пустой токен.');
        const config = HttpTargetConfigSchema.parse(context.integration.config);
        await this.openapi.load(config, context.host);
        const response = SproutIntegrationHttpResponseSchema.parse(
            await context.host.invoke({
                capability: SPROUT_INTEGRATION_HTTP_CAPABILITY,
                operation: SPROUT_INTEGRATION_HTTP_OPERATION,
                input: SproutIntegrationHttpRequestSchema.parse({
                    url: config.targetUrl,
                    method: 'GET',
                    headers: {Authorization: `Bearer ${token}`},
                    timeoutMs: config.httpTimeoutMs,
                }),
            }),
        );
        if (response.status === 401) {
            throw new Error(`${config.targetUrl} вернул 401 — токен неверный или отозван.`);
        }
        if (response.status === 403) {
            throw new Error(`${config.targetUrl} вернул 403 — токену не хватает прав.`);
        }
        if (response.status >= 500) {
            throw new Error(`${config.targetUrl} вернул HTTP ${response.status} — стенд недоступен.`);
        }
        // Any other status means the host answered and did not reject the
        // token; a 404 on the bare base URL is normal for an API.
        return {
            authType: 'pat_bearer',
            accessToken: token,
            refreshToken: null,
            expiresAt: null,
            scopes: null,
            accountId: null,
        };
    }
}

function inferEnvironment(value: string): HttpTargetConfig['environment'] {
    const normalized = value.toLowerCase();
    if (/preprod|pre-prod|uat/u.test(normalized)) return 'preprod';
    if (/sandbox|sand-box/u.test(normalized)) return 'sandbox';
    if (/stage|staging/u.test(normalized)) return 'staging';
    return 'dev';
}

function connectionAlias(value: string): string {
    const normalized = value.normalize('NFKD')
        .replace(/[^A-Za-z0-9 ._-]+/gu, '-')
        .replace(/^[^A-Za-z0-9]+/u, '')
        .slice(0, 80);
    return normalized || 'http-target';
}
