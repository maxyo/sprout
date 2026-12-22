import {
    Injectable,
    Logger,
    type OnApplicationBootstrap,
    type OnModuleDestroy,
} from '@nestjs/common';
import {AppConfig} from '../../../platform/config/app.config';
import {TeamService} from '../../identity/users/team.service';
import {MemoryUnavailableError} from '../memory.contracts';
import {
    MEMORY_LAST_ACCESSED_AT_PROPERTY,
    MEMORY_ACCESS_COUNT_PROPERTY,
    MEMORY_CLAIM_SLOT_DIGEST_PROPERTY,
    MEMORY_OBSERVED_AT_PROPERTY,
    MEMORY_SOURCE_KIND_PROPERTY,
    MEMORY_VOLATILITY_PROPERTY,
    type MemoryEntityDefinition,
} from '../memory-graph-schema';
import {
    currentKnowledgePredicate as live,
    isCurrentKnowledge as isCurrent,
} from '../memory-dimensions';
import {MemoryGraphService} from '../memory-graph.service';
import {isLiveMemoryRelationAssertion} from '../memory-relation-validity';
import {isAutomaticFormationReviewProtected} from '../memory-review';
import type {
    MemoryEdgeCollection,
    MemoryNodeAccessor,
    MemoryPredicate,
    MemoryStoreEdge,
    MemoryStoreNode,
} from '../memory-store.types';
import {
    EMPTY_CONTRADICTION_OUTCOMES,
    MEMORY_RETENTION_PASSES,
    MEMORY_RETENTION_REASON,
    MemoryRetentionBudget,
    skippedRetentionReport,
    type MemoryContradictionOutcome,
    type MemoryRetentionPass,
    type MemoryRetentionPassReport,
    type MemoryRetentionReport,
} from './memory-retention.contracts';
import {MemoryRetentionMetricsService} from './memory-retention.metrics';
import {
    believedSince,
    compareDuplicateSurvivor,
    compareContradictionRank,
} from './memory-retention-ranking';
import {
    groupKey,
    jaccardSimilarity,
    memoryContentDigest,
    memorySimilarityTokens,
} from './memory-retention-similarity';
import {
    invalidateForRetention,
    isRetentionEligible,
    sameRetentionRevision,
} from './memory-retention-writer';

/**
 * The background pass that lets memory forget.
 *
 * Modelled on `StorageMaintenanceService`: bootstrap, an unref'd interval, a
 * reentrancy flag, one try/catch for the whole tick, and a config gate. What is
 * different is what it is allowed to do, and the list is short. Retention only
 * ever closes an entry's validity window. It never hard-deletes, never touches
 * an entry a person asked to be remembered, never edits a payload, never
 * changes ownership, never merges anything, and never calls a model —
 * a consolidation that needs judgement is left for formation, which has one.
 *
 * **Importance decay is not a pass here and must never become one.** Under
 * `memory.history.enabled` the store appends a full-property snapshot row on
 * every write, so a pass that rewrote a decayed importance across the graph
 * would add one history row per node per tick, forever, with no purge API. The
 * decayed value is computed at read time by `effectiveImportance`, where it
 * orders candidates and picks the survivor of a duplicate group, and is never
 * stored.
 *
 * Each pass gets its own share of one per-tick node budget. The budget bounds
 * *reads*: a full-table scan on the single SQLite writer is the failure mode
 * that would take the rest of the process down with it, and nothing can be
 * retired that was not first read.
 */

const RETENTION_PAGE_SIZE = 200;
const CONTRADICTION_EDGE_CHUNK = 50;
const MAX_CONTRADICTION_EDGES_PER_SOURCE = 50;
/**
 * Clustering is quadratic in the worst case — every entry distinct means every
 * entry becomes its own cluster representative. This caps the work per group
 * rather than the group itself, so a large group still gets partially
 * deduplicated and the rest waits for the next tick.
 */
const MAX_DEDUP_COMPARISONS_PER_GROUP = 20_000;

const CONTRADICTS_RELATION = 'contradicts';
const SUPERSEDES_RELATION = 'supersedes';
/**
 * The one kind deduplicated by exact content digest. `Note` is the free-form
 * catch-all: it declares no `identity`, so nothing converges it on a natural
 * key and the same fact written twice is genuinely two rows. Every other kind
 * either has an identity constraint doing this job at write time, or is
 * deduplicated by similarity in the automatic-entry population below.
 */
const DIGEST_DEDUP_ENTITY = 'Note';

type ActiveMemoryGraph = Awaited<ReturnType<MemoryGraphService['requireForTeam']>>;

type RetentionCandidate = Readonly<{entity: MemoryEntityDefinition; node: MemoryStoreNode}>;

type PassOutcome = Readonly<{examined: number; invalidated: number; exhausted: boolean}>;

@Injectable()
export class MemoryRetentionService implements OnApplicationBootstrap, OnModuleDestroy {
    private readonly logger = new Logger(MemoryRetentionService.name);
    private timer: NodeJS.Timeout | null = null;
    private running = false;
    private activeTick: Promise<MemoryRetentionReport> | null = null;
    private stopping = false;
    /** Where each pass stopped reading, per entity kind. See `collect`. */
    private readonly scanCursors = new Map<string, number>();
    /** Which entity kind each pass should visit first on its next bounded scan. */
    private readonly kindCursors = new Map<string, number>();
    /** Which team/pass partition receives the first scarce budget unit next tick. */
    private partitionCursor = 0;
    private contradictions: Record<MemoryContradictionOutcome, number> = {
        ...EMPTY_CONTRADICTION_OUTCOMES,
    };

    constructor(
        private readonly config: AppConfig,
        private readonly graphs: MemoryGraphService,
        private readonly metrics: MemoryRetentionMetricsService,
        private readonly teams: TeamService,
    ) {}

    onApplicationBootstrap(): void {
        this.stopping = false;
        if (!this.enabled) return;
        this.startTick();
        this.timer = setInterval(() => {
            this.startTick();
        }, this.config.memoryRetentionIntervalMs);
        this.timer.unref();
    }

    async onModuleDestroy(): Promise<void> {
        this.stopping = true;
        if (this.timer !== null) clearInterval(this.timer);
        this.timer = null;
        await this.activeTick;
    }

    private startTick(): void {
        if (this.stopping || this.activeTick !== null) return;
        const tick = this.tick();
        this.activeTick = tick;
        void tick.finally(() => {
            if (this.activeTick === tick) this.activeTick = null;
        });
    }

    get enabled(): boolean {
        return this.config.memoryEnabled && this.config.memoryRetentionEnabled;
    }

    /**
     * One maintenance sweep. `now` is a parameter so a test can age the graph
     * without sleeping, and so every pass in a tick agrees on what "now" is —
     * two passes disagreeing by a few milliseconds would make a TTL boundary
     * non-deterministic.
     */
    async tick(now: Date = new Date()): Promise<MemoryRetentionReport> {
        if (!this.enabled) return skippedRetentionReport('disabled');
        if (this.running) return skippedRetentionReport('reentrant');
        this.running = true;
        this.contradictions = {...EMPTY_CONTRADICTION_OUTCOMES};
        const started = Date.now();
        const reports: MemoryRetentionPassReport[] = [];
        try {
            const teams = await this.teams.list();
            const passes = MEMORY_RETENTION_PASSES.filter((pass) => this.passEnabled(pass));
            const partitions = teams.flatMap((team) =>
                passes.map((pass) => ({teamId: team.teamId, pass})));
            const allocations = allocateRetentionPartitionBudgets(
                partitions.map(({pass}) => pass),
                this.config.memoryRetentionNodeBudgetPerTick,
                this.partitionCursor,
            );
            if (partitions.length > 0) {
                this.partitionCursor = (this.partitionCursor + 1) % partitions.length;
            }
            const aggregated = new Map<MemoryRetentionPass, PassOutcome>();
            const budgetByPass = new Map<MemoryRetentionPass, number>();
            const graphs = new Map<string, ActiveMemoryGraph>();
            for (const [index, partition] of partitions.entries()) {
                const share = allocations[index] ?? 0;
                budgetByPass.set(
                    partition.pass,
                    (budgetByPass.get(partition.pass) ?? 0) + share,
                );
                if (share === 0) continue;
                const graph = graphs.get(partition.teamId)
                    ?? await this.graphs.requireForTeam(partition.teamId);
                graphs.set(partition.teamId, graph);
                const outcome = await this.runPass(partition.pass, graph, now, share);
                const previous = aggregated.get(partition.pass);
                aggregated.set(partition.pass, previous === undefined ? outcome : {
                    examined: previous.examined + outcome.examined,
                    invalidated: previous.invalidated + outcome.invalidated,
                    exhausted: previous.exhausted || outcome.exhausted,
                });
            }
            for (const pass of passes) {
                const outcome = aggregated.get(pass) ?? {
                    examined: 0,
                    invalidated: 0,
                    exhausted: false,
                };
                const report = Object.freeze({
                    pass,
                    budget: budgetByPass.get(pass) ?? 0,
                    ...outcome,
                });
                this.metrics.recordPass(report);
                reports.push(report);
            }
            const durationMs = Date.now() - started;
            this.metrics.recordTick({outcome: 'success', durationMs});
            return Object.freeze({
                ran: true,
                skipped: null,
                passes: Object.freeze(reports),
                contradictions: Object.freeze({...this.contradictions}),
                durationMs,
            });
        } catch (error) {
            const durationMs = Date.now() - started;
            if (error instanceof MemoryUnavailableError) {
                // Memory being off or still initializing is not a retention
                // failure; the next tick will find it or it will stay off.
                this.metrics.recordTick({outcome: 'skipped', durationMs});
                return skippedRetentionReport('unavailable', durationMs);
            }
            this.logger.warn(
                `Memory retention failed: ${error instanceof Error ? error.message : String(error)}`,
            );
            this.metrics.recordTick({outcome: 'failure', durationMs});
            return Object.freeze({
                ran: false,
                skipped: 'failed' as const,
                passes: Object.freeze(reports),
                contradictions: Object.freeze({...this.contradictions}),
                durationMs,
            });
        } finally {
            this.running = false;
        }
    }

    private passEnabled(pass: MemoryRetentionPass): boolean {
        switch (pass) {
            case 'live_observation_ttl': return this.config.memoryRetentionLiveObservationEnabled;
            case 'quarantine': return this.config.memoryRetentionQuarantineEnabled;
            case 'contradiction': return this.config.memoryRetentionContradictionEnabled;
            case 'dedup': return this.config.memoryRetentionDedupEnabled;
        }
    }

    private async runPass(
        pass: MemoryRetentionPass,
        graph: ActiveMemoryGraph,
        now: Date,
        share: number,
    ): Promise<PassOutcome> {
        switch (pass) {
            case 'live_observation_ttl': return this.runLiveObservationTtl(graph, now, share);
            case 'quarantine': return this.runQuarantine(graph, now, share);
            case 'contradiction': return this.runContradiction(graph, now, share);
            case 'dedup': return this.runDedup(graph, now, share);
        }
    }

    /**
     * The pass that makes storing a task's status safe rather than a lie that
     * never expires. A `live` entry is a dated observation, so once it is older
     * than the window it is no longer evidence of anything — and leaving it
     * readable would let an agent quote last week's status as today's.
     */
    private async runLiveObservationTtl(
        graph: ActiveMemoryGraph,
        now: Date,
        share: number,
    ): Promise<PassOutcome> {
        const ttl = this.config.memoryRetentionLiveObservationTtlMs;
        return this.retireWhere({
            pass: 'live_observation_ttl',
            graph,
            now,
            share,
            where: (accessor) => accessor[MEMORY_VOLATILITY_PROPERTY].eq('live').and(live(accessor)),
            // An entry that claims to be live but dates nothing is still an
            // observation; it ages from when it started being believed.
            due: (node) => olderThan(
                readInstant(node[MEMORY_OBSERVED_AT_PROPERTY]) ?? believedSince(node),
                now,
                ttl,
            ),
        });
    }

    /**
     * Automatic entries nobody has ever recalled. Formation publishes without
     * an approval gate, so this is one of the few things standing between an
     * automatic writer and an unbounded pile of plausible-looking noise: an
     * entry that no query has reached in weeks was not worth writing.
     */
    private async runQuarantine(
        graph: ActiveMemoryGraph,
        now: Date,
        share: number,
    ): Promise<PassOutcome> {
        const age = this.config.memoryRetentionQuarantineAgeMs;
        return this.retireWhere({
            pass: 'quarantine',
            graph,
            now,
            share,
            // All automatic writers belong here. The projection path stamps `projection`,
            // while a workflow agent calling memory_remember stamps `workflow`.
            // `agent_explicit` stays out by construction: `isRetentionEligible` refuses it.
            where: (accessor) => accessor[MEMORY_SOURCE_KIND_PROPERTY].eq('formation_auto')
                .or(accessor[MEMORY_SOURCE_KIND_PROPERTY].eq('workflow'))
                .or(accessor[MEMORY_SOURCE_KIND_PROPERTY].eq('projection'))
                .and(live(accessor)),
            due: (node) => neverRecalled(node) && olderThan(believedSince(node), now, age),
        });
    }

    /** Scan, decide per node, close the window on the ones that are due. */
    private async retireWhere(input: Readonly<{
        pass: MemoryRetentionPass;
        graph: ActiveMemoryGraph;
        now: Date;
        share: number;
        where: (accessor: MemoryNodeAccessor) => MemoryPredicate;
        due: (node: MemoryStoreNode) => boolean;
    }>): Promise<PassOutcome> {
        const budget = new MemoryRetentionBudget(input.share);
        const {candidates, examined, scanned} = await this.collect(
            input.graph,
            budget,
            [...input.graph.definitions.entities.values()],
            input.where,
            input.pass,
        );
        let invalidated = 0;
        for (const candidate of candidates) {
            if (!isRetentionEligible(candidate.entity, candidate.node, input.pass)) continue;
            if (!input.due(candidate.node)) continue;
            const retired = await invalidateForRetention({
                store: input.graph.store,
                entity: candidate.entity,
                node: candidate.node,
                pass: input.pass,
                reason: MEMORY_RETENTION_REASON[input.pass],
                now: input.now,
            });
            if (!retired) continue;
            this.metrics.recordInvalidated(input.pass, candidate.entity.name);
            invalidated += 1;
        }
        if (invalidated > 0) this.restartScan(scanned);
        return {examined, invalidated, exhausted: budget.exhausted};
    }

    /**
     * Resolves recorded conflicts, and refuses to resolve the ones it cannot
     * justify.
     *
     * The edges are reached through `bulkFindFrom` over the nodes the budget
     * allowed, because the store exposes no way to enumerate a relation on its
     * own. That bounds the pass to the same node budget as every other one.
     */
    private async runContradiction(
        graph: ActiveMemoryGraph,
        now: Date,
        share: number,
    ): Promise<PassOutcome> {
        const edges = edgeCollection(graph, CONTRADICTS_RELATION);
        if (edges === undefined) return {examined: 0, invalidated: 0, exhausted: false};
        // The share is split rather than shared: the scan would otherwise spend
        // all of it on a graph larger than one page, leaving nothing to load the
        // far end of any edge with, and the pass would resolve nothing forever.
        const scanBudget = new MemoryRetentionBudget(Math.max(1, Math.floor(share * 3 / 4)));
        const endpointBudget = new MemoryRetentionBudget(share - scanBudget.remaining);
        const {candidates, examined, scanned} = await this.collect(
            graph,
            scanBudget,
            [...graph.definitions.entities.values()],
            live,
            'contradiction',
        );

        let invalidated = 0;
        let endpointReads = 0;
        const resolved = new Set<string>();
        for (let offset = 0; offset < candidates.length; offset += CONTRADICTION_EDGE_CHUNK) {
            const chunk = candidates.slice(offset, offset + CONTRADICTION_EDGE_CHUNK);
            const found = await edges.bulkFindFrom(
                chunk.map((candidate) => ({id: candidate.node.id, kind: candidate.entity.name})),
                {limitPerInput: MAX_CONTRADICTION_EDGES_PER_SOURCE + 1},
            );
            for (const [index, candidate] of chunk.entries()) {
                const candidateEdges = found[index] ?? [];
                if (candidateEdges.length > MAX_CONTRADICTION_EDGES_PER_SOURCE) {
                    this.count('fanout_limited');
                }
                for (const edge of candidateEdges.slice(0, MAX_CONTRADICTION_EDGES_PER_SOURCE)) {
                    if (endpointBudget.exhausted) {
                        if (invalidated > 0) this.restartScan(scanned);
                        return {examined: examined + endpointReads, invalidated, exhausted: true};
                    }
                    if (!isLiveMemoryRelationAssertion(edge, now.getTime())) {
                        this.count('stale_edge');
                        continue;
                    }
                    const pair = pairKey(candidate, edge);
                    if (resolved.has(pair)) continue;
                    resolved.add(pair);
                    const outcome = await this.resolveContradiction(
                        graph,
                        candidate,
                        edge,
                        now,
                        endpointBudget,
                    );
                    endpointReads += outcome.read;
                    if (outcome.retired) invalidated += 1;
                }
            }
        }
        if (invalidated > 0) this.restartScan(scanned);
        return {
            examined: examined + endpointReads,
            invalidated,
            exhausted: scanBudget.exhausted || endpointBudget.exhausted,
        };
    }

    /**
     * One conflict. Reports whether an entry was retired and how many nodes the
     * decision had to read, so the caller can hold the pass to its budget.
     */
    private async resolveContradiction(
        graph: ActiveMemoryGraph,
        source: RetentionCandidate,
        edge: MemoryStoreEdge,
        now: Date,
        budget: MemoryRetentionBudget,
    ): Promise<Readonly<{retired: boolean; read: number}>> {
        if (!isLiveMemoryRelationAssertion(edge, now.getTime())) {
            return this.leaveStanding('stale_edge', 0);
        }
        const targetEntity = graph.definitions.entities.get(edge.toKind);
        if (targetEntity === undefined) return this.leaveStanding('stale_edge', 0);
        budget.spend(1);
        const target = await graph.store.nodes[edge.toKind].getById(edge.toId);
        if (target === null || target === undefined) return this.leaveStanding('stale_edge', 1);
        if (!isCurrent(target)) return this.leaveStanding('stale_edge', 1);
        if (
            isAutomaticFormationReviewProtected(source.entity, source.node)
            || isAutomaticFormationReviewProtected(targetEntity, target)
        ) {
            return this.leaveStanding('protected', 1);
        }
        const comparison = compareContradictionRank(source.node, target);
        if (comparison === 0) return this.leaveStanding('tie', 1);
        const winner = comparison > 0 ? source : {entity: targetEntity, node: target};
        const loser = comparison > 0 ? {entity: targetEntity, node: target} : source;
        if (!isRetentionEligible(loser.entity, loser.node, 'contradiction')) {
            return this.leaveStanding('protected', 1);
        }

        const retired = await invalidateForRetention({
            store: graph.store,
            entity: loser.entity,
            node: loser.node,
            pass: 'contradiction',
            reason: MEMORY_RETENTION_REASON.contradiction,
            supersededBy: winner.node.id,
            now,
            validateCurrent: async (_current, transaction) => {
                const currentWinner = await transaction.nodes[winner.entity.name]
                    .getById(winner.node.id);
                if (currentWinner === null || currentWinner === undefined) return false;
                if (!isCurrent(currentWinner)) return false;
                if (!sameRetentionRevision(winner.node, currentWinner)) return false;
                const currentEdge = await transaction.edges[edge.kind].getById(edge.id);
                return currentEdge !== null
                    && currentEdge !== undefined
                    && sameEdgeRevision(edge, currentEdge)
                    && isLiveMemoryRelationAssertion(currentEdge, now.getTime());
            },
        });
        if (!retired) return this.leaveStanding('stale_edge', 1);
        this.metrics.recordInvalidated('contradiction', loser.entity.name);
        this.count('resolved');
        await this.writeSupersedes(graph, winner, loser, now);
        return {retired: true, read: 1};
    }

    /**
     * The graph-visible half of a resolution. The authoritative marker is
     * `sproutSupersededBy` on the retired node, which current-knowledge reads
     * already reads; the edge is what makes the resolution traversable and is
     * therefore best-effort — a relation an installation does not declare, or a
     * payload shape a package changed, must not abort the pass.
     */
    private async writeSupersedes(
        graph: ActiveMemoryGraph,
        winner: RetentionCandidate,
        loser: RetentionCandidate,
        now: Date,
    ): Promise<void> {
        const edges = edgeCollection(graph, SUPERSEDES_RELATION);
        if (edges === undefined) return;
        try {
            await edges.create(
                {id: winner.node.id, kind: winner.entity.name},
                {id: loser.node.id, kind: loser.entity.name},
                {
                    status: 'asserted',
                    validFrom: now.toISOString(),
                    reason: MEMORY_RETENTION_REASON.contradiction,
                },
            );
        } catch (error) {
            this.logger.warn(
                `Memory retention resolved a contradiction but could not record the supersedes `
                + `edge: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }

    /**
     * Two populations, and only two. `Note` collapses on an exact normalized
     * digest because it has no identity to converge on, and automatic entries
     * of one kind in one team graph collapse above a similarity threshold because
     * an extractor restating the same fact is the failure mode formation
     * actually has. Nothing else is eligible: collapsing two entries a person
     * wrote deliberately, on a guess about what "the same" means, is a data
     * loss nobody asked for. Both comparisons are page-local: keeping every
     * representative across a multi-tick sweep would make process memory grow
     * with the graph, violating the read budget this service exists to enforce.
     */
    private async runDedup(
        graph: ActiveMemoryGraph,
        now: Date,
        share: number,
    ): Promise<PassOutcome> {
        const perPopulation = Math.max(1, Math.floor(share / 2));
        const digest = await this.dedupByDigest(graph, now, perPopulation);
        const similar = await this.dedupBySimilarity(graph, now, perPopulation);
        return {
            examined: digest.examined + similar.examined,
            invalidated: digest.invalidated + similar.invalidated,
            exhausted: digest.exhausted || similar.exhausted,
        };
    }

    private async dedupByDigest(
        graph: ActiveMemoryGraph,
        now: Date,
        share: number,
    ): Promise<PassOutcome> {
        const budget = new MemoryRetentionBudget(share);
        const entity = graph.definitions.entities.get(DIGEST_DEDUP_ENTITY);
        if (entity === undefined) return {examined: 0, invalidated: 0, exhausted: false};
        const {candidates, examined, scanned} = await this.collect(
            graph, budget, [entity], live, 'dedup-digest',
        );
        const groups = new Map<string, RetentionCandidate[]>();
        for (const candidate of candidates) {
            const key = groupKey(
                retentionDedupPartition(candidate),
                memoryContentDigest(candidate.entity, candidate.node),
            );
            const group = groups.get(key);
            if (group === undefined) groups.set(key, [candidate]);
            else group.push(candidate);
        }
        let invalidated = 0;
        for (const group of groups.values()) {
            invalidated += await this.collapse(graph, group, now);
        }
        if (invalidated > 0) this.restartScan(scanned);
        return {examined, invalidated, exhausted: budget.exhausted};
    }

    private async dedupBySimilarity(
        graph: ActiveMemoryGraph,
        now: Date,
        share: number,
    ): Promise<PassOutcome> {
        const budget = new MemoryRetentionBudget(share);
        const {candidates, examined, scanned} = await this.collect(
            graph,
            budget,
            [...graph.definitions.entities.values()],
            (accessor) => accessor[MEMORY_SOURCE_KIND_PROPERTY].eq('formation_auto').and(live(accessor)),
            'dedup-similarity',
        );
        const groups = new Map<string, RetentionCandidate[]>();
        for (const candidate of candidates) {
            const key = groupKey(
                candidate.entity.name,
                retentionDedupPartition(candidate),
            );
            const group = groups.get(key);
            if (group === undefined) groups.set(key, [candidate]);
            else group.push(candidate);
        }
        let invalidated = 0;
        for (const group of groups.values()) {
            for (const cluster of this.cluster(group)) {
                invalidated += await this.collapse(graph, cluster, now);
            }
        }
        if (invalidated > 0) this.restartScan(scanned);
        return {examined, invalidated, exhausted: budget.exhausted};
    }

    /**
     * Greedy single-representative clustering over a deterministic order, so
     * the outcome does not depend on the order the store happened to return
     * rows in. Sorted oldest first, which makes the earliest entry the
     * representative its restatements attach to.
     */
    private cluster(group: readonly RetentionCandidate[]): readonly RetentionCandidate[][] {
        const threshold = this.config.memoryRetentionDedupSimilarity;
        const ordered = [...group].sort(byAgeThenId);
        const clusters: {tokens: ReadonlySet<string>; members: RetentionCandidate[]}[] = [];
        let comparisons = 0;
        for (const candidate of ordered) {
            const tokens = memorySimilarityTokens(candidate.entity, candidate.node);
            let joined = false;
            for (const cluster of clusters) {
                if (comparisons >= MAX_DEDUP_COMPARISONS_PER_GROUP) break;
                comparisons += 1;
                if (jaccardSimilarity(tokens, cluster.tokens) < threshold) continue;
                cluster.members.push(candidate);
                joined = true;
                break;
            }
            if (!joined) clusters.push({tokens, members: [candidate]});
        }
        return clusters.map((cluster) => cluster.members);
    }

    /**
     * Keeps the best copy and retires the rest, pointing each at the survivor.
     *
     * Nothing is merged: the survivor is one of the rows exactly as it stands,
     * and no field of it is written. A duplicate whose payload carries
     * something the survivor lacks is therefore preserved rather than folded
     * in — reading it back through `asOf` is possible, guessing which of two
     * conflicting values to keep is not.
     */
    private async collapse(
        graph: ActiveMemoryGraph,
        group: readonly RetentionCandidate[],
        now: Date,
    ): Promise<number> {
        if (group.length < 2) return 0;
        const halfLife = this.config.memoryRetentionImportanceHalfLifeDays;
        const nowMs = now.getTime();
        const ordered = [...group].sort((left, right) =>
            compareDuplicateSurvivor(right.node, left.node, nowMs, halfLife));
        const [survivor, ...duplicates] = ordered;
        let invalidated = 0;
        for (const duplicate of duplicates) {
            if (!isRetentionEligible(duplicate.entity, duplicate.node, 'dedup')) continue;
            const retired = await invalidateForRetention({
                store: graph.store,
                entity: duplicate.entity,
                node: duplicate.node,
                pass: 'dedup',
                reason: MEMORY_RETENTION_REASON.dedup,
                supersededBy: survivor.node.id,
                now,
                validateCurrent: async (_current, transaction) => {
                    const currentSurvivor = await transaction.nodes[survivor.entity.name]
                        .getById(survivor.node.id);
                    return currentSurvivor !== null
                        && currentSurvivor !== undefined
                        && isCurrent(currentSurvivor)
                        && sameRetentionRevision(survivor.node, currentSurvivor);
                },
            });
            if (!retired) continue;
            this.metrics.recordInvalidated('dedup', duplicate.entity.name);
            invalidated += 1;
        }
        return invalidated;
    }

    /**
     * Reads one page per kind under a shared budget, resuming where the pass last stopped.
     *
     * The per-kind page is the pass share divided by the number of kinds. When the share is
     * smaller than the number of kinds, the starting kind rotates across ticks so the first
     * few declarations cannot consume every pass forever.
     *
     * The cursor is what makes "the rest waits for the next tick" true. Without it every
     * tick re-reads the same first page: the age-based passes get away with that because
     * retiring a row drops it out of their predicate, but quarantine, both dedup passes and
     * contradiction resolution write nothing when they decide nothing is due — so on any
     * graph larger than one page they would examine the same rows forever and never reach
     * the ones behind them. It lives in memory on purpose: a restart re-starting the sweep
     * from the top is correct, and paying for durable scan state is not.
     */
    private async collect(
        graph: ActiveMemoryGraph,
        budget: MemoryRetentionBudget,
        entities: readonly MemoryEntityDefinition[],
        where: (accessor: MemoryNodeAccessor) => MemoryPredicate,
        cursor: string,
    ): Promise<Readonly<{
        candidates: readonly RetentionCandidate[];
        examined: number;
        scanned: readonly string[];
    }>> {
        if (entities.length === 0) return {candidates: [], examined: 0, scanned: []};
        const perKind = Math.max(1, Math.floor(budget.remaining / entities.length));
        const candidates: RetentionCandidate[] = [];
        const scanned: string[] = [];
        let examined = 0;
        const graphCursor = `${graph.graphId}:${cursor}`;
        const start = (this.kindCursors.get(graphCursor) ?? 0) % entities.length;
        let visitedKinds = 0;
        for (let relativeIndex = 0; relativeIndex < entities.length; relativeIndex += 1) {
            const want = budget.request(Math.min(perKind, RETENTION_PAGE_SIZE));
            if (want === 0) break;
            const entity = entities[(start + relativeIndex) % entities.length];
            visitedKinds += 1;
            const key = `${graphCursor}:${entity.name}`;
            const offset = this.scanCursors.get(key) ?? 0;
            const found = await graph.store.nodes[entity.name].find({where, limit: want, offset});
            budget.spend(found.length);
            examined += found.length;
            for (const node of found) candidates.push({entity, node});
            // A short page is the end of the set; start the next sweep from the top.
            if (found.length < want) this.scanCursors.delete(key);
            else this.scanCursors.set(key, offset + found.length);
            scanned.push(key);
        }
        if (visitedKinds > 0) {
            this.kindCursors.set(graphCursor, (start + visitedKinds) % entities.length);
        }
        return {candidates, examined, scanned};
    }

    /**
     * Sends a pass back to the top of its sweep.
     *
     * Retiring a row removes it from the predicate the cursor was counted against, so an
     * offset taken before the write points past as many later rows as were retired. The
     * wrap-around bounds the damage to one sweep rather than losing those rows, which is
     * why this is a latency fix and not a correctness one. Restarting is nonetheless the
     * right response: what the pass just retired is gone from the result set, so the rows
     * it would have skipped now sit at offsets it has already read.
     */
    private restartScan(scanned: readonly string[]): void {
        for (const key of scanned) this.scanCursors.delete(key);
    }

    /** Records a conflict deliberately left alone, and why. */
    private leaveStanding(
        outcome: MemoryContradictionOutcome,
        read: number,
    ): Readonly<{retired: false; read: number}> {
        this.count(outcome);
        return {retired: false, read};
    }

    private count(outcome: MemoryContradictionOutcome): void {
        this.contradictions[outcome] += 1;
        this.metrics.recordContradiction(outcome);
    }
}

/**
 * Claim deduplication is scoped to its concrete subject/attribute slot. The
 * slot digest is engine-owned and includes the `about` targets, so equal prose
 * about two people can never enter the same cluster. A legacy or malformed
 * claim without that digest is isolated rather than guessed from its text.
 */
function retentionDedupPartition(candidate: RetentionCandidate): string {
    if (candidate.entity.claim === null) return 'non-claim';
    const slot = candidate.node[MEMORY_CLAIM_SLOT_DIGEST_PROPERTY];
    return typeof slot === 'string' && slot.length > 0
        ? `slot:${slot}`
        : `isolated:${candidate.entity.name}:${candidate.node.id}`;
}

export function allocateRetentionPartitionBudgets(
    partitions: readonly MemoryRetentionPass[],
    totalBudget: number,
    start: number,
): readonly number[] {
    if (partitions.length === 0 || totalBudget <= 0) return partitions.map(() => 0);
    const allocations = partitions.map(() => 0);
    for (let unit = 0; unit < totalBudget; unit += 1) {
        allocations[(start + unit) % partitions.length] += 1;
    }
    for (const [index, pass] of partitions.entries()) {
        if (pass !== 'contradiction' || allocations[index] !== 1) continue;
        const donor = allocations.findIndex((allocation, candidate) => (
            candidate !== index
            && allocation > (partitions[candidate] === 'contradiction' ? 2 : 1)
        ));
        const fallbackDonor = donor >= 0
            ? donor
            : allocations.findIndex((allocation, candidate) => (
                candidate !== index
                && partitions[candidate] !== 'contradiction'
                && allocation === 1
            ));
        if (fallbackDonor < 0) continue;
        allocations[fallbackDonor] -= 1;
        allocations[index] += 1;
    }
    return Object.freeze(allocations);
}

/**
 * The collection for a relation, or `undefined` when this installation does not
 * declare it. The relations retention uses arrive from packages, so an older
 * package set is a reason to skip a pass rather than to fail a tick.
 */
function edgeCollection(
    graph: ActiveMemoryGraph,
    relation: string,
): MemoryEdgeCollection | undefined {
    if (!graph.definitions.relations.has(relation)) return undefined;
    return graph.store.edges[relation] as MemoryEdgeCollection | undefined;
}

function neverRecalled(node: MemoryStoreNode): boolean {
    const count = node[MEMORY_ACCESS_COUNT_PROPERTY];
    if (typeof count === 'number' && count > 0) return false;
    return !(typeof node[MEMORY_LAST_ACCESSED_AT_PROPERTY] === 'string');
}

function olderThan(instant: number | null, now: Date, ttlMs: number): boolean {
    if (instant === null) return false;
    return now.getTime() - instant >= ttlMs;
}

function sameEdgeRevision(expected: MemoryStoreEdge, current: MemoryStoreEdge): boolean {
    const expectedVersion = expected.meta.version;
    const currentVersion = current.meta.version;
    return expected.id === current.id
        && expected.kind === current.kind
        && expected.fromKind === current.fromKind
        && expected.fromId === current.fromId
        && expected.toKind === current.toKind
        && expected.toId === current.toId
        && expectedVersion === currentVersion;
}

function pairKey(source: RetentionCandidate, edge: MemoryStoreEdge): string {
    const ends = [
        groupKey(source.entity.name, source.node.id),
        groupKey(edge.toKind, edge.toId),
    ].sort();
    return groupKey(...ends);
}

function byAgeThenId(left: RetentionCandidate, right: RetentionCandidate): number {
    const leftAge = believedSince(left.node) ?? 0;
    const rightAge = believedSince(right.node) ?? 0;
    if (leftAge !== rightAge) return leftAge - rightAge;
    return left.node.id < right.node.id ? -1 : left.node.id > right.node.id ? 1 : 0;
}

function readInstant(value: unknown): number | null {
    if (typeof value !== 'string' || value.length === 0) return null;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
}
