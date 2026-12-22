import {createHash} from 'node:crypto';
import {Injectable} from '@nestjs/common';
import type {V1Client, V2Client} from 'confluence.js' with {"resolution-mode": "import"};
import {
    SproutWorkflowFailureError,
    z,
} from '@sprout/sdk/package';
import {
    AddPageCommentInputSchema,
    AttachmentSchema,
    CommentCreatedResultSchema,
    CommentSchema,
    ContentPropertySchema,
    ContentSummarySchema,
    ContentWithBodySchema,
    CqlInputSchema,
    CreateBlogPostInputSchema,
    CreatePageInputSchema,
    CreatePagePropertyInputSchema,
    CreatePageResultSchema,
    CreateSpaceInputSchema,
    CreateSpaceResultSchema,
    CurrentUserSchema,
    DeleteBlogPostInputSchema,
    DeleteCommentInputSchema,
    DeletePagePropertyInputSchema,
    DescendantsInputSchema,
    FooterCommentDigestSchema,
    LabelContentInputSchema,
    LabelSchema,
    ListSpacesInputSchema,
    MessageResultSchema,
    MovePageInputSchema,
    PageChildrenSchema,
    PageContentSchema,
    PageHistorySchema,
    PageLabelInputSchema,
    PageListInputSchema,
    PagePropertiesInputSchema,
    PagePropertyInputSchema,
    PageSchema,
    SafeUpdateResultSchema,
    SearchInputSchema,
    SpaceInfoSchema,
    SpaceRootPageSchema,
    SpaceSchema,
    TaskSchema,
    TaskSearchInputSchema,
    UpdateBlogPostInputSchema,
    UpdateCommentInputSchema,
    UpdatePageInputSchema,
    UpdatePagePropertyInputSchema,
    UpdateTaskStatusInputSchema,
} from '../contracts';
import {
    ConfluenceConfigSchema,
    ConfluenceCredentialSchema,
    type CommentType,
    type ConfluenceConfig,
    type ConfluenceCredential,
    type ConfluenceMutationContext,
    type PackageContext,
    type UnknownRecord,
} from './context';
import {
    ConfluenceHttpError,
    createConfluenceSdkClient,
    createConfluenceSdkClients,
} from './confluence-sdk-transport';

type ConfluencePage = z.infer<typeof PageSchema>;
type ConfluencePageContent = z.infer<typeof PageContentSchema>;
type ConfluencePageChildren = z.infer<typeof PageChildrenSchema>;
type ConfluencePageHistory = z.infer<typeof PageHistorySchema>;
type ConfluenceLabel = z.infer<typeof LabelSchema>;
type ConfluenceAttachment = z.infer<typeof AttachmentSchema>;
type ConfluenceFooterCommentDigest = z.infer<typeof FooterCommentDigestSchema>;
type ConfluenceSpace = z.infer<typeof SpaceSchema>;
type ConfluenceSpaceInfo = z.infer<typeof SpaceInfoSchema>;
type ConfluenceSpaceRootPage = z.infer<typeof SpaceRootPageSchema>;
type ConfluenceCurrentUser = z.infer<typeof CurrentUserSchema>;
type ConfluenceContentSummary = z.infer<typeof ContentSummarySchema>;
type ConfluenceContentWithBody = z.infer<typeof ContentWithBodySchema>;
type ConfluenceContentProperty = z.infer<typeof ContentPropertySchema>;
type ConfluenceTask = z.infer<typeof TaskSchema>;
type ConfluenceComment = z.infer<typeof CommentSchema>;
export type ConfluenceListPage<T> = Readonly<{
    items: T[];
    nextLink: string | null;
}>;
export type ConfluenceAttachmentUpload = Readonly<{
    filename: string;
    mediaType: string;
    content: string;
}>;
export type ConfluenceUploadedAttachment = Readonly<{
    id: string;
    filename: string;
    uploaded: boolean;
}>;

const ATTACHMENT_FILENAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/u;
const ATTACHMENT_MEDIA_TYPE_PATTERN = /^[a-z]+\/[a-z0-9.+-]+$/u;

export {ConfluenceHttpError} from './confluence-sdk-transport';

@Injectable()
export class ConfluenceClientService {
    public async searchContent(
        input: z.infer<typeof SearchInputSchema>,
        context: PackageContext,
    ): Promise<ConfluencePage[]> {
        const result = await (await this.clients(context)).v1.search.searchByCQL({
            cql: buildTextSearchCql(input.query, input.spaceKey),
            limit: Math.min(input.maxResults ?? 20, 50),
            excerpt: 'highlight',
        });
        return expectResults(result, 'search').map(toSearchPage);
    }

    public async searchByCql(
        input: z.infer<typeof CqlInputSchema>,
        context: PackageContext,
    ): Promise<ConfluencePage[]> {
        const result = await (await this.clients(context)).v1.search.searchByCQL({
            cql: input.cql,
            limit: Math.min(input.maxResults ?? 20, 50),
            excerpt: 'highlight',
        });
        return expectResults(result, 'CQL search').map(toSearchPage);
    }

    public async getLabelContent(
        input: z.infer<typeof LabelContentInputSchema>,
        context: PackageContext,
    ): Promise<ConfluencePage[]> {
        const result = expectRecord(
            await (await this.clients(context)).v1.labelInfo.getAllLabelContent({
                name: input.label,
                limit: Math.min(input.maxResults ?? 20, 50),
            }),
            'get label content',
        );
        const associatedContents = readRecord(result, 'associatedContents');
        if (
            !Array.isArray(associatedContents?.results)
            || !associatedContents.results.every(isRecord)
        ) {
            throw new Error(
                'Confluence get label content response has no object '
                + 'associatedContents.results array.',
            );
        }
        return associatedContents.results
            .filter((item) => readString(item, 'contentType') === 'page')
            .map(toLabeledPage);
    }

    public async getPage(
        pageId: string,
        context: PackageContext,
    ): Promise<ConfluencePageContent> {
        const page = expectRecord(
            await (await this.clients(context)).v2.page.getPageById({
                id: confluenceId(pageId),
                bodyFormat: 'storage',
                includeVersion: true,
            }),
            'get page',
        );
        const body = readString(
            readRecord(readRecord(page, 'body'), 'storage'),
            'value',
        ) ?? '';
        const version = readRecord(page, 'version');
        return PageContentSchema.parse({
            id: readString(page, 'id') ?? '',
            title: readString(page, 'title') ?? '',
            spaceKey: readString(readRecord(page, 'space'), 'key'),
            webUrl: readString(readRecord(page, '_links'), 'webui'),
            excerpt: body.slice(0, 500) || null,
            lastModified: readIsoDate(version, 'createdAt')
                ?? readIsoDate(version, 'when'),
            lastModifiedBy: readString(version, 'authorId')
                ?? readString(readRecord(version, 'by'), 'displayName'),
            body,
            versionNumber: toInteger(version?.number),
        });
    }

    public async getPageChildren(
        pageId: string,
        maxResults: number | undefined,
        context: PackageContext,
    ): Promise<ConfluencePageChildren> {
        const resultLimit = Math.min(maxResults ?? 25, 100);
        const result = expectRecord(
            await (await this.clients(context)).v2.children.getChildPages({
                id: confluenceId(pageId),
                limit: resultLimit,
            }),
            'get page children',
        );
        const rawResults = result.results;
        const childRecords = asRecordArray(rawResults);
        const links = readRecord(result, '_links');
        const nextPresent = links !== null
            && Object.prototype.hasOwnProperty.call(links, 'next');
        const nextLink = trimmedString(links?.next);
        const resultsValid = Array.isArray(rawResults)
            && rawResults.length === childRecords.length;
        const paginationValid = links !== null
            && resultsValid
            && (!nextPresent || nextLink !== null);
        const hasNextPage = paginationValid ? nextLink !== null : null;
        return PageChildrenSchema.parse({
            children: childRecords.map(toChildPage),
            hasNextPage,
            paginationEvidence: !paginationValid
                ? 'invalid'
                : hasNextPage
                    ? 'next_page'
                    : 'complete',
            potentiallyTruncated: hasNextPage !== false,
            resultLimit,
        });
    }

    public async getPageHistory(
        pageId: string,
        maxResults: number | undefined,
        context: PackageContext,
    ): Promise<ConfluencePageHistory[]> {
        const result = await (await this.clients(context)).v2.version.getPageVersions({
            id: confluenceId(pageId),
            limit: Math.min(maxResults ?? 10, 50),
        });
        return expectResults(result, 'get page history').map((item) =>
            PageHistorySchema.parse({
                number: toInteger(item.number) ?? 0,
                when: readIsoDate(item, 'createdAt') ?? readIsoDate(item, 'when'),
                by: readString(item, 'authorId')
                    ?? readString(readRecord(item, 'by'), 'displayName'),
                message: readString(item, 'message'),
            })
        );
    }

    public async getPageLabels(
        pageId: string,
        context: PackageContext,
    ): Promise<ConfluenceLabel[]> {
        return (await this.getPageLabelsPage(pageId, undefined, context)).items;
    }

    public async getPageLabelsPage(
        pageId: string,
        limit: number | undefined,
        context: PackageContext,
    ): Promise<ConfluenceListPage<ConfluenceLabel>> {
        const result = expectRecord(
            await (await this.clients(context)).v2.label.getPageLabels({
                id: confluenceId(pageId),
                limit,
            }),
            'get page labels',
        );
        return {
            items: expectResults(result, 'get page labels').map((item) =>
                LabelSchema.parse({
                    name: readString(item, 'name') ?? '',
                    prefix: readString(item, 'prefix') ?? 'global',
                })
            ),
            nextLink: readNextLink(result),
        };
    }

    public async getPageAttachments(
        pageId: string,
        context: PackageContext,
    ): Promise<ConfluenceAttachment[]> {
        const result = await (await this.clients(context)).v2.attachment.getPageAttachments({
            id: confluenceId(pageId),
            limit: 50,
        });
        return expectResults(result, 'get page attachments').map((item) =>
            AttachmentSchema.parse({
                id: readString(item, 'id') ?? '',
                title: readString(item, 'title') ?? '',
                mediaType: readString(item, 'mediaType')
                    ?? readString(readRecord(item, 'metadata'), 'mediaType'),
                fileSize: toInteger(item.fileSize)
                    ?? toInteger(readRecord(item, 'extensions')?.fileSize),
                webUrl: readString(item, 'webuiLink')
                    ?? readString(readRecord(item, '_links'), 'webui'),
            })
        );
    }

    public async getPageCommentsPage(
        pageId: string,
        limit: number,
        context: PackageContext,
    ): Promise<ConfluenceListPage<ConfluenceFooterCommentDigest>> {
        const result = expectRecord(
            await (await this.clients(context)).v2.comment.getPageFooterComments({
                id: confluenceId(pageId),
                limit,
                bodyFormat: 'storage',
            }),
            'get page comments',
        );
        return {
            items: expectResults(result, 'get page comments').map((item) => {
                const version = readRecord(item, 'version');
                return FooterCommentDigestSchema.parse({
                    id: readString(item, 'id') ?? '',
                    body: readString(
                        readRecord(readRecord(item, 'body'), 'storage'),
                        'value',
                    ) ?? '',
                    author: readString(version, 'authorId')
                        ?? readString(readRecord(version, 'by'), 'displayName'),
                    createdAt: readIsoDate(version, 'createdAt')
                        ?? readIsoDate(version, 'when')
                        ?? readIsoDate(item, 'createdAt'),
                });
            }),
            nextLink: readNextLink(result),
        };
    }

    public async getPageViews(
        pageId: string,
        context: PackageContext,
    ): Promise<{count: number}> {
        const result = expectRecord(
            await (await this.clients(context)).v1.analytics.getViews({
                contentId: pageId,
                fromDate: '2020-01-01',
            }),
            'get page views',
        );
        return {count: toInteger(result.count) ?? 0};
    }

    public async listPages(
        input: z.infer<typeof PageListInputSchema>,
        context: PackageContext,
    ): Promise<ConfluenceContentSummary[]> {
        const result = await (await this.clients(context)).v2.page.getPages({
            spaceId: input.spaceId === undefined ? undefined : [confluenceId(input.spaceId)],
            title: input.title,
            status: input.status === undefined ? undefined : [input.status],
            limit: Math.min(input.maxResults ?? 25, 100),
        });
        return expectResults(result, 'list pages').map((item) =>
            toContentSummary(item, 'page')
        );
    }

    public async getPageAncestors(
        pageId: string,
        maxResults: number | undefined,
        context: PackageContext,
    ): Promise<ConfluenceContentSummary[]> {
        const result = await (await this.clients(context)).v2.ancestors.getPageAncestors({
            id: confluenceId(pageId),
            limit: Math.min(maxResults ?? 25, 100),
        });
        return expectResults(result, 'get page ancestors').map((item) =>
            toContentSummary(item, 'page')
        );
    }

    public async getPageDescendants(
        input: z.infer<typeof DescendantsInputSchema>,
        context: PackageContext,
    ): Promise<ConfluenceContentSummary[]> {
        const result = await (await this.clients(context)).v2.descendants.getPageDescendants({
                id: confluenceId(input.pageId),
                depth: input.depth === 'root' ? 1 : undefined,
                limit: Math.min(input.maxResults ?? 25, 100),
            });
        return expectResults(result, 'get page descendants').map((item) =>
            toContentSummary(item, 'page')
        );
    }

    public async getPageOperations(
        pageId: string,
        context: PackageContext,
    ): Promise<UnknownRecord[]> {
        const result = expectRecord(
            await (await this.clients(context)).v2.operation.getPageOperations({
                id: confluenceId(pageId),
            }),
            'get page operations',
        );
        return asRecordArray(result.operations);
    }

    public async getPageLikes(
        pageId: string,
        maxResults: number | undefined,
        context: PackageContext,
    ): Promise<{count: number; accountIds: string[]}> {
        const [countResult, usersResult] = await Promise.all([
            (await this.clients(context)).v2.like.getPageLikeCount({id: confluenceId(pageId)}),
            (await this.clients(context)).v2.like.getPageLikeUsers({
                id: confluenceId(pageId),
                limit: Math.min(maxResults ?? 25, 100),
            }),
        ]);
        const count = expectRecord(countResult, 'get page like count');
        const users = expectResults(usersResult, 'get page likers');
        return {
            count: toInteger(count.count) ?? 0,
            accountIds: users.map((user) =>
                readString(user, 'accountId') ?? readString(user, 'id') ?? ''
            ).filter((id) => id.length > 0),
        };
    }

    public async listSpaces(
        input: z.infer<typeof ListSpacesInputSchema>,
        context: PackageContext,
    ): Promise<ConfluenceSpace[]> {
        const result = await (await this.clients(context)).v2.space.getSpaces({
            limit: Math.min(input.maxResults ?? 25, 100),
            type: 'global',
        });
        return expectResults(result, 'list spaces').map(toSpace);
    }

    public async getSpaceInfo(
        spaceKey: string,
        context: PackageContext,
    ): Promise<ConfluenceSpaceInfo> {
        const result = await (await this.clients(context)).v2.space.getSpaces({
            keys: [spaceKey],
            descriptionFormat: 'plain',
            limit: 1,
        });
        const [space] = expectResults(result, 'get space info');
        if (space === undefined) throw new ConfluenceHttpError(404);
        return toSpaceInfo(expectRecord(space, 'get space info'));
    }

    public async getSpaceRootPage(
        spaceKey: string,
        context: PackageContext,
    ): Promise<ConfluenceSpaceRootPage> {
        const space = await this.getSpaceInfo(spaceKey, context);
        if (space.homepageId) {
            return {spaceKey, pageId: space.homepageId, source: 'homepage'};
        }
        const spaceId = space.id;
        if (spaceId === null) {
            return SpaceRootPageSchema.parse({spaceKey, pageId: null, source: 'not_found'});
        }
        const result = await (await this.clients(context)).v2.page.getPagesInSpace({
            id: confluenceId(spaceId),
            depth: 'root',
            limit: 1,
        });
        const pages = expectResults(result, 'get space root page');
        const [root] = pages;
        const pageId = root === undefined ? null : readString(root, 'id');
        return SpaceRootPageSchema.parse({
            spaceKey,
            pageId,
            source: pageId ? 'root_page' : 'not_found',
        });
    }

    public async getCurrentUser(
        context: PackageContext,
    ): Promise<ConfluenceCurrentUser> {
        const user = expectRecord(
            await (await this.clients(context)).v1.users.getCurrentUser(),
            'get current user',
        );
        return CurrentUserSchema.parse({
            accountId: readString(user, 'accountId') ?? '',
            displayName: readString(user, 'displayName') ?? '',
            email: readString(user, 'email'),
        });
    }

    public async listPageProperties(
        input: z.infer<typeof PagePropertiesInputSchema>,
        context: PackageContext,
    ): Promise<ConfluenceContentProperty[]> {
        return (await this.listPagePropertiesPage(
            input.pageId,
            input.key,
            Math.min(input.maxResults ?? 25, 100),
            context,
        )).items;
    }

    public async listPagePropertiesPage(
        pageId: string,
        key: string | undefined,
        limit: number,
        context: PackageContext,
    ): Promise<ConfluenceListPage<ConfluenceContentProperty>> {
        const result = expectRecord(
            await (await this.clients(context)).v2.contentProperties.getPageContentProperties({
                pageId: confluenceId(pageId),
                key,
                limit,
            }),
            'list page properties',
        );
        return {
            items: expectResults(result, 'list page properties').map(
                toContentProperty,
            ),
            nextLink: readNextLink(result),
        };
    }

    public async getPageProperty(
        input: z.infer<typeof PagePropertyInputSchema>,
        context: PackageContext,
    ): Promise<ConfluenceContentProperty> {
        return toContentProperty(expectRecord(
            await (await this.clients(context)).v2.contentProperties
                .getPageContentPropertiesById({
                    pageId: confluenceId(input.pageId),
                    propertyId: confluenceId(input.propertyId),
                }),
            'get page property',
        ));
    }

    public async listBlogPosts(
        input: z.infer<typeof PageListInputSchema>,
        context: PackageContext,
    ): Promise<ConfluenceContentSummary[]> {
        const result = await (await this.clients(context)).v2.blogPost.getBlogPosts({
                spaceId: input.spaceId === undefined ? undefined : [confluenceId(input.spaceId)],
                title: input.title,
                status: input.status === undefined ? undefined : [input.status],
                limit: Math.min(input.maxResults ?? 25, 100),
            });
        return expectResults(result, 'list blog posts').map((item) =>
            toContentSummary(item, 'blogpost')
        );
    }

    public async getBlogPost(
        blogPostId: string,
        context: PackageContext,
    ): Promise<ConfluenceContentWithBody> {
        return toContentWithBody(expectRecord(
            await (await this.clients(context)).v2.blogPost.getBlogPostById({
                id: confluenceId(blogPostId),
                bodyFormat: 'storage',
                includeLabels: true,
                includeVersion: true,
            }),
            'get blog post',
        ), 'blogpost');
    }

    public async searchTasks(
        input: z.infer<typeof TaskSearchInputSchema>,
        context: PackageContext,
    ): Promise<ConfluenceTask[]> {
        const result = await (await this.clients(context)).v2.task.getTasks({
            bodyFormat: 'storage',
            status: input.status,
            pageId: input.pageId === undefined ? undefined : [confluenceId(input.pageId)],
            blogpostId: input.blogPostId === undefined
                ? undefined
                : [confluenceId(input.blogPostId)],
            spaceId: input.spaceId === undefined ? undefined : [confluenceId(input.spaceId)],
            assignedTo: input.assignedTo === undefined ? undefined : [input.assignedTo],
            createdBy: input.createdBy === undefined ? undefined : [input.createdBy],
            limit: Math.min(input.maxResults ?? 25, 100),
        });
        return expectResults(result, 'search tasks').map(toTask);
    }

    public async getTask(
        taskId: string,
        context: PackageContext,
    ): Promise<ConfluenceTask> {
        return toTask(expectRecord(
            await (await this.clients(context)).v2.task.getTaskById({
                id: confluenceId(taskId),
                bodyFormat: 'storage',
            }),
            'get task',
        ));
    }

    public async getPageTypedComments(
        pageId: string,
        type: CommentType,
        maxResults: number | undefined,
        context: PackageContext,
    ): Promise<ConfluenceComment[]> {
        const comments = (await this.clients(context)).v2.comment;
        const parameters = {
            id: confluenceId(pageId),
            bodyFormat: 'storage' as const,
            limit: Math.min(maxResults ?? 25, 100),
        };
        const result = type === 'footer'
            ? await comments.getPageFooterComments(parameters)
            : await comments.getPageInlineComments(parameters);
        return expectResults(result, `get ${type} comments`).map((item) =>
            toComment(item, type)
        );
    }

    public async getComment(
        commentId: string,
        type: CommentType,
        context: PackageContext,
    ): Promise<ConfluenceComment> {
        return toComment(expectRecord(
            type === 'footer'
                ? await (await this.clients(context)).v2.comment.getFooterCommentById({
                    commentId: confluenceId(commentId),
                    bodyFormat: 'storage',
                    includeVersion: true,
                })
                : await (await this.clients(context)).v2.comment.getInlineCommentById({
                    commentId: confluenceId(commentId),
                    bodyFormat: 'storage',
                    includeVersion: true,
                }),
            `get ${type} comment`,
        ), type);
    }

    public async createSpace(
        input: z.infer<typeof CreateSpaceInputSchema>,
        context: PackageContext,
    ): Promise<z.infer<typeof CreateSpaceResultSchema>> {
        const result = expectRecord(
            await (await this.clients(context)).v1.space.createSpace({
                key: input.key,
                name: input.name,
                ...(input.description === undefined
                    ? {}
                    : {
                        description: {
                            plain: {
                                value: input.description,
                                representation: 'plain',
                            },
                        },
                    }),
            }),
            'create space',
        );
        return CreateSpaceResultSchema.parse({ok: true, ...toSpaceInfo(result)});
    }

    public async createPage(
        input: z.infer<typeof CreatePageInputSchema>,
        context: ConfluenceMutationContext,
    ): Promise<z.infer<typeof CreatePageResultSchema>> {
        const marker = pageIdempotencyMarker(context.action.idempotencyKey);
        let spaceId: string;
        try {
            spaceId = await this.spaceIdForKey(input.spaceKey, context);
        } catch (error) {
            this.throwCreatePagePrecondition(marker, context, error);
        }
        const existing = await this.findMarkedPage(
            spaceId,
            input.title,
            marker,
            context,
            true,
        );
        if (existing !== null) {
            return CreatePageResultSchema.parse({ok: true, ...existing});
        }
        const storageBody = input.body.includes(marker)
            ? input.body
            : `${input.body.trim()}\n${marker}`;
        try {
            const result = expectRecord(
                await (await this.clients(context)).v2.page.createPage({
                    body: {
                        spaceId,
                        status: 'current',
                        title: input.title,
                        body: {
                            value: storageBody,
                            representation: 'storage',
                        },
                        ...(input.parentId === undefined ? {} : {parentId: input.parentId}),
                    },
                }),
                'create page',
            );
            const id = readString(result, 'id');
            if (id) {
                return CreatePageResultSchema.parse({
                    ok: true,
                    id,
                    webUrl: readString(readRecord(result, '_links'), 'webui'),
                });
            }
            const reconciled = await this.findMarkedPage(
                spaceId,
                input.title,
                marker,
                context,
                false,
            );
            if (reconciled !== null) {
                return CreatePageResultSchema.parse({ok: true, ...reconciled});
            }
            throw new Error(
                'Confluence createPage returned no page ID and marker reconciliation '
                + 'did not establish a unique page.',
            );
        } catch (error) {
            if (!isAmbiguousMutationError(error)) throw error;
            const reconciled = await this.findMarkedPage(
                spaceId,
                input.title,
                marker,
                context,
                false,
            );
            if (reconciled !== null) {
                return CreatePageResultSchema.parse({ok: true, ...reconciled});
            }
            throw new Error(
                'Confluence createPage outcome is ambiguous; no blind retry was attempted. '
                + `Reconcile the page carrying marker "${marker}" before retrying.`,
            );
        }
    }

    public async updatePage(
        input: z.infer<typeof UpdatePageInputSchema>,
        context: PackageContext,
    ): Promise<z.infer<typeof MessageResultSchema>> {
        await (await this.clients(context)).v2.page.updatePage({
            id: confluenceId(input.pageId),
            body: {
                id: input.pageId,
                status: 'current',
                title: input.title,
                body: {
                    value: input.body,
                    representation: 'storage',
                },
                version: {number: input.version},
            },
        });
        return {
            ok: true,
            message: `Page ${input.pageId} updated to version ${input.version}.`,
        };
    }

    public async updatePageSafe(
        input: z.infer<typeof UpdatePageInputSchema>,
        context: PackageContext,
    ): Promise<z.infer<typeof SafeUpdateResultSchema>> {
        try {
            const result = await this.updatePage(input, context);
            return {...result, conflict: false};
        } catch (error) {
            if (!(error instanceof ConfluenceHttpError) || error.status !== 409) {
                throw error;
            }
            return {
                ok: false,
                conflict: true,
                retryable: true,
                message: `Confluence page ${input.pageId} version ${input.version} `
                    + 'conflicted; retry with a fresh page version.',
            };
        }
    }

    public async addPageLabel(
        input: z.infer<typeof PageLabelInputSchema>,
        context: PackageContext,
    ): Promise<z.infer<typeof MessageResultSchema>> {
        await (await this.clients(context)).v1.contentLabels.addLabelsToContent({
            id: input.pageId,
            body: [{prefix: 'global', name: input.label}],
        });
        return {ok: true, message: `Label "${input.label}" added.`};
    }

    public async removePageLabel(
        input: z.infer<typeof PageLabelInputSchema>,
        context: PackageContext,
    ): Promise<z.infer<typeof MessageResultSchema>> {
        await (await this.clients(context)).v1.contentLabels
            .removeLabelFromContentUsingQueryParameter({
                id: input.pageId,
                name: input.label,
            });
        return {ok: true, message: `Label "${input.label}" removed.`};
    }

    public async addPageComment(
        input: z.infer<typeof AddPageCommentInputSchema>,
        context: PackageContext,
    ): Promise<z.infer<typeof CommentCreatedResultSchema>> {
        const result = expectRecord(
            await (await this.clients(context)).v2.comment.createFooterComment({
                pageId: input.pageId,
                body: {value: input.body, representation: 'storage'},
            }),
            'add page comment',
        );
        return CommentCreatedResultSchema.parse({
            ok: true,
            commentId: readString(result, 'id') ?? '',
        });
    }

    public async deletePage(
        pageId: string,
        context: PackageContext,
    ): Promise<z.infer<typeof MessageResultSchema>> {
        await (await this.clients(context)).v2.page.deletePage({id: confluenceId(pageId)});
        return {ok: true, message: `Page ${pageId} deleted.`};
    }

    public async movePage(
        input: z.infer<typeof MovePageInputSchema>,
        context: PackageContext,
    ): Promise<z.infer<typeof MessageResultSchema>> {
        await (await this.clients(context)).v1.contentChildrenAndDescendants.movePage({
            pageId: input.pageId,
            position: input.position,
            targetId: input.targetId,
        });
        return {
            ok: true,
            message: `Page moved ${input.position} ${input.targetId}.`,
        };
    }

    public async createPageProperty(
        input: z.infer<typeof CreatePagePropertyInputSchema>,
        context: PackageContext,
    ) {
        const property = toContentProperty(expectRecord(
            await (await this.clients(context)).v2.contentProperties.createPageProperty({
                pageId: confluenceId(input.pageId),
                key: input.key,
                value: input.value,
            }),
            'create page property',
        ));
        return {ok: true as const, property};
    }

    public async updatePageProperty(
        input: z.infer<typeof UpdatePagePropertyInputSchema>,
        context: PackageContext,
    ) {
        const property = toContentProperty(expectRecord(
            await (await this.clients(context)).v2.contentProperties.updatePagePropertyById({
                    pageId: confluenceId(input.pageId),
                    propertyId: confluenceId(input.propertyId),
                    key: input.key,
                    value: input.value,
                    version: {
                        number: input.version,
                        message: input.message,
                    },
                }),
            'update page property',
        ));
        return {ok: true as const, property};
    }

    public async deletePageProperty(
        input: z.infer<typeof DeletePagePropertyInputSchema>,
        context: PackageContext,
    ): Promise<z.infer<typeof MessageResultSchema>> {
        await (await this.clients(context)).v2.contentProperties.deletePagePropertyById({
            pageId: confluenceId(input.pageId),
            propertyId: confluenceId(input.propertyId),
        });
        return {
            ok: true,
            message: `Property ${input.propertyId} deleted from page ${input.pageId}.`,
        };
    }

    public async createBlogPost(
        input: z.infer<typeof CreateBlogPostInputSchema>,
        context: PackageContext,
    ): Promise<z.infer<typeof CreatePageResultSchema>> {
        const result = expectRecord(
            await (await this.clients(context)).v2.blogPost.createBlogPost({
                body: {
                    spaceId: input.spaceId,
                    status: input.status ?? 'current',
                    title: input.title,
                    body: {representation: 'storage', value: input.body},
                },
            }),
            'create blog post',
        );
        return CreatePageResultSchema.parse({
            ok: true,
            id: readString(result, 'id') ?? '',
            webUrl: readString(readRecord(result, '_links'), 'webui'),
        });
    }

    public async updateBlogPost(
        input: z.infer<typeof UpdateBlogPostInputSchema>,
        context: PackageContext,
    ): Promise<z.infer<typeof MessageResultSchema>> {
        await (await this.clients(context)).v2.blogPost.updateBlogPost({
            id: confluenceId(input.blogPostId),
            body: {
                id: input.blogPostId,
                status: input.status ?? 'current',
                title: input.title,
                body: {representation: 'storage', value: input.body},
                version: {number: input.version, message: input.message},
            },
        });
        return {
            ok: true,
            message: `Blog post ${input.blogPostId} updated to version ${input.version}.`,
        };
    }

    public async deleteBlogPost(
        input: z.infer<typeof DeleteBlogPostInputSchema>,
        context: PackageContext,
    ): Promise<z.infer<typeof MessageResultSchema>> {
        await (await this.clients(context)).v2.blogPost.deleteBlogPost({
            id: confluenceId(input.blogPostId),
            purge: input.purge,
            draft: input.draft,
        });
        return {ok: true, message: `Blog post ${input.blogPostId} deleted.`};
    }

    public async updateTaskStatus(
        input: z.infer<typeof UpdateTaskStatusInputSchema>,
        context: PackageContext,
    ): Promise<z.infer<typeof MessageResultSchema>> {
        await (await this.clients(context)).v2.task.updateTask({
            id: confluenceId(input.taskId),
            body: {status: input.status},
        });
        return {
            ok: true,
            message: `Task ${input.taskId} marked ${input.status}.`,
        };
    }

    public async updateComment(
        input: z.infer<typeof UpdateCommentInputSchema>,
        context: PackageContext,
    ): Promise<z.infer<typeof MessageResultSchema>> {
        const comments = (await this.clients(context)).v2.comment;
        const body = {
            body: {representation: 'storage', value: input.body},
            version: {number: input.version, message: input.message},
        };
        if (input.type === 'footer') {
            await comments.updateFooterComment({
                commentId: confluenceId(input.commentId),
                body,
            });
        } else {
            await comments.updateInlineComment({
                commentId: confluenceId(input.commentId),
                body: {representation: 'storage', value: input.body},
                version: {number: input.version, message: input.message},
                resolved: input.resolved,
            });
        }
        return {
            ok: true,
            message: `Comment ${input.commentId} updated to version ${input.version}.`,
        };
    }

    public async deleteComment(
        input: z.infer<typeof DeleteCommentInputSchema>,
        context: PackageContext,
    ): Promise<z.infer<typeof MessageResultSchema>> {
        const comments = (await this.clients(context)).v2.comment;
        if (input.type === 'footer') {
            await comments.deleteFooterComment({commentId: confluenceId(input.commentId)});
        } else {
            await comments.deleteInlineComment({commentId: confluenceId(input.commentId)});
        }
        return {ok: true, message: `Comment ${input.commentId} deleted.`};
    }

    public async findAttachmentByFilename(
        pageId: string,
        filename: string,
        context: PackageContext,
    ): Promise<{id: string} | null> {
        assertAttachmentFilename(filename);
        const result = expectRecord(
            await this.transport(context).sendRequest<unknown>({
                url: `/wiki/rest/api/content/${confluenceId(pageId)}/child/attachment`,
                method: 'GET',
                searchParams: {filename, limit: 1},
            }),
            'find attachment',
        );
        const match = expectResults(result, 'find attachment')
            .find((item) => readString(item, 'title') === filename);
        const id = match === undefined ? null : readIdentifier(match, 'id');
        return id === null ? null : {id};
    }

    /**
     * Create-or-update by filename through the V1 multipart endpoint. Only
     * UTF-8 text content is supported: the host HTTP capability carries string
     * bodies, so binary formats would be corrupted in transit.
     */
    public async uploadAttachment(
        pageId: string,
        attachment: ConfluenceAttachmentUpload,
        context: ConfluenceMutationContext,
    ): Promise<ConfluenceUploadedAttachment> {
        assertAttachmentFilename(attachment.filename);
        if (!ATTACHMENT_MEDIA_TYPE_PATTERN.test(attachment.mediaType)) {
            throw new Error(`Unsupported attachment media type "${attachment.mediaType}".`);
        }
        const existing = await this.findAttachmentByFilename(
            pageId,
            attachment.filename,
            context,
        );
        if (existing !== null) {
            return {id: existing.id, filename: attachment.filename, uploaded: false};
        }
        const multipart = buildMultipartBody(attachment);
        const result = expectRecord(
            await this.transport(context).sendRequest<unknown>({
                url: `/wiki/rest/api/content/${confluenceId(pageId)}/child/attachment`,
                method: 'PUT',
                headers: {
                    'Content-Type': `multipart/form-data; boundary=${multipart.boundary}`,
                    'X-Atlassian-Token': 'no-check',
                },
                body: multipart.body,
            }),
            'upload attachment',
        );
        const uploaded = expectResults(result, 'upload attachment')
            .find((item) => readString(item, 'title') === attachment.filename);
        const id = uploaded === undefined ? null : readIdentifier(uploaded, 'id');
        if (id === null) {
            throw new Error(
                `Confluence attachment upload returned no id for "${attachment.filename}".`,
            );
        }
        return {id, filename: attachment.filename, uploaded: true};
    }

    private requireIntegration(context: PackageContext): {
        config: ConfluenceConfig;
        credential: ConfluenceCredential;
    } {
        const integration = context.integration;
        if (integration === undefined || integration.provider !== 'confluence') {
            throw new Error(
                'Confluence handler requires an invocation-local confluence connection.',
            );
        }
        return {
            config: ConfluenceConfigSchema.parse(integration.config),
            credential: ConfluenceCredentialSchema.parse(integration.credential),
        };
    }

    private async clients(
        context: PackageContext,
    ): Promise<Readonly<{v1: V1Client; v2: V2Client}>> {
        const {config, credential} = this.requireIntegration(context);
        return await createConfluenceSdkClients(context, config, credential);
    }

    private transport(context: PackageContext) {
        const {config, credential} = this.requireIntegration(context);
        return createConfluenceSdkClient(context, config, credential);
    }

    private async spaceIdForKey(spaceKey: string, context: PackageContext): Promise<string> {
        const result = await (await this.clients(context)).v2.space.getSpaces({
            keys: [spaceKey],
            limit: 1,
        });
        const [space] = expectResults(result, `resolve space ${spaceKey}`);
        if (space === undefined) throw new ConfluenceHttpError(404);
        const id = readIdentifier(space, 'id');
        if (id === null) {
            throw new Error(`Confluence space "${spaceKey}" has no resource id.`);
        }
        return id;
    }

    private async findMarkedPage(
        spaceId: string,
        title: string,
        marker: string,
        context: PackageContext,
        failClosed: boolean,
    ): Promise<{id: string; webUrl: string | null} | null> {
        try {
            const result = await (await this.clients(context)).v2.page.getPages({
                spaceId: [confluenceId(spaceId)],
                title,
                bodyFormat: 'storage',
                limit: 10,
            });
            const matches = expectResults(result, 'reconcile created page').filter(
                (page) => readString(
                    readRecord(readRecord(page, 'body'), 'storage'),
                    'value',
                )?.includes(marker) === true,
            );
            if (matches.length === 0) return null;
            if (matches.length !== 1) {
                throw new Error(
                    `Confluence idempotency marker "${marker}" matched multiple pages.`,
                );
            }
            const id = readString(matches[0], 'id');
            if (!id) {
                throw new Error(
                    `Confluence idempotency marker "${marker}" matched a page without id.`,
                );
            }
            return {
                id,
                webUrl: readString(readRecord(matches[0], '_links'), 'webui'),
            };
        } catch (error) {
            if (!failClosed) return null;
            this.throwCreatePagePrecondition(marker, context, error);
        }
    }

    private throwCreatePagePrecondition(
        marker: string,
        context: PackageContext,
        error: unknown,
    ): never {
        const message = error instanceof Error ? error.message : 'unknown error';
        const cancelled = context.signal.aborted;
        const retryable = !cancelled && isTransientReadFailure(error);
        throw new SproutWorkflowFailureError(
            `Confluence createPage reconciliation failed for marker "${marker}"; `
            + `refusing a potentially duplicate create. Cause: ${message}`,
            {
                kind: cancelled
                    ? 'cancelled'
                    : retryable
                        ? 'external_transient'
                        : 'external_terminal',
                code: 'confluence.create_page_precondition_failed',
                retryable,
                sideEffectState: 'none',
            },
            error,
        );
    }
}

function expectRecord(value: unknown, operation: string): UnknownRecord {
    if (!isRecord(value)) {
        throw new Error(`Confluence ${operation} returned a non-object response.`);
    }
    return value;
}

function expectResults(value: unknown, operation: string): UnknownRecord[] {
    const record = expectRecord(value, operation);
    if (!Array.isArray(record.results) || !record.results.every(isRecord)) {
        throw new Error(
            `Confluence ${operation} response does not contain an object results array.`,
        );
    }
    return record.results;
}

function readRecord(
    value: UnknownRecord | null | undefined,
    key: string,
): UnknownRecord | null {
    const nested = value?.[key];
    return isRecord(nested) ? nested : null;
}

function readString(
    value: UnknownRecord | null | undefined,
    key: string,
): string | null {
    const nested = value?.[key];
    return typeof nested === 'string' ? nested : null;
}

function readIdentifier(
    value: UnknownRecord | null | undefined,
    key: string,
): string | null {
    const nested = value?.[key];
    return typeof nested === 'string' || typeof nested === 'number'
        ? String(nested)
        : null;
}

function readIsoDate(
    value: UnknownRecord | null | undefined,
    key: string,
): string | null {
    const nested = value?.[key];
    if (nested instanceof Date && !Number.isNaN(nested.valueOf())) {
        return nested.toISOString();
    }
    return typeof nested === 'string' ? nested : null;
}

function toInteger(value: unknown): number | null {
    return typeof value === 'number' && Number.isSafeInteger(value)
        ? value
        : null;
}

function confluenceId(value: string): number {
    if (!/^\d+$/u.test(value)) {
        throw new Error(`Confluence content ID "${value}" must contain only digits.`);
    }
    // Preserve IDs beyond Number.MAX_SAFE_INTEGER while satisfying the SDK's overly narrow type.
    return value as unknown as number;
}

function toBoolean(value: unknown): boolean | null {
    return typeof value === 'boolean' ? value : null;
}

function asRecordArray(value: unknown): UnknownRecord[] {
    return Array.isArray(value) ? value.filter(isRecord) : [];
}

function isRecord(value: unknown): value is UnknownRecord {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function trimmedString(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
}

function readNextLink(record: UnknownRecord): string | null {
    return trimmedString(readRecord(record, '_links')?.next);
}

function escapeCql(value: string): string {
    return value.replace(/\\/gu, '\\\\').replace(/"/gu, '\\"');
}

function buildTextSearchCql(query: string, spaceKey?: string): string {
    const parts = [`text ~ "${escapeCql(query)}"`];
    if (spaceKey) parts.push(`space = "${escapeCql(spaceKey)}"`);
    parts.push('type = page');
    return parts.join(' AND ');
}

function toSearchPage(item: UnknownRecord): ConfluencePage {
    const content = readRecord(item, 'content');
    const lastModified = item.lastModified;
    return PageSchema.parse({
        id: readString(content, 'id') ?? '',
        title: readString(content, 'title') ?? readString(item, 'title') ?? '',
        spaceKey: readString(readRecord(content, 'space'), 'key'),
        webUrl: readString(item, 'url'),
        excerpt: readString(item, 'excerpt'),
        lastModified: lastModified instanceof Date
            ? lastModified.toISOString()
            : readString(item, 'lastModified'),
        lastModifiedBy: null,
    });
}

function toSpace(item: UnknownRecord): ConfluenceSpace {
    return SpaceSchema.parse({
        id: readIdentifier(item, 'id'),
        key: readString(item, 'key') ?? '',
        name: readString(item, 'name') ?? '',
        type: readString(item, 'type') ?? 'global',
        webUrl: readString(readRecord(item, '_links'), 'webui'),
    });
}

function toSpaceInfo(item: UnknownRecord): ConfluenceSpaceInfo {
    return SpaceInfoSchema.parse({
        ...toSpace(item),
        description: readString(
            readRecord(readRecord(item, 'description'), 'plain'),
            'value',
        ),
        homepageId: readString(item, 'homepageId')
            ?? readString(readRecord(item, 'homepage'), 'id'),
    });
}

function toChildPage(item: UnknownRecord): ConfluencePage {
    const version = readRecord(item, 'version');
    return PageSchema.parse({
        id: readString(item, 'id') ?? '',
        title: readString(item, 'title') ?? '',
        spaceKey: readString(readRecord(item, 'space'), 'key'),
        webUrl: readString(readRecord(item, '_links'), 'webui'),
        excerpt: null,
        lastModified: readIsoDate(item, 'createdAt')
            ?? readIsoDate(version, 'createdAt')
            ?? readIsoDate(version, 'when'),
        lastModifiedBy: null,
    });
}

function toLabeledPage(item: UnknownRecord): ConfluencePage {
    return PageSchema.parse({
        id: readIdentifier(item, 'contentId') ?? '',
        title: readString(item, 'title') ?? '',
        spaceKey: null,
        webUrl: null,
        excerpt: null,
        lastModified: null,
        lastModifiedBy: null,
    });
}

function toContentSummary(
    item: UnknownRecord,
    fallbackType: string,
): ConfluenceContentSummary {
    return ContentSummarySchema.parse({
        id: readString(item, 'id') ?? '',
        title: readString(item, 'title') ?? '',
        type: readString(item, 'type') ?? fallbackType,
        status: readString(item, 'status'),
        spaceId: readString(item, 'spaceId'),
        parentId: readString(item, 'parentId'),
        authorId: readString(item, 'authorId'),
        createdAt: readIsoDate(item, 'createdAt'),
        versionNumber: toInteger(readRecord(item, 'version')?.number),
        webUrl: readString(readRecord(item, '_links'), 'webui'),
    });
}

function readBodyValue(item: UnknownRecord): string | null {
    const body = readRecord(item, 'body');
    return readString(readRecord(body, 'storage'), 'value')
        ?? readString(readRecord(body, 'atlas_doc_format'), 'value')
        ?? readString(readRecord(body, 'wiki'), 'value')
        ?? readString(body, 'value');
}

function toContentWithBody(
    item: UnknownRecord,
    fallbackType: string,
): ConfluenceContentWithBody {
    return ContentWithBodySchema.parse({
        ...toContentSummary(item, fallbackType),
        body: readBodyValue(item),
    });
}

function toTask(item: UnknownRecord): ConfluenceTask {
    return TaskSchema.parse({
        id: readString(item, 'id') ?? '',
        localId: readString(item, 'localId'),
        status: readString(item, 'status'),
        pageId: readString(item, 'pageId'),
        blogPostId: readString(item, 'blogPostId'),
        spaceId: readString(item, 'spaceId'),
        body: readBodyValue(item),
        assignedTo: readString(item, 'assignedTo'),
        createdBy: readString(item, 'createdBy'),
        completedBy: readString(item, 'completedBy'),
        createdAt: readIsoDate(item, 'createdAt'),
        updatedAt: readIsoDate(item, 'updatedAt'),
        dueAt: readIsoDate(item, 'dueAt'),
        completedAt: readIsoDate(item, 'completedAt'),
    });
}

function toComment(item: UnknownRecord, type: CommentType): ConfluenceComment {
    const version = readRecord(item, 'version');
    const resolutionStatus = readString(item, 'resolutionStatus');
    return CommentSchema.parse({
        id: readString(item, 'id') ?? '',
        type,
        status: readString(item, 'status'),
        body: readBodyValue(item),
        authorId: readString(item, 'authorId') ?? readString(version, 'authorId'),
        createdAt: readIsoDate(item, 'createdAt')
            ?? readIsoDate(version, 'createdAt'),
        versionNumber: toInteger(version?.number),
        resolved: toBoolean(item.resolved)
            ?? (resolutionStatus === null ? null : resolutionStatus === 'resolved'),
        webUrl: readString(readRecord(item, '_links'), 'webui'),
        anchorText: type === 'inline' ? readInlineAnchorText(item) : null,
    });
}

function readInlineAnchorText(item: UnknownRecord): string | null {
    const properties = readRecord(item, 'properties');
    const selection = readString(properties, 'inlineOriginalSelection')
        ?? readString(properties, 'inline-original-selection')
        ?? readString(readRecord(readRecord(item, 'extensions'), 'inlineProperties'), 'originalSelection');
    const trimmed = selection?.trim() ?? '';
    return trimmed === '' ? null : trimmed;
}

function toContentProperty(item: UnknownRecord): ConfluenceContentProperty {
    return ContentPropertySchema.parse({
        id: readString(item, 'id') ?? '',
        key: readString(item, 'key') ?? '',
        value: item.value ?? null,
        versionNumber: toInteger(readRecord(item, 'version')?.number),
        versionMessage: readString(readRecord(item, 'version'), 'message'),
    });
}

function assertAttachmentFilename(filename: string): void {
    if (!ATTACHMENT_FILENAME_PATTERN.test(filename)) {
        throw new Error(`Unsupported attachment filename "${filename}".`);
    }
}

function buildMultipartBody(
    attachment: ConfluenceAttachmentUpload,
): {boundary: string; body: string} {
    let boundary = `sprout-${toSha256(attachment.content).slice(0, 32)}`;
    while (attachment.content.includes(boundary)) {
        boundary = `${boundary}-${toSha256(boundary).slice(0, 8)}`;
    }
    const body = [
        `--${boundary}`,
        `Content-Disposition: form-data; name="file"; filename="${attachment.filename}"`,
        `Content-Type: ${attachment.mediaType}`,
        '',
        attachment.content,
        `--${boundary}`,
        'Content-Disposition: form-data; name="minorEdit"',
        '',
        'true',
        `--${boundary}--`,
        '',
    ].join('\r\n');
    return {boundary, body};
}

function toSha256(value: string): string {
    return createHash('sha256').update(value).digest('hex');
}

function pageIdempotencyMarker(idempotencyKey: string): string {
    return `<!-- sprout:idempotency=${toSha256(idempotencyKey.trim())} -->`;
}

function isAmbiguousMutationError(error: unknown): boolean {
    return !(error instanceof ConfluenceHttpError)
        || error.status === 408
        || error.status === 429
        || error.status >= 500;
}

function isTransientReadFailure(error: unknown): boolean {
    if (error instanceof ConfluenceHttpError) {
        return error.status === 408
            || error.status === 429
            || error.status >= 500;
    }
    return error instanceof Error
        && error.message === 'Host capability "integration.http" failed '
            + 'a Confluence request.';
}
