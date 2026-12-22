import {type SproutToolContext} from '@sprout/sdk';
import {z} from '@sprout/sdk/package';

const JsonRecordSchema = z.record(z.string(), z.json());
const EmptyInputSchema = z.object({}).strict();
const IssueKeySchema = z.string().trim().min(1).max(255);
const IssueKeysSchema = z.array(IssueKeySchema).min(1).max(50);
const OptionalPositiveLimitSchema = z.number().int().min(1).max(50).optional();
const AdditionalFieldsSchema = z.record(z.string(), z.unknown()).optional();
const GenericRecordOutputSchema = JsonRecordSchema;
const JiraTransitionSchema = z.object({
    id: z.string(),
    name: z.string(),
    toStatus: z.string().nullable(),
    description: z.string(),
}).strict();

type JsonRecord = z.infer<typeof JsonRecordSchema>;
type JiraHandlerContext = SproutToolContext;
type JiraInvocationContext = JiraHandlerContext;
type JiraTransition = {
    id: string;
    name: string;
    toStatus: string | null;
    description: string;
};
type JiraIssueComment = {
    id: string | null;
    text: string;
    createdAt: string;
    updatedAt: string | null;
    author: string;
    authorAccountId: string | null;
};
type JiraUserSummary = {
    accountId: string | null;
    name: string | null;
    displayName: string | null;
};
type JiraIssueSummary = {
    key: string | null;
    id: string | null;
    self: string | null;
    webUrl: string | null;
    summary: unknown;
    status: string | null;
    project: string | null;
    issuetype: string | null;
    priority: string | null;
    assignee: JiraUserSummary;
    reporter: JiraUserSummary;
    creator: JiraUserSummary;
    labels: string[];
    components: string[];
    fixVersions: string[];
    resolution: string | null;
    created: unknown;
    updated: unknown;
    duedate: unknown;
    description: string;
    parent: {key: string | null} | null;
    subtasks: Array<{key: string | null; summary: unknown}>;
    issuelinks: JsonRecord[];
    attachments: JsonRecord[];
    watches: JsonRecord;
    votes: JsonRecord;
    comments?: JiraIssueComment[];
    /**
     * The raw description ADF, present only when the caller asked for it.
     * `description` is the same field flattened to text and loses every node
     * boundary, which is not enough to edit the description in place.
     */
    descriptionDocument?: unknown;
};

type ErrorWithStatus = Error & {status?: number};

function readErrorStatus(error: unknown): number | null {
    if (error instanceof Error && typeof (error as ErrorWithStatus).status === 'number') {
        return (error as ErrorWithStatus).status ?? null;
    }
    return null;
}

export {
    AdditionalFieldsSchema,
    EmptyInputSchema,
    GenericRecordOutputSchema,
    IssueKeySchema,
    IssueKeysSchema,
    JiraTransitionSchema,
    JsonRecordSchema,
    OptionalPositiveLimitSchema,
    readErrorStatus,
};

export type {
    JiraHandlerContext,
    JiraInvocationContext,
    JiraIssueComment,
    JiraIssueSummary,
    JiraTransition,
    JiraUserSummary,
    JsonRecord,
};
