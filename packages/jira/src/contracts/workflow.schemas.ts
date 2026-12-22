import {z} from '@sprout/sdk/package';
import {IssueKeySchema} from './common';
import {JiraIssueCommentOutputSchema} from './operation.schemas';
import {
    JiraDescriptionBlockOutputSchema,
    JiraPlanBlockRequestSchema,
} from './planning.schemas';

/**
 * The mutation takes the plan and the approval decision whole and renders the
 * block itself, so no caller can hand Jira a document the renderer never saw.
 */
const JiraUpsertDescriptionBlockInputSchema = JiraPlanBlockRequestSchema;
const JiraUpsertDescriptionBlockOutputSchema = JiraDescriptionBlockOutputSchema;
const JiraWorkflowCommentInputSchema = z.object({
    issueKey: IssueKeySchema,
    marker: z.string().trim().min(1).max(4096),
    text: z.string().trim().min(1).max(1_000_000),
}).strict();
const JiraProgressBlockInputSchema = z.object({
    issueKey: IssueKeySchema,
    sourceHash: z.string().regex(/^sha256:[0-9a-f]{64}$/u).describe('The admitted hash of the authored Jira requirements.'),
    text: z.string().trim().min(1).max(12000).describe('Current development progress, verification results and remaining work.'),
    mergeRequestUrl: z.url().max(2048).nullable().default(null).describe('Published merge-request URL, when available.'),
}).strict();
const JiraProgressBlockOutputSchema = z.object({
    ok: z.literal(true),
    action: z.enum(['existing', 'created', 'updated']),
    taskSnapshotHash: z.string().regex(/^sha256:[0-9a-f]{64}$/u).describe('Requirements hash confirmed after updating the progress block.'),
}).strict();
const JiraEnsureRelatedLinkInputSchema = z.object({
    issueKey: IssueKeySchema,
    relatedIssueKey: IssueKeySchema,
    linkType: z.string().trim().min(1).max(255).default('Relates'),
    dryRun: z.boolean().default(false),
}).strict();

const JiraRelatedLinkToolCallSchema = z.object({
    toolId: z.literal('link_jira_issues'),
    input: z.object({
        inwardIssue: IssueKeySchema,
        outwardIssue: IssueKeySchema,
        linkType: z.string().trim().min(1).max(255),
    }).strict(),
}).strict();
const JiraEnsureRelatedLinkOutputBaseSchema = z.object({
    issueKey: IssueKeySchema,
    relatedIssueKey: IssueKeySchema,
    linkType: z.string().trim().min(1).max(255),
    dryRun: z.boolean(),
}).strict();
const JiraEnsureRelatedLinkOutputSchema = z.discriminatedUnion('status', [
    JiraEnsureRelatedLinkOutputBaseSchema.extend({
        status: z.literal('skipped'),
        toolCall: z.null(),
        reason: z.string().trim().min(1),
    }),
    JiraEnsureRelatedLinkOutputBaseSchema.extend({
        status: z.literal('existing'),
        toolCall: z.null(),
        reason: z.null(),
    }),
    JiraEnsureRelatedLinkOutputBaseSchema.extend({
        status: z.literal('planned'),
        toolCall: JiraRelatedLinkToolCallSchema,
        reason: z.null(),
    }),
    JiraEnsureRelatedLinkOutputBaseSchema.extend({
        status: z.literal('created'),
        toolCall: JiraRelatedLinkToolCallSchema,
        reason: z.null(),
    }),
]);
const JiraWorkflowCommentOutputSchema = z.object({
    ok: z.literal(true),
    action: z.enum(['existing', 'created', 'updated']),
    commentId: z.string().nullable(),
    comment: JiraIssueCommentOutputSchema,
}).strict();
const MAX_WORK_BREAKDOWN_ISSUES = 32;
const WorkBreakdownLabelsSchema = z.array(z.string().trim().min(1).max(255).regex(/^\S+$/u))
    .max(10)
    .describe('Labels put on the epic and on every issue.');
const WorkBreakdownIssueIndexSchema = z.number().int().min(0).max(MAX_WORK_BREAKDOWN_ISSUES - 1);
const JiraWorkBreakdownInputSchema = z.object({
    project: z.string().trim().min(1).max(255).describe('Key of the Jira project the issues are created in.'),
    labels: WorkBreakdownLabelsSchema,
    epic: z.object({
        summary: z.string().trim().min(1).max(255).describe('Epic summary.'),
        description: z.string().max(100_000).describe('Epic description, plain text.'),
        issueType: z.string().trim().min(1).max(255).default('Epic').describe('Issue type of the epic; Epic by default.'),
    }).strict().nullable().describe('Epic to create first and to parent every issue under, or null for no epic.'),
    issues: z.array(z.object({
        summary: z.string().trim().min(1).max(255).describe('Issue summary.'),
        description: z.string().max(100_000).describe('Issue description, plain text.'),
        issueType: z.string().trim().min(1).max(255).default('Task').describe('Issue type; Task by default.'),
    }).strict()).min(1).max(MAX_WORK_BREAKDOWN_ISSUES).describe('Issues to create, in order; links address them by index.'),
    links: z.array(z.object({
        blocker: WorkBreakdownIssueIndexSchema.describe('Index of the issue that blocks.'),
        blocked: WorkBreakdownIssueIndexSchema.describe('Index of the issue that is blocked.'),
    }).strict()).max(512).describe('Blocking dependencies between the issues.'),
    linkType: z.string().trim().min(1).max(255).default('Blocks').describe('Jira link type of the dependencies; Blocks by default.'),
}).strict().superRefine((input, context) => {
    input.links.forEach((link, index) => {
        if (link.blocker >= input.issues.length || link.blocked >= input.issues.length || link.blocker === link.blocked) {
            context.addIssue({
                code: 'custom',
                message: 'A link must join two different issues of the breakdown.',
                path: ['links', index],
            });
        }
    });
});
const WorkBreakdownErrorSchema = z.string().nullable().describe('Why Jira refused the item, or null when it was created.');
const JiraWorkBreakdownOutputSchema = z.object({
    ok: z.literal(true),
    epic: z.object({
        key: z.string().nullable().describe('Key of the epic, or null when Jira refused it.'),
        url: z.string().nullable().describe('Browse link of the epic, or null.'),
        error: WorkBreakdownErrorSchema,
    }).strict().nullable().describe('The epic, or null when none was requested.'),
    issues: z.array(z.object({
        index: z.number().int().min(0).describe('Index of the issue in the input.'),
        key: z.string().nullable().describe('Key of the created issue, or null when Jira refused it.'),
        url: z.string().nullable().describe('Browse link of the issue, or null.'),
        parented: z.boolean().describe('True when the issue was created under the epic.'),
        error: WorkBreakdownErrorSchema,
    }).strict()).describe('One entry per requested issue, in input order.'),
    links: z.array(z.object({
        blocker: z.number().int().min(0).describe('Index of the blocking issue.'),
        blocked: z.number().int().min(0).describe('Index of the blocked issue.'),
        linked: z.boolean().describe('True when the link exists after the call.'),
        error: WorkBreakdownErrorSchema,
    }).strict()).describe('One entry per requested link, in input order.'),
}).strict();
type JiraUpsertDescriptionBlockInput = z.infer<typeof JiraUpsertDescriptionBlockInputSchema>;
type JiraUpsertDescriptionBlockOutput = z.infer<typeof JiraUpsertDescriptionBlockOutputSchema>;
type JiraWorkflowCommentInput = z.infer<typeof JiraWorkflowCommentInputSchema>;
type JiraEnsureRelatedLinkInput = z.infer<typeof JiraEnsureRelatedLinkInputSchema>;
type JiraEnsureRelatedLinkOutput = z.infer<typeof JiraEnsureRelatedLinkOutputSchema>;
type JiraWorkflowCommentOutput = z.infer<typeof JiraWorkflowCommentOutputSchema>;
type JiraWorkBreakdownInput = z.infer<typeof JiraWorkBreakdownInputSchema>;
type JiraWorkBreakdownOutput = z.infer<typeof JiraWorkBreakdownOutputSchema>;

export {
    JiraEnsureRelatedLinkInputSchema,
    JiraEnsureRelatedLinkOutputSchema,
    JiraUpsertDescriptionBlockInputSchema,
    JiraUpsertDescriptionBlockOutputSchema,
    JiraWorkflowCommentInputSchema,
    JiraWorkflowCommentOutputSchema,
    JiraProgressBlockInputSchema,
    JiraProgressBlockOutputSchema,
    JiraWorkBreakdownInputSchema,
    JiraWorkBreakdownOutputSchema,
};

export type {
    JiraEnsureRelatedLinkInput,
    JiraEnsureRelatedLinkOutput,
    JiraUpsertDescriptionBlockInput,
    JiraUpsertDescriptionBlockOutput,
    JiraWorkflowCommentInput,
    JiraWorkflowCommentOutput,
    JiraWorkBreakdownInput,
    JiraWorkBreakdownOutput,
};
