import {Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import {InjectRepository} from '@nestjs/typeorm';
import {IsNull, LessThan, Repository} from 'typeorm';
import {ApprovalDeliveryOutboxEntity, WorkflowActionJournalEntity, WorkflowProviderAttemptEntity} from '../workflows/entities/workflow-recovery-state.entities';
import {WaitRequestEntity} from '../workflows/entities/wait-request.entity';
import {ResumeEventEntity} from '../workflows/entities/resume-event.entity';
import type {ChannelKind} from '../channels/core/contracts/chat.types';
import {redactWorkflowSensitive} from '../workflows/runtime/workflow-redaction';
import {ApprovalService} from './approval.service';

export type ApprovalDeliveryHandler = (delivery: {waitRequestId: string; destination: unknown; payload: unknown}) => Promise<unknown>;

const RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class ApprovalMaintenanceService implements OnApplicationBootstrap, OnApplicationShutdown {
    private readonly logger = new Logger(ApprovalMaintenanceService.name);
    private timer: NodeJS.Timeout | null = null;
    private readonly handlers = new Map<ChannelKind, ApprovalDeliveryHandler>();
    private running = false;
    private lastRetentionAt: Date | null = null;

    constructor(
        private readonly approvals: ApprovalService,
        @InjectRepository(ApprovalDeliveryOutboxEntity) private readonly outbox: Repository<ApprovalDeliveryOutboxEntity>,
        @InjectRepository(WaitRequestEntity) private readonly waits: Repository<WaitRequestEntity>,
        @InjectRepository(WorkflowActionJournalEntity) private readonly actions: Repository<WorkflowActionJournalEntity>,
        @InjectRepository(WorkflowProviderAttemptEntity) private readonly attempts: Repository<WorkflowProviderAttemptEntity>,
        @InjectRepository(ResumeEventEntity) private readonly resumeEvents: Repository<ResumeEventEntity>,
    ) {}

    registerDeliveryHandler(channel: ChannelKind, handler: ApprovalDeliveryHandler): void {
        this.handlers.set(channel, handler);
    }

    onApplicationBootstrap(): void {
        void this.runScheduledTick();
        this.timer = setInterval(() => void this.runScheduledTick(), 5_000);
        this.timer.unref();
    }

    onApplicationShutdown(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }

    async tick(now = new Date()): Promise<void> {
        if (this.running) return;
        this.running = true;
        try {
            await this.approvals.expire(now);
            if (this.handlers.size > 0) await this.deliverPending();
            if (this.shouldApplyRetention(now)) {
                await this.applyRetention(now);
                this.lastRetentionAt = now;
            }
        } finally { this.running = false; }
    }

    private async runScheduledTick(): Promise<void> {
        try {
            await this.tick();
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const redacted = redactWorkflowSensitive(message);
            this.logger.error(`Approval maintenance tick failed: ${typeof redacted === 'string' ? redacted : 'unknown error'}`);
        }
    }

    private shouldApplyRetention(now: Date): boolean {
        return this.lastRetentionAt === null
            || now.getTime() - this.lastRetentionAt.getTime() >= RETENTION_INTERVAL_MS;
    }

    private async deliverPending(): Promise<void> {
        const rows = await this.outbox.find({where: {deliveredAt: IsNull()}, order: {createdAt: 'ASC'}, take: 25});
        for (const row of rows) {
            await this.deliverOne(row.waitRequestId);
        }
    }

    async deliverOne(waitRequestId: string): Promise<boolean> {
        const row = await this.outbox.findOne({where: {waitRequestId}});
        if (!row) return false;
        if (row.deliveredAt) return true;
        const wait = await this.waits.findOne({where: {id: waitRequestId}});
        if (!wait || wait.status !== 'active') {
            await this.outbox.update({id: row.id, deliveredAt: IsNull()}, {deliveredAt: new Date(), lastError: 'terminal_without_delivery', claimToken: null, claimExpiresAt: null});
            return false;
        }
        const now = new Date();
        const claimToken = randomUUID();
        const claimExpiresAt = new Date(now.getTime() + 60_000);
        const claim = await this.outbox.createQueryBuilder().update()
            .set({claimToken, claimExpiresAt})
            .where('id = :id AND deliveredAt IS NULL AND (claimExpiresAt IS NULL OR claimExpiresAt <= :now)', {id: row.id, now})
            .execute();
        if (claim.affected !== 1) return this.waitUntilDelivered(waitRequestId);
        try {
            const destination = decode(row.destinationJson);
            const channel = readDeliveryChannel(destination);
            const handler = channel ? this.handlers.get(channel) : undefined;
            if (!handler) {
                await this.releaseClaim(row.id, claimToken, row.attempts + 1, 'No approval delivery handler is registered for the destination.');
                return false;
            }
            const reference = await handler({waitRequestId: row.waitRequestId, destination, payload: decode(row.payloadJson)});
            await this.outbox.manager.transaction(async (manager) => {
                const delivered = await manager.getRepository(ApprovalDeliveryOutboxEntity).update(
                    {id: row.id, claimToken, deliveredAt: IsNull()},
                    {deliveredAt: new Date(), attempts: row.attempts + 1, lastError: null, claimToken: null, claimExpiresAt: null},
                );
                if (delivered.affected !== 1) throw new Error('Approval delivery claim was lost before settlement.');
                await manager.getRepository(WaitRequestEntity).update({id: waitRequestId}, {deliveryReferenceJson: encodeBounded(reference)});
            });
            return true;
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            await this.releaseClaim(row.id, claimToken, row.attempts + 1, message);
            this.logger.warn(`Approval delivery ${row.id} failed: ${message}`);
            return false;
        }
    }

    private async releaseClaim(id: number, claimToken: string, attempts: number, error: string): Promise<void> {
        await this.outbox.update({id, claimToken, deliveredAt: IsNull()}, {claimToken: null, claimExpiresAt: null, attempts, lastError: error.slice(0, 1000)});
    }

    private async waitUntilDelivered(waitRequestId: string): Promise<boolean> {
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
            const current = await this.outbox.findOne({where: {waitRequestId}});
            if (current?.deliveredAt) return true;
            if (!current?.claimExpiresAt || current.claimExpiresAt.getTime() <= Date.now()) return false;
            await new Promise<void>((resolve) => setTimeout(resolve, 50));
        }
        return false;
    }

    private async applyRetention(now: Date): Promise<void> {
        const sevenDaysAgo = new Date(now.getTime() - 7 * 86_400_000);
        const ninetyDaysAgo = new Date(now.getTime() - 90 * 86_400_000);
        const terminalStatuses = ['completed', 'failed', 'cancelled', 'recovery_required'];
        await this.actions.createQueryBuilder().update().set({resultJson: null})
            .where('updatedAt < :cutoff AND resultJson IS NOT NULL', {cutoff: sevenDaysAgo})
            .andWhere('workflowRunId IN (SELECT id FROM workflow_runs WHERE finishedAt < :cutoff AND status IN (:...terminalStatuses))', {terminalStatuses})
            .execute();
        await this.attempts.delete({createdAt: LessThan(ninetyDaysAgo)});
        await this.outbox.createQueryBuilder().delete().where('deliveredAt < :cutoff', {cutoff: ninetyDaysAgo}).execute();
        await this.resumeEvents.createQueryBuilder().update().set({payloadJson: null, actorJson: null})
            .where('createdAt < :cutoff AND waitRequestId IN (SELECT id FROM wait_requests WHERE type = :type AND status != :active)', {cutoff: ninetyDaysAgo, type: 'approval', active: 'active'})
            .execute();
        await this.waits.createQueryBuilder().update().set({promptJson: '{"retained":false}', requesterConstraintsJson: null, approverConstraintsJson: null, deliveryReferenceJson: null}).where('updatedAt < :cutoff AND status != :active', {cutoff: ninetyDaysAgo, active: 'active'}).execute();
    }
}

function decode(value: string): unknown { try { return JSON.parse(value) as unknown; } catch { return null; } }

function readDeliveryChannel(value: unknown): ChannelKind | null {
    if (!value || typeof value !== 'object') return null;
    const channel = (value as Record<string, unknown>).channel;
    return channel === 'slack' || channel === 'telegram' ? channel : null;
}

function encodeBounded(value: unknown): string | null {
    if (value === undefined || value === null) return null;
    const encoded = JSON.stringify(redactWorkflowSensitive(value));
    return Buffer.byteLength(encoded) <= 16 * 1024
        ? encoded
        : JSON.stringify({truncated: true, originalBytes: Buffer.byteLength(encoded)});
}
