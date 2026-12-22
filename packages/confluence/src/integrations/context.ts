import {
    z,
    type SproutMutationToolContext,
    type SproutToolContext,
} from '@sprout/sdk/package';

export const HttpBaseUrlSchema = z.url().superRefine((value, context) => {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol)) {
        context.addIssue({
            code: 'custom',
            message: 'Confluence baseUrl must use HTTP or HTTPS.',
        });
    }
    if (url.username || url.password) {
        context.addIssue({
            code: 'custom',
            message: 'Confluence baseUrl cannot contain credentials.',
        });
    }
    if (url.search || url.hash) {
        context.addIssue({
            code: 'custom',
            message: 'Confluence baseUrl cannot contain a query or fragment.',
        });
    }
    if (url.pathname !== '/') {
        context.addIssue({
            code: 'custom',
            message: 'Confluence baseUrl must contain only the HTTP origin.',
        });
    }
});

export const ConfluenceConfigSchema = z.object({
    baseUrl: HttpBaseUrlSchema.describe(
        'HTTP origin of the Confluence instance, for example '
        + '"https://example.atlassian.net". Origin only: no path, query or credentials.',
    ),
    httpTimeoutMs: z.number().int().min(1_000).max(600_000).default(30_000).describe(
        'Per-request timeout in milliseconds, 1000-600000.',
    ),
}).strict();

export const ConfluenceCredentialSchema = z.object({
    authType: z.literal('pat_basic').describe(
        'Confluence Cloud accepts only Basic auth built from an email and an API token.',
    ),
    accessToken: z.string()
        .min(3)
        .refine(
            (value) => parseEmailAndToken(value) !== null,
            'Confluence PAT credential must contain email:token.',
        )
        .describe('Secret, stored as "email:api-token".'),
    refreshToken: z.null().describe('Always null: an API token never refreshes.'),
    expiresAt: z.null().describe('Always null: an API token carries no expiry.'),
    accountId: z.string().nullable().describe(
        'Atlassian email the token belongs to, or null when unknown.',
    ),
    scopes: z.string().nullable().describe('Always null: API tokens carry no scope list.'),
}).strict();

export type ConfluenceConfig = z.infer<typeof ConfluenceConfigSchema>;
export type ConfluenceCredential = z.infer<typeof ConfluenceCredentialSchema>;
export type ConfluenceContext = SproutToolContext<
    ConfluenceConfig,
    ConfluenceCredential
>;
export type ConfluenceMutationContext = SproutMutationToolContext<
    ConfluenceConfig,
    ConfluenceCredential
>;
export type PackageContext = ConfluenceContext | ConfluenceMutationContext;
export type UnknownRecord = Record<string, unknown>;
export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';
export type CommentType = 'footer' | 'inline';

export function parseEmailAndToken(input: string): {email: string; token: string} | null {
    const match = input.trim().match(/^([^\s:]+@[^\s:]+)\s*:\s*(\S+)$/u);
    if (match === null) return null;
    const email = match[1];
    const token = match[2];
    return email === undefined || token === undefined ? null : {email, token};
}
