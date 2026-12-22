import {z} from 'zod';

const ScheduleDestinationSchema = z.object({
    channel: z.enum(['slack', 'telegram']),
    channelId: z.string().min(1),
    threadId: z.string().min(1).nullable(),
    externalUserId: z.string().min(1),
    userId: z.string().min(1),
    tenantId: z.string().min(1).nullable(),
    isDirectMessage: z.boolean(),
}).strict();

const ScheduleOutputSchema = z.discriminatedUnion('mode', [
    z.object({mode: z.literal('none')}).strict(),
    z.object({mode: z.literal('channel'), destination: ScheduleDestinationSchema}).strict(),
]);

const ScheduleSourceSchema = z.discriminatedUnion('kind', [
    z.object({
        kind: z.literal('once'),
        runAt: z.iso.datetime(),
        requestedDelaySeconds: z.number().int().positive().nullable(),
    }).strict(),
    z.object({
        kind: z.literal('cron'),
        expression: z.string().min(1).max(200),
        timezone: z.string().min(1).max(120),
    }).strict(),
    z.object({
        kind: z.literal('interval'),
        intervalSeconds: z.number().int().positive(),
        startAt: z.iso.datetime().nullable(),
        timezone: z.string().min(1).max(120),
    }).strict(),
    z.object({
        kind: z.literal('event'),
        provider: z.string().min(1).max(120),
        type: z.string().min(1).max(80),
    }).strict(),
]);

const WorkflowScheduleActionSchema = z.object({
    kind: z.literal('workflow'),
    workflowName: z.string().min(1).max(120),
    inputs: z.record(z.string().min(1).max(120), z.json()),
    event: z.object({
        filters: z.array(z.json()),
        inputMapping: z.record(z.string().min(1).max(120), z.json()),
        retryPolicy: z.json().nullable(),
        credentials: z.json().nullable(),
        dryRun: z.boolean(),
        audit: z.json().nullable(),
        metadata: z.record(z.string().min(1).max(80), z.union([z.string(), z.number(), z.boolean(), z.null()])),
    }).strict().nullable(),
}).strict();

const AssistantTaskScheduleActionSchema = z.object({
    kind: z.literal('assistantTask'),
    agentName: z.string().min(1).max(80),
    task: z.string().min(1).max(4_000),
}).strict();

const NotificationScheduleActionSchema = z.object({
    kind: z.literal('notification'),
    message: z.string().min(1).max(1_000).nullable(),
}).strict();

export const ScheduleDefinitionSchema = z.object({
    version: z.literal(1),
    source: ScheduleSourceSchema,
    action: z.discriminatedUnion('kind', [
        WorkflowScheduleActionSchema,
        AssistantTaskScheduleActionSchema,
        NotificationScheduleActionSchema,
    ]),
    output: ScheduleOutputSchema,
}).strict().superRefine((definition, context) => {
    if (definition.source.kind === 'event' && definition.action.kind === 'assistantTask') {
        context.addIssue({
            code: 'custom',
            path: ['action', 'kind'],
            message: 'assistantTask is only supported by time schedule sources.',
        });
    }
    if (definition.source.kind !== 'event' && definition.action.kind === 'notification') {
        context.addIssue({
            code: 'custom',
            path: ['action', 'kind'],
            message: 'notification is only supported by event schedule sources.',
        });
    }
});

export type ScheduleDefinition = z.infer<typeof ScheduleDefinitionSchema>;

export function parseScheduleDefinitionJson(value: string): ScheduleDefinition {
    return ScheduleDefinitionSchema.parse(JSON.parse(value) as unknown);
}

export function serializeScheduleDefinition(definition: ScheduleDefinition): string {
    return JSON.stringify(ScheduleDefinitionSchema.parse(definition));
}
