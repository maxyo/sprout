import {randomUUID} from 'node:crypto';
import {
    Inject,
    Injectable,
    Logger,
    Optional,
    type OnApplicationBootstrap,
    type OnApplicationShutdown,
} from '@nestjs/common';
import {EventEmitter2} from '@nestjs/event-emitter';
import {DataSource} from 'typeorm';
import {z} from 'zod';
import {WorkflowRunEntity, type WorkflowRunStatus} from '../../entities/workflow-run.entity';
import type {
    WorkflowRunEventPayload,
    WorkflowRunEventType,
} from '../../runtime/workflow-run-events';
import {
    redactWorkflowSensitive,
    redactWorkflowSensitiveString,
} from '../../runtime/workflow-redaction';
import {WorkflowValueSchema, stableJson, type WorkflowValue} from '../common';
import type {WorkflowResultEnvelope} from '../result-envelope';
import {
    DefaultWorkflowResultDeliveryAdapter,
    WorkflowResultDestinationSchema,
    parseWorkflowResultEnvelope,
    type WorkflowResultDestination,
} from './workflow-result-delivery';
import {
    WorkflowResultOutboxService,
    type ClaimedWorkflowResult,
} from './workflow-result-outbox.service';

const WorkflowResultPublisherOptionsSchema = z.object({
    pollIntervalMs: z.number().int().min(100).max(3_600_000).default(5_000),
    claimLeaseMs: z.number().int().min(1_000).max(3_600_000).default(60_000),
    renewalIntervalMs: z.number().int().min(100).max(3_600_000).default(15_000),
    deliveryTimeoutMs: z.number().int().min(100).max(3_600_000).default(30_000),
    batchSize: z.number().int().min(1).max(100).default(25),
    maxAttempts: z.number().int().min(1).max(100).default(5),
    retryBaseDelayMs: z.number().int().min(0).max(86_400_000).default(1_000),
    retryMaxDelayMs: z.number().int().min(0).max(86_400_000).default(60_000),
}).strict().superRefine((value, context) => {
    if (value.renewalIntervalMs >= value.claimLeaseMs) {
        context.addIssue({
            code: 'custom',
            message: 'renewalIntervalMs must be less than claimLeaseMs',
            path: ['renewalIntervalMs'],
        });
    }
    if (value.deliveryTimeoutMs >= value.claimLeaseMs) {
        context.addIssue({
            code: 'custom',
            message: 'deliveryTimeoutMs must be less than claimLeaseMs',
            path: ['deliveryTimeoutMs'],
        });
    }
    if (value.retryBaseDelayMs > value.retryMaxDelayMs) {
        context.addIssue({
            code: 'custom',
            message: 'retryBaseDelayMs must not exceed retryMaxDelayMs',
            path: ['retryBaseDelayMs'],
        });
    }
});

const WorkflowTriggerAncestrySchema = z.array(
    z.string().trim().min(1).max(256),
).max(16).superRefine((ancestry, context) => {
    const seen = new Set<string>();
    for (const [index, triggerId] of ancestry.entries()) {
        if (!seen.has(triggerId)) {
            seen.add(triggerId);
            continue;
        }
        context.addIssue({
            code: 'custom',
            path: [index],
            message: 'must not contain duplicate trigger ids',
        });
    }
});

export type WorkflowResultPublisherOptions = z.input<typeof WorkflowResultPublisherOptionsSchema>;
type ParsedWorkflowResultPublisherOptions = z.output<typeof WorkflowResultPublisherOptionsSchema>;

export const WORKFLOW_RESULT_PUBLISHER_OPTIONS = Symbol('WORKFLOW_RESULT_PUBLISHER_OPTIONS');

export const DEFAULT_WORKFLOW_RESULT_PUBLISHER_OPTIONS =
    WorkflowResultPublisherOptionsSchema.parse({});

export type DurableWorkflowRunEventPayload = WorkflowRunEventPayload & {
    eventId: string;
    completionSequence: number;
};

type Publication = {
    destination: WorkflowResultDestination;
    envelope: WorkflowResultEnvelope<WorkflowValue>;
    event: DurableWorkflowRunEventPayload;
};

type WorkflowResultDelivery = Pick<DefaultWorkflowResultDeliveryAdapter, 'deliver'>;

class WorkflowResultPublicationValidationError extends Error {}

@Injectable()
export class WorkflowResultOutboxPublisher implements OnApplicationBootstrap, OnApplicationShutdown {
    private readonly logger = new Logger(WorkflowResultOutboxPublisher.name);
    private readonly claimOwnerId = `workflow-result-publisher:${randomUUID()}`;
    private readonly options: ParsedWorkflowResultPublisherOptions;
    private timer: NodeJS.Timeout | null = null;
    private activeTick: Promise<void> | null = null;
    private stopped = true;

    public constructor(
        private readonly outbox: WorkflowResultOutboxService,
        private readonly dataSource: DataSource,
        @Inject(DefaultWorkflowResultDeliveryAdapter)
        private readonly delivery: WorkflowResultDelivery,
        @Optional() private readonly events?: EventEmitter2,
        @Optional() @Inject(WORKFLOW_RESULT_PUBLISHER_OPTIONS)
        options?: WorkflowResultPublisherOptions,
    ) {
        this.options = WorkflowResultPublisherOptionsSchema.parse(options ?? {});
    }

    onApplicationBootstrap(): void {
        if (!this.stopped) return;
        this.stopped = false;
        this.schedule(0);
    }

    async onApplicationShutdown(): Promise<void> {
        this.stopped = true;
        if (this.timer !== null) clearTimeout(this.timer);
        this.timer = null;
        await this.activeTick;
    }

    async tick(now = new Date()): Promise<number> {
        if (this.activeTick !== null) return 0;
        let published = 0;
        const work = (async () => {
            const processedIds = new Set<number>();
            for (let processed = 0; processed < this.options.batchSize; processed += 1) {
                const claims = await this.outbox.claim({
                    claimOwnerId: this.claimOwnerId,
                    limit: 1,
                    leaseMs: this.options.claimLeaseMs,
                    excludedIds: [...processedIds],
                    now: currentOrLater(now),
                });
                const claim = claims.at(0);
                if (claim === undefined) break;
                processedIds.add(claim.id);
                if (await this.publishClaim(claim, now)) published += 1;
            }
        })();
        this.activeTick = work;
        try {
            await work;
            return published;
        } catch (error) {
            this.logger.warn(`Workflow result publisher poll failed: ${redactedError(error)}`);
            return published;
        } finally {
            if (this.activeTick === work) this.activeTick = null;
        }
    }

    private schedule(delayMs: number): void {
        if (this.stopped) return;
        this.timer = setTimeout(() => {
            this.timer = null;
            void this.tick().finally(() => {
                this.schedule(this.options.pollIntervalMs);
            });
        }, delayMs);
        this.timer.unref();
    }

    private async publishClaim(claim: ClaimedWorkflowResult, now: Date): Promise<boolean> {
        try {
            const publication = await this.preparePublication(claim);
            await this.withLeaseRenewal(claim, async (signal) => {
                await this.delivery.deliver({
                    idempotencyKey: publication.event.eventId,
                    outboxId: claim.id,
                    workflowRunId: claim.workflowRunId,
                    completionSequence: claim.completionSequence,
                    destination: publication.destination,
                    envelope: publication.envelope,
                    signal,
                });
                if (this.events === undefined) {
                    throw new Error('Workflow lifecycle event emitter is unavailable.');
                }
                await this.events.emitAsync(publication.event.type, publication.event);
            });
            await this.outbox.completeClaim({
                outboxId: claim.id,
                claimToken: claim.claimToken,
                claimOwnerId: claim.claimOwnerId,
                outcome: 'published',
                now: currentOrLater(now),
            });
            return true;
        } catch (error) {
            await this.settleFailure(claim, error, now);
            return false;
        }
    }

    private async preparePublication(claim: ClaimedWorkflowResult): Promise<Publication> {
        let destination: WorkflowResultDestination;
        let envelope: WorkflowResultEnvelope<WorkflowValue>;
        try {
            destination = WorkflowResultDestinationSchema.parse(claim.destination);
            envelope = parseWorkflowResultEnvelope(claim.envelope);
        } catch (error) {
            throw validationError('Malformed workflow result outbox payload.', error);
        }
        if (!isTerminalStatus(envelope.status)) {
            throw new WorkflowResultPublicationValidationError(
                `Workflow result envelope status "${envelope.status}" is not terminal.`,
            );
        }
        if (envelope.runId !== claim.workflowRunId) {
            throw new WorkflowResultPublicationValidationError(
                'Workflow result envelope runId does not match the outbox row.',
            );
        }

        const run = await this.dataSource.getRepository(WorkflowRunEntity)
            .findOneBy({id: claim.workflowRunId});
        if (run === null) {
            throw new WorkflowResultPublicationValidationError(
                `Workflow run "${claim.workflowRunId}" does not exist.`,
            );
        }
        if (run.completionSequence < claim.completionSequence) {
            throw new WorkflowResultPublicationValidationError(
                `Workflow result outbox row ${claim.id} is ahead of its persisted run.`,
            );
        }
        if (
            run.completionSequence === claim.completionSequence
            && isTerminalStatus(run.status)
        ) {
            let persistedEnvelopeJson: string;
            try {
                persistedEnvelopeJson = stableJson(WorkflowValueSchema.parse(
                    redactWorkflowSensitive(JSON.parse(run.resultEnvelopeJson) as unknown),
                ));
            } catch (error) {
                throw validationError('Persisted workflow result envelope is malformed.', error);
            }
            if (
                run.status !== envelope.status
                || persistedEnvelopeJson !== stableJson(claim.envelope)
            ) {
                throw new WorkflowResultPublicationValidationError(
                    `Workflow result outbox row ${claim.id} does not match its current `
                    + 'terminal run state.',
                );
            }
        }
        const externalEnvelope = parseWorkflowResultEnvelope(
            WorkflowValueSchema.parse(redactWorkflowSensitive(envelope)),
        );

        return {
            destination,
            envelope: externalEnvelope,
            event: buildWorkflowRunEvent(run, externalEnvelope, claim.completionSequence),
        };
    }

    private async withLeaseRenewal(
        claim: ClaimedWorkflowResult,
        operation: (signal: AbortSignal) => Promise<void>,
    ): Promise<void> {
        const controller = new AbortController();
        let renewalTimer: NodeJS.Timeout | undefined;
        const renewalTasks = new Set<Promise<void>>();
        const renewalState: {error: Error | null} = {error: null};
        let stopped = false;

        const renew = (): void => {
            renewalTimer = setTimeout(() => {
                renewalTimer = undefined;
                const task = this.outbox.renewClaim({
                    outboxId: claim.id,
                    claimToken: claim.claimToken,
                    claimOwnerId: claim.claimOwnerId,
                    leaseMs: this.options.claimLeaseMs,
                }).then(() => {
                    if (!stopped) renew();
                }).catch((error: unknown) => {
                    const normalized = error instanceof Error ? error : new Error(String(error));
                    renewalState.error = normalized;
                    controller.abort(normalized);
                }).finally(() => {
                    renewalTasks.delete(task);
                });
                renewalTasks.add(task);
            }, this.options.renewalIntervalMs);
            renewalTimer.unref();
        };

        renew();
        try {
            await withTimeout(
                operation(controller.signal),
                this.options.deliveryTimeoutMs,
                controller,
            );
            if (renewalState.error !== null) throw renewalState.error;
        } finally {
            stopped = true;
            clearTimeout(renewalTimer);
            await Promise.allSettled([...renewalTasks]);
        }
    }

    private async settleFailure(
        claim: ClaimedWorkflowResult,
        error: unknown,
        now: Date,
    ): Promise<void> {
        const permanent = error instanceof WorkflowResultPublicationValidationError;
        const exhausted = claim.attempts >= this.options.maxAttempts;
        const redacted = redactedError(error);
        try {
            await this.outbox.completeClaim({
                outboxId: claim.id,
                claimToken: claim.claimToken,
                claimOwnerId: claim.claimOwnerId,
                outcome: permanent || exhausted ? 'failed' : 'retry',
                error: redacted,
                ...(permanent || exhausted
                    ? {}
                    : {retryDelayMs: retryDelay(claim.attempts, this.options)}),
                now: currentOrLater(now),
            });
        } catch (settlementError) {
            this.logger.warn(
                `Workflow result outbox ${claim.id} lost its publisher fence: `
                + redactedError(settlementError),
            );
            return;
        }
        this.logger.warn(
            `Workflow result outbox ${claim.id} publication `
            + `${permanent || exhausted ? 'failed' : 'will retry'}: ${redacted}`,
        );
    }
}

function buildWorkflowRunEvent(
    run: WorkflowRunEntity,
    envelope: WorkflowResultEnvelope<WorkflowValue>,
    completionSequence: number,
): DurableWorkflowRunEventPayload {
    if (!isTerminalStatus(envelope.status)) {
        throw new WorkflowResultPublicationValidationError(
            `Workflow result envelope status "${envelope.status}" is not terminal.`,
        );
    }
    const updatedAt = envelope.runtimeMetadata.finishedAt
        ?? envelope.runtimeMetadata.startedAt
        ?? envelope.runtimeMetadata.createdAt;
    return {
        eventId: workflowResultEventId(run.id, completionSequence),
        completionSequence,
        type: workflowRunEventType(envelope.status),
        workflowRunId: run.id,
        workflowName: run.workflowName,
        status: envelope.status,
        scope: run.scope,
        ownerUserId: run.ownerUserId,
        direction: run.direction,
        createdByUserId: run.createdByUserId,
        triggerAncestry: parseTriggerAncestry(run),
        startedAt: envelope.runtimeMetadata.startedAt,
        finishedAt: envelope.runtimeMetadata.finishedAt,
        updatedAt,
        output: envelope.status === 'completed' ? envelope.output : null,
        error: terminalEnvelopeError(envelope),
        pendingPrompt: null,
    };
}

function parseTriggerAncestry(run: WorkflowRunEntity): readonly string[] {
    try {
        return Object.freeze(WorkflowTriggerAncestrySchema.parse(
            JSON.parse(run.triggerAncestryJson) as unknown,
        ));
    } catch (error) {
        throw validationError(
            `Workflow run "${run.id}" trigger ancestry is malformed.`,
            error,
        );
    }
}

function terminalEnvelopeError(envelope: WorkflowResultEnvelope<WorkflowValue>): string | null {
    if (
        envelope.status === 'failed'
        || envelope.status === 'cancelled'
        || envelope.status === 'recovery_required'
    ) {
        return envelope.error.message;
    }
    return null;
}

function workflowResultEventId(workflowRunId: string, completionSequence: number): string {
    return `workflow-result:${workflowRunId}:${completionSequence}`;
}

function workflowRunEventType(
    status: 'completed' | 'failed' | 'cancelled' | 'recovery_required',
): WorkflowRunEventType {
    return `workflow.run.${status}`;
}

function isTerminalStatus(
    status: WorkflowRunStatus,
): status is 'completed' | 'failed' | 'cancelled' | 'recovery_required' {
    return status === 'completed'
        || status === 'failed'
        || status === 'cancelled'
        || status === 'recovery_required';
}

function validationError(message: string, cause: unknown): WorkflowResultPublicationValidationError {
    return new WorkflowResultPublicationValidationError(
        `${message} ${cause instanceof Error ? cause.message : String(cause)}`,
    );
}

function redactedError(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    return redactWorkflowSensitiveString(message).slice(0, 4_000)
        || 'Workflow result publication failed.';
}

function retryDelay(
    attempts: number,
    options: Pick<ParsedWorkflowResultPublisherOptions, 'retryBaseDelayMs' | 'retryMaxDelayMs'>,
): number {
    const exponent = Math.max(0, Math.min(30, attempts - 1));
    return Math.min(options.retryMaxDelayMs, options.retryBaseDelayMs * (2 ** exponent));
}

function currentOrLater(reference: Date): Date {
    return new Date(Math.max(reference.getTime(), Date.now()));
}

async function withTimeout<T>(
    operation: Promise<T>,
    timeoutMs: number,
    controller: AbortController,
): Promise<T> {
    const timeout = new Promise<never>((_resolve, reject) => {
        controller.signal.addEventListener('abort', () => {
            reject(new Error('Workflow result publication was aborted.'));
        }, {once: true});
    });
    const timer = setTimeout(() => {
        controller.abort(new Error(`Workflow result publication exceeded ${timeoutMs} ms.`));
    }, timeoutMs);
    timer.unref();
    try {
        return await Promise.race([operation, timeout]);
    } finally {
        clearTimeout(timer);
    }
}
