import {Injectable, Logger} from '@nestjs/common';
import {AppConfig} from '../../platform/config/app.config';
import {
    MEMORY_ACCESS_COUNT_PROPERTY,
    MEMORY_LAST_ACCESSED_AT_PROPERTY,
} from './memory-graph-schema';
import {isCurrentKnowledge} from './memory-dimensions';
import type {MemoryNode} from './memory.contracts';
import type {
    MemoryStore,
    MemoryStoreCollections,
    MemoryStoreNode,
} from './memory-store.types';

export type MemoryAccessStampToken = Pick<
    MemoryNode,
    'entity' | 'id' | 'createdAt' | 'updatedAt'
>;

/**
 * Records that an entry was recalled — rarely, and never more than a fixed
 * number of entries per recall.
 *
 * **The throttle is a storage budget, not an optimisation.** Under
 * `memory.history.enabled` the store appends one history row carrying a full
 * snapshot of every property on each write; measured on SQLite that is roughly
 * 0.9 KB per write for a plain note and about 5.5 KB per write once a 1024-dim
 * vector is stored inline in the node's props. Stamping every hit of every
 * recall would therefore make the database grow with READS, at a rate set by
 * how often people ask questions rather than by how much is remembered. One
 * stamp per entry per interval, capped per recall, bounds that to something
 * proportional to the number of distinct entries actually being used.
 *
 * Everything here is best-effort. A recall is a read, and a failure to record
 * that it happened must never turn into a failed recall, so the whole pass is
 * swallowed and logged.
 *
 * **Known interaction.** A stamp is an ordinary node update, so it advances
 * `meta.updatedAt` — the field the `recency` ranking signal decays on. An entry
 * that keeps being recalled therefore keeps a high recency score, which turns
 * that signal into "recently written *or* used" rather than strictly "recently
 * written". The effect is deliberate and bounded by the stamp interval (a
 * six-hour throttle against a thirty-day half-life), and it behaves as a weak
 * usage prior; separating the two would need a second stored timestamp, which is
 * not worth another engine property for a 0.15-weight signal. Anyone who
 * later decides it is should note that `meta.updatedAt` cannot be preserved
 * across a write, so the split has to be an explicit property.
 */
@Injectable()
export class MemoryAccessStampService {
    private readonly logger = new Logger(MemoryAccessStampService.name);

    constructor(private readonly config: AppConfig) {}

    get enabled(): boolean {
        return this.config.memoryAccessStampEnabled;
    }

    /**
     * Stamps the entries a recall actually returned.
     *
     * Never called for an `asOf` recall: reading history must not rewrite it,
     * and a stamp would record an access against the coordinate the caller was
     * looking *through* rather than the one they were looking *at*.
     */
    async stamp(
        store: MemoryStore,
        refs: readonly MemoryAccessStampToken[],
        now: number = Date.now(),
    ): Promise<number> {
        if (!this.enabled || refs.length === 0) return 0;
        try {
            return await store.transaction(async (transaction) => {
                // Due-ness first, cap second. Capping the refs before asking which of them are
                // due makes the cap positional. The read and updates share this serialized
                // transaction so concurrent recalls cannot all observe the same old stamp,
                // append duplicate history snapshots, and overwrite one another's counts.
                const due = (await this.selectDue(transaction, refs, now))
                    .slice(0, this.config.memoryAccessStampMaxPerRecall);
                const stampedAt = new Date(now).toISOString();
                for (const node of due) {
                    const previous = node[MEMORY_ACCESS_COUNT_PROPERTY];
                    await transaction.nodes[node.kind].update(node.id, {
                        [MEMORY_LAST_ACCESSED_AT_PROPERTY]: stampedAt,
                        [MEMORY_ACCESS_COUNT_PROPERTY]:
                            (typeof previous === 'number' && Number.isFinite(previous) ? previous : 0) + 1,
                    });
                }
                return due.length;
            });
        } catch (error) {
            this.logger.warn(
                'Memory access stamping failed and was skipped: '
                + (error instanceof Error ? error.message : String(error)),
            );
            return 0;
        }
    }

    /**
     * The deduplicated subset of candidates whose last stamp is older than the
     * configured interval, in the caller's ranked order. One `getByIds` per
     * entity kind, so the read cost is bounded by the number of kinds in the
     * result rather than by its length.
     */
    private async selectDue(
        store: MemoryStoreCollections,
        refs: readonly MemoryAccessStampToken[],
        now: number,
    ): Promise<readonly MemoryStoreNode[]> {
        const byEntity = new Map<string, Map<string, MemoryAccessStampToken>>();
        for (const ref of refs) {
            const entries = byEntity.get(ref.entity);
            if (entries === undefined) {
                byEntity.set(ref.entity, new Map([[ref.id, ref]]));
            } else if (!entries.has(ref.id)) {
                entries.set(ref.id, ref);
            }
        }
        const dueByEntity = new Map<string, Map<string, MemoryStoreNode>>();
        for (const [entity, entries] of byEntity) {
            const dueById = new Map<string, MemoryStoreNode>();
            for (const node of await store.nodes[entity].getByIds([...entries.keys()])) {
                if (node === null || node === undefined) continue;
                const expected = entries.get(node.id);
                if (
                    expected !== undefined
                    && matchesStampToken(node, expected)
                    && this.isDue(node[MEMORY_LAST_ACCESSED_AT_PROPERTY], now)
                ) {
                    dueById.set(node.id, node);
                }
            }
            dueByEntity.set(entity, dueById);
        }

        const due: MemoryStoreNode[] = [];
        const seenByEntity = new Map<string, Set<string>>();
        for (const ref of refs) {
            const seenIds = seenByEntity.get(ref.entity);
            if (seenIds?.has(ref.id) === true) continue;
            if (seenIds === undefined) seenByEntity.set(ref.entity, new Set([ref.id]));
            else seenIds.add(ref.id);

            const node = dueByEntity.get(ref.entity)?.get(ref.id);
            if (node !== undefined) due.push(node);
        }
        return due;
    }

    private isDue(lastAccessedAt: unknown, now: number): boolean {
        if (typeof lastAccessedAt !== 'string') return true;
        const stamped = Date.parse(lastAccessedAt);
        // An unparseable stamp is a corrupt one; rewriting it is the repair.
        if (!Number.isFinite(stamped)) return true;
        return now - stamped >= this.config.memoryAccessStampIntervalMs;
    }
}

function matchesStampToken(node: MemoryStoreNode, expected: MemoryAccessStampToken): boolean {
    if (!isCurrentKnowledge(node)) return false;
    if (node.meta.createdAt !== expected.createdAt || node.meta.updatedAt !== expected.updatedAt) {
        return false;
    }
    return true;
}
