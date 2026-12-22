import {isIP} from 'node:net';
import {z} from 'zod';
import type {ApprovalLevel} from '@sprout/sdk';

export const ExternalMcpServerIdSchema = z.string()
    .min(1)
    .max(48)
    .regex(/^[a-z][a-z0-9_-]*$/);

export const DEFAULT_EXTERNAL_MCP_TIMEOUT_MS = 30_000;

export const ExternalMcpCredentialSourceSchema = z.enum(['none', 'config', 'user', 'team']);

export const ExternalMcpCredentialSelectorSchema = z.object({
    source: ExternalMcpCredentialSourceSchema.default('none'),
    alias: z.string().min(1).max(80).regex(/^[a-z][a-z0-9._:-]*$/).optional(),
    scope: z.string().min(1).max(120).regex(/^[a-z][a-z0-9._:/*-]*$/).optional(),
    fallback: z.enum(['none', 'user']).default('none'),
}).strict().superRefine((value, ctx) => {
    if (value.source === 'config' && (value.alias || value.scope || value.fallback === 'user')) {
        ctx.addIssue({
            code: 'custom',
            path: ['source'],
            message: 'config credentials cannot include team alias, scope or user fallback',
        });
    }
    if (value.source === 'user' && (value.alias || value.scope)) {
        ctx.addIssue({
            code: 'custom',
            path: ['source'],
            message: 'user credentials cannot include team alias or scope',
        });
    }
    if (value.source === 'team' && !value.alias && !value.scope) {
        ctx.addIssue({
            code: 'custom',
            path: ['alias'],
            message: 'team credentials require alias or scope',
        });
    }
    if (value.source === 'none' && (value.alias || value.scope || value.fallback === 'user')) {
        ctx.addIssue({
            code: 'custom',
            path: ['source'],
            message: 'credential selector fields require a credential source',
        });
    }
});

export const ExternalMcpToolPolicySchema = z.object({
    allow: z.array(z.string().min(1)).default([]),
    deny: z.array(z.string().min(1)).default([]),
}).strict().default({allow: [], deny: []});

export const ExternalMcpServerConfigSchema = z.object({
    id: ExternalMcpServerIdSchema,
    label: z.string().min(1).max(120).optional(),
    enabled: z.boolean().default(true),
    transport: z.literal('http').default('http'),
    url: z.url(),
    scope: z.enum(['user', 'team']).default('team'),
    ownerUserIds: z.array(z.string().min(1)).default([]),
    allowedUsers: z.array(z.string().min(1)).default([]),
    allowedAgents: z.array(z.string().min(1)).default([]),
    allowedWorkflows: z.array(z.string().min(1)).default([]),
    scopes: z.array(z.string().min(1).max(120)).default([]),
    credentials: ExternalMcpCredentialSelectorSchema.default({source: 'none', fallback: 'none'}),
    tools: ExternalMcpToolPolicySchema,
    defaultApproval: z.enum(['none', 'normal', 'critical']).default('normal'),
    highRiskToolNames: z.array(z.string().min(1)).default([]),
    allowPrivateNetwork: z.boolean().default(false),
    allowHttp: z.boolean().default(false),
    timeoutMs: z.number().int().min(1000).max(600000).default(DEFAULT_EXTERNAL_MCP_TIMEOUT_MS),
    maxResponseBytes: z.number().int().min(1024).max(1048576).default(65536),
    redaction: z.object({
        input: z.array(z.string().min(1)).default([]),
        output: z.array(z.string().min(1)).default([]),
    }).strict().default({input: [], output: []}),
}).strict().superRefine((value, ctx) => {
    let parsedUrl: URL;
    try {
        parsedUrl = new URL(value.url);
    } catch {
        ctx.addIssue({code: 'custom', path: ['url'], message: 'url must be a valid URL'});
        return;
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        ctx.addIssue({code: 'custom', path: ['url'], message: 'external MCP transport only supports http(s) URLs'});
    }
    if (parsedUrl.protocol === 'http:' && !value.allowHttp) {
        ctx.addIssue({code: 'custom', path: ['url'], message: 'http URLs require allowHttp=true'});
    }
    if (parsedUrl.username || parsedUrl.password) {
        ctx.addIssue({code: 'custom', path: ['url'], message: 'credentials must not be embedded in the MCP URL'});
    }
    if (parsedUrl.hash) {
        ctx.addIssue({code: 'custom', path: ['url'], message: 'URL fragments are not sent over HTTP and are not allowed'});
    }
    if (!value.allowPrivateNetwork && isPrivateNetworkHost(parsedUrl.hostname)) {
        ctx.addIssue({code: 'custom', path: ['url'], message: 'private or localhost endpoints require allowPrivateNetwork=true'});
    }
    if (value.scope === 'user' && value.ownerUserIds.length === 0 && value.allowedUsers.length === 0) {
        ctx.addIssue({code: 'custom', path: ['ownerUserIds'], message: 'user-scoped external MCP servers require ownerUserIds or allowedUsers'});
    }
});

export const ExternalMcpServerConfigListSchema = z.array(ExternalMcpServerConfigSchema);

export const ExternalMcpConfigCredentialSchema = z.discriminatedUnion('type', [
    z.object({
        type: z.literal('bearer'),
        token: z.string().min(1),
    }).strict(),
    z.object({
        type: z.literal('header'),
        headerName: z.string().min(1).max(120).regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/),
        value: z.string().min(1),
    }).strict(),
]);

export const ExternalMcpCredentialMapSchema = z.record(ExternalMcpServerIdSchema, ExternalMcpConfigCredentialSchema);

export type ExternalMcpServerConfig = z.infer<typeof ExternalMcpServerConfigSchema>;
export type ExternalMcpConfigCredential = z.infer<typeof ExternalMcpConfigCredentialSchema>;
export type ExternalMcpCredentialMap = z.infer<typeof ExternalMcpCredentialMapSchema>;

export function parseExternalMcpServers(value: string): ExternalMcpServerConfig[] {
    const parsed: unknown = value.trim().length === 0 ? [] : JSON.parse(value);
    return ExternalMcpServerConfigListSchema.parse(parsed);
}

export function parseExternalMcpCredentials(value: string): ExternalMcpCredentialMap {
    const parsed: unknown = value.trim().length === 0 ? {} : JSON.parse(value);
    return ExternalMcpCredentialMapSchema.parse(parsed);
}

export function approvalForExternalTool(
    server: ExternalMcpServerConfig,
    remoteToolName: string,
    readOnlyHint: boolean,
): ApprovalLevel | undefined {
    if (server.highRiskToolNames.includes(remoteToolName)) return 'critical';
    if (server.defaultApproval === 'critical') return 'critical';
    if (server.defaultApproval === 'normal') return readOnlyHint ? undefined : 'normal';
    return undefined;
}

export function externalProviderId(serverId: string): `mcp:${string}` {
    return `mcp:${serverId}`;
}

export function isPrivateNetworkHost(hostname: string): boolean {
    const host = hostname.toLowerCase().replace(/^\[(.*)]$/, '$1');
    const mappedIpv4 = ipv4FromMappedIpv6(host);
    if (host === 'localhost' || host.endsWith('.localhost')) return true;
    if (isPrivateIpv4(host)) return true;
    if (mappedIpv4 && isPrivateIpv4(mappedIpv4)) return true;
    if (isIP(host) !== 6) return false;
    if (host === '::' || host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
    if (host.startsWith('fc') || host.startsWith('fd')) return true;
    return /^fe[89ab]/.test(host);
}

function ipv4FromMappedIpv6(host: string): string | null {
    if (isIP(host) !== 6) return null;
    const words = parseIpv6Words(host);
    if (!words) return null;
    const isMapped = words[0] === 0
        && words[1] === 0
        && words[2] === 0
        && words[3] === 0
        && words[4] === 0
        && words[5] === 0xffff;
    if (!isMapped) return null;
    return [
        words[6] >> 8,
        words[6] & 0xff,
        words[7] >> 8,
        words[7] & 0xff,
    ].join('.');
}

function parseIpv6Words(host: string): number[] | null {
    const normalized = normalizeEmbeddedIpv4(host);
    const compressionParts = normalized.split('::');
    if (compressionParts.length > 2) return null;
    const [leftPart = '', rightPart = ''] = compressionParts;
    const left = parseIpv6Part(leftPart);
    const right = parseIpv6Part(rightPart);
    if (!left || !right) return null;
    if (compressionParts.length === 1) return left.length === 8 ? left : null;
    const fillLength = 8 - left.length - right.length;
    if (fillLength < 1) return null;
    return [...left, ...Array.from({length: fillLength}, () => 0), ...right];
}

function normalizeEmbeddedIpv4(host: string): string {
    const lastColon = host.lastIndexOf(':');
    const tail = host.slice(lastColon + 1);
    if (lastColon < 0 || isIP(tail) !== 4) return host;
    const octets = tail.split('.').map((part) => Number(part));
    return [
        host.slice(0, lastColon),
        ((octets[0] << 8) | octets[1]).toString(16),
        ((octets[2] << 8) | octets[3]).toString(16),
    ].join(':');
}

function parseIpv6Part(value: string): number[] | null {
    if (value.length === 0) return [];
    const words: number[] = [];
    for (const part of value.split(':')) {
        if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
        words.push(Number.parseInt(part, 16));
    }
    return words;
}

function isPrivateIpv4(host: string): boolean {
    if (isIP(host) !== 4) return false;
    const octets = host.split('.').map((part) => Number(part));
    const [first, second] = octets;
    if (first === 0 || first === 10 || first === 127) return true;
    if (first === 169 && second === 254) return true;
    if (first === 172 && second >= 16 && second <= 31) return true;
    if (first === 192 && second === 168) return true;
    return false;
}
