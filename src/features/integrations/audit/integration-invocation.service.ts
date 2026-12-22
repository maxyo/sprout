import {IntegrationConnectionEntity} from '../../identity/users/entities/integration-connection.entity';
import {WorkflowActionSetEntity} from '../../workflows/entities/workflow-engine-state.entities';
import {RunEntity} from '../../../platform/persistence/entities/run.entity';
import {UserEntity} from '../../identity/users/user.entity';
import {WorkflowRunEntity} from '../../workflows/entities/workflow-run.entity';
import {Injectable, type OnApplicationBootstrap, type OnModuleDestroy} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import {DataSource} from 'typeorm';
import {z} from 'zod';
import {IntegrationConnectionPackageBindingSchema, IntegrationConnectionReferenceSchema, isSproutWorkflowFailureError} from '@sprout/sdk';
import {integrationInvocationContext, InvocationAttributionSchema, type InvocationAttribution} from './integration-invocation-context';

const LaunchApprovalAuditSchema = z.object({authorization: z.discriminatedUnion('outcome', [
    z.object({outcome: z.literal('grant_consumed'), grantId: z.string().min(1)}),
    z.object({outcome: z.enum(['not_required', 'authorization_required', 'grant_required'])}),
])});
const ActionSetApprovalAuditSchema = z.object({authorization: z.discriminatedUnion('kind', [
    z.object({kind: z.literal('exact_action')}),
    z.object({kind: z.literal('dynamic_launch'), launchApprovalAttestation: LaunchApprovalAuditSchema}),
])});

const ConnectionSnapshotSchema = IntegrationConnectionReferenceSchema.extend({packageBinding: IntegrationConnectionPackageBindingSchema});
export type InvocationConnectionSnapshot = z.infer<typeof ConnectionSnapshotSchema>;
export const IntegrationInvocationSchema = InvocationAttributionSchema.extend({
    id: z.uuid(), startedAt: z.string(), endedAt: z.string().nullable(), durationMs: z.number().int().nonnegative().nullable(),
    status: z.enum(['running', 'success', 'failed', 'unknown']),
    operation: z.string(), source: z.enum(['mcp', 'workflow', 'storage', 'service']),
    approvalDecisionEventId: z.string().nullable(), approverUserId: z.string().nullable(), failureCode: z.string().nullable(),
    connections: z.array(ConnectionSnapshotSchema),
}).strip();
const StartSchema = z.object({
    operation: z.string().trim().min(1).max(256), source: z.enum(['mcp', 'workflow', 'storage', 'service']),
    attribution: InvocationAttributionSchema.prefault({}), connections: z.array(ConnectionSnapshotSchema).max(128),
}).strict();
export const InvocationHistoryQuerySchema = z.object({
    connectionRef: z.string().min(1).max(512).optional(),
    provider: z.string().min(1).max(128).optional(),
    actorUserId: z.string().min(1).max(128).optional(),
    status: z.enum(['running', 'success', 'failed', 'unknown']).optional(),
    source: z.enum(['mcp', 'workflow', 'storage', 'service']).optional(),
    from: z.iso.datetime({offset: true}).optional(), to: z.iso.datetime({offset: true}).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50), offset: z.coerce.number().int().min(0).default(0),
}).strict();
const RETENTION_MS = 365 * 24 * 60 * 60 * 1_000;
const DecisionSchema = z.object({id: z.string(), actorUserId: z.string().nullable(), payloadJson: z.string().nullable()});

@Injectable()
export class IntegrationInvocationService implements OnApplicationBootstrap, OnModuleDestroy {
    private readonly instanceId = randomUUID();
    private retentionTimer?: ReturnType<typeof setInterval>;

    constructor(private readonly dataSource: DataSource) {}

    async onApplicationBootstrap(): Promise<void> {
        await this.recoverInterrupted();
        await this.prune();
        this.retentionTimer = setInterval(() => { void this.prune().catch(() => undefined); }, 24 * 60 * 60 * 1_000);
        this.retentionTimer.unref();
    }

    onModuleDestroy(): void { if (this.retentionTimer) clearInterval(this.retentionTimer); }

    async recoverInterrupted(): Promise<void> {
        await this.dataSource.query(`UPDATE integration_invocations SET status = 'unknown', failureCode = 'process_interrupted'
            WHERE status = 'running' AND instanceId <> ?`, [this.instanceId]);
    }

    async invoke<T>(input: z.input<typeof StartSchema> & {mutating?: boolean}, execute: () => Promise<T>): Promise<T> {
        const {mutating = false, ...start} = input;
        const id = await this.start(start);
        try {
            const value = await execute();
            await this.finish(id, 'success');
            return value;
        } catch (error) {
            const definitelyNotApplied = isSproutWorkflowFailureError(error) && error.workflowFailure.sideEffectState === 'none';
            await this.finish(id, mutating && !definitelyNotApplied ? 'unknown' : 'failed', 'operation_failed');
            throw error;
        }
    }

    async start(input: z.input<typeof StartSchema>): Promise<string> {
        const parsed = StartSchema.parse({...input, attribution: {...integrationInvocationContext.get(), ...input.attribution}});
        const attribution = await this.resolveApproval(await this.enrichAttribution(parsed.attribution));
        const id = randomUUID();
        const row = {id, instanceId: this.instanceId, startedAt: new Date().toISOString(), status: 'running', operation: parsed.operation, source: parsed.source, ...attribution};
        const columns = Object.keys(row);
        await this.dataSource.transaction(async manager => {
            await manager.query(`INSERT INTO integration_invocations (${columns.map(key => `"${key}"`).join(',')}) VALUES (${columns.map(() => '?').join(',')})`, Object.values(row));
            for (const connection of new Map(parsed.connections.map(connection => [connection.connectionRef, connection])).values()) {
                await manager.query(`INSERT INTO integration_invocation_connections (invocationId, connectionRef, provider, ownerKind, ownerId, packageBindingJson) VALUES (?, ?, ?, ?, ?, ?)`,
                    [id, connection.connectionRef, connection.provider, connection.scope.kind, connection.scope.id, JSON.stringify(connection.packageBinding)]);
            }
        });
        return id;
    }

    async finish(id: string, status: 'success' | 'failed' | 'unknown', failureCode: string | null = null): Promise<void> {
        const endedAt = new Date().toISOString();
        await this.dataSource.query(`UPDATE integration_invocations SET status = ?, endedAt = ?, durationMs = MAX(0, ROUND((julianday(?) - julianday(startedAt)) * 86400000)), failureCode = ? WHERE id = ? AND status = 'running'`,
            [status, endedAt, endedAt, failureCode, z.uuid().parse(id)]);
    }

    async connectionEvidence(connectionRef: string): Promise<{connection: InvocationConnectionSnapshot; teamId: string | null} | null> {
        const row = await this.dataSource.getRepository(IntegrationConnectionEntity).findOneBy({connectionRef});
        if (!row) return null;
        const user = row.ownerKind === 'user' ? await this.dataSource.getRepository(UserEntity).findOneBy({userId: row.ownerId}) : null;
        return {connection: ConnectionSnapshotSchema.parse({provider: row.provider, connectionRef: row.connectionRef,
            scope: {kind: row.ownerKind, id: row.ownerId}, packageBinding: {packageName: row.packageName,
                packageVersion: row.packageVersion, credentialSchemaVersion: row.credentialSchemaVersion, configRevision: row.configRevision}}),
            teamId: row.ownerKind === 'team' ? row.ownerId : user?.teamId ?? null};
    }

    async list(teamId: string, input: z.input<typeof InvocationHistoryQuerySchema>) {
        const query = InvocationHistoryQuerySchema.parse(input);
        const clauses = ['i.teamId = ?'];
        const parameters: (string | number)[] = [teamId];
        for (const key of ['actorUserId', 'status', 'source'] as const) {
            if (query[key] !== undefined) { clauses.push(`i.${key} = ?`); parameters.push(query[key]); }
        }
        if (query.from) { clauses.push('i.startedAt >= ?'); parameters.push(query.from); }
        if (query.to) { clauses.push('i.startedAt < ?'); parameters.push(query.to); }
        for (const key of ['connectionRef', 'provider'] as const) {
            if (query[key]) { clauses.push(`EXISTS (SELECT 1 FROM integration_invocation_connections c WHERE c.invocationId = i.id AND c.${key} = ?)`); parameters.push(query[key]); }
        }
        const count: unknown = await this.dataSource.query(`SELECT count(*) AS total FROM integration_invocations i WHERE ${clauses.join(' AND ')}`, parameters);
        const total = z.array(z.object({total: z.number()})).parse(count)[0]?.total ?? 0;
        const rows: unknown = await this.dataSource.query(`SELECT i.* FROM integration_invocations i WHERE ${clauses.join(' AND ')} ORDER BY i.startedAt DESC, i.id DESC LIMIT ? OFFSET ?`, [...parameters, query.limit, query.offset]);
        const items = await Promise.all(z.array(z.record(z.string(), z.unknown())).parse(rows).map(async row => {
            const raw: unknown = await this.dataSource.query(`SELECT connectionRef, provider, ownerKind, ownerId, packageBindingJson FROM integration_invocation_connections WHERE invocationId = ? ORDER BY connectionRef`, [row.id]);
            const connections = z.array(z.object({connectionRef: z.string(), provider: z.string(), ownerKind: z.enum(['team', 'user']), ownerId: z.string(), packageBindingJson: z.string()})).parse(raw).map(connection => ({
                connectionRef: connection.connectionRef, provider: connection.provider,
                scope: {kind: connection.ownerKind, id: connection.ownerId},
                packageBinding: IntegrationConnectionPackageBindingSchema.parse(JSON.parse(connection.packageBindingJson) as unknown),
            }));
            return IntegrationInvocationSchema.parse({...row, connections});
        }));
        return {items, total, retentionDays: 365 as const};
    }

    async prune(now = new Date()): Promise<void> {
        const cutoff = new Date(now.getTime() - RETENTION_MS).toISOString();
        await this.dataSource.transaction(async manager => {
            await manager.query('DELETE FROM integration_invocation_connections WHERE invocationId IN (SELECT id FROM integration_invocations WHERE startedAt < ?)', [cutoff]);
            await manager.query('DELETE FROM integration_invocations WHERE startedAt < ?', [cutoff]);
            await manager.query('DELETE FROM integration_connection_changes WHERE createdAt < ?', [cutoff]);
        });
    }

    private async enrichAttribution(input: InvocationAttribution): Promise<InvocationAttribution> {
        const result = {...input};
        if (input.agentRunId && /^\d+$/u.test(input.agentRunId) && this.dataSource.hasMetadata(RunEntity)) {
            const run = await this.dataSource.getRepository(RunEntity).findOneBy({id: Number(input.agentRunId)});
            if (run) {
                result.conversationKey = run.conversationTraceId ?? input.conversationKey ?? run.scopeId;
                result.sessionId = run.sessionId ?? input.sessionId;
                result.teamId = input.teamId ?? run.teamId;
            }
        }
        if (!result.conversationKey && input.workflowRunId && this.dataSource.hasMetadata(WorkflowRunEntity)) {
            const run = await this.dataSource.getRepository(WorkflowRunEntity).findOneBy({id: input.workflowRunId});
            result.conversationKey = run?.conversationTraceId ?? null;
        }
        if (!result.teamId && input.actorUserId && this.dataSource.hasMetadata(UserEntity)) {
            const user = await this.dataSource.getRepository(UserEntity).findOneBy({userId: input.actorUserId});
            result.teamId = user?.teamId ?? null;
        }
        return result;
    }

    private async resolveApproval(input: InvocationAttribution) {
        const attribution = InvocationAttributionSchema.parse(input);
        let grantId = attribution.approvalGrantId;
        if (!grantId && attribution.actionSetId) {
            const rows: unknown = await this.dataSource.query('SELECT approvalId FROM workflow_approval_uses WHERE actionSetId = ?', [attribution.actionSetId]);
            grantId = z.array(z.object({approvalId: z.string()})).parse(rows)[0]?.approvalId ?? null;
        }
        if (!grantId && attribution.actionSetId && this.dataSource.hasMetadata(WorkflowActionSetEntity)) {
            const actionSet = await this.dataSource.getRepository(WorkflowActionSetEntity).findOneBy({id: attribution.actionSetId});
            const snapshot = actionSet ? ActionSetApprovalAuditSchema.safeParse(JSON.parse(actionSet.requestBytesJson) as unknown) : null;
            if (snapshot?.success && snapshot.data.authorization.kind === 'dynamic_launch') {
                const authorization = snapshot.data.authorization.launchApprovalAttestation.authorization;
                if (authorization.outcome === 'grant_consumed') { grantId = authorization.grantId; attribution.approvalMode = 'inherited'; }
                else attribution.approvalMode = authorization.outcome === 'not_required' ? 'not_required' : 'unavailable';
            } else if (actionSet && actionSet.approvalLevel !== 'none') attribution.approvalMode = 'unavailable';
        }
        if (!grantId && attribution.approvalMode === 'inherited' && attribution.rootWorkflowRunId && this.dataSource.hasMetadata(WorkflowRunEntity)) {
            const run = await this.dataSource.getRepository(WorkflowRunEntity).findOneBy({id: attribution.rootWorkflowRunId});
            const attestation = run?.dynamicLaunchApprovalAttestationJson ? LaunchApprovalAuditSchema.safeParse(JSON.parse(run.dynamicLaunchApprovalAttestationJson) as unknown) : null;
            if (attestation?.success && attestation.data.authorization.outcome === 'grant_consumed') grantId = attestation.data.authorization.grantId;
        }
        if (!grantId) return {...attribution, approvalDecisionEventId: null, approverUserId: null};
        const rows: unknown = await this.dataSource.query(`SELECT id, actorUserId, payloadJson FROM resume_events WHERE waitRequestId = ? AND type = 'wait_request.resumed' AND action = 'approve' ORDER BY sequence DESC LIMIT 1`, [grantId]);
        const decision = z.array(DecisionSchema).parse(rows).at(0);
        const policy = decision?.payloadJson ? z.object({source: z.string().optional()}).safeParse(JSON.parse(decision.payloadJson) as unknown) : null;
        const approvalMode = attribution.approvalMode === 'inherited' ? 'inherited' : policy?.success && policy.data.source === 'policy' ? 'policy' : decision?.actorUserId ? 'human' : 'unavailable';
        return {...attribution, approvalGrantId: grantId, approvalMode, approvalDecisionEventId: decision?.id ?? null, approverUserId: approvalMode === 'policy' ? null : decision?.actorUserId ?? null};
    }
}
