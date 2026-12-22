import {Injectable} from '@nestjs/common';
import {z} from 'zod';
import {ChannelRegistryService} from '../../../channels/core/channel-registry.service';
import type {OutgoingMessage} from '../../../channels/core/contracts/chat.types';
import {
    WorkflowChannelDeliveryDestinationSchema,
} from '../../../channels/core/workflow-question-delivery';
import {stableJson, type WorkflowValue} from '../common';
import {
    WorkflowResultEnvelopeSchema,
    type WorkflowResultEnvelope,
} from '../result-envelope';

export const WorkflowResultDestinationSchema =
    WorkflowChannelDeliveryDestinationSchema.nullable();

export type WorkflowResultDestination = z.infer<typeof WorkflowResultDestinationSchema>;

export type WorkflowResultDeliveryInput = {
    idempotencyKey: string;
    outboxId: number;
    workflowRunId: string;
    completionSequence: number;
    destination: WorkflowResultDestination;
    envelope: WorkflowResultEnvelope<WorkflowValue>;
    signal: AbortSignal;
};

/**
 * `at_least_once` can repeat a provider message when the process stops after
 * the provider accepts it but before the outbox claim is settled. Adapters use
 * `idempotencyKey` when their provider supports durable request deduplication.
 */
export type WorkflowResultOutgoingMessage = OutgoingMessage & {
    workflowResultIdempotencyKey: string;
};

@Injectable()
export class DefaultWorkflowResultDeliveryAdapter {
    public constructor(private readonly channels: ChannelRegistryService) {}

    async deliver(input: WorkflowResultDeliveryInput): Promise<void> {
        if (input.signal.aborted) {
            throw new Error('Workflow result delivery was aborted.');
        }
        if (input.destination === null) return;
        const channel = this.channels.tryGet(input.destination.channel);
        if (channel === null) {
            throw new Error(
                `No channel adapter is registered for "${input.destination.channel}".`,
            );
        }
        const message: WorkflowResultOutgoingMessage = {
            text: renderWorkflowResult(input.envelope),
            workflowResultIdempotencyKey: input.idempotencyKey,
        };
        const result = await channel.client.postReply(
            input.destination.context,
            message,
        );
        if (result.messageId === null) {
            throw new Error(
                `Workflow result "${input.destination.channel}" delivery returned no message id.`,
            );
        }
    }
}

export function parseWorkflowResultEnvelope(
    value: WorkflowValue,
): WorkflowResultEnvelope<WorkflowValue> {
    return WorkflowResultEnvelopeSchema.parse(value) as WorkflowResultEnvelope<WorkflowValue>;
}

function renderWorkflowResult(envelope: WorkflowResultEnvelope<WorkflowValue>): string {
    if (envelope.status === 'completed') {
        return typeof envelope.output === 'string'
            ? envelope.output
            : stableJson(envelope.output);
    }
    if (
        envelope.status === 'failed'
        || envelope.status === 'cancelled'
        || envelope.status === 'recovery_required'
    ) {
        return envelope.error.message;
    }
    return stableJson(envelope);
}
