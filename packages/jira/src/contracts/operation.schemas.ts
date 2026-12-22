import {z} from '@sprout/sdk/package';
import {
    AdditionalFieldsSchema,
    IssueKeySchema,
    IssueKeysSchema,
    JsonRecordSchema,
    OptionalPositiveLimitSchema,
} from './common';

const SearchIssuesInputSchema = z.object({
    query: z.string().max(10_000),
    project: z.string().max(255).optional(),
    status: z.string().max(255).optional(),
    assignee: z.string().max(1024).optional(),
    type: z.string().max(255).optional(),
    maxResults: OptionalPositiveLimitSchema,
}).strict();
const GetIssueInputSchema = z.object({
    issueKey: IssueKeySchema,
    includeComments: z.boolean().optional(),
}).strict();
const JqlSearchInputSchema = z.object({
    jql: z.string().trim().min(1).max(100_000),
    maxResults: OptionalPositiveLimitSchema,
}).strict();
const ProjectKeyInputSchema = z.object({
    projectKey: z.string().trim().min(1).max(255),
}).strict();
const OptionalProjectKeyInputSchema = z.object({
    projectKey: z.string().trim().min(1).max(255).optional(),
}).strict();
const GetCreateFieldsInputSchema = z.object({
    projectKey: z.string().trim().min(1).max(255),
    issueTypeId: z.string().trim().min(1).max(255),
}).strict();
const GetEditMetadataInputSchema = z.object({issueKey: IssueKeySchema}).strict();
const ListFieldsInputSchema = z.object({
    query: z.string().max(2048).optional(),
    customOnly: z.boolean().optional(),
}).strict();
const GetChangelogInputSchema = z.object({
    issueKey: IssueKeySchema,
    fields: z.array(z.string().trim().min(1).max(255)).max(100).optional(),
}).strict();
const IssueKeyInputSchema = z.object({issueKey: IssueKeySchema}).strict();
const TransitionIssueInputSchema = z.object({
    issueKey: IssueKeySchema,
    targetStatus: z.string().trim().min(1).max(255),
}).strict();
const CreateIssueInputSchema = z.object({
    project: z.string().trim().min(1).max(255),
    summary: z.string().trim().min(1).max(10_000),
    issueType: z.string().trim().min(1).max(255).optional(),
    description: z.string().max(1_000_000).optional(),
    assignee: z.string().trim().min(1).max(2048).optional(),
    labels: z.array(z.string().trim().min(1).max(255)).max(100).optional(),
    priority: z.string().trim().min(1).max(255).optional(),
    parentKey: IssueKeySchema.optional(),
    fixVersions: z.array(z.string().trim().min(1).max(255)).max(100).optional(),
    components: z.array(z.string().trim().min(1).max(255)).max(100).optional(),
    dueDate: z.string().trim().min(1).max(64).optional(),
    additionalFields: AdditionalFieldsSchema,
}).strict();
const EditIssueInputSchema = z.object({
    issueKey: IssueKeySchema,
    summary: z.string().trim().min(1).max(10_000).optional(),
    description: z.string().max(1_000_000).optional(),
    assignee: z.string().trim().min(1).max(2048).nullable().optional(),
    labels: z.array(z.string().trim().min(1).max(255)).max(100).optional(),
    priority: z.string().trim().min(1).max(255).optional(),
    issueType: z.string().trim().min(1).max(255).optional(),
    parentKey: IssueKeySchema.nullable().optional(),
    fixVersions: z.array(z.string().trim().min(1).max(255)).max(100).optional(),
    components: z.array(z.string().trim().min(1).max(255)).max(100).optional(),
    dueDate: z.string().trim().min(1).max(64).nullable().optional(),
    additionalFields: AdditionalFieldsSchema,
}).strict();
const DeleteIssueInputSchema = z.object({
    issueKey: IssueKeySchema,
    deleteSubtasks: z.boolean().optional(),
}).strict();
const AssignIssueInputSchema = z.object({
    issueKey: IssueKeySchema,
    accountId: z.string().trim().min(1).max(2048).nullable(),
}).strict();
const AddCommentInputSchema = z.object({
    issueKey: IssueKeySchema,
    text: z.string().trim().min(1).max(1_000_000),
}).strict();
const CommentRefInputSchema = z.object({
    issueKey: IssueKeySchema,
    commentId: z.string().trim().min(1).max(255),
}).strict();
const EditCommentInputSchema = CommentRefInputSchema.extend({
    text: z.string().trim().min(1).max(1_000_000),
}).strict();
const LinkIssuesInputSchema = z.object({
    inwardIssue: IssueKeySchema,
    outwardIssue: IssueKeySchema,
    linkType: z.string().trim().min(1).max(255),
}).strict();
const AddWorklogInputSchema = z.object({
    issueKey: IssueKeySchema,
    timeSpent: z.string().trim().min(1).max(255),
    comment: z.string().trim().min(1).max(100_000).optional(),
}).strict();
const AttachmentInputSchema = z.object({
    attachmentId: z.string().trim().min(1).max(255),
}).strict();
const ListRemoteLinksInputSchema = z.object({
    issueKey: IssueKeySchema,
    globalId: z.string().max(2048).optional(),
}).strict();
const CreateRemoteLinkInputSchema = z.object({
    issueKey: IssueKeySchema,
    url: z.url(),
    title: z.string().trim().min(1).max(10_000),
    summary: z.string().trim().min(1).max(100_000).optional(),
    relationship: z.string().trim().min(1).max(255).optional(),
    globalId: z.string().trim().min(1).max(2048).optional(),
    applicationName: z.string().trim().min(1).max(255).optional(),
    applicationType: z.string().trim().min(1).max(255).optional(),
}).strict();
const DeleteRemoteLinkInputSchema = z.object({
    issueKey: IssueKeySchema,
    linkId: z.number().int().positive().optional(),
    globalId: z.string().trim().min(1).max(2048).optional(),
}).strict().refine((input) => input.linkId !== undefined || input.globalId !== undefined, {
    message: 'Either linkId or globalId is required.',
});
const WatcherInputSchema = z.object({
    issueKey: IssueKeySchema,
    accountId: z.string().trim().min(1).max(2048).optional(),
}).strict();
const ListBoardsInputSchema = z.object({
    projectKeyOrId: z.string().max(255).optional(),
    type: z.enum(['scrum', 'kanban', 'simple']).optional(),
    name: z.string().max(1024).optional(),
    maxResults: OptionalPositiveLimitSchema,
}).strict();
const BoardInputSchema = z.object({boardId: z.number().int().positive()}).strict();
const ListSprintsInputSchema = z.object({
    boardId: z.number().int().positive(),
    state: z.array(z.enum(['future', 'active', 'closed'])).max(3).optional(),
    maxResults: OptionalPositiveLimitSchema,
}).strict();
const ListSprintIssuesInputSchema = z.object({
    sprintId: z.number().int().positive(),
    jql: z.string().max(100_000).optional(),
    maxResults: OptionalPositiveLimitSchema,
}).strict();
const MoveToSprintInputSchema = z.object({
    sprintId: z.number().int().positive(),
    issueKeys: IssueKeysSchema,
    rankBeforeIssue: IssueKeySchema.optional(),
    rankAfterIssue: IssueKeySchema.optional(),
}).strict().superRefine((input, context) => {
    if (input.rankBeforeIssue !== undefined && input.rankAfterIssue !== undefined) {
        context.addIssue({
            code: 'custom',
            message: 'rankBeforeIssue and rankAfterIssue are mutually exclusive.',
        });
    }
});
const MoveToBacklogInputSchema = z.object({
    issueKeys: IssueKeysSchema,
    boardId: z.number().int().positive().optional(),
}).strict();
const SearchUsersInputSchema = z.object({
    query: z.string().trim().min(1).max(2048),
}).strict();

const JiraMutationMessageOutputSchema = z.object({
    ok: z.literal(true),
    message: z.string().min(1),
}).strict();
const JiraCreateIssueOutputSchema = z.object({
    ok: z.literal(true),
    key: z.string().nullable(),
    id: z.string().nullable(),
    webUrl: z.string().nullable(),
}).strict();
const JiraIssueCommentOutputSchema = z.object({
    id: z.string().nullable(),
    text: z.string(),
    createdAt: z.string(),
    updatedAt: z.string().nullable(),
    author: z.string(),
    authorAccountId: z.string().nullable(),
}).strict();
const JiraEditCommentOutputSchema = z.object({
    ok: z.literal(true),
    comment: JiraIssueCommentOutputSchema,
}).strict();
const JiraRemoteLinkOutputSchema = z.object({
    id: z.number().nullable(),
    globalId: z.string().min(1),
    url: z.url(),
    title: z.string().min(1),
    summary: z.string().nullable(),
    relationship: z.string().nullable(),
    applicationName: z.string().nullable(),
    applicationType: z.string().nullable(),
}).strict();
const JiraCreateRemoteLinkOutputSchema = z.object({
    ok: z.literal(true),
    remoteLink: JiraRemoteLinkOutputSchema,
}).strict();

function wrappedArrayOutput(field: string) {
    return z.object({[field]: z.array(JsonRecordSchema)}).strict();
}

type EditIssueInput = z.infer<typeof EditIssueInputSchema>;
type LinkIssuesInput = z.infer<typeof LinkIssuesInputSchema>;
type CreateRemoteLinkInput = z.infer<typeof CreateRemoteLinkInputSchema>;
type DeleteRemoteLinkInput = z.infer<typeof DeleteRemoteLinkInputSchema>;
type JiraMutationMessageOutput = z.infer<typeof JiraMutationMessageOutputSchema>;
type JiraCreateIssueOutput = z.infer<typeof JiraCreateIssueOutputSchema>;
type JiraEditCommentOutput = z.infer<typeof JiraEditCommentOutputSchema>;
type JiraRemoteLinkOutput = z.infer<typeof JiraRemoteLinkOutputSchema>;
type JiraCreateRemoteLinkOutput = z.infer<typeof JiraCreateRemoteLinkOutputSchema>;

export {
    AddCommentInputSchema,
    AddWorklogInputSchema,
    AssignIssueInputSchema,
    AttachmentInputSchema,
    BoardInputSchema,
    CommentRefInputSchema,
    CreateIssueInputSchema,
    CreateRemoteLinkInputSchema,
    DeleteIssueInputSchema,
    DeleteRemoteLinkInputSchema,
    EditCommentInputSchema,
    EditIssueInputSchema,
    GetChangelogInputSchema,
    GetCreateFieldsInputSchema,
    GetEditMetadataInputSchema,
    GetIssueInputSchema,
    IssueKeyInputSchema,
    JiraCreateIssueOutputSchema,
    JiraCreateRemoteLinkOutputSchema,
    JiraEditCommentOutputSchema,
    JiraIssueCommentOutputSchema,
    JiraMutationMessageOutputSchema,
    JiraRemoteLinkOutputSchema,
    JqlSearchInputSchema,
    LinkIssuesInputSchema,
    ListBoardsInputSchema,
    ListFieldsInputSchema,
    ListRemoteLinksInputSchema,
    ListSprintIssuesInputSchema,
    ListSprintsInputSchema,
    MoveToBacklogInputSchema,
    MoveToSprintInputSchema,
    OptionalProjectKeyInputSchema,
    ProjectKeyInputSchema,
    SearchIssuesInputSchema,
    SearchUsersInputSchema,
    TransitionIssueInputSchema,
    WatcherInputSchema,
    wrappedArrayOutput,
};

export type {
    CreateRemoteLinkInput,
    DeleteRemoteLinkInput,
    EditIssueInput,
    JiraCreateIssueOutput,
    JiraCreateRemoteLinkOutput,
    JiraEditCommentOutput,
    JiraMutationMessageOutput,
    JiraRemoteLinkOutput,
    LinkIssuesInput,
};
