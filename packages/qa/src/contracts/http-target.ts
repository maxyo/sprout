import {z} from '@sprout/sdk/package';

/**
 * The system under test, as one connection.
 *
 * A base URL here is not decoration: `assertAllowedOrigin` in the host HTTP
 * capability builds its destination allow-list by walking the *validated,
 * secret-stripped* connection config for URL strings. An origin that is not
 * reachable from this object cannot be reached at all.
 */
const HttpUrlSchema = z.string()
    .trim()
    .min(1)
    .max(2_048)
    .superRefine((value, context) => {
        let url: URL;
        try {
            url = new URL(value);
        } catch {
            context.addIssue({code: 'custom', message: 'must be an absolute URL'});
            return;
        }
        if (url.protocol !== 'http:' && url.protocol !== 'https:') {
            context.addIssue({code: 'custom', message: 'must use http or https'});
        }
        if (url.username.length > 0 || url.password.length > 0) {
            context.addIssue({code: 'custom', message: 'must not embed credentials'});
        }
        if (url.hash.length > 0) {
            context.addIssue({
                code: 'custom',
                message: 'must not carry a fragment',
            });
        }
    });

const TargetUrlSchema = HttpUrlSchema.superRefine((value, context) => {
        const url = new URL(value);
        if (url.search.length > 0) {
            context.addIssue({code: 'custom', message: 'must not carry a query string'});
        }
        if (url.pathname.endsWith('/') && url.pathname !== '/') {
            context.addIssue({code: 'custom', message: 'must not end with a slash'});
        }
    })
    .describe('Absolute base URL of the system under test, without a trailing slash.');

export const HttpTargetConfigSchema = z.object({
    label: z.string().trim().min(1).max(128)
        .describe('How this target is named in reports, for example "staging / order-api".'),
    /**
     * `production` is deliberately absent. A manual-test run drives real traffic
     * including writes, and a connection alone should not be able to point it at
     * production.
     */
    environment: z.enum(['sandbox', 'dev', 'staging', 'preprod'])
        .describe('Which non-production environment this connection points at.'),
    swaggerUrl: HttpUrlSchema
        .describe('Public JSON or YAML Swagger/OpenAPI document URL.'),
    targetUrl: TargetUrlSchema,
    httpTimeoutMs: z.number().int().min(1_000).max(30_000).default(15_000)
        .describe('Per-request timeout in milliseconds.'),
}).strict();

export const HttpTargetBootstrapConfigSchema = z.object({
    swaggerUrl: HttpUrlSchema.describe('Public JSON or YAML Swagger/OpenAPI document URL.'),
}).strict();

/**
 * The shape is fixed by the host: `integrationInvocation` materialises exactly
 * these fields before handing them to the package, so a connection carries one
 * secret and no more.
 */
export const HttpTargetCredentialSchema = z.object({
    authType: z.literal('pat_bearer'),
    accessToken: z.string().min(1).max(8_192),
    refreshToken: z.null(),
    expiresAt: z.null(),
    accountId: z.string().nullable(),
    scopes: z.string().nullable(),
}).strict();

export type HttpTargetConfig = z.infer<typeof HttpTargetConfigSchema>;
export type HttpTargetCredential = z.infer<typeof HttpTargetCredentialSchema>;

/**
 * Longest matching base URL for a request, or null when the request escapes
 * every one of them. The host only guards the *origin*; this narrows it to the
 * declared path prefix, which is a package guarantee rather than a host one.
 */
export function resolveTargetUrl(config: HttpTargetConfig, operationPath: string): string {
    const base = config.targetUrl.endsWith('/')
        ? config.targetUrl.slice(0, -1)
        : config.targetUrl;
    const path = operationPath.startsWith('/') ? operationPath : `/${operationPath}`;
    const resolved = new URL(`${base}${path}`).toString().replace(/\/$/u, '');
    if (resolved !== base && !resolved.startsWith(`${base}/`)) {
        throw new TypeError('OpenAPI operation path escapes the configured target URL.');
    }
    return resolved;
}
