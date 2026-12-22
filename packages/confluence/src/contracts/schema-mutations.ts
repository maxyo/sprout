import {z} from '@sprout/sdk/package';
import {
    BlogPostStatusSchema,
    CommentTypeSchema,
    ContentPropertySchema,
    MessageResultSchema,
    NonEmptyStringSchema,
    NullableStringSchema,
    SpaceInfoSchema,
    TaskStatusSchema,
} from './schema-common';

const CURRENT_VERSION_PLUS_ONE =
    'Expected new version: read the current version first and pass it plus one. '
    + 'A stale number is rejected as a conflict.';

export const CreateSpaceInputSchema = z.object({
    key: NonEmptyStringSchema.max(255).describe(
        'Space key to create, for example "ENG". Must not already exist.',
    ),
    name: NonEmptyStringSchema.describe('Display name of the new space.'),
    description: NonEmptyStringSchema.optional().describe(
        'Plain-text space description. Omit to leave it empty.',
    ),
}).strict();

export const CreatePageInputSchema = z.object({
    spaceKey: NonEmptyStringSchema.describe('Key of the space to create the page in.'),
    title: NonEmptyStringSchema.describe('Title of the new page.'),
    body: NonEmptyStringSchema.describe('Page body in Confluence storage format.'),
    parentId: NonEmptyStringSchema.optional().describe(
        'Page ID to nest under. Omit to create the page at the space root.',
    ),
}).strict();

export const UpdatePageInputSchema = z.object({
    pageId: NonEmptyStringSchema.describe('Numeric ID of the page to update.'),
    title: NonEmptyStringSchema.describe('Full replacement title; the update is not a patch.'),
    body: NonEmptyStringSchema.describe(
        'Full replacement body in storage format; anything omitted is lost.',
    ),
    version: z.number().int().describe(CURRENT_VERSION_PLUS_ONE),
}).strict();

export const PageLabelInputSchema = z.object({
    pageId: NonEmptyStringSchema.describe('Numeric ID of the page carrying the label.'),
    label: NonEmptyStringSchema.describe('Label name without a prefix, for example "runbook".'),
}).strict();

export const AddPageCommentInputSchema = z.object({
    pageId: NonEmptyStringSchema.describe('Numeric ID of the page to comment on.'),
    body: NonEmptyStringSchema.describe('Comment body in Confluence storage format.'),
}).strict();

export const DeletePageInputSchema = z.object({
    pageId: NonEmptyStringSchema.describe('Numeric ID of the page to move to the trash.'),
}).strict();

export const MovePageInputSchema = z.object({
    pageId: NonEmptyStringSchema.describe('Numeric ID of the page to move.'),
    targetId: NonEmptyStringSchema.describe('Page ID the move is relative to.'),
    position: z.enum(['before', 'after', 'append']).describe(
        'Where to land: as the target\'s previous sibling, next sibling, or last child.',
    ),
}).strict();

export const CreatePagePropertyInputSchema = z.object({
    pageId: NonEmptyStringSchema.describe('Numeric ID of the page to attach the property to.'),
    key: NonEmptyStringSchema.describe('Property key; must not already exist on the page.'),
    value: z.unknown().describe('Property value; any JSON shape Confluence accepts.'),
}).strict();

export const UpdatePagePropertyInputSchema = z.object({
    pageId: NonEmptyStringSchema.describe('Numeric ID of the page holding the property.'),
    propertyId: NonEmptyStringSchema.describe('ID of the property to update.'),
    key: NonEmptyStringSchema.describe('Property key; pass the existing key to keep it.'),
    value: z.unknown().describe('Full replacement value; any JSON shape Confluence accepts.'),
    version: z.number().int().describe(CURRENT_VERSION_PLUS_ONE),
    message: NonEmptyStringSchema.optional().describe(
        'Note recorded with the new version. Omit for none.',
    ),
}).strict();

export const DeletePagePropertyInputSchema = z.object({
    pageId: NonEmptyStringSchema.describe('Numeric ID of the page holding the property.'),
    propertyId: NonEmptyStringSchema.describe('ID of the property to remove.'),
}).strict();

export const CreateBlogPostInputSchema = z.object({
    spaceId: NonEmptyStringSchema.describe(
        'Numeric space ID to publish in. Not the space key — take it from '
        + 'list_confluence_spaces or get_space_info.',
    ),
    title: NonEmptyStringSchema.describe('Title of the new blog post.'),
    body: NonEmptyStringSchema.describe('Blog post body in Confluence storage format.'),
    status: BlogPostStatusSchema.optional().describe(
        'Publish as "current" or keep as "draft". Omit for the provider default.',
    ),
}).strict();

export const UpdateBlogPostInputSchema = z.object({
    blogPostId: NonEmptyStringSchema.describe('Numeric ID of the blog post to update.'),
    title: NonEmptyStringSchema.describe('Full replacement title; the update is not a patch.'),
    body: NonEmptyStringSchema.describe(
        'Full replacement body in storage format; anything omitted is lost.',
    ),
    version: z.number().int().describe(CURRENT_VERSION_PLUS_ONE),
    status: BlogPostStatusSchema.optional().describe(
        'Move the post to "current" or "draft". Omit to keep the current status.',
    ),
    message: NonEmptyStringSchema.optional().describe(
        'Note recorded with the new version. Omit for none.',
    ),
}).strict();

export const DeleteBlogPostInputSchema = z.object({
    blogPostId: NonEmptyStringSchema.describe('Numeric ID of the blog post to delete.'),
    purge: z.boolean().optional().describe(
        'True to purge an already trashed post permanently. Omit for a normal delete to trash.',
    ),
    draft: z.boolean().optional().describe(
        'True when the target is an unpublished draft. Omit for a published post.',
    ),
}).strict();

export const UpdateTaskStatusInputSchema = z.object({
    taskId: NonEmptyStringSchema.describe('Confluence task ID to change.'),
    status: TaskStatusSchema.describe('Status to set on the task.'),
}).strict();

export const UpdateCommentInputSchema = z.object({
    commentId: NonEmptyStringSchema.describe('Numeric ID of the comment to update.'),
    type: CommentTypeSchema.describe(
        'Which comment family the ID belongs to; footer and inline live in separate endpoints.',
    ),
    body: NonEmptyStringSchema.describe(
        'Full replacement body in storage format; anything omitted is lost.',
    ),
    version: z.number().int().describe(CURRENT_VERSION_PLUS_ONE),
    resolved: z.boolean().optional().describe(
        'Resolution state for an inline comment. Omit to leave it unchanged.',
    ),
    message: NonEmptyStringSchema.optional().describe(
        'Note recorded with the new version. Omit for none.',
    ),
}).strict();

export const DeleteCommentInputSchema = z.object({
    commentId: NonEmptyStringSchema.describe('Numeric ID of the comment to delete.'),
    type: CommentTypeSchema.describe(
        'Which comment family the ID belongs to; footer and inline live in separate endpoints.',
    ),
}).strict();

export const CreateSpaceResultSchema = SpaceInfoSchema.extend({
    ok: z.literal(true).describe('Always true; the tool fails instead of reporting false.'),
    key: z.string().min(1).describe('Key of the space that now exists.'),
}).strict();

export const CreatePageResultSchema = z.object({
    ok: z.literal(true).describe('Always true; the tool fails instead of reporting false.'),
    id: z.string().min(1).describe('Numeric ID of the created content.'),
    webUrl: NullableStringSchema.describe(
        'Browser link to the created content, or null when the provider returned none.',
    ),
}).strict();

export const SafeUpdateResultSchema = z.union([
    MessageResultSchema.extend({
        conflict: z.literal(false).describe('False on the success branch: the update landed.'),
    }).strict(),
    z.object({
        ok: z.literal(false).describe('False on the conflict branch: nothing was written.'),
        conflict: z.literal(true).describe(
            'True when the passed version was stale, so the write was refused.',
        ),
        retryable: z.literal(true).describe(
            'Always true: re-read the current version and call again with version + 1.',
        ),
        message: z.string().describe('Human-readable explanation of the version conflict.'),
    }).strict(),
]);

export const CommentCreatedResultSchema = z.object({
    ok: z.literal(true).describe('Always true; the tool fails instead of reporting false.'),
    commentId: z.string().min(1).describe('Numeric ID of the created comment.'),
}).strict();

export const MutationContentPropertySchema = ContentPropertySchema.extend({
    id: z.string().min(1).describe('ID of the property the mutation settled on.'),
    key: z.string().min(1).describe('Key of the property the mutation settled on.'),
}).strict();

export const PropertyMutationResultSchema = z.object({
    ok: z.literal(true).describe('Always true; the tool fails instead of reporting false.'),
    property: MutationContentPropertySchema.describe(
        'The property as it now stands in Confluence.',
    ),
}).strict();
