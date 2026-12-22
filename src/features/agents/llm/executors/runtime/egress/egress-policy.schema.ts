import {z} from 'zod';

export const EGRESS_DEFAULT_PORTS = [443] as const;
export const EGRESS_MAX_HOST_RULES = 64;
export const EGRESS_MAX_PORTS_PER_RULE = 8;

const DOMAIN_LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?';
const DOMAIN_PATTERN = new RegExp(`^${DOMAIN_LABEL}(?:\\.${DOMAIN_LABEL})*$`);
const WILDCARD_DOMAIN_PATTERN = new RegExp(`^\\*\\.${DOMAIN_LABEL}(?:\\.${DOMAIN_LABEL})*$`);
const IPV4_OCTET = '(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])';
const IPV4_PATTERN = new RegExp(`^${IPV4_OCTET}(?:\\.${IPV4_OCTET}){3}$`);
const IPV4_CIDR_PATTERN = new RegExp(`^${IPV4_OCTET}(?:\\.${IPV4_OCTET}){3}/(?:3[0-2]|[12]?[0-9])$`);

export type EgressHostKind = 'domain' | 'wildcard' | 'ip' | 'cidr';

export function classifyEgressHost(value: string): EgressHostKind | null {
    if (IPV4_PATTERN.test(value)) return 'ip';
    if (IPV4_CIDR_PATTERN.test(value)) return 'cidr';
    if (WILDCARD_DOMAIN_PATTERN.test(value)) return 'wildcard';
    // A bare label such as `localhost` is a valid domain, but an all-numeric
    // string that failed the IPv4 test is a malformed address, not a hostname.
    if (DOMAIN_PATTERN.test(value) && !/^[0-9.]+$/.test(value)) return 'domain';
    return null;
}

const EgressHostSchema = z.string()
    .trim()
    .min(1)
    .max(253)
    .transform((value) => value.toLowerCase())
    .refine((value) => classifyEgressHost(value) !== null,
        'must be a domain, "*.domain" wildcard, IPv4 address, or IPv4 CIDR');

const EgressPortSchema = z.number().int().min(1).max(65535);

export const EgressRuleSchema = z.object({
    host: EgressHostSchema,
    ports: z.array(EgressPortSchema)
        .min(1)
        .max(EGRESS_MAX_PORTS_PER_RULE)
        .default([...EGRESS_DEFAULT_PORTS]),
}).strict();

export const EgressAllowListSchema = z.array(EgressRuleSchema).max(EGRESS_MAX_HOST_RULES);

const RestrictedNetworkShape = {
    mode: z.literal('restricted'),
    allow: EgressAllowListSchema.default([]),
    providerEndpoints: z.boolean().default(true),
    infrastructureEndpoints: z.boolean().default(true),
    approvalExpandable: z.boolean().default(false),
    approvalMaxRules: z.number().int().min(1).max(16).default(4),
} as const;

export const ManagedRuntimeNetworkSchema = z.discriminatedUnion('mode', [
    z.object({mode: z.literal('none')}).strict(),
    z.object({mode: z.literal('open')}).strict(),
    z.object(RestrictedNetworkShape).strict(),
]);

export const DEFAULT_MANAGED_RUNTIME_NETWORK: ManagedRuntimeNetwork = {mode: 'open'};

export type EgressRule = z.infer<typeof EgressRuleSchema>;
export type EgressRuleInput = z.input<typeof EgressRuleSchema>;
export type ManagedRuntimeNetwork = z.infer<typeof ManagedRuntimeNetworkSchema>;
export type ManagedRuntimeNetworkInput = z.input<typeof ManagedRuntimeNetworkSchema>;
export type RestrictedRuntimeNetwork = Extract<ManagedRuntimeNetwork, {mode: 'restricted'}>;

export function normalizeEgressRules(rules: readonly EgressRule[]): EgressRule[] {
    const merged = new Map<string, Set<number>>();
    for (const rule of rules) {
        const host = rule.host.toLowerCase();
        const ports = merged.get(host) ?? new Set<number>();
        for (const port of rule.ports) ports.add(port);
        merged.set(host, ports);
    }
    return [...merged.entries()]
        .map(([host, ports]) => ({host, ports: [...ports].sort((a, b) => a - b)}))
        .sort((a, b) => a.host.localeCompare(b.host));
}

function ipv4ToInt(value: string): number {
    return value.split('.').reduce((acc, octet) => acc * 256 + Number(octet), 0);
}

function cidrRange(value: string): {network: number; mask: number} {
    const [address, prefixText] = value.split('/');
    const prefix = Number(prefixText);
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    return {network: (ipv4ToInt(address) & mask) >>> 0, mask};
}

function hostCoversHost(pattern: string, candidate: string): boolean {
    if (pattern === candidate) return true;
    const patternKind = classifyEgressHost(pattern);
    const candidateKind = classifyEgressHost(candidate);
    if (patternKind === 'wildcard') {
        if (candidateKind !== 'domain' && candidateKind !== 'wildcard') return false;
        // `*.example.com` covers subdomains only, never the apex — otherwise an allow list
        // would silently grant more than it reads as granting.
        const suffix = pattern.slice(1);
        const target = candidateKind === 'wildcard' ? candidate.slice(1) : `.${candidate}`;
        return target.length > suffix.length && target.endsWith(suffix);
    }
    if (patternKind === 'cidr') {
        if (candidateKind === 'ip') {
            const {network, mask} = cidrRange(pattern);
            return ((ipv4ToInt(candidate) & mask) >>> 0) === network;
        }
        if (candidateKind === 'cidr') {
            const outer = cidrRange(pattern);
            const inner = cidrRange(candidate);
            if (inner.mask < outer.mask) return false;
            return ((inner.network & outer.mask) >>> 0) === outer.network;
        }
        return false;
    }
    return false;
}

export function matchesEgressAllowList(
    rules: readonly EgressRule[],
    host: string,
    port: number,
): boolean {
    const normalizedHost = host.trim().toLowerCase();
    if (!normalizedHost) return false;
    return rules.some((rule) => rule.ports.includes(port) && hostCoversHost(rule.host, normalizedHost));
}

export function isEgressAllowListSubset(
    base: readonly EgressRule[],
    requested: readonly EgressRule[],
): boolean {
    return requested.every((rule) => rule.ports.every((port) => matchesEgressAllowList(base, rule.host, port)));
}
