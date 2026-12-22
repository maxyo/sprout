import {Injectable} from '@nestjs/common';
import {z} from 'zod';
import type {McpToolContext} from '../features/mcp/contracts/mcp-tool.types';
import {MemoryService} from '../features/memory/memory.service';
import {AgentConfigService} from '../features/agent-configs/agent-config.service';
import {AppConfig} from '../platform/config/app.config';
import type {MemoryNode} from '../features/memory/memory.contracts';

/**
 * Read-only view over a principal's memory, for eval assertions.
 *
 * It provides a graph-level assertion surface independent of the tool-call trace.
 *
 * Five rules keep it from becoming a hole, and each is covered by a test:
 *  1. it goes through `MemoryService` only, never the raw store;
 *  2. the policy comes from the real agent config — there is no policy override;
 *  3. this module lives in the eval overlay, which only `Dockerfile.eval` copies over
 *     `src/`, so it is absent from the production image;
 *  4. there is no write or delete verb — a case that needs a clean slate uses a fresh
 *     principal, not a reset;
 *  5. both the principal and its authoritative team must be isolated `eval:` ids.
 */
const EvalPrincipalIdSchema = z.string().trim().min(1).max(256)
    .regex(/^eval:/u, 'eval memory queries are restricted to eval principals');

export const EvalMemoryQueryRequestSchema = z.object({
    principal: z.object({
        userId: EvalPrincipalIdSchema,
        teamId: EvalPrincipalIdSchema,
    }).strict(),
    agentName: z.string().trim().min(1).max(64),
    entities: z.array(z.string().trim().min(1).max(64)).min(1).max(20).optional(),
    // Kept at or below `memory.searchMaxResults`, which `MemoryService.list` clamps to
    // anyway. Asking for more produced a page silently truncated to the real ceiling with
    // `truncated: false` attached, which is how an absence assertion can pass over an entry
    // that exists.
    limit: z.number().int().min(1).max(200).default(25),
    complete: z.boolean().default(false),
    includeHistorical: z.boolean().optional(),
    includeEnded: z.boolean().optional(),
    includeRelations: z.boolean().default(false),
}).strict().refine((request) => !(request.includeHistorical && request.includeEnded), {
    message: 'includeHistorical and includeEnded are mutually exclusive',
}).refine((request) => !(request.includeEnded && request.includeRelations), {
    message: 'includeEnded does not support current-only relation enumeration',
});

export type EvalMemoryQueryRequest = z.infer<typeof EvalMemoryQueryRequestSchema>;

export type EvalMemoryEntry = {
    entity: string;
    id: string;
    system: MemoryNode['system'];
    data: Record<string, unknown>;
    createdAt: string;
    updatedAt: string;
};

export type EvalMemoryRelation = {
    from: {entity: string; id: string};
    to: {entity: string; id: string};
    relation: string;
    data?: Record<string, unknown>;
    evidenceStatus?: 'current' | 'historical' | 'unbound';
};

export type EvalMemoryQueryResponse = {
    entries: EvalMemoryEntry[];
    entryCount: number;
    truncated: boolean;
    historicalValidAt?: string;
    temporalMode?: 'includeEnded';
    relations?: EvalMemoryRelation[];
    relationsTruncated?: boolean;
};

@Injectable()
export class EvalMemoryService {
    constructor(
        private readonly memory: MemoryService,
        private readonly agents: AgentConfigService,
        config: AppConfig,
    ) {
        this.maxEntries = config.memorySearchMaxResults;
    }

    /**
     * The ceiling `MemoryService.list` will actually honour. A memory check that silently
     * saw only part of a principal's entries would report absence it never verified, so the
     * response says when it hit the ceiling rather than assuming it did not.
     */
    private readonly maxEntries: number;

    async query(request: EvalMemoryQueryRequest): Promise<EvalMemoryQueryResponse> {
        // `origin.kind: 'agent'` matters — `policyFor` resolves the memory policy from
        // the origin agent through the real AgentConfigService, so a case can never read
        // with more authority than the agent under test.
        const context: McpToolContext = {
            origin: {kind: 'agent', agentName: request.agentName},
            agentName: request.agentName,
            userId: request.principal.userId,
            teamId: request.principal.teamId,
        };

        const limit = Math.min(request.limit, this.maxEntries);
        const historicalValidAt = request.includeHistorical === true ? new Date().toISOString() : undefined;
        const temporalMode = request.includeEnded === true ? 'includeEnded' as const : undefined;
        const snapshot = historicalValidAt === undefined
            ? temporalMode === undefined ? {} : {temporalMode}
            : {validAt: historicalValidAt};
        const coordinates = {...(historicalValidAt === undefined ? {} : {historicalValidAt}),
            ...(temporalMode === undefined ? {} : {temporalMode})};
        if (request.complete) {
            const configuredEntities = request.entities
                ?? this.agents.byName(request.agentName)?.memory?.entities;
            if (configuredEntities === undefined || configuredEntities.length === 0) {
                throw new Error(
                    `Complete eval memory enumeration requires explicit entities for agent ${request.agentName}.`,
                );
            }
            const entries: EvalMemoryEntry[] = [];
            let truncated = false;
            for (const entity of configuredEntities) {
                const nodes = await this.memory.list({
                    entities: [entity],
                    ...snapshot,
                    limit,
                }, context);
                if (nodes.length >= limit) truncated = true;
                entries.push(...nodes.map(toEvalMemoryEntry));
            }
            const graph = request.includeRelations ? await this.captureRelations(entries, context, limit) : {};
            return {entries, entryCount: entries.length, truncated, ...graph, ...coordinates};
        }
        const nodes = await this.memory.list({
            ...(request.entities === undefined ? {} : {entities: request.entities}),
            ...snapshot,
            limit,
        }, context);

        const entries = nodes.map(toEvalMemoryEntry);
        const graph = request.includeRelations ? await this.captureRelations(entries, context, limit) : {};
        return {
            ...graph,
            entries,
            entryCount: nodes.length,
            truncated: nodes.length >= limit,
            ...coordinates,
        };
    }
    private async captureRelations(
        entries: readonly EvalMemoryEntry[], context: McpToolContext, limit: number,
    ): Promise<{relations: EvalMemoryRelation[]; relationsTruncated: boolean}> {
        const relations: EvalMemoryRelation[] = [];
        let relationsTruncated = entries.length > 200;
        for (const entry of entries.slice(0, 200)) {
            const neighbors = await this.memory.neighbors({entity: entry.entity, id: entry.id,
                direction: 'out', limit}, context);
            if (neighbors.length >= limit) relationsTruncated = true;
            for (const neighbor of neighbors) {
                if (relations.length >= 500) { relationsTruncated = true; break; }
                relations.push({from: {entity: entry.entity, id: entry.id},
                    to: {entity: neighbor.node.entity, id: neighbor.node.id}, relation: neighbor.relation,
                    ...(neighbor.data === undefined ? {} : {data: {...neighbor.data}}),
                    ...(neighbor.evidenceStatus === undefined ? {} : {evidenceStatus: neighbor.evidenceStatus})});
            }
        }
        return {relations, relationsTruncated};
    }

}

function toEvalMemoryEntry(node: MemoryNode): EvalMemoryEntry {
    return {
        entity: node.entity,
        id: node.id,
        system: node.system,
        data: node.data,
        createdAt: node.createdAt,
        updatedAt: node.updatedAt,
    };
}
