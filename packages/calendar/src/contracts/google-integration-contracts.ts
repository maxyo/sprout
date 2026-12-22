import {z} from '@sprout/sdk/package';

const GoogleCalendarConfigSchema = z.object({
    apiBaseUrl: z.string()
        .trim()
        .pipe(z.literal('https://www.googleapis.com'))
        .default('https://www.googleapis.com'),
    clientId: z.string().trim().min(1),
    clientSecret: z.string().trim().min(1),
    scopes: z.array(z.string().trim().min(1)).min(1),
    httpTimeoutMs: z.number().int().min(1_000).max(600_000).default(30_000),
}).strict();

const GoogleCredentialSchema = z.object({
    authType: z.literal('oauth'),
    accessToken: z.string().trim().min(1),
    refreshToken: z.string().trim().min(1).nullable(),
    expiresAt: z.iso.datetime({offset: true}).nullable(),
    accountId: z.string().trim().min(1).nullable(),
    scopes: z.string().trim().min(1).nullable(),
}).strict();

type GoogleCalendarConfig = z.output<typeof GoogleCalendarConfigSchema>;
type GoogleCredential = z.output<typeof GoogleCredentialSchema>;

export {
    GoogleCalendarConfigSchema,
    GoogleCredentialSchema,
};

export type {GoogleCalendarConfig, GoogleCredential};
