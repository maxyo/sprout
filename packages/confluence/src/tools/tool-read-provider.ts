import {Injectable} from '@nestjs/common';
import {Tool} from '@sprout/sdk';
import {z} from '@sprout/sdk/package';
import {
    FetchPlanningDocumentInputSchema,
    PlanningDocumentSetSchema,
} from '../contracts/planning.schemas';
import {
    AttachmentSchema,
    BlogPostIdInputSchema,
    CommentInputSchema,
    CommentSchema,
    ContentPropertySchema,
    ContentSummarySchema,
    ContentWithBodySchema,
    CqlInputSchema,
    CurrentUserSchema,
    DescendantsInputSchema,
    LabelContentInputSchema,
    LabelSchema,
    ListSpacesInputSchema,
    PageChildrenSchema,
    PageContentSchema,
    PageHistorySchema,
    PageIdInputSchema,
    PageLimit100InputSchema,
    PageLimit50InputSchema,
    PageListInputSchema,
    PagePropertiesInputSchema,
    PagePropertyInputSchema,
    PageSchema,
    SearchInputSchema,
    SpaceInfoSchema,
    SpaceKeyInputSchema,
    SpaceRootPageSchema,
    SpaceSchema,
    TaskIdInputSchema,
    TaskSchema,
    TaskSearchInputSchema,
    UnknownRecordSchema,
    ValidateMermaidDiagramsInputSchema,
    ValidateMermaidDiagramsResultSchema,
} from '../contracts/schemas';
import {ConfluenceClientService} from '../integrations/client';
import {
    ConfluenceDiagramRendererService,
    DIAGRAM_RENDERER,
} from '../integrations/diagram-renderer';
import type {ConfluenceContext} from '../integrations/context';

const EmptyInputSchema = z.object({}).strict();
const SearchPagesOutputSchema = z.object({
    pages: z.array(PageSchema).describe('Matching pages, in provider relevance order.'),
}).strict();
const SpacesOutputSchema = z.object({
    spaces: z.array(SpaceSchema).describe('Spaces visible to the authenticated user.'),
}).strict();
const PageHistoryOutputSchema = z.object({
    versions: z.array(PageHistorySchema).describe(
        'Revisions of the page, newest first as returned by the provider.',
    ),
}).strict();
const PageLabelsOutputSchema = z.object({
    labels: z.array(LabelSchema).describe('Labels attached to the page.'),
}).strict();
const PageAttachmentsOutputSchema = z.object({
    attachments: z.array(AttachmentSchema).describe('Files attached to the page.'),
}).strict();
const PageViewsOutputSchema = z.object({
    count: z.number().int().describe('Total number of page views reported by Confluence.'),
}).strict();
const ContentPagesOutputSchema = z.object({
    pages: z.array(ContentSummarySchema).describe('Pages matching the listing filters.'),
}).strict();
const PageAncestorsOutputSchema = z.object({
    ancestors: z.array(ContentSummarySchema).describe(
        'Ancestor pages from the space root down to the direct parent.',
    ),
}).strict();
const PageDescendantsOutputSchema = z.object({
    descendants: z.array(ContentSummarySchema).describe(
        'Descendant pages at the requested depth.',
    ),
}).strict();
const PageOperationsOutputSchema = z.object({
    operations: z.array(UnknownRecordSchema).describe(
        'Raw provider permission entries; each names an operation and its target type.',
    ),
}).strict();
const PageLikesOutputSchema = z.object({
    count: z.number().int().describe('Number of likes returned within the requested limit.'),
    accountIds: z.array(z.string()).describe('Atlassian account IDs of the likers.'),
}).strict();
const PagePropertiesOutputSchema = z.object({
    properties: z.array(ContentPropertySchema).describe('Content properties on the page.'),
}).strict();
const BlogPostsOutputSchema = z.object({
    blogPosts: z.array(ContentSummarySchema).describe(
        'Blog posts matching the listing filters.',
    ),
}).strict();
const TasksOutputSchema = z.object({
    tasks: z.array(TaskSchema).describe('Tasks matching the search filters.'),
}).strict();
const CommentsOutputSchema = z.object({
    comments: z.array(CommentSchema).describe('Comments on the page, in provider order.'),
}).strict();
const MAX_DOCUMENT_BYTES = 200_000;

@Injectable()
export class ConfluenceReadToolProvider {
    public constructor(
        private readonly confluence: ConfluenceClientService,
        private readonly diagrams: ConfluenceDiagramRendererService,
    ) {}

    @Tool({
        name: 'fetch_confluence_planning_documents',
        description: 'Fetch linked Confluence pages as bounded plain-text planning documents.',
        integrationIds: ['confluence'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: FetchPlanningDocumentInputSchema,
        output: PlanningDocumentSetSchema,
    })
    public async fetchPlanningDocuments(
        rawInput: unknown,
        context: ConfluenceContext,
    ): Promise<z.infer<typeof PlanningDocumentSetSchema>> {
        const input = FetchPlanningDocumentInputSchema.parse(rawInput);
        const documents: Array<
            z.infer<typeof PlanningDocumentSetSchema>['documents'][number]
        > = [];
        const unreadable: string[] = [];

        for (const source of input.sources.slice(0, input.maxDocuments)) {
            const pageId = pageIdFromUrl(source.url);
            if (pageId === null) {
                unreadable.push(`${source.url} (no page id in the URL)`);
                continue;
            }
            try {
                const page = await this.confluence.getPage(pageId, context);
                documents.push({
                    title: page.title.trim() || source.title,
                    url: source.url,
                    content: toPlainText(page.body).slice(0, MAX_DOCUMENT_BYTES),
                });
            } catch {
                unreadable.push(source.url);
            }
        }

        return PlanningDocumentSetSchema.parse({documents, unreadable});
    }

    @Tool({
        name: 'search_confluence',
        description: 'Search Confluence pages by text content.',
        integrationIds: ['confluence'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: SearchInputSchema,
        output: SearchPagesOutputSchema,
    })
    public async searchConfluence(
        rawInput: unknown,
        context: ConfluenceContext,
    ) {
        const input = SearchInputSchema.parse(rawInput);
        return SearchPagesOutputSchema.parse({
            pages: await this.confluence.searchContent(input, context),
        });
    }

    @Tool({
        name: 'get_confluence_page',
        description: 'Get a Confluence page content by ID.',
        integrationIds: ['confluence'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: PageIdInputSchema,
        output: PageContentSchema,
    })
    public async getConfluencePage(
        rawInput: unknown,
        context: ConfluenceContext,
    ) {
        const input = PageIdInputSchema.parse(rawInput);
        return PageContentSchema.parse(
            await this.confluence.getPage(input.pageId, context),
        );
    }

    @Tool({
        name: 'list_confluence_spaces',
        description: 'List available Confluence spaces.',
        integrationIds: ['confluence'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: ListSpacesInputSchema,
        output: SpacesOutputSchema,
    })
    public async listConfluenceSpaces(
        rawInput: unknown,
        context: ConfluenceContext,
    ) {
        const input = ListSpacesInputSchema.parse(rawInput);
        return SpacesOutputSchema.parse({
            spaces: await this.confluence.listSpaces(input, context),
        });
    }

    @Tool({
        name: 'search_confluence_cql',
        description: 'Search Confluence with Confluence Query Language.',
        integrationIds: ['confluence'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: CqlInputSchema,
        output: SearchPagesOutputSchema,
    })
    public async searchConfluenceCql(
        rawInput: unknown,
        context: ConfluenceContext,
    ) {
        const input = CqlInputSchema.parse(rawInput);
        return SearchPagesOutputSchema.parse({
            pages: await this.confluence.searchByCql(input, context),
        });
    }

    @Tool({
        name: 'get_page_children',
        description: 'Get direct child pages with fail-closed pagination evidence.',
        integrationIds: ['confluence'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: PageLimit100InputSchema,
        output: PageChildrenSchema,
    })
    public async getPageChildren(
        rawInput: unknown,
        context: ConfluenceContext,
    ) {
        const input = PageLimit100InputSchema.parse(rawInput);
        return PageChildrenSchema.parse(
            await this.confluence.getPageChildren(
                input.pageId,
                input.maxResults,
                context,
            ),
        );
    }

    @Tool({
        name: 'get_page_history',
        description: 'Get version history of a Confluence page.',
        integrationIds: ['confluence'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: PageLimit50InputSchema,
        output: PageHistoryOutputSchema,
    })
    public async getPageHistory(
        rawInput: unknown,
        context: ConfluenceContext,
    ) {
        const input = PageLimit50InputSchema.parse(rawInput);
        return PageHistoryOutputSchema.parse({
            versions: await this.confluence.getPageHistory(
                input.pageId,
                input.maxResults,
                context,
            ),
        });
    }

    @Tool({
        name: 'get_page_labels',
        description: 'Get labels attached to a Confluence page.',
        integrationIds: ['confluence'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: PageIdInputSchema,
        output: PageLabelsOutputSchema,
    })
    public async getPageLabels(
        rawInput: unknown,
        context: ConfluenceContext,
    ) {
        const input = PageIdInputSchema.parse(rawInput);
        return PageLabelsOutputSchema.parse({
            labels: await this.confluence.getPageLabels(input.pageId, context),
        });
    }

    @Tool({
        name: 'get_page_attachments',
        description: 'Get attachments on a Confluence page.',
        integrationIds: ['confluence'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: PageIdInputSchema,
        output: PageAttachmentsOutputSchema,
    })
    public async getPageAttachments(
        rawInput: unknown,
        context: ConfluenceContext,
    ) {
        const input = PageIdInputSchema.parse(rawInput);
        return PageAttachmentsOutputSchema.parse({
            attachments: await this.confluence.getPageAttachments(
                input.pageId,
                context,
            ),
        });
    }

    @Tool({
        name: 'get_space_info',
        description: 'Get detailed information about a Confluence space.',
        integrationIds: ['confluence'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: SpaceKeyInputSchema,
        output: SpaceInfoSchema,
    })
    public async getSpaceInfo(
        rawInput: unknown,
        context: ConfluenceContext,
    ) {
        const input = SpaceKeyInputSchema.parse(rawInput);
        return SpaceInfoSchema.parse(
            await this.confluence.getSpaceInfo(input.spaceKey, context),
        );
    }

    @Tool({
        name: 'get_confluence_space_root_page',
        description: 'Get the homepage or root page ID for a Confluence space.',
        integrationIds: ['confluence'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: SpaceKeyInputSchema,
        output: SpaceRootPageSchema,
    })
    public async getConfluenceSpaceRootPage(
        rawInput: unknown,
        context: ConfluenceContext,
    ) {
        const input = SpaceKeyInputSchema.parse(rawInput);
        return SpaceRootPageSchema.parse(
            await this.confluence.getSpaceRootPage(input.spaceKey, context),
        );
    }

    @Tool({
        name: 'get_current_confluence_user',
        description: 'Get the currently authenticated Confluence user.',
        integrationIds: ['confluence'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: EmptyInputSchema,
        output: CurrentUserSchema,
    })
    public async getCurrentConfluenceUser(
        rawInput: unknown,
        context: ConfluenceContext,
    ) {
        EmptyInputSchema.parse(rawInput);
        return CurrentUserSchema.parse(
            await this.confluence.getCurrentUser(context),
        );
    }

    @Tool({
        name: 'get_page_views',
        description: 'Get the view count for a Confluence page.',
        integrationIds: ['confluence'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: PageIdInputSchema,
        output: PageViewsOutputSchema,
    })
    public async getPageViews(
        rawInput: unknown,
        context: ConfluenceContext,
    ) {
        const input = PageIdInputSchema.parse(rawInput);
        return PageViewsOutputSchema.parse(
            await this.confluence.getPageViews(input.pageId, context),
        );
    }

    @Tool({
        name: 'get_label_content',
        description: 'Get pages carrying a Confluence label.',
        integrationIds: ['confluence'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: LabelContentInputSchema,
        output: SearchPagesOutputSchema,
    })
    public async getLabelContent(
        rawInput: unknown,
        context: ConfluenceContext,
    ) {
        const input = LabelContentInputSchema.parse(rawInput);
        return SearchPagesOutputSchema.parse({
            pages: await this.confluence.getLabelContent(input, context),
        });
    }

    @Tool({
        name: 'list_confluence_pages',
        description: 'List Confluence pages with optional filters.',
        integrationIds: ['confluence'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: PageListInputSchema,
        output: ContentPagesOutputSchema,
    })
    public async listConfluencePages(
        rawInput: unknown,
        context: ConfluenceContext,
    ) {
        const input = PageListInputSchema.parse(rawInput);
        return ContentPagesOutputSchema.parse({
            pages: await this.confluence.listPages(input, context),
        });
    }

    @Tool({
        name: 'get_page_ancestors',
        description: 'Get all ancestors of a Confluence page.',
        integrationIds: ['confluence'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: PageLimit100InputSchema,
        output: PageAncestorsOutputSchema,
    })
    public async getPageAncestors(
        rawInput: unknown,
        context: ConfluenceContext,
    ) {
        const input = PageLimit100InputSchema.parse(rawInput);
        return PageAncestorsOutputSchema.parse({
            ancestors: await this.confluence.getPageAncestors(
                input.pageId,
                input.maxResults,
                context,
            ),
        });
    }

    @Tool({
        name: 'get_page_descendants',
        description: 'Get descendants of a Confluence page.',
        integrationIds: ['confluence'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: DescendantsInputSchema,
        output: PageDescendantsOutputSchema,
    })
    public async getPageDescendants(
        rawInput: unknown,
        context: ConfluenceContext,
    ) {
        const input = DescendantsInputSchema.parse(rawInput);
        return PageDescendantsOutputSchema.parse({
            descendants: await this.confluence.getPageDescendants(
                input,
                context,
            ),
        });
    }

    @Tool({
        name: 'get_page_operations',
        description: 'Get operations permitted for the current user on a page.',
        integrationIds: ['confluence'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: PageIdInputSchema,
        output: PageOperationsOutputSchema,
    })
    public async getPageOperations(
        rawInput: unknown,
        context: ConfluenceContext,
    ) {
        const input = PageIdInputSchema.parse(rawInput);
        return PageOperationsOutputSchema.parse({
            operations: await this.confluence.getPageOperations(
                input.pageId,
                context,
            ),
        });
    }

    @Tool({
        name: 'get_page_likes',
        description: 'Get like count and liker account IDs for a page.',
        integrationIds: ['confluence'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: PageLimit100InputSchema,
        output: PageLikesOutputSchema,
    })
    public async getPageLikes(
        rawInput: unknown,
        context: ConfluenceContext,
    ) {
        const input = PageLimit100InputSchema.parse(rawInput);
        return PageLikesOutputSchema.parse(
            await this.confluence.getPageLikes(
                input.pageId,
                input.maxResults,
                context,
            ),
        );
    }

    @Tool({
        name: 'get_page_properties',
        description: 'List content properties for a Confluence page.',
        integrationIds: ['confluence'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: PagePropertiesInputSchema,
        output: PagePropertiesOutputSchema,
    })
    public async getPageProperties(
        rawInput: unknown,
        context: ConfluenceContext,
    ) {
        const input = PagePropertiesInputSchema.parse(rawInput);
        return PagePropertiesOutputSchema.parse({
            properties: await this.confluence.listPageProperties(
                input,
                context,
            ),
        });
    }

    @Tool({
        name: 'get_page_property',
        description: 'Get one Confluence page content property by ID.',
        integrationIds: ['confluence'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: PagePropertyInputSchema,
        output: ContentPropertySchema,
    })
    public async getPageProperty(
        rawInput: unknown,
        context: ConfluenceContext,
    ) {
        const input = PagePropertyInputSchema.parse(rawInput);
        return ContentPropertySchema.parse(
            await this.confluence.getPageProperty(input, context),
        );
    }

    @Tool({
        name: 'list_confluence_blog_posts',
        description: 'List Confluence blog posts with optional filters.',
        integrationIds: ['confluence'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: PageListInputSchema,
        output: BlogPostsOutputSchema,
    })
    public async listConfluenceBlogPosts(
        rawInput: unknown,
        context: ConfluenceContext,
    ) {
        const input = PageListInputSchema.parse(rawInput);
        return BlogPostsOutputSchema.parse({
            blogPosts: await this.confluence.listBlogPosts(input, context),
        });
    }

    @Tool({
        name: 'get_confluence_blog_post',
        description: 'Get a Confluence blog post including storage body.',
        integrationIds: ['confluence'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: BlogPostIdInputSchema,
        output: ContentWithBodySchema,
    })
    public async getConfluenceBlogPost(
        rawInput: unknown,
        context: ConfluenceContext,
    ) {
        const input = BlogPostIdInputSchema.parse(rawInput);
        return ContentWithBodySchema.parse(
            await this.confluence.getBlogPost(input.blogPostId, context),
        );
    }

    @Tool({
        name: 'search_confluence_tasks',
        description: 'Search Confluence tasks.',
        integrationIds: ['confluence'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: TaskSearchInputSchema,
        output: TasksOutputSchema,
    })
    public async searchConfluenceTasks(
        rawInput: unknown,
        context: ConfluenceContext,
    ) {
        const input = TaskSearchInputSchema.parse(rawInput);
        return TasksOutputSchema.parse({
            tasks: await this.confluence.searchTasks(input, context),
        });
    }

    @Tool({
        name: 'get_confluence_task',
        description: 'Get a Confluence task by ID.',
        integrationIds: ['confluence'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: TaskIdInputSchema,
        output: TaskSchema,
    })
    public async getConfluenceTask(
        rawInput: unknown,
        context: ConfluenceContext,
    ) {
        const input = TaskIdInputSchema.parse(rawInput);
        return TaskSchema.parse(
            await this.confluence.getTask(input.taskId, context),
        );
    }

    @Tool({
        name: 'get_page_footer_comments',
        description: 'Get footer comments on a Confluence page.',
        integrationIds: ['confluence'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: PageLimit100InputSchema,
        output: CommentsOutputSchema,
    })
    public async getPageFooterComments(
        rawInput: unknown,
        context: ConfluenceContext,
    ) {
        const input = PageLimit100InputSchema.parse(rawInput);
        return CommentsOutputSchema.parse({
            comments: await this.confluence.getPageTypedComments(
                input.pageId,
                'footer',
                input.maxResults,
                context,
            ),
        });
    }

    @Tool({
        name: 'get_page_inline_comments',
        description: 'Get inline comments on a Confluence page.',
        integrationIds: ['confluence'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: PageLimit100InputSchema,
        output: CommentsOutputSchema,
    })
    public async getPageInlineComments(
        rawInput: unknown,
        context: ConfluenceContext,
    ) {
        const input = PageLimit100InputSchema.parse(rawInput);
        return CommentsOutputSchema.parse({
            comments: await this.confluence.getPageTypedComments(
                input.pageId,
                'inline',
                input.maxResults,
                context,
            ),
        });
    }

    @Tool({
        name: 'get_confluence_comment',
        description: 'Get a Confluence footer or inline comment by ID.',
        integrationIds: ['confluence'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: CommentInputSchema,
        output: CommentSchema,
    })
    public async getConfluenceComment(
        rawInput: unknown,
        context: ConfluenceContext,
    ) {
        const input = CommentInputSchema.parse(rawInput);
        return CommentSchema.parse(
            await this.confluence.getComment(
                input.commentId,
                input.type,
                context,
            ),
        );
    }

    @Tool({
        name: 'validate_mermaid_diagrams',
        description: 'Check that Mermaid diagrams render with the in-process beautiful-mermaid '
            + 'renderer used for Confluence attachments. Supported headers: flowchart/graph, '
            + 'sequenceDiagram, stateDiagram-v2, erDiagram, classDiagram. ok is false with the '
            + 'error when the source is outside that subset or does not render; asciiPreview '
            + 'carries a text rendering when requested and the diagram rendered.',
        integrationIds: ['confluence'],
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: ValidateMermaidDiagramsInputSchema,
        output: ValidateMermaidDiagramsResultSchema,
    })
    public async validateMermaidDiagrams(
        rawInput: unknown,
        context: ConfluenceContext,
    ): Promise<z.infer<typeof ValidateMermaidDiagramsResultSchema>> {
        const input = ValidateMermaidDiagramsInputSchema.parse(rawInput);
        const results: Array<z.infer<typeof ValidateMermaidDiagramsResultSchema>['results'][number]> = [];
        for (const diagram of input.diagrams) {
            const rendered = await this.diagrams.renderMermaidSvg(diagram.mermaid, context.signal);
            results.push(rendered.ok
                ? {
                    key: diagram.key,
                    ok: true,
                    error: null,
                    asciiPreview: diagram.asciiPreview
                        ? await this.diagrams.renderMermaidAscii(diagram.mermaid)
                        : null,
                }
                : {key: diagram.key, ok: false, error: rendered.error, asciiPreview: null});
        }
        return ValidateMermaidDiagramsResultSchema.parse({renderer: DIAGRAM_RENDERER, results});
    }
}

export function pageIdFromUrl(url: string): string | null {
    const patterns = [
        /\/pages\/(\d+)/u,
        /[?&]pageId=(\d+)/u,
        /\/content\/(\d+)/u,
    ];
    for (const pattern of patterns) {
        const match = pattern.exec(url);
        if (match !== null) return match[1] ?? null;
    }
    return null;
}

export function toPlainText(storage: string): string {
    return storage
        .replace(/<br\s*\/?>/giu, '\n')
        .replace(/<\/(p|h[1-6]|li|tr|div)>/giu, '\n')
        .replace(/<[^>]+>/gu, '')
        .replace(/&nbsp;/gu, ' ')
        .replace(/&lt;/gu, '<')
        .replace(/&gt;/gu, '>')
        .replace(/&quot;/gu, '"')
        .replace(/&#39;/gu, "'")
        .replace(/&amp;/gu, '&')
        .replace(/\n{3,}/gu, '\n\n')
        .trim();
}
