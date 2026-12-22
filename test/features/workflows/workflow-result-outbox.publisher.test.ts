import assert from 'node:assert/strict';
import {test} from 'node:test';
import {EventEmitter2} from '@nestjs/event-emitter';
import {DataSource} from 'typeorm';
import {ChannelRegistryService} from '../../../src/features/channels/core/channel-registry.service';
import type {AgentMetricsService} from '../../../src/platform/metrics/agent-metrics.service';
import type {
    OutgoingMessage,
} from '../../../src/features/channels/core/contracts/chat.types';
import {
    WorkflowResultOutboxEntity,
} from '../../../src/features/workflows/entities/workflow-engine-state.entities';
import {
    WorkflowRunEntity,
    type WorkflowRunStatus,
} from '../../../src/features/workflows/entities/workflow-run.entity';
import {stableJson, type WorkflowValue} from '../../../src/features/workflows/engine/common';
import type {WorkflowResultEnvelope} from '../../../src/features/workflows/engine/result-envelope';
import type {
    WorkflowResultDeliveryInput,
    WorkflowResultDestination,
} from '../../../src/features/workflows/engine/state/workflow-result-delivery';
import {
    DefaultWorkflowResultDeliveryAdapter,
    type WorkflowResultOutgoingMessage,
} from '../../../src/features/workflows/engine/state/workflow-result-delivery';
import {
    WorkflowResultOutboxPublisher,
    type DurableWorkflowRunEventPayload,
    type WorkflowResultPublisherOptions,
} from '../../../src/features/workflows/engine/state/workflow-result-outbox.publisher';
import {
    WorkflowResultOutboxService,
} from '../../../src/features/workflows/engine/state/workflow-result-outbox.service';
import {
    WorkflowEngineStateFenceError,
} from '../../../src/features/workflows/engine/state/state-common';

const PUBLISHER_OPTIONS: WorkflowResultPublisherOptions = {
    pollIntervalMs: 100,
    claimLeaseMs: 1_000,
    renewalIntervalMs: 200,
    deliveryTimeoutMs: 500,
    batchSize: 10,
    maxAttempts: 3,
    retryBaseDelayMs: 100,
    retryMaxDelayMs: 1_000,
};

class RecordingDeliveryAdapter {
    readonly calls: WorkflowResultDeliveryInput[] = [];
    failuresRemaining = 0;
    failureMessage = 'temporary delivery failure';

    async deliver(input: WorkflowResultDeliveryInput): Promise<void> {
        this.calls.push(input);
        if (this.failuresRemaining <= 0) return;
        this.failuresRemaining -= 1;
        throw new Error(this.failureMessage);
    }
}

class BlockingDeliveryAdapter {
    readonly calls: WorkflowResultDeliveryInput[] = [];
    readonly started: Promise<void>;
    private readonly released: Promise<void>;
    private markStarted: () => void = () => undefined;
    release: () => void = () => undefined;

    constructor() {
        this.started = new Promise((resolve) => {
            this.markStarted = resolve;
        });
        this.released = new Promise((resolve) => {
            this.release = resolve;
        });
    }

    async deliver(input: WorkflowResultDeliveryInput): Promise<void> {
        this.calls.push(input);
        this.markStarted();
        await this.released;
    }
}

class CrashWindowDeliveryAdapter {
    readonly calls: string[] = [];
    private shouldCrashAfterCommit = true;

    public constructor(
        private readonly durableReceipts: Set<string>,
        private readonly remotePublications: string[],
    ) {}

    async deliver(input: WorkflowResultDeliveryInput): Promise<void> {
        this.calls.push(input.idempotencyKey);
        if (this.durableReceipts.has(input.idempotencyKey)) return;
        this.remotePublications.push(input.idempotencyKey);
        this.durableReceipts.add(input.idempotencyKey);
        if (!this.shouldCrashAfterCommit) return;
        this.shouldCrashAfterCommit = false;
        throw new Error('simulated crash after remote commit');
    }
}

type CompletedWorkflowResultEnvelope = Extract<
    WorkflowResultEnvelope<WorkflowValue>,
    {status: 'completed'}
>;

void test('result publisher delivers and emits one durable terminal event', async () => {
    const dataSource = await createDataSource();
    try {
        const envelope = completedEnvelope('publish-run');
        await saveTerminalRun(dataSource, 'publish-run', envelope);
        const outbox = new WorkflowResultOutboxService(dataSource);
        await outbox.enqueue({
            workflowRunId: 'publish-run',
            completionSequence: 1,
            destination: null,
            envelope: envelope as unknown as WorkflowValue,
        });
        const adapter = new RecordingDeliveryAdapter();
        const events = new EventEmitter2();
        const emitted: DurableWorkflowRunEventPayload[] = [];
        events.on('workflow.run.completed', (payload: DurableWorkflowRunEventPayload) => {
            emitted.push(payload);
        });
        const publisher = new WorkflowResultOutboxPublisher(
            outbox,
            dataSource,
            adapter,
            events,
            PUBLISHER_OPTIONS,
        );
        const now = new Date('2099-07-28T10:00:00.000Z');

        assert.equal(await publisher.tick(now), 1);
        assert.equal(await publisher.tick(new Date(now.getTime() + 1_000)), 0);
        assert.equal(emitted.length, 1);
        assert.equal(emitted[0]?.eventId, 'workflow-result:publish-run:1');
        assert.equal(emitted[0]?.completionSequence, 1);
        assert.equal(emitted[0]?.type, 'workflow.run.completed');
        assert.deepEqual(emitted[0]?.triggerAncestry, ['trigger-parent']);
        assert.deepEqual(emitted[0]?.output, {ok: true});
        const row = await dataSource.getRepository(WorkflowResultOutboxEntity)
            .findOneByOrFail({workflowRunId: 'publish-run'});
        assert.equal(row.status, 'published');
        assert.ok(row.publishedAt);
    } finally {
        await dataSource.destroy();
    }
});

void test('result outbox redacts continuation capabilities and ciphertext before persistence and delivery', async () => {
    const dataSource = await createDataSource();
    try {
        const envelope: WorkflowResultEnvelope<WorkflowValue> = {
            ...completedEnvelope('session-redaction-run'),
            output: {
                sessionRef: 'checkpoint-secret',
                sessionId: 'session-secret',
                continuationId: 'continuation-secret',
                sourceContinuationId: 'source-secret',
                parentCheckpointId: 'parent-secret',
                childSessionId: 'child-secret',
                providerNativeSessionId: 'provider-session-secret',
                providerResponseId: 'provider-response-secret',
                nativeThreadId: 'provider-thread-secret',
                encryptedContinuation: 'encrypted-secret',
                ciphertext: 'ciphertext-secret',
                nested: {sessionReference: 'nested-provider-session-secret'},
                source: 'business-source',
                parent: 'business-parent',
                child: 'business-child',
                threadId: 'channel-thread',
                visible: 'ok',
            },
        };
        await saveTerminalRun(dataSource, 'session-redaction-run', envelope);
        const outbox = new WorkflowResultOutboxService(dataSource);
        await outbox.enqueue({
            workflowRunId: 'session-redaction-run',
            completionSequence: 1,
            destination: channelDestination(),
            envelope: envelope as unknown as WorkflowValue,
        });
        const adapter = new RecordingDeliveryAdapter();
        const events = new EventEmitter2();
        const emitted: DurableWorkflowRunEventPayload[] = [];
        events.on('workflow.run.completed', (payload: DurableWorkflowRunEventPayload) => {
            emitted.push(payload);
        });
        const publisher = new WorkflowResultOutboxPublisher(
            outbox,
            dataSource,
            adapter,
            events,
            PUBLISHER_OPTIONS,
        );

        assert.equal(await publisher.tick(new Date('2099-07-28T10:00:00.000Z')), 1);
        const expectedOutput = {
            sessionRef: '[REDACTED]',
            sessionId: '[REDACTED]',
            continuationId: '[REDACTED]',
            sourceContinuationId: '[REDACTED]',
            parentCheckpointId: '[REDACTED]',
            childSessionId: '[REDACTED]',
            providerNativeSessionId: '[REDACTED]',
            providerResponseId: '[REDACTED]',
            nativeThreadId: '[REDACTED]',
            encryptedContinuation: '[REDACTED]',
            ciphertext: '[REDACTED]',
            nested: {sessionReference: '[REDACTED]'},
            source: 'business-source',
            parent: 'business-parent',
            child: 'business-child',
            threadId: 'channel-thread',
            visible: 'ok',
        };
        assert.deepEqual(adapter.calls[0]?.envelope.output, expectedOutput);
        assert.deepEqual(emitted[0]?.output, adapter.calls[0]?.envelope.output);
        const persisted = await dataSource.getRepository(WorkflowResultOutboxEntity)
            .findOneByOrFail({workflowRunId: 'session-redaction-run'});
        assert.deepEqual(
            (JSON.parse(persisted.envelopeJson) as {output: unknown}).output,
            expectedOutput,
        );
        const serialized = JSON.stringify({persisted, delivered: adapter.calls, emitted});
        for (const secret of [
            'checkpoint-secret',
            'session-secret',
            'continuation-secret',
            'source-secret',
            'parent-secret',
            'child-secret',
            'provider-session-secret',
            'provider-response-secret',
            'provider-thread-secret',
            'encrypted-secret',
            'ciphertext-secret',
            'nested-provider-session-secret',
        ]) {
            assert.equal(serialized.includes(secret), false, `${secret} crossed the outbox boundary`);
        }
    } finally {
        await dataSource.destroy();
    }
});

void test('default channel adapter carries the stable idempotency key with at-least-once delivery', async () => {
    const dataSource = await createDataSource();
    try {
        const envelope = completedEnvelope('default-channel-run');
        await saveTerminalRun(dataSource, 'default-channel-run', envelope);
        const outbox = new WorkflowResultOutboxService(dataSource);
        await outbox.enqueue({
            workflowRunId: 'default-channel-run',
            completionSequence: 1,
            destination: channelDestination(),
            envelope: envelope as unknown as WorkflowValue,
        });
        const messages: WorkflowResultOutgoingMessage[] = [];
        const channels = new ChannelRegistryService({
            recordChannelDelivery: () => undefined,
        } as unknown as AgentMetricsService);
        channels.register({
            kind: 'slack',
            client: {
                async postReply(_context, message: OutgoingMessage) {
                    messages.push(message as WorkflowResultOutgoingMessage);
                    return {messageId: 'message-1'};
                },
                async postPrivate() {
                    return {messageId: null};
                },
                async updateMessage() {},
                async resolveUserProfile() {
                    return {};
                },
            },
            interaction: {
                async askChoice() {
                    return null;
                },
                async askText() {
                    return null;
                },
                async askForm() {
                    return null;
                },
            },
            approval: {
                async requestApproval() {
                    return {action: 'approved'};
                },
            },
        });
        const delivery = new DefaultWorkflowResultDeliveryAdapter(channels);
        const publisher = new WorkflowResultOutboxPublisher(
            outbox,
            dataSource,
            delivery,
            new EventEmitter2(),
            PUBLISHER_OPTIONS,
        );

        assert.equal(
            await publisher.tick(new Date('2099-07-28T10:15:00.000Z')),
            1,
        );
        assert.equal(messages.length, 1);
        assert.equal(
            messages[0]?.workflowResultIdempotencyKey,
            'workflow-result:default-channel-run:1',
        );
    } finally {
        await dataSource.destroy();
    }
});

void test('result publisher keeps channel publication idempotent across a crash window and restart', async () => {
    const dataSource = await createDataSource();
    try {
        const envelope = completedEnvelope('crash-window-run');
        await saveTerminalRun(dataSource, 'crash-window-run', envelope);
        const outbox = new WorkflowResultOutboxService(dataSource);
        await outbox.enqueue({
            workflowRunId: 'crash-window-run',
            completionSequence: 1,
            destination: channelDestination(),
            envelope: envelope as unknown as WorkflowValue,
        });
        const durableReceipts = new Set<string>();
        const remotePublications: string[] = [];
        const firstAdapter = new CrashWindowDeliveryAdapter(
            durableReceipts,
            remotePublications,
        );
        const firstPublisher = new WorkflowResultOutboxPublisher(
            outbox,
            dataSource,
            firstAdapter,
            new EventEmitter2(),
            PUBLISHER_OPTIONS,
        );
        const firstNow = new Date('2099-07-28T10:30:00.000Z');

        assert.equal(await firstPublisher.tick(firstNow), 0);
        assert.deepEqual(remotePublications, ['workflow-result:crash-window-run:1']);
        const afterCrash = await dataSource.getRepository(WorkflowResultOutboxEntity)
            .findOneByOrFail({workflowRunId: 'crash-window-run'});
        assert.equal(afterCrash.status, 'pending');
        const terminalAfterCrash = await dataSource.getRepository(WorkflowRunEntity)
            .findOneByOrFail({id: 'crash-window-run'});
        assert.equal(terminalAfterCrash.status, 'completed');
        assert.equal(terminalAfterCrash.completionSequence, 1);
        assert.equal(terminalAfterCrash.resultEnvelopeJson, stableJson(envelope));

        const restartedAdapter = new CrashWindowDeliveryAdapter(
            durableReceipts,
            remotePublications,
        );
        const events = new EventEmitter2();
        let emitted = 0;
        events.on('workflow.run.completed', () => {
            emitted += 1;
        });
        const restartedPublisher = new WorkflowResultOutboxPublisher(
            outbox,
            dataSource,
            restartedAdapter,
            events,
            PUBLISHER_OPTIONS,
        );

        assert.equal(
            await restartedPublisher.tick(new Date(firstNow.getTime() + 100)),
            1,
        );
        assert.deepEqual(remotePublications, ['workflow-result:crash-window-run:1']);
        assert.equal(restartedAdapter.calls.length, 1);
        assert.equal(emitted, 1);
        const published = await dataSource.getRepository(WorkflowResultOutboxEntity)
            .findOneByOrFail({workflowRunId: 'crash-window-run'});
        assert.equal(published.status, 'published');
        const terminalAfterRetry = await dataSource.getRepository(WorkflowRunEntity)
            .findOneByOrFail({id: 'crash-window-run'});
        assert.equal(terminalAfterRetry.status, 'completed');
        assert.equal(terminalAfterRetry.completionSequence, 1);
        assert.equal(terminalAfterRetry.resultEnvelopeJson, stableJson(envelope));
    } finally {
        await dataSource.destroy();
    }
});

void test('result publisher delivers a terminal result while its run is requeued', async () => {
    const dataSource = await createDataSource();
    try {
        const envelope = completedEnvelope(
            'requeued-result-run',
            {sequence: 1},
            1,
            '2099-07-28T09:00:00.000Z',
            '2099-07-28T09:00:01.000Z',
        );
        await saveTerminalRun(dataSource, 'requeued-result-run', envelope);
        const outbox = new WorkflowResultOutboxService(dataSource);
        await outbox.enqueue({
            workflowRunId: 'requeued-result-run',
            completionSequence: 1,
            destination: channelDestination(),
            envelope: envelope as unknown as WorkflowValue,
        });
        await requeueRecoveredRun(dataSource, 'requeued-result-run', 1);
        const adapter = new RecordingDeliveryAdapter();
        const events = new EventEmitter2();
        const emitted: DurableWorkflowRunEventPayload[] = [];
        events.on('workflow.run.completed', (payload: DurableWorkflowRunEventPayload) => {
            emitted.push(payload);
        });
        const publisher = new WorkflowResultOutboxPublisher(
            outbox,
            dataSource,
            adapter,
            events,
            PUBLISHER_OPTIONS,
        );

        assert.equal(await publisher.tick(new Date('2099-07-28T10:45:00.000Z')), 1);
        assert.equal(adapter.calls.length, 1);
        assert.equal(adapter.calls[0]?.idempotencyKey, 'workflow-result:requeued-result-run:1');
        assert.equal(adapter.calls[0]?.envelope.status, 'completed');
        assert.deepEqual(adapter.calls[0]?.envelope.output, {sequence: 1});
        assert.equal(emitted.length, 1);
        assert.equal(emitted[0]?.status, 'completed');
        assert.equal(emitted[0]?.startedAt, envelope.runtimeMetadata.startedAt);
        assert.equal(emitted[0]?.finishedAt, envelope.runtimeMetadata.finishedAt);
        assert.equal(emitted[0]?.updatedAt, envelope.runtimeMetadata.finishedAt);
        const current = await dataSource.getRepository(WorkflowRunEntity)
            .findOneByOrFail({id: 'requeued-result-run'});
        assert.equal(current.status, 'queued');
        assert.equal(current.completionSequence, 1);
    } finally {
        await dataSource.destroy();
    }
});

void test('result publisher delivers delayed completion sequences in immutable order exactly once', async () => {
    const dataSource = await createDataSource();
    try {
        const firstEnvelope = completedEnvelope(
            'multi-completion-run',
            {sequence: 1},
            1,
            '2099-07-28T09:00:00.000Z',
            '2099-07-28T09:00:01.000Z',
        );
        await saveTerminalRun(dataSource, 'multi-completion-run', firstEnvelope);
        const outbox = new WorkflowResultOutboxService(dataSource);
        await outbox.enqueue({
            workflowRunId: 'multi-completion-run',
            completionSequence: 1,
            destination: channelDestination(),
            envelope: firstEnvelope as unknown as WorkflowValue,
        });
        await requeueRecoveredRun(dataSource, 'multi-completion-run', 1);
        const secondEnvelope = completedEnvelope(
            'multi-completion-run',
            {sequence: 2},
            2,
            '2099-07-28T09:10:00.000Z',
            '2099-07-28T09:10:02.000Z',
        );
        await completeRecoveredRun(dataSource, 'multi-completion-run', 2, secondEnvelope);
        await outbox.enqueue({
            workflowRunId: 'multi-completion-run',
            completionSequence: 2,
            destination: channelDestination(),
            envelope: secondEnvelope as unknown as WorkflowValue,
        });

        const adapter = new RecordingDeliveryAdapter();
        const events = new EventEmitter2();
        const emitted: DurableWorkflowRunEventPayload[] = [];
        events.on('workflow.run.completed', (payload: DurableWorkflowRunEventPayload) => {
            emitted.push(payload);
        });
        const publisher = new WorkflowResultOutboxPublisher(
            outbox,
            dataSource,
            adapter,
            events,
            PUBLISHER_OPTIONS,
        );
        const now = new Date('2099-07-28T11:00:00.000Z');

        assert.equal(await publisher.tick(now), 2);
        assert.equal(await publisher.tick(new Date(now.getTime() + 1_000)), 0);
        assert.deepEqual(
            adapter.calls.map(({idempotencyKey}) => idempotencyKey),
            [
                'workflow-result:multi-completion-run:1',
                'workflow-result:multi-completion-run:2',
            ],
        );
        assert.deepEqual(
            adapter.calls.map(({envelope}) => envelope.output),
            [{sequence: 1}, {sequence: 2}],
        );
        assert.deepEqual(
            emitted.map(({completionSequence, status, output, finishedAt}) => ({
                completionSequence,
                status,
                output,
                finishedAt,
            })),
            [
                {
                    completionSequence: 1,
                    status: 'completed',
                    output: {sequence: 1},
                    finishedAt: firstEnvelope.runtimeMetadata.finishedAt,
                },
                {
                    completionSequence: 2,
                    status: 'completed',
                    output: {sequence: 2},
                    finishedAt: secondEnvelope.runtimeMetadata.finishedAt,
                },
            ],
        );
        const rows = await dataSource.getRepository(WorkflowResultOutboxEntity).find({
            where: {workflowRunId: 'multi-completion-run'},
            order: {completionSequence: 'ASC'},
        });
        assert.deepEqual(rows.map(({status, attempts}) => ({status, attempts})), [
            {status: 'published', attempts: 1},
            {status: 'published', attempts: 1},
        ]);
    } finally {
        await dataSource.destroy();
    }
});

void test('concurrent result publishers do not preclaim unprocessed batch items', async () => {
    const dataSource = await createDataSource();
    const firstAdapter = new BlockingDeliveryAdapter();
    try {
        const firstEnvelope = completedEnvelope('concurrent-first-run');
        const secondEnvelope = completedEnvelope('concurrent-second-run');
        await saveTerminalRun(dataSource, 'concurrent-first-run', firstEnvelope);
        await saveTerminalRun(dataSource, 'concurrent-second-run', secondEnvelope);
        const outbox = new WorkflowResultOutboxService(dataSource);
        await outbox.enqueue({
            workflowRunId: 'concurrent-first-run',
            completionSequence: 1,
            destination: null,
            envelope: firstEnvelope as unknown as WorkflowValue,
        });
        await outbox.enqueue({
            workflowRunId: 'concurrent-second-run',
            completionSequence: 1,
            destination: null,
            envelope: secondEnvelope as unknown as WorkflowValue,
        });

        const secondAdapter = new RecordingDeliveryAdapter();
        const firstPublisher = new WorkflowResultOutboxPublisher(
            outbox,
            dataSource,
            firstAdapter,
            new EventEmitter2(),
            PUBLISHER_OPTIONS,
        );
        const secondPublisher = new WorkflowResultOutboxPublisher(
            outbox,
            dataSource,
            secondAdapter,
            new EventEmitter2(),
            PUBLISHER_OPTIONS,
        );
        const now = new Date();
        const firstTick = firstPublisher.tick(now);
        await firstAdapter.started;

        const claimedRows = await dataSource.getRepository(WorkflowResultOutboxEntity).find({
            order: {id: 'ASC'},
        });
        const claimedStatuses = claimedRows.map(({status}) => status);
        const secondPublished = await secondPublisher.tick(new Date());
        const secondRunIds = secondAdapter.calls.map(({workflowRunId}) => workflowRunId);

        firstAdapter.release();
        assert.equal(await firstTick, 1);
        assert.deepEqual(claimedStatuses, ['dispatching', 'pending']);
        assert.equal(secondPublished, 1);
        assert.deepEqual(secondRunIds, ['concurrent-second-run']);
        assert.deepEqual(
            firstAdapter.calls.map(({workflowRunId}) => workflowRunId),
            ['concurrent-first-run'],
        );
        const publishedRows = await dataSource.getRepository(WorkflowResultOutboxEntity).find({
            order: {id: 'ASC'},
        });
        assert.deepEqual(
            publishedRows.map(({status, attempts}) => ({status, attempts})),
            [
                {status: 'published', attempts: 1},
                {status: 'published', attempts: 1},
            ],
        );
    } finally {
        firstAdapter.release();
        await dataSource.destroy();
    }
});

void test('concurrent publishers fence later completion sequences of the same run', async () => {
    const dataSource = await createDataSource();
    const firstAdapter = new BlockingDeliveryAdapter();
    try {
        const firstEnvelope = completedEnvelope(
            'ordered-concurrent-run',
            {sequence: 1},
            1,
        );
        await saveTerminalRun(dataSource, 'ordered-concurrent-run', firstEnvelope);
        const outbox = new WorkflowResultOutboxService(dataSource);
        await outbox.enqueue({
            workflowRunId: 'ordered-concurrent-run',
            completionSequence: 1,
            destination: null,
            envelope: firstEnvelope as unknown as WorkflowValue,
        });
        await requeueRecoveredRun(dataSource, 'ordered-concurrent-run', 1);
        const secondEnvelope = completedEnvelope(
            'ordered-concurrent-run',
            {sequence: 2},
            2,
        );
        await completeRecoveredRun(dataSource, 'ordered-concurrent-run', 2, secondEnvelope);
        await outbox.enqueue({
            workflowRunId: 'ordered-concurrent-run',
            completionSequence: 2,
            destination: null,
            envelope: secondEnvelope as unknown as WorkflowValue,
        });

        const secondAdapter = new RecordingDeliveryAdapter();
        const firstPublisher = new WorkflowResultOutboxPublisher(
            outbox,
            dataSource,
            firstAdapter,
            new EventEmitter2(),
            {...PUBLISHER_OPTIONS, batchSize: 1},
        );
        const secondPublisher = new WorkflowResultOutboxPublisher(
            outbox,
            dataSource,
            secondAdapter,
            new EventEmitter2(),
            PUBLISHER_OPTIONS,
        );
        const firstTick = firstPublisher.tick(new Date());
        await firstAdapter.started;

        const blockedPublished = await secondPublisher.tick(new Date());
        const blockedCalls = [...secondAdapter.calls];
        firstAdapter.release();
        const firstPublished = await firstTick;
        const secondPublished = await secondPublisher.tick(new Date());

        assert.equal(blockedPublished, 0);
        assert.deepEqual(blockedCalls, []);
        assert.equal(firstPublished, 1);
        assert.equal(secondPublished, 1);
        assert.deepEqual(
            firstAdapter.calls.map(({completionSequence}) => completionSequence),
            [1],
        );
        assert.deepEqual(
            secondAdapter.calls.map(({completionSequence}) => completionSequence),
            [2],
        );
        const rows = await dataSource.getRepository(WorkflowResultOutboxEntity).find({
            where: {workflowRunId: 'ordered-concurrent-run'},
            order: {completionSequence: 'ASC'},
        });
        assert.deepEqual(rows.map(({status, attempts}) => ({status, attempts})), [
            {status: 'published', attempts: 1},
            {status: 'published', attempts: 1},
        ]);
    } finally {
        firstAdapter.release();
        await dataSource.destroy();
    }
});

void test('result publisher retries with a stable idempotency key and redacted error', async () => {
    const dataSource = await createDataSource();
    try {
        const envelope = completedEnvelope('retry-run');
        await saveTerminalRun(dataSource, 'retry-run', envelope);
        const outbox = new WorkflowResultOutboxService(dataSource);
        await outbox.enqueue({
            workflowRunId: 'retry-run',
            completionSequence: 1,
            destination: null,
            envelope: envelope as unknown as WorkflowValue,
        });
        const adapter = new RecordingDeliveryAdapter();
        adapter.failuresRemaining = 1;
        adapter.failureMessage = 'Authorization: Bearer private-value token=second-private-value';
        const events = new EventEmitter2();
        let emitted = 0;
        events.on('workflow.run.completed', () => {
            emitted += 1;
        });
        const publisher = new WorkflowResultOutboxPublisher(
            outbox,
            dataSource,
            adapter,
            events,
            PUBLISHER_OPTIONS,
        );
        const firstNow = new Date('2099-07-28T11:00:00.000Z');

        assert.equal(await publisher.tick(firstNow), 0);
        const pending = await dataSource.getRepository(WorkflowResultOutboxEntity)
            .findOneByOrFail({workflowRunId: 'retry-run'});
        assert.equal(pending.status, 'pending');
        assert.equal(pending.attempts, 1);
        assert.doesNotMatch(pending.lastError ?? '', /private-value/u);
        assert.match(pending.lastError ?? '', /\[REDACTED\]/u);
        assert.equal(await publisher.tick(new Date(firstNow.getTime() + 99)), 0);
        assert.equal(await publisher.tick(new Date(firstNow.getTime() + 100)), 1);
        assert.equal(adapter.calls.length, 2);
        assert.equal(adapter.calls[0]?.idempotencyKey, adapter.calls[1]?.idempotencyKey);
        assert.equal(emitted, 1);
    } finally {
        await dataSource.destroy();
    }
});

void test('terminal delivery failure never mutates the workflow run outcome', async () => {
    const dataSource = await createDataSource();
    try {
        const envelope = completedEnvelope('delivery-failed-run');
        await saveTerminalRun(dataSource, 'delivery-failed-run', envelope);
        const outbox = new WorkflowResultOutboxService(dataSource);
        await outbox.enqueue({
            workflowRunId: 'delivery-failed-run',
            completionSequence: 1,
            destination: channelDestination(),
            envelope: envelope as unknown as WorkflowValue,
        });
        const adapter = new RecordingDeliveryAdapter();
        adapter.failuresRemaining = 1;
        const publisher = new WorkflowResultOutboxPublisher(
            outbox,
            dataSource,
            adapter,
            new EventEmitter2(),
            {...PUBLISHER_OPTIONS, maxAttempts: 1},
        );

        assert.equal(
            await publisher.tick(new Date('2099-07-28T11:30:00.000Z')),
            0,
        );
        const publication = await dataSource.getRepository(WorkflowResultOutboxEntity)
            .findOneByOrFail({workflowRunId: 'delivery-failed-run'});
        assert.equal(publication.status, 'failed');
        const run = await dataSource.getRepository(WorkflowRunEntity)
            .findOneByOrFail({id: 'delivery-failed-run'});
        assert.equal(run.status, 'completed');
        assert.equal(run.completionSequence, 1);
        assert.equal(run.resultEnvelopeJson, stableJson(envelope));
        assert.deepEqual(JSON.parse(run.outputsJson ?? 'null'), {ok: true});
    } finally {
        await dataSource.destroy();
    }
});

void test('result publisher reclaims an expired lease and rejects the stale owner', async () => {
    const dataSource = await createDataSource();
    try {
        const envelope = completedEnvelope('stale-run');
        await saveTerminalRun(dataSource, 'stale-run', envelope);
        const outbox = new WorkflowResultOutboxService(dataSource);
        await outbox.enqueue({
            workflowRunId: 'stale-run',
            completionSequence: 1,
            destination: null,
            envelope: envelope as unknown as WorkflowValue,
        });
        const firstNow = new Date('2099-07-28T12:00:00.000Z');
        const [staleClaim] = await outbox.claim({
            claimOwnerId: 'stale-publisher',
            limit: 1,
            leaseMs: 1_000,
            now: firstNow,
        });
        assert.ok(staleClaim);
        const adapter = new RecordingDeliveryAdapter();
        const publisher = new WorkflowResultOutboxPublisher(
            outbox,
            dataSource,
            adapter,
            new EventEmitter2(),
            PUBLISHER_OPTIONS,
        );
        const replacementNow = new Date(firstNow.getTime() + 1_001);

        assert.equal(await publisher.tick(replacementNow), 1);
        assert.equal(adapter.calls.length, 1);
        await assert.rejects(
            outbox.completeClaim({
                outboxId: staleClaim.id,
                claimToken: staleClaim.claimToken,
                claimOwnerId: staleClaim.claimOwnerId,
                outcome: 'published',
                now: new Date(replacementNow.getTime() + 1),
            }),
            WorkflowEngineStateFenceError,
        );
    } finally {
        await dataSource.destroy();
    }
});

void test('result publisher permanently fails malformed persisted payloads', async () => {
    const dataSource = await createDataSource();
    try {
        const malformedEnvelope = {bad: true, token: 'private-value'};
        await saveTerminalRun(
            dataSource,
            'malformed-run',
            malformedEnvelope,
        );
        const outbox = new WorkflowResultOutboxService(dataSource);
        await outbox.enqueue({
            workflowRunId: 'malformed-run',
            completionSequence: 1,
            destination: null,
            envelope: malformedEnvelope,
        });
        const adapter = new RecordingDeliveryAdapter();
        const events = new EventEmitter2();
        let emitted = 0;
        events.on('workflow.run.completed', () => {
            emitted += 1;
        });
        const publisher = new WorkflowResultOutboxPublisher(
            outbox,
            dataSource,
            adapter,
            events,
            PUBLISHER_OPTIONS,
        );

        assert.equal(
            await publisher.tick(new Date('2099-07-28T13:00:00.000Z')),
            0,
        );
        const row = await dataSource.getRepository(WorkflowResultOutboxEntity)
            .findOneByOrFail({workflowRunId: 'malformed-run'});
        assert.equal(row.status, 'failed');
        assert.equal(row.attempts, 1);
        assert.doesNotMatch(row.lastError ?? '', /private-value/u);
        assert.equal(adapter.calls.length, 0);
        assert.equal(emitted, 0);
    } finally {
        await dataSource.destroy();
    }
});

async function createDataSource(): Promise<DataSource> {
    const dataSource = new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        synchronize: true,
        entities: [WorkflowRunEntity, WorkflowResultOutboxEntity],
    });
    await dataSource.initialize();
    return dataSource;
}

function completedEnvelope(
    runId: string,
    output: Exclude<WorkflowValue, null> = {ok: true},
    executionEpoch = 1,
    startedAt = '2099-07-28T09:00:00.000Z',
    finishedAt = '2099-07-28T09:00:01.000Z',
): CompletedWorkflowResultEnvelope {
    return {
        runId,
        status: 'completed',
        output,
        error: null,
        recovery: null,
        runtimeMetadata: {
            catalogSnapshotHash: `sha256:${'a'.repeat(64)}`,
            workflowGraphHash: `sha256:${'b'.repeat(64)}`,
            executionEpoch,
            createdAt: '2099-07-28T09:00:00.000Z',
            startedAt,
            finishedAt,
            durationMs: Date.parse(finishedAt) - Date.parse(startedAt),
        },
    };
}

function channelDestination(): WorkflowResultDestination {
    return {
        channel: 'slack',
        context: {
            channel: 'slack',
            channelId: 'C1',
            threadId: '1000.1',
            externalUserId: 'U1',
            userId: 'user-1',
            tenantId: 'T1',
            isDirectMessage: false,
        },
    };
}

async function saveTerminalRun(
    dataSource: DataSource,
    id: string,
    envelope: WorkflowValue | WorkflowResultEnvelope<WorkflowValue>,
): Promise<void> {
    const now = new Date('2099-07-28T09:00:00.000Z');
    const status: WorkflowRunStatus = 'completed';
    await dataSource.getRepository(WorkflowRunEntity).save(
        dataSource.getRepository(WorkflowRunEntity).create({
            id,
            workflowName: 'test-workflow',
            scope: 'personal',
            ownerUserId: 'user-1',
            direction: null,
            createdByUserId: 'user-1',
            workflowConfigId: 'workflow-config-1',
            idempotencyScope: null,
            idempotencyKey: null,
            idempotencyRequestHash: null,
            catalogSnapshotId: 'snapshot-1',
            workflowSource: 'catalog',
            triggerAncestryJson: stableJson(['trigger-parent']),
            launchChannel: 'slack',
            launchChannelId: 'C1',
            launchThreadId: '1000.1',
            launchExternalUserId: 'U1',
            launchTenantId: 'T1',
            launchIsDirectMessage: false,
            leaseOwnerId: 'test-owner',
            executionEpoch: 1,
            leaseToken: 'test-lease',
            executionPhase: 'source',
            resumeRequestedAt: null,
            completionMode: 'original',
            executableSnapshotJson: 'encrypted-snapshot',
            launchExecutableDigest: 'executable-digest',
            launchInputDigest: 'input-digest',
            launchCapabilityDigest: 'capability-digest',
            launchPolicyDigest: 'policy-digest',
            heartbeatAt: now,
            lockExpiresAt: now,
            status,
            workflowConfigJson: '{}',
            inputsJson: '{}',
            callerContextJson: '{}',
            connectionBindingsJson: 'encrypted-bindings',
            runtimePolicyJson: '{}',
            outputsJson: stableJson({ok: true}),
            pendingPromptJson: null,
            error: null,
            cancellationRequestedAt: null,
            resultEnvelopeJson: stableJson(envelope),
            completionSequence: 1,
            recoveryJson: null,
            startedAt: now,
            finishedAt: new Date(now.getTime() + 1_000),
        }),
    );
}

async function requeueRecoveredRun(
    dataSource: DataSource,
    id: string,
    completionSequence: number,
): Promise<void> {
    const queuedAt = new Date('2099-07-28T09:05:00.000Z');
    const current = await dataSource.getRepository(WorkflowRunEntity).findOneByOrFail({id});
    const currentEnvelope = completedEnvelope(id);
    const queuedEnvelope: WorkflowResultEnvelope<WorkflowValue> = {
        runId: id,
        status: 'queued',
        output: null,
        error: null,
        recovery: null,
        runtimeMetadata: {
            ...currentEnvelope.runtimeMetadata,
            executionEpoch: current.executionEpoch + 1,
            startedAt: null,
            finishedAt: null,
            durationMs: null,
        },
    };
    const result = await dataSource.getRepository(WorkflowRunEntity).update(
        {
            id,
            status: 'completed',
            completionSequence,
        },
        {
            status: 'queued',
            executionEpoch: current.executionEpoch + 1,
            leaseOwnerId: 'recovery-worker',
            leaseToken: `recovery-lease-${completionSequence}`,
            executionPhase: 'recovery_continuation',
            completionMode: 'recovered_resumed',
            resumeRequestedAt: null,
            outputsJson: null,
            pendingPromptJson: null,
            error: null,
            cancellationRequestedAt: null,
            resultEnvelopeJson: stableJson(queuedEnvelope),
            recoveryJson: null,
            startedAt: null,
            finishedAt: null,
            heartbeatAt: queuedAt,
            lockExpiresAt: queuedAt,
        },
    );
    assert.equal(result.affected, 1);
}

async function completeRecoveredRun(
    dataSource: DataSource,
    id: string,
    completionSequence: number,
    envelope: CompletedWorkflowResultEnvelope,
): Promise<void> {
    if (
        envelope.runtimeMetadata.startedAt === null
        || envelope.runtimeMetadata.finishedAt === null
    ) {
        throw new Error('Completed workflow result envelope must have start and finish timestamps.');
    }
    const startedAt = new Date(envelope.runtimeMetadata.startedAt);
    const finishedAt = new Date(envelope.runtimeMetadata.finishedAt);
    const result = await dataSource.getRepository(WorkflowRunEntity).update(
        {
            id,
            status: 'queued',
            completionSequence: completionSequence - 1,
        },
        {
            status: 'completed',
            executionEpoch: envelope.runtimeMetadata.executionEpoch,
            completionMode: 'recovered_resumed',
            outputsJson: stableJson(envelope.output),
            pendingPromptJson: null,
            error: null,
            cancellationRequestedAt: null,
            resultEnvelopeJson: stableJson(envelope),
            completionSequence,
            recoveryJson: null,
            startedAt,
            finishedAt,
            heartbeatAt: finishedAt,
            lockExpiresAt: finishedAt,
        },
    );
    assert.equal(result.affected, 1);
}
