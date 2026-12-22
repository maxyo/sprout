import {createHash, randomUUID} from 'node:crypto';
import {Injectable, Logger} from '@nestjs/common';
import {AgentMetricsService} from '../../../platform/metrics/agent-metrics.service';
import {
    type TriggerConfig,
    type TriggerFilter,
    type TriggerInputMappingValue,
} from '../contracts/trigger-config.schema';
import {parseTriggerEvent, type TriggerEvent} from '../contracts/trigger-event.schema';
import {testTriggerRegex} from '../contracts/trigger-regex';
import type {TriggerProviderMatch} from '../contracts/trigger-provider.types';
import {TriggerAuditService, type TriggerAuditRecord} from './trigger-audit.service';
import {
    type TriggerIdempotencyEntry,
    type TriggerIdempotencyStore,
} from './trigger-idempotency.service';
import type {TriggerWorkflowRunner, TriggerWorkflowRunResult} from './trigger-workflow-runner';

export type TriggerDispatchResult = {
    triggerId: string;
    status: TriggerAuditRecord['status'];
    eventId: string;
    idempotencyKey: string;
    correlationId: string;
    workflowRunId?: string;
    workflowName?: string;
    mappedInputs?: Record<string, unknown>;
    audit: TriggerAuditRecord;
};

export type TriggerIngestResult = {
    eventId: string;
    provider: string;
    type: string;
    dispatches: TriggerDispatchResult[];
};

type DispatchFailure = {
    error: Error;
    attempts: number;
};

type TriggerRetryFailureClass = TriggerConfig['retryPolicy']['retryOn'][number];
const MAX_TRIGGER_ANCESTRY_DEPTH = 16;

@Injectable()
export class TriggerDispatcherService {
    private readonly logger = new Logger(TriggerDispatcherService.name);

    constructor(
        private readonly audit: TriggerAuditService,
        private readonly metrics: AgentMetricsService,
        private readonly workflowRunner: TriggerWorkflowRunner,
        private readonly idempotency: TriggerIdempotencyStore,
    ) {}

    async ingest(input: unknown, configs: readonly TriggerConfig[]): Promise<TriggerIngestResult> {
        const parsed = parseTriggerEvent(input);
        const event = parsed;
        const eventId = event.eventId ?? event.correlationKey ?? hashStable({provider: event.provider, type: event.type, payload: event.payload});
        const dispatches: TriggerDispatchResult[] = [];
        await this.audit.write({
            triggerId: 'event',
            provider: event.provider,
            type: event.type,
            status: 'received',
            eventId,
            idempotencyKey: `event:${event.provider}:${event.type}:${eventId}`,
            correlationId: event.correlationKey ?? eventId,
            attempts: 0,
            metadata: {
                event: {
                    eventId: event.eventId,
                    correlationKey: event.correlationKey,
                    occurredAt: event.occurredAt?.toISOString(),
                },
            },
        });
        for (const config of configs) {
            dispatches.push(await this.dispatch(config, event, eventId));
        }
        return {eventId, provider: event.provider, type: event.type, dispatches};
    }

    private async dispatch(
        config: TriggerConfig,
        event: TriggerEvent,
        eventId: string,
    ): Promise<TriggerDispatchResult> {
        const match = defaultTriggerMatch(config, event);
        const correlationId = match.correlationKey ?? event.correlationKey ?? `${config.id}:${eventId}`;
        const idempotencyKey = `${config.provider}:${config.type}:${config.id}:${match.eventId ?? eventId}`;
        if (!match.matched) {
            return this.result(config, event, {
                status: 'provider_rejected',
                eventId,
                idempotencyKey,
                correlationId,
                attempts: 0,
                reason: match.reason ?? 'provider adapter did not match event',
            });
        }
        if (!config.enabled) {
            return this.result(config, event, {
                status: 'disabled',
                eventId,
                idempotencyKey,
                correlationId,
                attempts: 0,
                reason: 'trigger is disabled',
            });
        }
        const ancestry = extendTriggerAncestry(event, config.id);
        if (!ancestry.ok) {
            return this.result(config, event, {
                status: 'failed',
                eventId,
                idempotencyKey,
                correlationId,
                attempts: 0,
                reason: ancestry.reason,
            });
        }
        const filterResults = config.filters.map((filter) => evaluateFilter(filter, event, match));
        const failedFilter = filterResults.find((filter) => !filter.matched);
        if (failedFilter) {
            return this.result(config, event, {
                status: 'filtered',
                eventId,
                idempotencyKey,
                correlationId,
                attempts: 0,
                reason: failedFilter.reason,
                filters: filterResults,
            });
        }
        const mappedInputs = mapInputs(config.inputMapping, event, match);
        if (config.dryRun) {
            return this.result(config, event, {
                status: 'dry_run',
                eventId,
                idempotencyKey,
                correlationId,
                attempts: 0,
                mappedInputs,
                filters: filterResults,
            });
        }
        const resolvedEventId = match.eventId ?? eventId;
        const reservation = await this.idempotency.reserve({
            idempotencyKey,
            triggerId: config.id,
            provider: config.provider,
            type: config.type,
            eventId: resolvedEventId,
            correlationId,
        });
        if (!reservation.reserved) {
            return this.result(config, event, {
                status: 'duplicate',
                eventId,
                idempotencyKey,
                correlationId,
                attempts: 0,
                mappedInputs,
                filters: filterResults,
                workflowRunId: reservation.entry.workflowRunId ?? undefined,
                reason: duplicateReason(reservation.entry),
            });
        }
        const run = await this.runWithRetry(config, mappedInputs, correlationId, resolvedEventId, ancestry.value);
        if ('error' in run) {
            this.logger.warn(`Trigger ${config.id} failed after ${run.attempts} attempt(s): ${run.error.message}`);
            await this.idempotency.fail(idempotencyKey, run.error.message);
            return this.result(config, event, {
                status: 'failed',
                eventId,
                idempotencyKey,
                correlationId,
                attempts: run.attempts,
                mappedInputs,
                filters: filterResults,
                reason: run.error.message,
            });
        }
        await this.idempotency.complete(idempotencyKey, run.workflowRunId);
        return this.result(config, event, {
            status: 'dispatched',
            eventId,
            idempotencyKey,
            correlationId,
            attempts: run.attempts,
            mappedInputs,
            filters: filterResults,
            workflowRunId: run.workflowRunId,
            workflowName: run.workflowName,
        });
    }

    private async runWithRetry(
        config: TriggerConfig,
        inputs: Record<string, unknown>,
        correlationId: string,
        eventId: string,
        ancestry: readonly string[],
    ): Promise<(TriggerWorkflowRunResult & {attempts: number}) | DispatchFailure> {
        const runtimeConfig = config;
        const maxAttempts = config.retryPolicy.maxAttempts;
        let last: Error | null = null;
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
            try {
                const result = await this.workflowRunner.run({
                    trigger: runtimeConfig,
                    inputs,
                    correlationId,
                    context: buildWorkflowContext(config, correlationId, eventId, ancestry),
                });
                return {...result, attempts: attempt};
            } catch (error) {
                last = error instanceof Error ? error : new Error(String(error));
                const failureClass = classifyRetryFailure(last);
                if (failureClass === null
                    || attempt >= maxAttempts
                    || !config.retryPolicy.retryOn.includes(failureClass)) {
                    return {error: last, attempts: attempt};
                }
                const delay = backoffDelay(config.retryPolicy.backoffMs, attempt);
                if (delay > 0) {
                    await sleep(delay);
                }
            }
        }
        return {error: last ?? new Error('trigger dispatch failed'), attempts: maxAttempts};
    }

    private async result(
        config: TriggerConfig,
        event: TriggerEvent,
        input: {
            status: TriggerAuditRecord['status'];
            eventId: string;
            idempotencyKey: string;
            correlationId: string;
            attempts: number;
            reason?: string;
            mappedInputs?: Record<string, unknown>;
            filters?: Array<{path: string; op: string; matched: boolean; reason?: string}>;
            workflowRunId?: string;
            workflowName?: string;
        },
    ): Promise<TriggerDispatchResult> {
        const audit = await this.audit.write({
            triggerId: config.id,
            provider: event.provider,
            type: event.type,
            status: input.status,
            eventId: input.eventId,
            idempotencyKey: input.idempotencyKey,
            correlationId: input.correlationId,
            workflowName: input.workflowName ?? workflowName(config),
            workflowRunId: input.workflowRunId,
            attempts: input.attempts,
            reason: input.reason,
            mappedInputs: config.audit.includeMappedInputs ? input.mappedInputs : undefined,
            filters: config.audit.includeFilterResults ? input.filters : undefined,
            integrationRefs: credentialAudit(config),
            metadata: {
                owner: config.owner,
                trigger: config.metadata,
                event: {
                    eventId: event.eventId,
                    correlationKey: event.correlationKey,
                    occurredAt: event.occurredAt?.toISOString(),
                },
            },
        });
        this.metrics.recordTriggerDispatch({
            provider: event.provider,
            type: event.type,
            status: input.status,
            errorType: input.status === 'failed' ? 'trigger_dispatch_error' : null,
        });
        return {
            triggerId: config.id,
            status: input.status,
            eventId: input.eventId,
            idempotencyKey: input.idempotencyKey,
            correlationId: input.correlationId,
            workflowRunId: input.workflowRunId,
            workflowName: input.workflowName ?? workflowName(config),
            mappedInputs: input.mappedInputs,
            audit,
        };
    }
}

function defaultTriggerMatch(config: TriggerConfig, event: TriggerEvent): TriggerProviderMatch {
    return {
        matched: config.provider === event.provider && config.type === event.type,
        eventId: event.eventId,
        correlationKey: event.correlationKey,
    };
}

function mapInputs(
    mapping: Record<string, TriggerInputMappingValue>,
    event: TriggerEvent,
    match: TriggerProviderMatch,
): Record<string, unknown> {
    const roots = mappingRoots(event, match);
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(mapping)) {
        if ('literal' in value) out[key] = value.literal;
        else if ('path' in value) out[key] = readPath(roots, value.path);
        else out[key] = renderTemplate(value.template, roots);
    }
    return out;
}

function evaluateFilter(filter: TriggerFilter, event: TriggerEvent, match: TriggerProviderMatch): {path: string; op: string; matched: boolean; reason?: string} {
    const value = readPath(mappingRoots(event, match), filter.path);
    if (filter.op === 'exists') {
        const matched = value !== undefined && value !== null;
        return {path: filter.path, op: filter.op, matched, ...(matched ? {} : {reason: `${filter.path} is missing`})};
    }
    if (filter.op === 'equals') {
        const matched = isEqual(value, filter.value);
        return {path: filter.path, op: filter.op, matched, ...(matched ? {} : {reason: `${filter.path} did not equal expected value`})};
    }
    if (filter.op === 'notEquals') {
        const matched = !isEqual(value, filter.value);
        return {path: filter.path, op: filter.op, matched, ...(matched ? {} : {reason: `${filter.path} matched excluded value`})};
    }
    if (filter.op === 'contains') {
        const matched = Array.isArray(value)
            ? value.some((item) => isEqual(item, filter.value))
            : stringifyFilterValue(value).includes(String(filter.value));
        return {path: filter.path, op: filter.op, matched, ...(matched ? {} : {reason: `${filter.path} did not contain expected value`})};
    }
    const matched = testTriggerRegex(filter.pattern, stringifyFilterValue(value));
    return {path: filter.path, op: filter.op, matched, ...(matched ? {} : {reason: `${filter.path} did not match pattern`})};
}

function mappingRoots(event: TriggerEvent, match: TriggerProviderMatch): Record<string, unknown> {
    const payload = match.payload ?? event.payload;
    return {
        payload,
        event,
    };
}

function readPath(root: Record<string, unknown>, path: string): unknown {
    return path.replace(/\[(\d+)\]/g, '.$1').split('.').reduce<unknown>((current, segment) => {
        if (!segment) return current;
        if (Array.isArray(current)) {
            const index = Number(segment);
            return Number.isInteger(index) ? current[index] : undefined;
        }
        if (current && typeof current === 'object') return (current as Record<string, unknown>)[segment];
        return undefined;
    }, root);
}

function renderTemplate(template: string, root: Record<string, unknown>): string {
    return template.replace(/\$\{([^}]+)}/g, (_match, key: string) => {
        const value = readPath(root, key.trim());
        if (value === undefined || value === null) return '';
        if (typeof value === 'string') return value;
        return JSON.stringify(value);
    });
}

function buildWorkflowContext(
    config: TriggerConfig,
    correlationId: string,
    eventId: string,
    ancestry: readonly string[],
): Record<string, unknown> {
    return {
        trigger: {
            id: config.id,
            provider: config.provider,
            type: config.type,
            correlationId,
            eventId,
            ancestry: [...ancestry],
        },
    };
}

function extendTriggerAncestry(
    event: TriggerEvent,
    triggerId: string,
): {ok: true; value: readonly string[]} | {ok: false; reason: string} {
    const ancestry = triggerAncestryFromEvent(event);
    if (ancestry === null) {
        return {ok: false, reason: 'trigger_ancestry_invalid'};
    }
    if (ancestry.includes(triggerId)) {
        return {ok: false, reason: 'trigger_cycle_detected'};
    }
    if (ancestry.length >= MAX_TRIGGER_ANCESTRY_DEPTH) {
        return {ok: false, reason: 'trigger_depth_exceeded'};
    }
    return {ok: true, value: Object.freeze([...ancestry, triggerId])};
}

function triggerAncestryFromEvent(event: TriggerEvent): readonly string[] | null {
    if (event.provider !== 'workflow') return [];
    const raw = event.payload.triggerAncestry;
    if (raw === undefined) return [];
    if (!Array.isArray(raw)) return null;
    if (raw.length > MAX_TRIGGER_ANCESTRY_DEPTH) return null;
    const values = raw.every((value) => typeof value === 'string' && value.length > 0 && value.length <= 120)
        ? raw as string[]
        : null;
    if (values === null || new Set(values).size !== values.length) return null;
    return Object.freeze([...values]);
}

function credentialAudit(config: TriggerConfig): TriggerAuditRecord['integrationRefs'] {
    if (!config.credentials) return undefined;
    return Object.entries(config.credentials).map(([provider, selector]) => ({
        provider,
        source: selector.source ?? (selector.alias || selector.scope ? 'team' : 'user'),
        ...(selector.alias ? {alias: selector.alias} : {}),
        ...(selector.scope ? {scope: selector.scope} : {}),
        ...(selector.fallback ? {fallback: selector.fallback} : {}),
    }));
}

function workflowName(config: TriggerConfig): string | undefined {
    return config.workflow.name;
}

const TRIGGER_RETRYABLE_HTTP_STATUS = new Set([408, 429, 500, 502, 503, 504]);

const TRIGGER_NON_RETRYABLE_TOKENS = [
    'authentication',
    'unauthorized',
    'forbidden',
    'invalid api key',
    'invalid token',
    'invalid credentials',
    'permission denied',
    'validation',
    'invalid input',
    'response did not match schema',
    'schema mismatch',
    'does not match schema',
    'is required',
    'not configured',
    'cancelled',
    'canceled',
    'aborted',
];

function classifyRetryFailure(error: Error): TriggerRetryFailureClass | null {
    if (error.name === 'AbortError') return null;
    const message = error.message.toLowerCase();
    if (TRIGGER_NON_RETRYABLE_TOKENS.some((token) => message.includes(token))) {
        return null;
    }
    const status = extractHttpStatus(error);
    if (status !== null) {
        if (TRIGGER_RETRYABLE_HTTP_STATUS.has(status)) {
            return status >= 500 ? 'workflow_error' : 'dispatch_error';
        }
        return null;
    }
    if (isTransientFailure(message)) {
        return 'dispatch_error';
    }
    return 'workflow_error';
}

function extractHttpStatus(error: Error): number | null {
    const status = (error as {status?: unknown; statusCode?: unknown}).status
        ?? (error as {status?: unknown; statusCode?: unknown}).statusCode;
    if (typeof status !== 'number' || !Number.isFinite(status)) return null;
    if (status < 100 || status > 599) return null;
    return status;
}

function isTransientFailure(message: string): boolean {
    return [
        'timeout',
        'timed out',
        'etimedout',
        'econnreset',
        'econnrefused',
        'enotfound',
        'eai_again',
        'socket hang up',
        'network',
        'temporarily unavailable',
        'transient',
        'rate limit',
        'too many requests',
    ].some((token) => message.includes(token));
}

function backoffDelay(baseMs: number, attempt: number): number {
    if (baseMs <= 0) return 0;
    return baseMs * 2 ** (attempt - 1);
}

function duplicateReason(entry: TriggerIdempotencyEntry): string {
    if (entry.status === 'pending') return 'idempotency key is already being dispatched';
    if (entry.status === 'failed') return 'idempotency key already finished with failed dispatch';
    return 'idempotency key was already dispatched';
}

function hashStable(value: unknown): string {
    return createHash('sha256').update(stableStringify(value)).digest('hex');
}

function stableStringify(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.entries(value as Record<string, unknown>)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([key, child]) => `${JSON.stringify(key)}:${stableStringify(child)}`)
            .join(',')}}`;
    }
    return JSON.stringify(value);
}

function isEqual(left: unknown, right: unknown): boolean {
    return stableStringify(left) === stableStringify(right);
}

function stringifyFilterValue(value: unknown): string {
    if (value === undefined || value === null) return '';
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
    return stableStringify(value);
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createTriggerCorrelationId(): string {
    return randomUUID();
}
