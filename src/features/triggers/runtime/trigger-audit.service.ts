import {randomUUID} from 'node:crypto';
import {Injectable, Optional} from '@nestjs/common';
import {InjectRepository} from '@nestjs/typeorm';
import {LessThan, Repository} from 'typeorm';
import {TriggerAuditEntity} from '../entities/trigger-audit.entity';

const SENSITIVE_KEY_PATTERN = /(authorization|cookie|set-cookie|token|secret|password|api[-_]?key|access[-_]?key|credential|private[-_]?key|signature)/i;
const TRIGGER_AUDIT_RETENTION_DAYS = 30;
const TRIGGER_AUDIT_RETENTION_MS = TRIGGER_AUDIT_RETENTION_DAYS * 24 * 60 * 60 * 1000;

export type TriggerAuditStatus =
    | 'received'
    | 'provider_rejected'
    | 'disabled'
    | 'filtered'
    | 'duplicate'
    | 'dry_run'
    | 'dispatched'
    | 'failed';

export type TriggerAuditRecord = {
    id: string;
    triggerId: string;
    provider: string;
    type: string;
    status: TriggerAuditStatus;
    eventId: string;
    idempotencyKey: string;
    correlationId: string;
    workflowName?: string;
    workflowRunId?: string;
    attempts: number;
    reason?: string;
    mappedInputs?: Record<string, unknown>;
    filters?: Array<{path: string; op: string; matched: boolean; reason?: string}>;
    integrationRefs?: Array<{
        provider: string;
        source: 'user' | 'team';
        alias?: string;
        scope?: string;
        fallback?: 'none' | 'user';
    }>;
    metadata?: Record<string, unknown>;
    createdAt: string;
};

@Injectable()
export class TriggerAuditService {
    private readonly records: TriggerAuditRecord[] = [];

    constructor(
        @Optional()
        @InjectRepository(TriggerAuditEntity)
        private readonly repo?: Repository<TriggerAuditEntity>,
    ) {}

    async write(record: Omit<TriggerAuditRecord, 'id' | 'createdAt'>): Promise<TriggerAuditRecord> {
        const saved: TriggerAuditRecord = {
            ...sanitizeValue(record) as Omit<TriggerAuditRecord, 'id' | 'createdAt'>,
            id: `trigger-audit-${randomUUID()}`,
            createdAt: new Date().toISOString(),
        };
        if (this.repo) {
            await this.repo.insert(toEntity(saved));
            await this.purgeExpired(new Date(saved.createdAt));
            return saved;
        }
        this.records.push(saved);
        return saved;
    }

    async list(): Promise<TriggerAuditRecord[]> {
        if (this.repo) {
            const rows = await this.repo.find({order: {createdAt: 'ASC', id: 'ASC'}});
            return rows.map(toRecord);
        }
        return [...this.records];
    }

    async clear(): Promise<void> {
        if (this.repo) {
            await this.repo.clear();
            return;
        }
        this.records.length = 0;
    }

    async purgeExpired(now: Date = new Date()): Promise<number> {
        const cutoff = new Date(now.getTime() - TRIGGER_AUDIT_RETENTION_MS);
        if (this.repo) {
            const result = await this.repo.delete({createdAt: LessThan(cutoff)});
            return result.affected ?? 0;
        }
        const kept = this.records.filter((record) => new Date(record.createdAt).getTime() >= cutoff.getTime());
        const deleted = this.records.length - kept.length;
        this.records.length = 0;
        this.records.push(...kept);
        return deleted;
    }
}

export function sanitizeValue(value: unknown): unknown {
    if (Array.isArray(value)) return value.map((item) => sanitizeValue(item));
    if (!value || typeof value !== 'object') return value;
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
        if (SENSITIVE_KEY_PATTERN.test(key)) {
            out[key] = '[REDACTED]';
        } else {
            out[key] = sanitizeValue(child);
        }
    }
    return out;
}

function toEntity(record: TriggerAuditRecord): TriggerAuditEntity {
    const entity = new TriggerAuditEntity();
    entity.id = record.id;
    entity.triggerId = record.triggerId;
    entity.provider = record.provider;
    entity.type = record.type;
    entity.status = record.status;
    entity.eventId = record.eventId;
    entity.idempotencyKey = record.idempotencyKey;
    entity.correlationId = record.correlationId;
    entity.workflowName = record.workflowName ?? null;
    entity.workflowRunId = record.workflowRunId ?? null;
    entity.attempts = record.attempts;
    entity.reason = record.reason ?? null;
    entity.mappedInputsJson = encodeOptionalJson(record.mappedInputs);
    entity.filtersJson = encodeOptionalJson(record.filters);
    entity.integrationRefsJson = encodeOptionalJson(record.integrationRefs);
    entity.metadataJson = encodeOptionalJson(record.metadata);
    entity.createdAt = new Date(record.createdAt);
    return entity;
}

function toRecord(entity: TriggerAuditEntity): TriggerAuditRecord {
    return {
        id: entity.id,
        triggerId: entity.triggerId,
        provider: entity.provider,
        type: entity.type,
        status: entity.status,
        eventId: entity.eventId,
        idempotencyKey: entity.idempotencyKey,
        correlationId: entity.correlationId,
        ...(entity.workflowName ? {workflowName: entity.workflowName} : {}),
        ...(entity.workflowRunId ? {workflowRunId: entity.workflowRunId} : {}),
        attempts: entity.attempts,
        ...(entity.reason ? {reason: entity.reason} : {}),
        ...(entity.mappedInputsJson ? {mappedInputs: parseJson(entity.mappedInputsJson) as Record<string, unknown>} : {}),
        ...(entity.filtersJson ? {filters: parseJson(entity.filtersJson) as Array<{path: string; op: string; matched: boolean; reason?: string}>} : {}),
        ...(entity.integrationRefsJson ? {integrationRefs: parseJson(entity.integrationRefsJson) as TriggerAuditRecord['integrationRefs']} : {}),
        ...(entity.metadataJson ? {metadata: parseJson(entity.metadataJson) as Record<string, unknown>} : {}),
        createdAt: entity.createdAt.toISOString(),
    };
}

function encodeOptionalJson(value: unknown): string | null {
    return value === undefined ? null : JSON.stringify(value);
}

function parseJson(value: string): unknown {
    return JSON.parse(value) as unknown;
}
