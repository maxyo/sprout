import {z} from '@sprout/sdk/package';

export const NonEmptyStringSchema = z.string().trim().min(1);
export const PositiveLimit50Schema = z.number().int().min(1).max(50).optional();
export const PositiveLimit100Schema = z.number().int().min(1).max(100).optional();
export const ContentStatusSchema =
    z.enum(['current', 'draft', 'archived', 'deleted', 'trashed']);
export const BlogPostStatusSchema = z.enum(['current', 'draft']);
export const TaskStatusSchema = z.enum(['complete', 'incomplete']);
export const CommentTypeSchema = z.enum(['footer', 'inline']);
export const NullableStringSchema = z.string().nullable();
export const UnknownRecordSchema = z.record(z.string(), z.unknown());

export const PageSchema = z.object({
    id: z.string().describe('Numeric Confluence page ID.'),
    title: z.string().describe('Page title.'),
    spaceKey: NullableStringSchema.describe(
        'Key of the space holding the page, or null when the provider omitted it.',
    ),
    webUrl: NullableStringSchema.describe('Browser link to the page, or null.'),
    excerpt: NullableStringSchema.describe(
        'Search excerpt around the match, or null outside search results.',
    ),
    lastModified: NullableStringSchema.describe(
        'ISO-8601 timestamp of the last edit, or null when unreported.',
    ),
    lastModifiedBy: NullableStringSchema.describe(
        'Account ID or display name of the last editor, or null when unreported.',
    ),
}).strict();

export const PageContentSchema = PageSchema.extend({
    body: z.string().describe('Page body in Confluence storage format (XHTML-like markup).'),
    versionNumber: z.number().int().nullable().describe(
        'Current version number; pass version + 1 when updating the page.',
    ),
}).strict();

export const SpaceSchema = z.object({
    id: NullableStringSchema.describe(
        'Numeric space ID, or null when the provider returned only the key. '
        + 'Blog post tools need this ID, not the key.',
    ),
    key: z.string().describe('Space key, for example "ENG".'),
    name: z.string().describe('Space display name.'),
    type: z.string().describe('Space type reported by Confluence, usually "global" or "personal".'),
    webUrl: NullableStringSchema.describe('Browser link to the space, or null.'),
}).strict();

export const SpaceInfoSchema = SpaceSchema.extend({
    description: NullableStringSchema.describe('Plain-text space description, or null.'),
    homepageId: NullableStringSchema.describe('Page ID of the space homepage, or null.'),
}).strict();

export const ContentSummarySchema = z.object({
    id: z.string().describe('Numeric content ID of the page or blog post.'),
    title: z.string().describe('Content title.'),
    type: z.string().describe('Content type reported by Confluence, for example "page".'),
    status: NullableStringSchema.describe(
        'Lifecycle status such as "current" or "draft", or null when unreported.',
    ),
    spaceId: NullableStringSchema.describe('Numeric ID of the owning space, or null.'),
    parentId: NullableStringSchema.describe('Numeric ID of the parent page, or null at the root.'),
    authorId: NullableStringSchema.describe('Atlassian account ID of the author, or null.'),
    createdAt: NullableStringSchema.describe('ISO-8601 creation timestamp, or null.'),
    versionNumber: z.number().int().nullable().describe(
        'Current version number, or null when unreported.',
    ),
    webUrl: NullableStringSchema.describe('Browser link to the content, or null.'),
}).strict();

export const ContentWithBodySchema = ContentSummarySchema.extend({
    body: NullableStringSchema.describe(
        'Body in Confluence storage format, or null when the provider withheld it.',
    ),
}).strict();

export const TaskSchema = z.object({
    id: z.string().describe('Confluence task ID.'),
    localId: NullableStringSchema.describe(
        'ID of the task within its host page, or null when unreported.',
    ),
    status: NullableStringSchema.describe('"complete" or "incomplete", or null when unreported.'),
    pageId: NullableStringSchema.describe('Page hosting the task, or null when it lives elsewhere.'),
    blogPostId: NullableStringSchema.describe(
        'Blog post hosting the task, or null when it lives elsewhere.',
    ),
    spaceId: NullableStringSchema.describe('Numeric ID of the owning space, or null.'),
    body: NullableStringSchema.describe('Task text in storage format, or null.'),
    assignedTo: NullableStringSchema.describe('Account ID of the assignee, or null when unassigned.'),
    createdBy: NullableStringSchema.describe('Account ID of the creator, or null.'),
    completedBy: NullableStringSchema.describe(
        'Account ID of whoever completed the task, or null while it is open.',
    ),
    createdAt: NullableStringSchema.describe('ISO-8601 creation timestamp, or null.'),
    updatedAt: NullableStringSchema.describe('ISO-8601 timestamp of the last change, or null.'),
    dueAt: NullableStringSchema.describe('ISO-8601 due date, or null when none is set.'),
    completedAt: NullableStringSchema.describe(
        'ISO-8601 completion timestamp, or null while the task is open.',
    ),
}).strict();

export const CommentSchema = z.object({
    id: z.string().describe('Numeric comment ID.'),
    type: CommentTypeSchema.describe('Whether this is a footer comment or an inline comment.'),
    status: NullableStringSchema.describe('Comment lifecycle status, or null when unreported.'),
    body: NullableStringSchema.describe('Comment body in storage format, or null.'),
    authorId: NullableStringSchema.describe('Atlassian account ID of the author, or null.'),
    createdAt: NullableStringSchema.describe('ISO-8601 creation timestamp, or null.'),
    versionNumber: z.number().int().nullable().describe(
        'Current version number; pass version + 1 when updating the comment.',
    ),
    resolved: z.boolean().nullable().describe(
        'Resolution state of an inline comment, null for footer comments and when unreported.',
    ),
    webUrl: NullableStringSchema.describe('Browser link to the comment, or null.'),
    anchorText: NullableStringSchema.describe(
        'Page text an inline comment is attached to, or null for footer comments and when unreported.',
    ),
}).strict();

export const ContentPropertySchema = z.object({
    id: z.string().describe('Content property ID.'),
    key: z.string().describe('Property key.'),
    value: z.unknown().describe('Property value as stored by Confluence; any JSON shape.'),
    versionNumber: z.number().int().nullable().describe(
        'Current version number; pass version + 1 when updating the property.',
    ),
    versionMessage: NullableStringSchema.describe(
        'Message recorded with the current version, or null.',
    ),
}).strict();

export const MessageResultSchema = z.object({
    ok: z.literal(true).describe('Always true; the tool fails instead of reporting false.'),
    message: z.string().describe('Human-readable confirmation of what changed.'),
}).strict();
