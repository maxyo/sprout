import {Injectable} from '@nestjs/common';
import {z} from 'zod';
import type {McpToolContext} from '@sprout/sdk';
import {Tool, ToolGroup} from '../../../../../mcp/tools/tool-group';
import {AgentEgressRegistry} from './agent-egress.registry';
import {
    EgressRuleSchema,
    EGRESS_MAX_PORTS_PER_RULE,
} from './egress-policy.schema';

const RequestNetworkAccessInputSchema = z.object({
    host: EgressRuleSchema.shape.host
        .describe('Exact host to reach, for example "api.example.com". Wildcards are not accepted here.'),
    ports: z.array(z.number().int().min(1).max(65535))
        .min(1)
        .max(EGRESS_MAX_PORTS_PER_RULE)
        .optional()
        .describe('TCP ports to reach. Defaults to [443].'),
    reason: z.string().min(10).max(1000)
        .describe('Why this run needs the host. Shown verbatim to the person approving.'),
}).strict();

const RequestNetworkAccessOutputSchema = z.object({
    granted: z.boolean(),
    detail: z.string(),
}).strict();

@ToolGroup()
@Injectable()
export class EgressToolGroup {
    constructor(private readonly registry: AgentEgressRegistry) {}

    @Tool({
        name: 'request_network_access',
        description: 'Ask a human to allow this run to reach one additional network host.'
            + ' Only useful when a request was refused with "network access denied".'
            + ' The grant lasts for the current run only and cannot reach private or loopback addresses.',
        input: RequestNetworkAccessInputSchema,
        output: RequestNetworkAccessOutputSchema,
        effect: 'mutation',
        idempotent: true,
        approvalFloor: 'critical',
        surfaces: ['agent'],
        annotations: {readOnlyHint: false},
    })
    requestNetworkAccess(
        input: z.infer<typeof RequestNetworkAccessInputSchema>,
        ctx: McpToolContext,
    ): Promise<z.infer<typeof RequestNetworkAccessOutputSchema>> {
        const rule = EgressRuleSchema.parse({
            host: input.host,
            ...(input.ports ? {ports: input.ports} : {}),
        });
        // Second, independent gate. Even if the approval prompt were skipped, expansion is only
        // possible when the host runtime policy opted in — which no agent or workflow can set.
        const outcome = this.registry.expand(ctx.scopeId, [rule]);
        switch (outcome.status) {
            case 'granted':
                return Promise.resolve({
                    granted: true,
                    detail: `Egress to ${rule.host}:${rule.ports.join(',')} is allowed for the rest of this run.`,
                });
            case 'already_allowed':
                return Promise.resolve({
                    granted: true,
                    detail: `Egress to ${rule.host}:${rule.ports.join(',')} was already allowed; retry the request.`,
                });
            case 'approval_disabled':
                return Promise.resolve({
                    granted: false,
                    detail: 'This deployment does not allow expanding the network allow list at runtime.'
                        + ' The host must be added to the agent or host policy instead.',
                });
            case 'limit_reached':
                return Promise.resolve({
                    granted: false,
                    detail: `This run already used its ${String(outcome.limit)} network access grants.`,
                });
            case 'not_restricted':
            case 'no_active_run':
                return Promise.resolve({
                    granted: false,
                    detail: 'This run has no restricted egress gateway, so there is nothing to expand.',
                });
        }
    }
}
