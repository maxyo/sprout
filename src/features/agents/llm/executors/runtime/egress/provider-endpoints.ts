import {z} from 'zod';
import type {LlmProvider} from '../../../contracts/provider';
import type {ExternalMcpServerConfig} from '../../../../../../shared/contracts/app.types';
import {
    EgressRuleSchema,
    classifyEgressHost,
    normalizeEgressRules,
    type EgressRule,
} from './egress-policy.schema';

// The CLIs talk to these hosts directly; the agent author never declares them, so the engine
// injects them on top of the reduced allow list. Anthropic telemetry hosts are absent
// because restricted mode also sets CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1.
export const DEFAULT_PROVIDER_EGRESS_ENDPOINTS: Readonly<Record<LlmProvider, readonly string[]>> = {
    claude: ['api.anthropic.com'],
    codex: ['api.openai.com'],
};

export const ProviderEgressEndpointOverridesSchema = z.object({
    claude: z.array(EgressRuleSchema).min(1).max(16).optional(),
    codex: z.array(EgressRuleSchema).min(1).max(16).optional(),
}).strict();

export type ProviderEgressEndpointOverrides = z.infer<typeof ProviderEgressEndpointOverridesSchema>;

export function parseProviderEgressEndpointOverrides(value: unknown): ProviderEgressEndpointOverrides {
    const result = ProviderEgressEndpointOverridesSchema.safeParse(value);
    if (!result.success) {
        throw new Error('Invalid provider egress endpoint overrides; unsupported host or port requested.');
    }
    return result.data;
}

function hostRule(host: string): EgressRule {
    return {host: host.toLowerCase(), ports: [443]};
}

// `noProxyHosts` uses the curl vocabulary, where a leading dot means "and every subdomain".
// Anything that still is not a legal egress host is dropped rather than silently kept as a
// rule that can never match.
function toEgressHost(value: string): string | null {
    const normalized = value.trim().toLowerCase().replace(/:\d+$/, '');
    if (!normalized) return null;
    const candidate = normalized.startsWith('.') ? `*${normalized}` : normalized;
    return classifyEgressHost(candidate) === null ? null : candidate;
}

function hostnameOf(url: string): string | null {
    const trimmed = url.trim();
    if (!trimmed) return null;
    try {
        const {hostname} = new URL(trimmed);
        return hostname ? hostname.toLowerCase() : null;
    } catch {
        return null;
    }
}

// An override REPLACES the defaults for that provider so ops can drop a stale host without a
// release. It cannot be merged, or a moved endpoint would keep the dead one alive forever.
export function resolveProviderEgressEndpoints(
    provider: LlmProvider,
    options: {codexApiBaseUrl?: string; overrides?: ProviderEgressEndpointOverrides},
): EgressRule[] {
    const override = options.overrides?.[provider];
    if (override && override.length > 0) return normalizeEgressRules(override);
    const hosts = [...DEFAULT_PROVIDER_EGRESS_ENDPOINTS[provider]];
    if (provider === 'codex') {
        const apiHost = hostnameOf(options.codexApiBaseUrl ?? '');
        if (apiHost) hosts.unshift(apiHost);
    }
    return normalizeEgressRules(hosts.map(hostRule));
}

// Hosts the runtime itself needs regardless of provider: the npm registries already derived
// from the configured .npmrc, and any external MCP server. The git remote is deliberately not
// here: its address belongs to a per-user integration connection, not to host configuration,
// so a restricted deployment lists its own SCM hosts in `llm.runtimePolicy.network.allow`.
export function resolveInfrastructureEgressEndpoints(runtime: {
    noProxyHosts?: readonly string[];
    mcpServers?: readonly ExternalMcpServerConfig[];
}): EgressRule[] {
    const hosts = new Set<string>();
    for (const host of runtime.noProxyHosts ?? []) {
        const candidate = toEgressHost(host);
        if (candidate && candidate !== 'localhost' && candidate !== '127.0.0.1') hosts.add(candidate);
    }
    for (const server of runtime.mcpServers ?? []) {
        const mcpHost = hostnameOf(server.url);
        if (mcpHost) hosts.add(mcpHost);
    }
    return normalizeEgressRules([...hosts].map(hostRule));
}
