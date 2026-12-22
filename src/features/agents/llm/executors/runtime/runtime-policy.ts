import {z} from 'zod';
import type {ManagedRuntimePolicy} from '../../../../../shared/contracts/app.types';
import {
    DEFAULT_MANAGED_RUNTIME_NETWORK,
    ManagedRuntimeNetworkSchema,
    isEgressAllowListSubset,
    normalizeEgressRules,
    type ManagedRuntimeNetwork,
} from './egress/egress-policy.schema';
const SAFE_MEMORY_MIN_BYTES = 64 * 1024 * 1024;
const SAFE_MEMORY_MAX_BYTES = 64 * 1024 * 1024 * 1024;
export const DEFAULT_MANAGED_RUNTIME_SHM_BYTES = 64 * 1024 * 1024;
export const DEFAULT_MANAGED_RUNTIME_POLICY: ManagedRuntimePolicy = {
    resources: {
        memoryBytes: 4 * 1024 * 1024 * 1024,
        mcplsMemoryBytes: 6 * 1024 * 1024 * 1024,
        shmBytes: DEFAULT_MANAGED_RUNTIME_SHM_BYTES,
        pidsLimit: 512,
    },
    network: DEFAULT_MANAGED_RUNTIME_NETWORK,
};
const ManagedRuntimePolicySchema = z.object({
    resources: z.object({
        memoryBytes: z.number().int().min(SAFE_MEMORY_MIN_BYTES).max(SAFE_MEMORY_MAX_BYTES),
        mcplsMemoryBytes: z.number().int().min(SAFE_MEMORY_MIN_BYTES).max(SAFE_MEMORY_MAX_BYTES),
        shmBytes: z.number().int().min(SAFE_MEMORY_MIN_BYTES).max(SAFE_MEMORY_MAX_BYTES)
            .default(DEFAULT_MANAGED_RUNTIME_SHM_BYTES),
        pidsLimit: z.number().int().min(16).max(4096),
    }).strict(),
    network: ManagedRuntimeNetworkSchema,
}).strict();
export function parseManagedRuntimePolicy(value: unknown): ManagedRuntimePolicy {
    const result = ManagedRuntimePolicySchema.safeParse(value);
    if (!result.success) {
        throw new Error('Invalid managed runtime policy; unsafe or unsupported capability requested.');
    }
    return result.data;
}
export function enforceManagedRuntimePolicy(
    value: unknown,
): ManagedRuntimePolicy {
    return parseManagedRuntimePolicy(value);
}
export function formatDockerMemoryLimit(bytes: number): string {
    return String(bytes);
}
const NETWORK_MODE_RANK: Readonly<Record<ManagedRuntimeNetwork['mode'], number>> = {
    none: 0,
    restricted: 1,
    open: 2,
};
function denyNetwork(): never {
    throw new Error('Managed runtime policy denies the requested network egress.');
}
// Reduction only: an agent may narrow the host ceiling and never widen it. Provider and
// infrastructure endpoints are appended by the egress service after this call, so they can
// neither be stripped by a narrowing agent nor used by one to widen its own allow list.
export function resolveManagedRuntimeNetwork(
    policy: ManagedRuntimePolicy,
    requested: unknown,
): ManagedRuntimeNetwork {
    const baseline = policy.network;
    if (requested === undefined || requested === null) return baseline;
    const parsed = ManagedRuntimeNetworkSchema.safeParse(requested);
    if (!parsed.success) denyNetwork();
    const target = parsed.data;
    if (NETWORK_MODE_RANK[target.mode] > NETWORK_MODE_RANK[baseline.mode]) denyNetwork();
    if (target.mode !== 'restricted') return target;
    const allow = normalizeEgressRules(target.allow);
    if (baseline.mode === 'restricted') {
        if (!isEgressAllowListSubset(normalizeEgressRules(baseline.allow), allow)) denyNetwork();
        if (target.approvalExpandable && !baseline.approvalExpandable) denyNetwork();
        if (target.approvalMaxRules > baseline.approvalMaxRules) denyNetwork();
    }
    return {...target, allow};
}
export function resolveManagedRuntimeMemoryBytes(
    policy: ManagedRuntimePolicy,
    requestedBytes: unknown,
    mcplsEnabled: boolean,
): number {
    const maximumBytes = mcplsEnabled
        ? policy.resources.mcplsMemoryBytes
        : policy.resources.memoryBytes;
    if (requestedBytes === undefined) return maximumBytes;
    const result = z.number().int().min(SAFE_MEMORY_MIN_BYTES).max(maximumBytes).safeParse(requestedBytes);
    if (!result.success) {
        throw new Error('Managed runtime policy denies the requested memory limit.');
    }
    return result.data;
}
