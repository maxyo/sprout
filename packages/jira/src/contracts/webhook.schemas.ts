import {z} from '@sprout/sdk/package';

const JIRA_TRIGGER_TYPES = [
    'jira.issue.created',
    'jira.issue.updated',
    'jira.issue.transitioned',
    'jira.issue.commented',
    'jira.issue.assigned',
    'jira.issue.priority_changed',
    'jira.issue.status_changed',
    'jira.issue.labels_changed',
    'jira.sprint.created',
    'jira.sprint.updated',
    'jira.sprint.deleted',
    'jira.sprint.started',
    'jira.sprint.closed',
    'jira.board.created',
    'jira.board.updated',
    'jira.board.deleted',
] as const;

const JiraWebhookHeadersSchema = z.record(z.string(), z.string());
const JiraNamedRefSchema = z.object({
    id: z.string().nullable(),
    key: z.string().nullable(),
    name: z.string().nullable(),
}).strict();
const JiraUserSummarySchema = z.object({
    accountId: z.string().nullable(),
    name: z.string().nullable(),
    displayName: z.string().nullable(),
}).strict();
const JiraWebhookChangeSchema = z.object({
    field: z.string(),
    from: z.string().nullable(),
    fromString: z.string().nullable(),
    to: z.string().nullable(),
    toString: z.string().nullable(),
}).strict();
const JiraNormalizedWebhookPayloadSchema = z.object({
    provider: z.literal('jira'),
    event: z.object({
        webhookEvent: z.string().nullable(),
        issueEventTypeName: z.string().nullable(),
        type: z.string().nullable(),
    }).strict(),
    issue: z.object({
        id: z.string().nullable(),
        key: z.string().nullable(),
        self: z.string().nullable(),
        summary: z.string().nullable(),
        project: JiraNamedRefSchema,
        status: JiraNamedRefSchema,
        priority: JiraNamedRefSchema,
        labels: z.array(z.string()),
        assignee: JiraUserSummarySchema,
        reporter: JiraUserSummarySchema,
    }).strict(),
    comment: z.object({
        id: z.string().nullable(),
        body: z.string(),
        authorAccountId: z.string().nullable(),
    }).strict(),
    actor: JiraUserSummarySchema,
    changes: z.array(JiraWebhookChangeSchema),
    sprint: z.object({
        id: z.union([z.number(), z.string()]).nullable(),
        name: z.string().nullable(),
        state: z.string().nullable(),
        boardId: z.union([z.number(), z.string()]).nullable(),
    }).strict(),
    board: z.object({
        id: z.union([z.number(), z.string()]).nullable(),
        name: z.string().nullable(),
        type: z.string().nullable(),
    }).strict(),
}).strict();
const NormalizedJiraEventSchema = z.object({
    provider: z.literal('jira'),
    type: z.enum(JIRA_TRIGGER_TYPES),
    eventId: z.string().min(1).max(4096),
    correlationKey: z.string().min(1).max(8192),
    occurredAt: z.iso.datetime().nullable(),
    headers: JiraWebhookHeadersSchema,
    payload: JiraNormalizedWebhookPayloadSchema,
}).strict();

function jiraTriggerEventSchema<Type extends JiraTriggerType>(type: Type) {
    return NormalizedJiraEventSchema.extend({
        type: z.literal(type),
    }).strict();
}

type JiraTriggerType = typeof JIRA_TRIGGER_TYPES[number];
type JiraWebhookHeadersInput = Readonly<
    Record<string, string | readonly string[] | undefined>
>;
type JiraWebhookHeaders = z.infer<typeof JiraWebhookHeadersSchema>;
type JiraNamedRef = z.infer<typeof JiraNamedRefSchema>;
type JiraWebhookChange = z.infer<typeof JiraWebhookChangeSchema>;
type JiraNormalizedWebhookPayload =
    z.infer<typeof JiraNormalizedWebhookPayloadSchema>;
type JiraNormalizedWebhookEvent = z.infer<typeof NormalizedJiraEventSchema>;
type JiraWebhookRequest = Readonly<{
    headers: JiraWebhookHeadersInput;
    body: Uint8Array;
}>;

export {
    JIRA_TRIGGER_TYPES,
    JiraNamedRefSchema,
    JiraNormalizedWebhookPayloadSchema,
    JiraWebhookChangeSchema,
    JiraWebhookHeadersSchema,
    NormalizedJiraEventSchema,
    jiraTriggerEventSchema,
};

export type {
    JiraNamedRef,
    JiraNormalizedWebhookEvent,
    JiraNormalizedWebhookPayload,
    JiraTriggerType,
    JiraWebhookChange,
    JiraWebhookHeaders,
    JiraWebhookHeadersInput,
    JiraWebhookRequest,
};
