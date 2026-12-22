import type {LlmProvider} from '../../../contracts/provider';
import type {ManagedRuntimeNetwork} from './egress-policy.schema';
import type {EgressDecision} from './egress-gateway';
import type {EgressRule} from './egress-policy.schema';

export type AgentEgressRequest = {
    runId: string;
    provider: LlmProvider;
    network: ManagedRuntimeNetwork;
    onDecision?: (decision: EgressDecision) => void;
};

// Runtime-neutral result. The Docker builder maps `networkArgs`/`mountArgs` onto `docker run`
// flags; a future Kubernetes backend would map the same grant onto a pod sidecar plus a
// NetworkPolicy without the caller changing.
export type AgentEgressGrant = {
    mode: ManagedRuntimeNetwork['mode'];
    networkArgs: readonly string[];
    mountArgs: readonly string[];
    env: Readonly<Record<string, string>>;
    allowList: readonly EgressRule[];
    expand: (rules: readonly EgressRule[]) => void;
    release: () => Promise<void>;
};

export interface AgentEgressBackend {
    provision(request: AgentEgressRequest): Promise<AgentEgressGrant>;
}

export const OPEN_EGRESS_NETWORK_ARGS: readonly string[] = ['--network', 'bridge'];
export const ISOLATED_EGRESS_NETWORK_ARGS: readonly string[] = ['--network', 'none'];

// Convenience grant for callers that only build env and never provision a gateway.
export const OPEN_EGRESS_GRANT: AgentEgressGrant = {
    mode: 'open',
    networkArgs: OPEN_EGRESS_NETWORK_ARGS,
    mountArgs: [],
    env: {},
    allowList: [],
    expand: () => undefined,
    release: () => Promise.resolve(),
};
