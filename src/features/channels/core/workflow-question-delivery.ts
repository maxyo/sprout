import {z} from 'zod';
import type {ChatContext} from './contracts/chat.types';

export const WorkflowChannelDeliveryChannelSchema = z.enum(['slack', 'telegram']);

export const WorkflowChannelDeliveryContextSchema = z.object({
    channel: WorkflowChannelDeliveryChannelSchema,
    channelId: z.string().min(1),
    threadId: z.string().min(1).nullable(),
    externalUserId: z.string().min(1),
    userId: z.string().min(1),
    tenantId: z.string().min(1).nullable(),
    isDirectMessage: z.boolean(),
}).strict();

export const WorkflowChannelDeliveryDestinationSchema = z.object({
    channel: WorkflowChannelDeliveryChannelSchema,
    context: WorkflowChannelDeliveryContextSchema,
}).strict().superRefine((value, context) => {
    if (value.channel !== value.context.channel) {
        context.addIssue({
            code: 'custom',
            message: 'destination channel must match context.channel',
            path: ['context', 'channel'],
        });
    }
});

export type WorkflowChannelDeliveryDestination =
    z.infer<typeof WorkflowChannelDeliveryDestinationSchema>;

export const WorkflowQuestionDeliveryPayloadSchema = z.object({
    kind: z.literal('workflow_question'),
    workflowRunId: z.string().min(1),
    workflowName: z.string().min(1),
    questionSetId: z.string().min(1),
    questionSetRevision: z.number().int().positive(),
    waitRequestId: z.string().min(1),
    questions: z.array(z.json()).min(1).max(1_000),
    expiresAt: z.iso.datetime().nullable(),
    /** `reply` posts `message` as a plain thread message answered by replying in the thread. */
    mode: z.enum(['form', 'reply']).default('form'),
    message: z.string().min(1).max(10_000).nullable().default(null),
}).strict().superRefine((payload, context) => {
    if ((payload.mode === 'reply') !== (payload.message !== null)) {
        context.addIssue({
            code: 'custom',
            message: 'message is required exactly for reply-mode questions',
            path: ['message'],
        });
    }
});

export const WorkflowActionApprovalDeliveryPayloadSchema = z.object({
    kind: z.literal('action_approval'),
    workflowRunId: z.string().min(1),
    workflowName: z.string().min(1),
    actionSetId: z.string().min(1),
    actionName: z.string().min(1),
    level: z.enum(['normal', 'critical']),
    args: z.json(),
}).strict();

export const WorkflowWaitDeliveryPayloadSchema = z.discriminatedUnion('kind', [
    WorkflowQuestionDeliveryPayloadSchema,
    WorkflowActionApprovalDeliveryPayloadSchema,
]);

export const WorkflowQuestionDeliverySchema = z.object({
    destination: WorkflowChannelDeliveryDestinationSchema,
    payload: WorkflowQuestionDeliveryPayloadSchema,
}).strict();

export const WorkflowActionApprovalDeliverySchema = z.object({
    destination: WorkflowChannelDeliveryDestinationSchema,
    payload: WorkflowActionApprovalDeliveryPayloadSchema,
}).strict();

export type WorkflowQuestionDelivery = z.infer<typeof WorkflowQuestionDeliverySchema>;
export type WorkflowActionApprovalDelivery =
    z.infer<typeof WorkflowActionApprovalDeliverySchema>;

export function parseWorkflowQuestionDelivery(
    destination: unknown,
    payload: unknown,
    channel: 'slack' | 'telegram',
): WorkflowQuestionDelivery | null {
    const parsed = WorkflowQuestionDeliverySchema.safeParse({destination, payload});
    return parsed.success && parsed.data.destination.channel === channel
        ? parsed.data
        : null;
}

export function parseWorkflowActionApprovalDelivery(
    destination: unknown,
    payload: unknown,
    channel: 'slack' | 'telegram',
): WorkflowActionApprovalDelivery | null {
    const parsed = WorkflowActionApprovalDeliverySchema.safeParse({destination, payload});
    return parsed.success && parsed.data.destination.channel === channel
        ? parsed.data
        : null;
}

export function workflowQuestionChatContext(
    delivery: WorkflowQuestionDelivery,
): ChatContext {
    const destination = delivery.destination;
    return destination.context;
}

export function workflowActionApprovalChatContext(
    delivery: WorkflowActionApprovalDelivery,
): ChatContext {
    return delivery.destination.context;
}

/**
 * Rebuilds a run's launch destination from the denormalized `launch*` columns.
 *
 * Returns null when any part is missing rather than throwing, so cosmetic consumers (the live run
 * report) can degrade. Callers that treat a missing destination as a contract violation — result
 * delivery — must raise their own typed error on null.
 */
export function workflowRunLaunchDestination(
    run: {
        launchChannel: string | null;
        launchChannelId: string | null;
        launchThreadId: string | null;
        launchExternalUserId: string | null;
        launchTenantId: string | null;
        launchIsDirectMessage: boolean;
    },
    userId: string | null,
): WorkflowChannelDeliveryDestination | null {
    if (
        (run.launchChannel !== 'slack' && run.launchChannel !== 'telegram')
        || run.launchChannelId === null
        || run.launchExternalUserId === null
        || userId === null
    ) {
        return null;
    }
    return {
        channel: run.launchChannel,
        context: {
            channel: run.launchChannel,
            channelId: run.launchChannelId,
            threadId: run.launchThreadId,
            externalUserId: run.launchExternalUserId,
            userId,
            tenantId: run.launchTenantId,
            isDirectMessage: run.launchIsDirectMessage,
        },
    };
}

export function renderWorkflowQuestionPrompt(
    delivery: WorkflowQuestionDelivery,
    commandPrefix: '$workflow' | '/workflow',
): string {
    const payload = delivery.payload;
    const questions = truncate(
        JSON.stringify(payload.questions, null, 2).split('```').join('``\u200b`'),
        2_400,
    );
    const expiry = payload.expiresAt === null ? 'без срока' : payload.expiresAt;
    return [
        `❓ Workflow \`${payload.workflowName}\` ждёт ответ`,
        `Run: \`${payload.workflowRunId}\``,
        `Question set: \`${payload.questionSetId}\` revision \`${payload.questionSetRevision}\``,
        `Wait request: \`${payload.waitRequestId}\``,
        `Expires: \`${expiry}\``,
        '',
        'Questions:',
        '```json',
        questions,
        '```',
        '',
        'Ответ:',
        `\`${commandPrefix} answer ${payload.workflowRunId} ${payload.questionSetId} `
        + `${payload.questionSetRevision} ${payload.waitRequestId} <JSON answer>\``,
    ].join('\n');
}

function truncate(value: string, limit: number): string {
    return value.length <= limit ? value : `${value.slice(0, limit)}…`;
}
