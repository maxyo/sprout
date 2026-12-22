import {z} from '@sprout/sdk/package';
import {
    CommentTypeSchema,
    ContentStatusSchema,
    NullableStringSchema,
    PageSchema,
    PositiveLimit100Schema,
    PositiveLimit50Schema,
    TaskStatusSchema,
} from './schema-common';

/**
 * Page-scoped reads share two input shapes: the bare page id, and the page id
 * plus a bounded `maxResults`. The two limits are not interchangeable — the
 * provider endpoints behind them cap a page at 100 and 50 items respectively —
 * so both survive, and every other page-scoped input extends one of them
 * instead of restating `pageId`.
 */
export const PageIdInputSchema = z.object({
    pageId: z.string().describe(
        'Numeric Confluence page ID, as returned by search or list tools.',
    ),
}).strict();

export const PageLimit100InputSchema = PageIdInputSchema.extend({
    maxResults: PositiveLimit100Schema.describe(
        'Maximum items to return, 1-100. Omit for the provider default.',
    ),
}).strict();

export const PageLimit50InputSchema = PageIdInputSchema.extend({
    maxResults: PositiveLimit50Schema.describe(
        'Maximum items to return, 1-50. Omit for the provider default.',
    ),
}).strict();

export const DescendantsInputSchema = PageLimit100InputSchema.extend({
    depth: z.enum(['all', 'root']).optional().describe(
        'Descendant depth: "all" walks the whole subtree, "root" only direct children.',
    ),
}).strict();

export const PagePropertiesInputSchema = PageLimit100InputSchema.extend({
    key: z.string().optional().describe(
        'Return only the property with this exact key. Omit to list every property.',
    ),
}).strict();

export const PagePropertyInputSchema = PageIdInputSchema.extend({
    propertyId: z.string().describe(
        'ID of the content property on that page, as returned by get_page_properties.',
    ),
}).strict();

export const SearchInputSchema = z.object({
    query: z.string().describe('Free-text query matched against page content and titles.'),
    spaceKey: z.string().optional().describe(
        'Restrict the search to this space key, for example "ENG". Omit to search everywhere.',
    ),
    maxResults: PositiveLimit50Schema.describe(
        'Maximum pages to return, 1-50. Omit for the provider default.',
    ),
}).strict();

export const ListSpacesInputSchema = z.object({
    maxResults: PositiveLimit100Schema.describe(
        'Maximum spaces to return, 1-100. Omit for the provider default.',
    ),
}).strict();

export const CqlInputSchema = z.object({
    cql: z.string().describe(
        'Confluence Query Language expression, for example '
        + '`space = "ENG" AND label = "runbook"`.',
    ),
    maxResults: PositiveLimit50Schema.describe(
        'Maximum results to return, 1-50. Omit for the provider default.',
    ),
}).strict();

export const PageListInputSchema = z.object({
    spaceId: z.string().optional().describe(
        'Numeric space ID to list within. Not the space key — take it from '
        + 'list_confluence_spaces or get_space_info.',
    ),
    title: z.string().optional().describe('Return only content whose title matches exactly.'),
    status: ContentStatusSchema.optional().describe(
        'Return only content in this lifecycle status. Omit for the provider default.',
    ),
    maxResults: PositiveLimit100Schema.describe(
        'Maximum items to return, 1-100. Omit for the provider default.',
    ),
}).strict();

export const TaskSearchInputSchema = z.object({
    status: TaskStatusSchema.optional().describe(
        'Return only complete or only incomplete tasks. Omit for both.',
    ),
    pageId: z.string().optional().describe('Return only tasks living on this page ID.'),
    blogPostId: z.string().optional().describe(
        'Return only tasks living on this blog post ID.',
    ),
    spaceId: z.string().optional().describe(
        'Return only tasks in this numeric space ID.',
    ),
    assignedTo: z.string().optional().describe(
        'Atlassian account ID of the assignee to filter by.',
    ),
    createdBy: z.string().optional().describe(
        'Atlassian account ID of the task creator to filter by.',
    ),
    maxResults: PositiveLimit100Schema.describe(
        'Maximum tasks to return, 1-100. Omit for the provider default.',
    ),
}).strict();

export const SpaceKeyInputSchema = z.object({
    spaceKey: z.string().describe('Confluence space key, for example "ENG".'),
}).strict();

export const LabelContentInputSchema = z.object({
    label: z.string().describe('Label name without a prefix, for example "runbook".'),
    maxResults: PositiveLimit50Schema.describe(
        'Maximum pages to return, 1-50. Omit for the provider default.',
    ),
}).strict();

export const BlogPostIdInputSchema = z.object({
    blogPostId: z.string().describe('Numeric Confluence blog post ID.'),
}).strict();

export const TaskIdInputSchema = z.object({
    taskId: z.string().describe('Confluence task ID, as returned by search_confluence_tasks.'),
}).strict();

export const CommentInputSchema = z.object({
    commentId: z.string().describe('Numeric Confluence comment ID.'),
    type: CommentTypeSchema.describe(
        'Which comment family the ID belongs to; the provider keeps footer and '
        + 'inline comments in separate endpoints.',
    ),
}).strict();

export const PageChildrenSchema = z.object({
    children: z.array(PageSchema).describe('Direct child pages, in provider order.'),
    hasNextPage: z.boolean().nullable().describe(
        'True when the provider reported a further page of children, null when it said nothing.',
    ),
    paginationEvidence: z.enum(['complete', 'next_page', 'invalid']).describe(
        'How trustworthy the listing is: "complete" saw every child, "next_page" was '
        + 'truncated by the limit, "invalid" means the provider response could not be trusted.',
    ),
    potentiallyTruncated: z.boolean().describe(
        'True when `children` may be missing entries; never treat the list as exhaustive then.',
    ),
    resultLimit: z.number().int().min(1).max(100).describe(
        'Item limit actually applied to the provider request.',
    ),
}).strict();

export const PageHistorySchema = z.object({
    number: z.number().int().describe('Version number of this revision.'),
    when: NullableStringSchema.describe('ISO-8601 timestamp of the revision, or null.'),
    by: NullableStringSchema.describe(
        'Atlassian account ID or display name of the editor, or null.',
    ),
    message: NullableStringSchema.describe('Edit comment left with the revision, or null.'),
}).strict();

export const LabelSchema = z.object({
    name: z.string().describe('Label name without its prefix.'),
    prefix: z.string().describe('Label namespace, usually "global" or "my".'),
}).strict();

export const AttachmentSchema = z.object({
    id: z.string().describe('Attachment ID.'),
    title: z.string().describe('File name of the attachment.'),
    mediaType: NullableStringSchema.describe('MIME type reported by Confluence, or null.'),
    fileSize: z.number().int().nullable().describe('Size in bytes, or null when unreported.'),
    webUrl: NullableStringSchema.describe('Browser link to the attachment, or null.'),
}).strict();

/**
 * Reduced footer-comment shape used only for mutation preflight: enough to
 * recognise an already posted comment body, no more.
 */
export const FooterCommentDigestSchema = z.object({
    id: z.string().describe('Comment ID.'),
    body: z.string().describe('Comment body in Confluence storage format.'),
    author: NullableStringSchema.describe(
        'Atlassian account ID or display name of the author, or null.',
    ),
    createdAt: NullableStringSchema.describe(
        'ISO-8601 creation timestamp, or null when unreported.',
    ),
}).strict();

export const SpaceRootPageSchema = z.object({
    spaceKey: z.string().describe('Space key the lookup was made for.'),
    pageId: NullableStringSchema.describe(
        'Page ID of the space root, or null when the space exposes none.',
    ),
    source: z.enum(['homepage', 'root_page', 'not_found']).describe(
        'Where the ID came from: the space homepage, the first root page, or nothing found.',
    ),
}).strict();

export const CurrentUserSchema = z.object({
    accountId: z.string().describe('Atlassian account ID of the authenticated user.'),
    displayName: z.string().describe('Display name of the authenticated user.'),
    email: NullableStringSchema.describe(
        'Email of the authenticated user, or null when the instance hides it.',
    ),
}).strict();
