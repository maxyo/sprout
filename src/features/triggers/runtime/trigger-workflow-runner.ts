import {Injectable} from '@nestjs/common';
import {
    stableSha256,
    WorkflowValueSchema,
    type WorkflowValue,
} from '../../workflows/engine/common';
import {
    WorkflowEngineLaunchService,
} from '../../workflows/engine/workflow-engine-launch.service';
import type {WorkflowResultEnvelope} from '../../workflows/engine/result-envelope';
import type {TriggerConfig} from '../contracts/trigger-config.schema';

export type TriggerWorkflowRunRequest = {
    trigger: TriggerConfig;
    inputs: Record<string, unknown>;
    context: Record<string, unknown>;
    correlationId: string;
};

export type TriggerWorkflowRunResult = {
    workflowName: string;
    workflowRunId: string;
    envelope: WorkflowResultEnvelope<unknown>;
};

export interface TriggerWorkflowRunner {
    run(request: TriggerWorkflowRunRequest): Promise<TriggerWorkflowRunResult>;
}

@Injectable()
export class DefaultTriggerWorkflowRunner implements TriggerWorkflowRunner {
    constructor(private readonly workflows: WorkflowEngineLaunchService) {}

    async run(request: TriggerWorkflowRunRequest): Promise<TriggerWorkflowRunResult> {
        const trigger = request.trigger;
        const userId = trigger.owner.userId;
        if (!userId) {
            throw new Error(`Trigger "${trigger.id}" requires an owning user for workflow admission.`);
        }
        const inputs = WorkflowValueSchema.parse(request.inputs);
        const sourceTriggerContext = readTriggerContext(request.context);
        const triggerAncestry = triggerAncestryFromContext(sourceTriggerContext);
        const context = WorkflowValueSchema.parse({
            trigger: {
                id: trigger.id,
                provider: trigger.provider,
                type: trigger.type,
                correlationId: request.correlationId,
                ...(stringContextValue(sourceTriggerContext, 'eventId') === null
                    ? {}
                    : {eventId: stringContextValue(sourceTriggerContext, 'eventId')}),
                ancestry: triggerAncestry,
            },
        });
        const result = await this.workflows.launch({
            workflowName: trigger.workflow.name,
            userId,
            teamId: trigger.owner.teamId ?? null,
            inputs,
            context: {
                ...(isWorkflowObject(context) ? context : {}),
            },
            triggerAncestry,
            connectionBindings: trigger.credentials ?? {},
            destination: null,
            resultDelivery: 'none',
            idempotencyScope: `trigger:${stableSha256(trigger.id)}`,
            idempotencyKey: stableSha256(request.correlationId),
        });
        return {
            workflowName: result.workflowName,
            workflowRunId: result.envelope.runId,
            envelope: result.envelope,
        };
    }
}

function readTriggerContext(context: Record<string, unknown>): Record<string, unknown> {
    const trigger = context.trigger;
    return trigger && typeof trigger === 'object' && !Array.isArray(trigger)
        ? trigger as Record<string, unknown>
        : {};
}

function stringContextValue(context: Record<string, unknown>, key: string): string | null {
    const value = context[key];
    return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function triggerAncestryFromContext(context: Record<string, unknown>): string[] {
    const value = context.ancestry;
    if (!Array.isArray(value) || value.length === 0) return [];
    if (value.length > 16) {
        throw new Error('Trigger ancestry is invalid.');
    }
    const ancestry: string[] = [];
    for (const item of value) {
        if (typeof item !== 'string' || item.trim().length === 0 || item.length > 256) {
            throw new Error('Trigger ancestry is invalid.');
        }
        ancestry.push(item);
    }
    if (new Set(ancestry).size !== ancestry.length) throw new Error('Trigger ancestry is invalid.');
    return ancestry;
}

function isWorkflowObject(value: WorkflowValue): value is Record<string, WorkflowValue> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
