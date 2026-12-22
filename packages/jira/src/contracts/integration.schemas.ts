import {
    z,
    type SproutWebhookContext,
} from '@sprout/sdk/package';

const HTTP_CAPABILITY = 'integration.http';
const HTTP_OPERATION = 'request';

const HttpBaseUrlSchema = z.url().superRefine((value, context) => {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol)) {
        context.addIssue({code: 'custom', message: 'Jira URL must use HTTP or HTTPS.'});
    }
    if (url.username || url.password) {
        context.addIssue({code: 'custom', message: 'Jira URL cannot contain credentials.'});
    }
    if (url.search || url.hash) {
        context.addIssue({code: 'custom', message: 'Jira URL cannot contain a query or fragment.'});
    }
});
const OptionalSecretSchema = z.string().trim().max(16_384).default('');
const JiraConfigSchema = z.object({
    url: HttpBaseUrlSchema,
    oauthClientId: z.string().trim().max(2048).default(''),
    oauthClientSecret: OptionalSecretSchema,
    oauthScopes: z.array(z.string().trim().min(1).max(512)).max(100).default([]),
    webhookToken: OptionalSecretSchema,
    httpTimeoutMs: z.number().int().min(1_000).max(120_000).default(30_000),
}).strict().superRefine((value, context) => {
    if (Boolean(value.oauthClientId) !== Boolean(value.oauthClientSecret)) {
        context.addIssue({
            code: 'custom',
            message: 'Jira oauthClientId and oauthClientSecret must be configured together.',
        });
    }
});
const JiraCredentialSchema = z.object({
    authType: z.enum(['oauth', 'pat_bearer', 'pat_basic']),
    accessToken: z.string().min(1).max(65_536),
    refreshToken: z.string().max(65_536).nullable(),
    expiresAt: z.iso.datetime().nullable(),
    accountId: z.string().max(2048).nullable(),
    scopes: z.string().max(16_384).nullable(),
}).strict();
const HttpResponseSchema = z.object({
    status: z.number().int().min(100).max(599),
    headers: z.record(z.string(), z.string()),
    body: z.string(),
}).strict();

type JiraConfig = z.infer<typeof JiraConfigSchema>;
type JiraCredential = z.infer<typeof JiraCredentialSchema>;
type JiraWebhookInvocationContext = SproutWebhookContext;

export {
    HTTP_CAPABILITY,
    HTTP_OPERATION,
    HttpResponseSchema,
    JiraConfigSchema,
    JiraCredentialSchema,
};

export type {
    JiraConfig,
    JiraCredential,
    JiraWebhookInvocationContext,
};
