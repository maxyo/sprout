import {z} from '@sprout/sdk/package';

export const RabbitMqConfigSchema = z.object({
    url: z.string().url().refine((value) => {
        const url = new URL(value);
        return url.protocol === 'https:' && !url.username && !url.password
            && !url.search && !url.hash && ['/', '/api', '/api/', ''].includes(url.pathname);
    }, 'Expected an HTTPS RabbitMQ origin or /api URL without credentials.'),
    defaultVhost: z.string().min(1).max(256).default('/'),
    httpCaCertificate: z.string().min(64).max(65536)
        .regex(/^-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----\s*$/u).optional()
        .describe('Trusted PEM CA for this connection only. Certificate and hostname verification remain enabled.'),
    httpTimeoutMs: z.number().int().min(1000).max(120000).default(15000),
    maxResultBytes: z.number().int().min(1024).max(262144).default(32768),
}).strict();

export const RabbitMqCredentialSchema = z.object({
    authType: z.literal('username_password'),
    username: z.string().min(1).max(256).refine((value) => !value.includes(':')),
    password: z.string().min(1).max(16384),
}).strict();

export const RabbitMqPathSchema = z.string().min(6).max(4096).refine((value) => {
    if (!value.startsWith('/api/') || /[?#\\\s]/u.test(value)
        || [...value].some((char) => char.charCodeAt(0) < 32)) return false;
    try {
        let decoded = value;
        for (let i = 0; i < 4; i += 1) {
            if (decoded.split('/').some((part) => part === '.' || part === '..')
                || decoded.includes('\\')) return false;
            const next = decodeURIComponent(decoded);
            if (next === decoded) return true;
            decoded = next;
        }
        return false;
    } catch { return false; }
}, 'Expected a path below /api/ without traversal, query or fragment. Encode vhost/name segments.');

export const RabbitMqReadInputSchema = z.object({
    path: RabbitMqPathSchema.describe('Management API path, for example /api/queues/acme. Encode each resource name separately.'),
    query: z.record(z.string().max(128), z.string().max(4096)).default({})
        .describe('Query parameters. Use page, page_size and columns to keep lists small.'),
}).strict();

export const RabbitMqRequestInputSchema = RabbitMqReadInputSchema.extend({
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])
        .describe('HTTP method. GET here is for legacy operations that can change state.'),
    body: z.record(z.string(), z.unknown()).optional()
        .describe('JSON request body according to the RabbitMQ HTTP API. Omit when unnecessary.'),
}).strict();

export const RabbitMqOutputSchema = z.object({
    status: z.number().int().min(200).max(299),
    defaultVhost: z.string(),
    data: z.string().describe('JSON response with credential fields redacted; may be a truncated preview.'),
    truncated: z.boolean().describe('If true, narrow the request or use pagination before interpreting the result.'),
}).strict();
