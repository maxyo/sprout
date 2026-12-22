import {createHash, randomUUID} from 'node:crypto';
import {Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown} from '@nestjs/common';
import {DataSource} from 'typeorm';
import type Database from 'better-sqlite3';
import {z} from 'zod';
import {TokenCipherService} from '../../identity/auth/token-cipher.service';
import type {McpToolContext} from '../../mcp/contracts/mcp-tool.types';
import {MemoryGraphService} from '../memory-graph.service';
import type {MemoryGraphDefinitions} from '../memory-graph-definitions';
import type {MemoryEdgeCollection, MemoryNodeCollection, MemoryStore, MemoryStoreEdge, MemoryStoreNode, MemoryStoreTransaction} from '../memory-store.types';
import {toMemoryEdge, toMemoryNode} from '../memory-node-mapping';
import {administratorMemoryContext} from '../memory-administrator-context';
import type {MemoryFormationJob} from '../formation/memory-formation.contracts';
import {
    currentMemoryHistoryContext, MEMORY_HISTORY_RETENTION_MS, MemoryHistoryAttributionSchema,
    MemoryHistoryEnvelopeSchema, MemoryHistoryEventSchema, MemoryHistoryListSchema,
    MemoryHistoryChangeSnapshotSchema, type MemoryHistoryChangeSnapshot,
    MemoryHistoryEdgeSnapshotSchema, MemoryHistoryRelationSnapshotSchema, type MemoryHistoryRelationSnapshot,
    type MemoryHistoryAttribution, type MemoryHistoryEvent,
    withMemoryHistoryContext,
} from './memory-history.contracts';

const JsonSchema = z.json();
const RowSchema = z.object({payload: z.string()});
const SnapshotRowSchema = z.object({snapshotId: z.string(), ciphertext: z.string(), expiresAt: z.string()});
const EventRowSchema = MemoryHistoryEventSchema.omit({attributions: true}).extend({attributionsJson: z.string()});
const CoverageRowSchema = z.object({startedAt: z.string()});
type Change = {entity: string; before: MemoryStoreNode | null; after: MemoryStoreNode | null};
type EdgeChange = {relation: string; before: MemoryStoreEdge | null; after: MemoryStoreEdge | null};
type TransactionChanges = {teamId: string; definitions: MemoryGraphDefinitions; changes: Map<string, Change>; edges: Map<string, EdgeChange>; corrections: Map<string, string>};
type CapturedChange = {key: string; entity: string; recordId: string; operation: 'created' | 'changed' | 'deleted'; snapshot: MemoryHistoryChangeSnapshot};
type CapturedEdgeChange = {key: string; entity: string; recordId: string;
    operation: 'relation_added' | 'relation_changed' | 'relation_removed'; snapshot: MemoryHistoryRelationSnapshot};


@Injectable()
export class MemoryHistoryService implements OnApplicationBootstrap, OnApplicationShutdown {
    private readonly logger = new Logger(MemoryHistoryService.name);
    private timer: NodeJS.Timeout | null = null;
    private projection: Promise<void> | null = null;
    private readonly transactions = new WeakMap<MemoryStoreTransaction, TransactionChanges>();

    constructor(private readonly graph: MemoryGraphService, private readonly dataSource: DataSource,
        private readonly cipher: TokenCipherService) {}

    onApplicationBootstrap(): void {
        this.timer = setInterval(() => { void this.project().catch(() => { this.logger.warn('Memory history projection pending; durable graph events retained.'); }); }, 5_000);
        this.timer.unref();
    }
    async onApplicationShutdown(): Promise<void> {
        if (this.timer !== null) clearInterval(this.timer);
        await this.projection;
    }

    instrumentStore(store: MemoryStore, definitions: MemoryGraphDefinitions, context: McpToolContext): MemoryStore {
        const database = this.graph.historyDatabase();
        if (database === null || context.teamId === undefined) return store;
        const historyContext = currentMemoryHistoryContext();
        const actor = administratorMemoryContext(context);
        const attribution = historyContext?.attributions ?? [this.attribution(context)];
        database.prepare('INSERT OR IGNORE INTO sprout_memory_history_coverage VALUES (?, ?)').run(context.teamId, new Date().toISOString());
        return new Proxy(store, {get: (target, property): unknown => {
            if (property !== 'transaction') {
                const value: unknown = Reflect.get(target, property, target);
                return typeof value === 'function' ? value.bind(target) : value;
            }
            return async <T>(work: (transaction: MemoryStoreTransaction) => Promise<T>): Promise<T> => {
                const transactionId = randomUUID();
                const durableAttributions = await this.resolveAttributionList(context.teamId ?? '', attribution);
                return target.transaction(async (transaction) => {
                    const changes = new Map<string, Change>();
                    const edges = new Map<string, EdgeChange>();
                    const wrapped: MemoryStoreTransaction = {
                        edges: new Proxy(transaction.edges, {get: (collections, name): unknown => {
                            const collection = Reflect.get(collections, name) as MemoryEdgeCollection | undefined;
                            if (typeof name !== 'string' || collection === undefined || !definitions.relations.has(name)) return collection;
                            return instrumentEdges(collection, name, edges);
                        }}),
                        nodes: new Proxy(transaction.nodes, {get: (nodes, name): unknown => {
                            const collection = Reflect.get(nodes, name) as MemoryNodeCollection | undefined;
                            if (typeof name !== 'string' || collection === undefined || !definitions.entities.has(name)) return collection;
                            return instrumentCollection(collection, name, changes);
                        }}),
                    };
                    const captured: TransactionChanges = {teamId: context.teamId ?? '', definitions, changes, edges, corrections: new Map()};
                    this.transactions.set(wrapped, captured);
                    let result: T;
                    try { result = await work(wrapped); }
                    finally { this.transactions.delete(wrapped); }
                    for (const change of committedChanges(captured)) {
                        const node = change.snapshot.after ?? change.snapshot.before;
                        if (node === null) continue;
                        const source = historyContext?.source ?? (actor === undefined ? node.system.sourceKind ?? 'system' : 'human_explicit');
                        this.enqueue(database, {
                            eventId: digest({transactionId, key: change.key}), teamId: captured.teamId, occurredAt: new Date().toISOString(),
                            operation: change.operation,
                            source, stage: historyContext?.stage ?? (actor !== undefined ? 'human' : source === 'projection' ? 'projection'
                                : context.workflowRun !== undefined ? 'workflow_step' : 'tool_delivery'),
                            entity: change.entity, recordId: change.recordId,
                            originInvocationId: context.idempotencyKey ?? context.actionInstanceId ?? null,
                            attributions: durableAttributions,
                        }, change.snapshot);
                    }
                    for (const change of committedEdgeChanges(captured)) {
                        const source = historyContext?.source ?? (actor !== undefined ? 'human_explicit'
                            : context.agentName !== undefined || context.origin?.kind === 'agent' ? 'agent_explicit'
                                : context.workflowRun !== undefined || context.origin?.kind === 'workflow' ? 'workflow' : 'system');
                        this.enqueue(database, {
                            eventId: digest({transactionId, key: change.key}), teamId: captured.teamId, occurredAt: new Date().toISOString(),
                            operation: change.operation, source,
                            stage: historyContext?.stage ?? (actor !== undefined ? 'human' : source === 'projection' ? 'projection'
                                : context.workflowRun !== undefined ? 'workflow_step' : 'tool_delivery'),
                            entity: change.entity, recordId: change.recordId,
                            originInvocationId: context.idempotencyKey ?? context.actionInstanceId ?? null,
                            attributions: durableAttributions,
                        }, change.snapshot);
                    }
                    return result;
                });
            };
        }});
    }

    recordCorrection(transaction: MemoryStoreTransaction, before: {entity: string; id: string}, after: {entity: string; id: string}): void {
        if (before.entity === after.entity && before.id === after.id) return;
        this.transactions.get(transaction)?.corrections.set(`${after.entity}/${after.id}`, `${before.entity}/${before.id}`);
    }

    transactionChanges(transaction: MemoryStoreTransaction): readonly {entity: string; id: string; operation: 'created' | 'changed' | 'deleted'; snapshotId: string | null}[] | null {
        const captured = this.transactions.get(transaction);
        if (captured === undefined) return null;
        return committedChanges(captured).map((change) => ({entity: change.entity, id: change.recordId,
            operation: change.operation, snapshotId: this.snapshotReference(captured.teamId, change.snapshot)}));
    }

    private attribution(context: McpToolContext): MemoryHistoryAttribution {
        return MemoryHistoryAttributionSchema.parse({runId: context.parentRunId ?? null,
            conversationKey: context.scopeSource === 'workflow' ? null : context.scopeId ?? null, userId: context.userId ?? null,
            agentId: context.agentName ?? (context.origin?.kind === 'agent' ? context.origin.agentName : null),
            workflowRunId: context.workflowRun?.id ?? (context.origin?.kind === 'workflow' ? context.origin.runId : null),
            workflowStepId: context.workflowRun?.nodeId ?? (context.origin?.kind === 'workflow' ? context.origin.stepId : null),
            channel: context.chat?.channel ?? null, threadId: context.threadTs ?? null});
    }

    private enqueue(database: Database.Database, event: Omit<MemoryHistoryEvent, 'snapshotId' | 'snapshotStatus'>, payload: unknown): MemoryHistoryEvent {
        const expiresAt = new Date(Date.parse(event.occurredAt) + MEMORY_HISTORY_RETENTION_MS).toISOString();
        const validatedPayload = JsonSchema.parse(payload);
        const snapshotId = this.cipher.isReady() ? digest({teamId: event.teamId, payload: validatedPayload}) : null;
        const envelope = MemoryHistoryEnvelopeSchema.parse({version: 1,
            event: {...event, snapshotId, snapshotStatus: snapshotId === null ? 'unavailable' : 'available'},
            snapshot: snapshotId === null ? null : {snapshotId, ciphertext: this.cipher.encrypt(JSON.stringify(validatedPayload)), expiresAt}});
        database.prepare('INSERT OR IGNORE INTO sprout_memory_history_outbox(eventId, teamId, payload, occurredAt) VALUES (?, ?, ?, ?)')
            .run(event.eventId, event.teamId, JSON.stringify(envelope), event.occurredAt);
        database.prepare('INSERT OR IGNORE INTO sprout_memory_history_coverage VALUES (?, ?)').run(event.teamId, event.occurredAt);
        return envelope.event;
    }

    async recordToolDelivery(context: McpToolContext, toolName: string, finalResult: unknown, deliveryId: string, originInvocationId?: string): Promise<void> {
        if (!toolName.startsWith('memory_') || context.teamId === undefined) return;
        const references = deliveredReferences(finalResult);
        if (references.length === 0) return;
        await this.recordDelivery(context, finalResult, references, deliveryId, 'tool_delivery', originInvocationId);
    }

    async recordDelivery(context: McpToolContext, exactPayload: unknown, references: readonly Readonly<{entity: string; id: string}>[],
        deliveryId: string, stage: MemoryHistoryEvent['stage'], originInvocationId?: string): Promise<void> {
        if (context.teamId === undefined || references.length === 0) return;
        await this.graph.requireForTeam(context.teamId);
        const database = this.graph.historyDatabase();
        if (database === null) return;
        const attribution = await this.resolveAttributionList(context.teamId, currentMemoryHistoryContext()?.attributions ?? [this.attribution(context)]);
        database.transaction(() => {
            for (const reference of new Map(references.map((ref) => [`${ref.entity}/${ref.id}`, ref])).values()) {
                this.enqueue(database, {eventId: digest({teamId: context.teamId, runId: context.parentRunId ?? null,
                    workflowRunId: context.workflowRun?.id ?? null, workflowStepId: context.workflowRun?.nodeId ?? null,
                    deliveryId, stage, reference}),
                    teamId: context.teamId ?? '', occurredAt: new Date().toISOString(), operation: 'used', source: currentMemoryHistoryContext()?.source ?? stage,
                    stage, entity: reference.entity, recordId: reference.id, originInvocationId: originInvocationId ?? context.idempotencyKey ?? context.actionInstanceId ?? null,
                    attributions: [...attribution]}, exactPayload);
            }
        })();
    }

    async recordFormationDelivery(job: MemoryFormationJob, exactPayload: unknown,
        references: readonly Readonly<{entity: string; id: string}>[], stage: MemoryHistoryEvent['stage'], agentId: string): Promise<void> {
        const rows: unknown = await this.dataSource.query('SELECT sourceRunIdsJson FROM memory_history_formation WHERE teamId=? AND jobId=?', [job.teamId, job.id]);
        const saved = z.array(z.object({sourceRunIdsJson: z.string()})).parse(rows).at(0);
        const sourceRunIds = saved === undefined ? [] : z.array(z.number().int().positive()).parse(JSON.parse(saved.sourceRunIdsJson));
        const attributions = (sourceRunIds.length === 0 ? [job.sourceRunId] : sourceRunIds).map((runId) => MemoryHistoryAttributionSchema.parse({
            runId, formationJobId: job.id, conversationKey: job.conversationKey, userId: job.requestingUserId, agentId,
            workflowRunId: job.sourceWorkflowRunId, workflowStepId: job.sourceWorkflowNodeId}));
        await withMemoryHistoryContext({attributions, source: 'formation_auto', stage}, () => this.recordDelivery({teamId: job.teamId,
            userId: job.requestingUserId, parentRunId: job.sourceRunId, agentName: agentId}, exactPayload, references,
        `formation:${job.id}:${job.attempts}:${stage}`, stage));
    }

    saveReplay(teamId: string, receiptId: string, payload: unknown): boolean {
        const database = this.graph.historyDatabase();
        if (database === null || !this.cipher.isReady()) return false;
        database.prepare('INSERT OR IGNORE INTO sprout_memory_history_replays VALUES (?, ?, ?, ?)').run(receiptId, teamId,
            this.cipher.encrypt(JSON.stringify(JsonSchema.parse(payload))), new Date(Date.now() + MEMORY_HISTORY_RETENTION_MS).toISOString());
        return true;
    }
    snapshotReference(teamId: string, payload: unknown): string | null {
        return this.cipher.isReady() ? digest({teamId, payload: JsonSchema.parse(payload)}) : null;
    }
    readReplay(teamId: string, receiptId: string): unknown {
        const row: unknown = this.graph.historyDatabase()?.prepare('SELECT ciphertext FROM sprout_memory_history_replays WHERE receiptId = ? AND teamId = ? AND expiresAt > ?')
            .get(receiptId, teamId, new Date().toISOString());
        if (row === undefined || row === null || !this.cipher.isReady()) return null;
        try { return JsonSchema.parse(JSON.parse(this.cipher.decrypt(z.object({ciphertext: z.string()}).parse(row).ciphertext))); }
        catch { return null; }
    }

    project(): Promise<void> {
        if (this.projection !== null) return this.projection;
        this.projection = this.projectPending().finally(() => { this.projection = null; });
        return this.projection;
    }
    private async projectPending(): Promise<void> {
        const database = this.graph.historyDatabase();
        if (database === null || graphTransactionOpen(database) || !this.dataSource.isInitialized) return;
        const now = new Date().toISOString();
        const cutoff = new Date(Date.now() - MEMORY_HISTORY_RETENTION_MS).toISOString();
        const rows = z.array(RowSchema).parse(database.prepare('SELECT payload FROM sprout_memory_history_outbox WHERE projected = 0 AND occurredAt >= ? ORDER BY occurredAt LIMIT 1000').all(cutoff));
        for (const row of rows) {
            const envelope = MemoryHistoryEnvelopeSchema.parse(JSON.parse(row.payload));
            await this.dataSource.transaction(async (manager) => {
                const event = await this.resolveAttributions(envelope.event);
                if (envelope.snapshot !== null) await manager.query(`INSERT INTO memory_history_snapshots(snapshotId,teamId,ciphertext,expiresAt) VALUES (?,?,?,?)
                    ON CONFLICT(snapshotId) DO UPDATE SET expiresAt = MAX(expiresAt, excluded.expiresAt)`,
                [envelope.snapshot.snapshotId, event.teamId, envelope.snapshot.ciphertext, envelope.snapshot.expiresAt]);
                await manager.query(`INSERT INTO memory_history_events VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(eventId) DO NOTHING`,
                    [event.eventId, event.teamId, event.occurredAt, event.operation, event.source, event.stage, event.entity, event.recordId,
                        event.snapshotId, event.snapshotStatus, event.originInvocationId, JSON.stringify(event.attributions),
                        new Date(Date.parse(event.occurredAt) + MEMORY_HISTORY_RETENTION_MS).toISOString()]);
                const coverage = CoverageRowSchema.parse(database.prepare('SELECT startedAt FROM sprout_memory_history_coverage WHERE teamId = ?').get(event.teamId));
                await manager.query('INSERT OR IGNORE INTO memory_history_coverage VALUES (?, ?)', [event.teamId, coverage.startedAt]);
            });
            if (!database.inTransaction) database.prepare('UPDATE sprout_memory_history_outbox SET projected = 1 WHERE eventId = ?').run(envelope.event.eventId);
        }
        await this.dataSource.query('DELETE FROM memory_history_events WHERE expiresAt <= ?', [now]);
        await this.dataSource.query('DELETE FROM memory_history_snapshots WHERE expiresAt <= ?', [now]);
        await this.dataSource.query("DELETE FROM memory_history_formation WHERE status IN ('completed','failed') AND julianday(createdAt) < julianday(?)", [cutoff]);
        if (!database.inTransaction) {
            database.prepare('DELETE FROM sprout_memory_history_outbox WHERE projected = 1 OR occurredAt < ?').run(cutoff);
            database.prepare('DELETE FROM sprout_memory_history_replays WHERE expiresAt <= ?').run(now);
        }
        if (rows.length === 1_000 && !graphTransactionOpen(database)) await this.projectPending();
    }

    private async resolveAttributions(event: MemoryHistoryEvent): Promise<MemoryHistoryEvent> {
        return {...event, attributions: await this.resolveAttributionList(event.teamId, event.attributions)};
    }

    private async resolveAttributionList(teamId: string, attributions: readonly MemoryHistoryAttribution[]): Promise<MemoryHistoryAttribution[]> {
        if (!this.dataSource.isInitialized) return [...attributions];
        const resolved: MemoryHistoryAttribution[] = [];
        for (const attribution of attributions) {
            if (attribution.messageId !== null) { resolved.push(attribution); continue; }
            const workflowRows: unknown = attribution.workflowRunId === null ? [] : await this.dataSource.query(
                `SELECT conversationTraceId, sourceAgentRunId
                FROM workflow_runs WHERE id=? AND COALESCE(attributionTeamId,direction)=?`, [attribution.workflowRunId, teamId]);
            const workflow = z.array(z.object({conversationTraceId: z.string().nullable(),
                sourceAgentRunId: z.number().int().positive().nullable()})).parse(workflowRows).at(0);
            const runId = workflow?.sourceAgentRunId ?? attribution.runId;
            const rows: unknown = runId === null ? [] : await this.dataSource.query(`WITH RECURSIVE lineage AS (
                SELECT id,parentRunId,teamId,conversationTraceId,scopeId,0 AS depth,CASE WHEN id=? THEN 0 ELSE 1 END AS originOrder
                FROM runs WHERE id IN (?,?) AND teamId=?
                UNION ALL SELECT p.id,p.parentRunId,p.teamId,p.conversationTraceId,p.scopeId,l.depth+1,l.originOrder FROM runs p
                JOIN lineage l ON p.id=l.parentRunId AND p.teamId=l.teamId WHERE l.depth<32
                ) SELECT r.conversationTraceId, r.scopeId, t.id AS messageId, t.conversationId,
                t.channel, t.threadId FROM lineage r LEFT JOIN panel_conversation_turns t ON t.agentRunId=r.id AND t.teamId=r.teamId
                ORDER BY t.id IS NULL,r.originOrder,r.depth LIMIT 1`, [attribution.runId ?? runId, runId, attribution.runId, teamId]);
            const run = z.array(z.object({conversationTraceId: z.string().nullable(), scopeId: z.string().nullable(),
                messageId: z.string().nullable(), conversationId: z.string().nullable(), channel: z.string().nullable(), threadId: z.string().nullable()})).parse(rows).at(0);
            const conversationKey = run?.conversationId ?? workflow?.conversationTraceId ?? run?.conversationTraceId
                ?? attribution.conversationKey ?? run?.scopeId ?? null;
            resolved.push({...attribution, conversationKey: conversationKey?.startsWith('workflow:') === true ? null : conversationKey,
                messageId: run?.messageId ?? attribution.messageId, channel: run?.channel ?? attribution.channel, threadId: run?.threadId ?? attribution.threadId});
        }
        return resolved;
    }

    async listEvents(input: z.input<typeof MemoryHistoryListSchema>): Promise<{items: MemoryHistoryEvent[]; total: number; coverage: {startedAt: string | null; retentionDays: number}}> {
        const query = MemoryHistoryListSchema.parse(input);
        await this.project();
        const clauses = ['teamId = ?', 'expiresAt > ?'];
        const parameters: unknown[] = [query.teamId, new Date().toISOString()];
        for (const field of ['operation', 'stage', 'entity', 'source'] as const) if (query[field] !== undefined) {
            clauses.push(`${field} = ?`); parameters.push(query[field]);
        }
        for (const field of ['conversationKey', 'runId', 'agentId', 'messageId', 'workflowRunId', 'workflowStepId'] as const) if (query[field] !== undefined) {
            clauses.push(`EXISTS (SELECT 1 FROM json_each(attributionsJson) a WHERE json_extract(a.value, '$.${field}') = ?)`); parameters.push(query[field]);
        }
        const where = clauses.join(' AND ');
        const counts: unknown = await this.dataSource.query(`SELECT COUNT(*) AS total FROM memory_history_events WHERE ${where}`, parameters);
        const rows: unknown = await this.dataSource.query(`SELECT eventId,teamId,occurredAt,operation,source,stage,entity,recordId,snapshotId,snapshotStatus,originInvocationId,attributionsJson FROM memory_history_events WHERE ${where} ORDER BY occurredAt,eventId LIMIT ? OFFSET ?`, [...parameters, query.limit, query.offset]);
        return {items: z.array(EventRowSchema).parse(rows).map(({attributionsJson, ...event}) => {
            const attributions: unknown = JSON.parse(attributionsJson);
            return MemoryHistoryEventSchema.parse({...event, attributions});
        }),
        total: z.array(z.object({total: z.number()})).parse(counts)[0].total, coverage: await this.coverage(query.teamId)};
    }
    async coverage(teamId: string): Promise<{startedAt: string | null; retentionDays: number}> {
        const rows: unknown = await this.dataSource.query('SELECT startedAt FROM memory_history_coverage WHERE teamId = ?', [teamId]);
        return {startedAt: z.array(CoverageRowSchema).parse(rows).at(0)?.startedAt ?? null, retentionDays: 365};
    }

    async listFormationStates(input: {teamId: string; conversationKey?: string; runId?: number; offset?: number; limit?: number}): Promise<{
        items: {jobId: string; jobKind: string; status: 'pending' | 'completed' | 'failed' | 'unavailable';
            sourceRunIds: number[]; conversationKey: string | null; agentId: string; workflowRunId: string | null;
            workflowStepId: string | null; createdAt: string; updatedAt: string; finishedAt: string | null;
            historyStatus: 'available' | 'unavailable'; phases: {phase: string; status: string}[]}[]; total: number;
    }> {
        const query = MemoryHistoryListSchema.pick({teamId: true, conversationKey: true, runId: true, offset: true, limit: true}).parse(input);
        const clauses = ['teamId = ?'];
        const parameters: unknown[] = [query.teamId];
        if (query.conversationKey !== undefined) { clauses.push('conversationKey = ?'); parameters.push(query.conversationKey); }
        if (query.runId !== undefined) { clauses.push('(sourceRunId = ? OR EXISTS (SELECT 1 FROM json_each(sourceRunIdsJson) WHERE value = ?))'); parameters.push(query.runId, query.runId); }
        const where = clauses.join(' AND ');
        const counts: unknown = await this.dataSource.query(`SELECT COUNT(*) AS total FROM memory_history_formation WHERE ${where}`, parameters);
        const rows: unknown = await this.dataSource.query(`SELECT * FROM memory_history_formation WHERE ${where} ORDER BY createdAt,jobId LIMIT ? OFFSET ?`, [...parameters, query.limit, query.offset]);
        const items = z.array(z.object({jobId: z.string(), jobKind: z.string(), status: z.enum(['queued','deferred','running','completed','failed']),
            sourceRunId: z.number(), sourceRunIdsJson: z.string(), conversationKey: z.string().nullable(), agentId: z.string(),
            workflowRunId: z.string().nullable(), workflowStepId: z.string().nullable(), createdAt: z.string(), updatedAt: z.string(),
            finishedAt: z.string().nullable(), phaseTelemetryJson: z.string().nullable(), receiptVersion: z.number().nullable(), receiptHistoryStatus: z.string().nullable()})).parse(rows).map((row) => {
                const phases = row.phaseTelemetryJson === null ? [] : z.object({phases: z.array(z.object({phase: z.string(), status: z.string()}))}).parse(JSON.parse(row.phaseTelemetryJson)).phases;
                const sourceRunIds = z.array(z.number().int().positive()).parse(JSON.parse(row.sourceRunIdsJson));
                return {jobId: row.jobId, jobKind: row.jobKind,
                    status: row.status === 'completed' ? 'completed' as const : row.status === 'failed' ? 'failed' as const : 'pending' as const,
                    sourceRunIds: sourceRunIds.length === 0 ? [row.sourceRunId] : sourceRunIds,
                    conversationKey: row.conversationKey, agentId: row.agentId, workflowRunId: row.workflowRunId,
                    workflowStepId: row.workflowStepId, createdAt: row.createdAt, updatedAt: row.updatedAt, finishedAt: row.finishedAt,
                    historyStatus: row.receiptVersion === 2 && row.receiptHistoryStatus === 'available' ? 'available' as const : 'unavailable' as const, phases};
            });
        return {items, total: z.array(z.object({total: z.number()})).parse(counts)[0].total};
    }

    async daily(input: {teamId: string; from: string; to: string; timezone: string; entity?: string}): Promise<{
        coverage: {startedAt: string | null; retentionDays: number};
        days: {date: string; available: boolean; partial: boolean; created: number | null; changed: number | null; usageHits: number | null;
            distinctUsed: number | null; sources: Record<string, number>}[];
    }> {
        const query = z.strictObject({teamId: z.string().min(1), from: z.iso.date(), to: z.iso.date(),
            timezone: z.string().min(1), entity: z.string().optional()}).parse(input);
        const formatter = new Intl.DateTimeFormat('en-CA', {timeZone: query.timezone, year: 'numeric', month: '2-digit', day: '2-digit'});
        const dayOf = (value: string): string => {
            const parts = formatter.formatToParts(new Date(value));
            const requirePart = (type: string): string => {
                const part = parts.find((candidate) => candidate.type === type);
                if (part === undefined) throw new Error(`Calendar formatter omitted ${type}.`);
                return part.value;
            };
            return `${requirePart('year')}-${requirePart('month')}-${requirePart('day')}`;
        };
        const duration = Date.parse(query.to) - Date.parse(query.from);
        if (duration < 0 || duration > MEMORY_HISTORY_RETENTION_MS) throw new Error('Memory history period must contain at most 366 days.');
        await this.project();
        const coverage = await this.coverage(query.teamId);
        const parameters: unknown[] = [query.teamId, new Date(Date.parse(query.from) - 86_400_000).toISOString(), new Date(Date.parse(query.to) + 2 * 86_400_000).toISOString()];
        if (query.entity !== undefined) parameters.push(query.entity);
        const rows: unknown = await this.dataSource.query(`SELECT occurredAt,operation,entity,recordId,source FROM memory_history_events WHERE teamId = ? AND occurredAt >= ? AND occurredAt < ?${query.entity === undefined ? '' : ' AND entity = ?'}`, parameters);
        const events = z.array(MemoryHistoryEventSchema.pick({occurredAt: true, operation: true, entity: true, recordId: true, source: true})).parse(rows);
        const groups = new Map<string, {created: Set<string>; changed: Set<string>; used: Set<string>; hits: number; sources: Record<string, number>}>();
        for (const event of events) {
            const day = dayOf(event.occurredAt);
            const group = groups.get(day) ?? {created: new Set<string>(), changed: new Set<string>(), used: new Set<string>(), hits: 0, sources: {}};
            const key = `${event.entity}/${event.recordId}`;
            if (event.operation === 'created') group.created.add(key);
            if (event.operation === 'changed') group.changed.add(key);
            if (event.operation === 'used') { group.used.add(key); group.hits += 1; group.sources[event.source] = (group.sources[event.source] ?? 0) + 1; }
            groups.set(day, group);
        }
        const availableSince = coverage.startedAt === null ? null : new Date(Math.max(Date.parse(coverage.startedAt), Date.now() - MEMORY_HISTORY_RETENTION_MS)).toISOString();
        const coverageDate = availableSince === null ? null : dayOf(availableSince);
        const days = [];
        for (let cursor = Date.parse(query.from); cursor <= Date.parse(query.to); cursor += 86_400_000) {
            const date = new Date(cursor).toISOString().slice(0, 10);
            const available = coverageDate !== null && date >= coverageDate;
            const group = groups.get(date);
            days.push({date, available, partial: available && date === coverageDate, created: available ? group?.created.size ?? 0 : null,
                changed: available ? group?.changed.size ?? 0 : null, usageHits: available ? group?.hits ?? 0 : null,
                distinctUsed: available ? group?.used.size ?? 0 : null, sources: group?.sources ?? {}});
        }
        return {coverage, days};
    }
    async getSnapshot(teamId: string, snapshotId: string): Promise<{status: 'available'; payload: z.infer<typeof JsonSchema>; expiresAt: string} | {status: 'unavailable'}> {
        await this.project();
        const rows: unknown = await this.dataSource.query('SELECT snapshotId,ciphertext,expiresAt FROM memory_history_snapshots WHERE teamId = ? AND snapshotId = ? AND expiresAt > ?', [teamId, snapshotId, new Date().toISOString()]);
        const row = z.array(SnapshotRowSchema).parse(rows).at(0);
        if (row === undefined || !this.cipher.isReady()) return {status: 'unavailable'};
        try { return {status: 'available', payload: JsonSchema.parse(JSON.parse(this.cipher.decrypt(row.ciphertext))), expiresAt: row.expiresAt}; }
        catch { return {status: 'unavailable'}; }
    }
}

function digest(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
function graphTransactionOpen(database: Database.Database): boolean { return database.inTransaction; }
function committedChanges(transaction: TransactionChanges): CapturedChange[] {
    const corrections = new Map(transaction.corrections);
    for (const [key, change] of transaction.changes) {
        const successor = change.after?.sproutSupersededBy;
        if (typeof successor === 'string' && transaction.changes.has(`${change.entity}/${successor}`)) {
            corrections.set(`${change.entity}/${successor}`, key);
        }
    }
    for (const [successor, predecessor] of corrections) {
        if (transaction.changes.get(predecessor)?.before == null || transaction.changes.get(successor)?.after == null) {
            corrections.delete(successor);
        }
    }
    const predecessors = new Set(corrections.values());
    const result: CapturedChange[] = [];
    for (const [key, change] of transaction.changes) {
        if (predecessors.has(key)) continue;
        const definition = transaction.definitions.entities.get(change.entity);
        if (definition === undefined) continue;
        const predecessorKey = corrections.get(key);
        const previous = predecessorKey === undefined ? change : transaction.changes.get(predecessorKey);
        if (previous === undefined) continue;
        const previousDefinition = transaction.definitions.entities.get(previous.entity);
        if (previousDefinition === undefined) continue;
        const before = previous.before === null ? null : toMemoryNode(previousDefinition, previous.before);
        const after = change.after === null ? null : toMemoryNode(definition, change.after);
        if (semanticDigest(before) === semanticDigest(after)) continue;
        const node = after ?? before;
        if (node === null) continue;
        result.push({key, entity: node.entity, recordId: node.id,
            operation: after === null ? 'deleted' : before === null ? 'created' : 'changed',
            snapshot: MemoryHistoryChangeSnapshotSchema.parse({version: 2, kind: 'memory_change', before, after})});
    }
    return result;
}
function semanticDigest(value: ReturnType<typeof toMemoryNode> | null): string {
    if (value === null) return 'null';
    const {lastAccessedAt: _accessed, accessCount: _count, contentUpdatedAt: _contentTime, ...system} = value.system;
    return digest({data: value.data, system});
}
function committedEdgeChanges(transaction: TransactionChanges): CapturedEdgeChange[] {
    const result: CapturedEdgeChange[] = [];
    for (const [key, change] of transaction.edges) {
        const definition = transaction.definitions.relations.get(change.relation);
        if (definition === undefined) continue;
        const snapshot = (edge: MemoryStoreEdge | null) => {
            if (edge === null) return null;
            const state = {...toMemoryEdge(definition, edge), createdAt: edge.meta.createdAt, updatedAt: edge.meta.updatedAt,
                validFrom: edge.meta.validFrom ?? null, validTo: edge.meta.validTo ?? null, deletedAt: edge.meta.deletedAt ?? null};
            return MemoryHistoryEdgeSnapshotSchema.parse({...state, revision: `sha256:${digest(state)}`});
        };
        const before = snapshot(change.before);
        const after = snapshot(change.after);
        const semantic = (edge: typeof before): string => {
            if (edge === null) return 'null';
            const {revision: _revision, createdAt: _created, updatedAt: _updated, ...value} = edge;
            return digest(value);
        };
        if (semantic(before) === semantic(after)) continue;
        const edge = after ?? before;
        if (edge === null) continue;
        result.push({key: `edge/${key}`, entity: edge.from.entity, recordId: edge.from.id,
            operation: after === null ? 'relation_removed' : before === null ? 'relation_added' : 'relation_changed',
            snapshot: MemoryHistoryRelationSnapshotSchema.parse({version: 3, kind: 'memory_relation_change', before, after})});
    }
    return result;
}
function instrumentEdges(collection: MemoryEdgeCollection, relation: string, changes: Map<string, EdgeChange>): MemoryEdgeCollection {
    const capture = async <T>(id: string | undefined, work: () => Promise<T>, resultEdge: (result: T) => MemoryStoreEdge | null,
        includeTombstones = true): Promise<T> => {
        const before = id === undefined ? null : await collection.getById(id, {temporalMode: includeTombstones ? 'includeTombstones' : 'includeEnded'}) ?? null;
        const result = await work();
        const after = resultEdge(result);
        const recordId = after?.id ?? id;
        if (recordId === undefined) return result;
        const key = `${relation}/${recordId}`;
        changes.set(key, {relation, before: changes.has(key) ? changes.get(key)?.before ?? null : before, after});
        return result;
    };
    return {...collection,
        create: (from, to, props, options) => capture(options?.id, () => collection.create(from, to, props, options), edge => edge),
        update: (id, props, options) => capture(id, () => collection.update(id, props, options), edge => edge),
        delete: id => capture(id, () => collection.delete(id), () => null, false),
        hardDelete: id => capture(id, () => collection.hardDelete(id), () => null),
    };
}
function instrumentCollection(collection: MemoryNodeCollection, entity: string, changes: Map<string, Change>): MemoryNodeCollection {
    const capture = async <T>(id: string | undefined, work: () => Promise<T>, resultNode: (result: T) => MemoryStoreNode | null): Promise<T> => {
        const before = id === undefined ? null : await collection.getById(id, {temporalMode: 'includeEnded'}) ?? null;
        const result = await work();
        const after = resultNode(result);
        const recordId = after?.id ?? id;
        if (recordId === undefined) return result;
        const key = `${entity}/${recordId}`;
        changes.set(key, {entity, before: changes.has(key) ? changes.get(key)?.before ?? null : before, after});
        return result;
    };
    return {...collection,
        create: (props, options) => capture(options?.id, () => collection.create(props, options), (node) => node),
        update: (id, props, options) => capture(id, () => collection.update(id, props, options), (node) => node),
        upsertById: (id, props) => capture(id, () => collection.upsertById(id, props), (node) => node),
        getOrCreateByConstraint: async (constraint, props, options) => {
            const initial = await collection.getOrCreateByConstraint(constraint, props, {ifExists: 'return'});
            if (initial.action === 'created') {
                changes.set(`${entity}/${initial.node.id}`, {entity, before: null, after: initial.node});
                return initial;
            }
            if (options?.ifExists !== 'update') return initial;
            return capture(initial.node.id, () => collection.getOrCreateByConstraint(constraint, props, options), (result) => result.node);
        },
        delete: (id) => capture(id, () => collection.delete(id), () => null),
        hardDelete: (id) => capture(id, () => collection.hardDelete(id), () => null),
    };
}

export function deliveredReferences(value: unknown): readonly Readonly<{entity: string; id: string}>[] {
    const found = new Map<string, {entity: string; id: string}>();
    const visit = (current: unknown, depth: number): void => {
        if (typeof current === 'string' && depth < 16 && (current.trimStart().startsWith('[') || current.trimStart().startsWith('{'))) {
            try { visit(JSON.parse(current), depth + 1); } catch { /* A textual response is not a structured memory delivery. */ }
            return;
        }
        if (depth > 16 || current === null || typeof current !== 'object') return;
        if (Array.isArray(current)) { for (const item of current) visit(item, depth + 1); return; }
        const object = z.record(z.string(), z.unknown()).parse(current);
        if (typeof object.entity === 'string' && typeof object.id === 'string'
            && (object.data !== undefined || object.preview !== undefined || object.snippet !== undefined)) {
            found.set(`${object.entity}/${object.id}`, {entity: object.entity, id: object.id});
        }
        for (const child of Object.values(object)) visit(child, depth + 1);
    };
    visit(value, 0);
    return [...found.values()];
}
