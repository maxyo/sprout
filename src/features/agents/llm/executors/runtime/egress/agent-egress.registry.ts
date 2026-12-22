import {Injectable, Logger} from '@nestjs/common';
import {
    matchesEgressAllowList,
    type EgressRule,
    type RestrictedRuntimeNetwork,
} from './egress-policy.schema';

export type ActiveEgressGrant = {
    runId: string;
    policy: RestrictedRuntimeNetwork;
    expand: (rules: readonly EgressRule[]) => void;
    allows: (host: string, port: number) => boolean;
};

export type EgressExpansionOutcome =
    | {status: 'granted'}
    | {status: 'already_allowed'}
    | {status: 'no_active_run'}
    | {status: 'not_restricted'}
    | {status: 'approval_disabled'}
    | {status: 'limit_reached'; limit: number};

// Lets an approved request reach the gateway of a run that is already in flight. Grants live
// only as long as their run: nothing here is persisted, and a restart drops every expansion
// along with the container it belonged to.
@Injectable()
export class AgentEgressRegistry {
    private readonly logger = new Logger(AgentEgressRegistry.name);
    private readonly active = new Map<string, ActiveEgressGrant>();
    private readonly expansions = new Map<string, number>();

    register(grant: ActiveEgressGrant): void {
        this.active.set(grant.runId, grant);
    }

    unregister(runId: string): void {
        this.active.delete(runId);
        this.expansions.delete(runId);
    }

    isRestricted(runId: string | undefined): boolean {
        return runId !== undefined && this.active.has(runId);
    }

    expand(runId: string | undefined, rules: readonly EgressRule[]): EgressExpansionOutcome {
        if (!runId) return {status: 'no_active_run'};
        const grant = this.active.get(runId);
        if (!grant) return {status: 'no_active_run'};
        if (!grant.policy.approvalExpandable) return {status: 'approval_disabled'};
        if (rules.every((rule) => rule.ports.every((port) => grant.allows(rule.host, port)))) {
            return {status: 'already_allowed'};
        }
        const used = this.expansions.get(runId) ?? 0;
        if (used + rules.length > grant.policy.approvalMaxRules) {
            return {status: 'limit_reached', limit: grant.policy.approvalMaxRules};
        }
        grant.expand(rules);
        this.expansions.set(runId, used + rules.length);
        this.logger.warn(
            `egress grant expanded run=${runId} hosts=${rules.map((rule) => rule.host).join(',')}`,
        );
        return {status: 'granted'};
    }

    // Exposed for the request tool so it can tell an agent that a host is already reachable
    // instead of opening a pointless approval.
    allows(runId: string | undefined, host: string, port: number): boolean {
        if (!runId) return false;
        const grant = this.active.get(runId);
        return grant ? grant.allows(host, port) : false;
    }
}

export function grantAllows(rules: () => readonly EgressRule[]) {
    return (host: string, port: number): boolean => matchesEgressAllowList(rules(), host, port);
}
