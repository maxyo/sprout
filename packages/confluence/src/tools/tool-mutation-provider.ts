import {Injectable} from '@nestjs/common';
import {
    SproutWorkflowFailureError,
    Tool,
} from '@sprout/sdk';
import {
    AddPageCommentInputSchema,
    CommentCreatedResultSchema,
    CreateBlogPostInputSchema,
    CreatePageInputSchema,
    CreatePagePropertyInputSchema,
    CreatePageResultSchema,
    CreateSpaceInputSchema,
    CreateSpaceResultSchema,
    DeleteBlogPostInputSchema,
    DeleteCommentInputSchema,
    DeletePageInputSchema,
    DeletePagePropertyInputSchema,
    MessageResultSchema,
    MovePageInputSchema,
    PageLabelInputSchema,
    PropertyMutationResultSchema,
    PublishTaskAnalysisPageInputSchema,
    PublishTaskAnalysisPageResultSchema,
    SafeUpdateResultSchema,
    UpdateBlogPostInputSchema,
    UpdateCommentInputSchema,
    UpdatePageInputSchema,
    UpdatePagePropertyInputSchema,
    UpdateTaskStatusInputSchema,
} from '../contracts/schemas';
import {
    ConfluenceClientService,
    ConfluenceObservationService,
    ConfluenceTaskAnalysisPublisher,
} from '../integrations';
import type {ConfluenceMutationContext} from '../integrations/context';

@Injectable()
export class ConfluenceMutationToolProvider {
    public constructor(
        private readonly client: ConfluenceClientService,
        private readonly observations: ConfluenceObservationService,
        private readonly taskAnalysis: ConfluenceTaskAnalysisPublisher,
    ) {}

    @Tool({
        name: 'create_confluence_space',
        description: 'Create a new global Confluence space.',
        integrationIds: ['confluence'],
        effect: 'mutation',
        idempotent: false,
        surfaces: ['agent', 'workflow'],
        approvalFloor: 'normal',
        input: CreateSpaceInputSchema,
        output: CreateSpaceResultSchema,
    })
    public async createConfluenceSpace(
        rawInput: unknown,
        context: ConfluenceMutationContext,
    ) {
        const input = CreateSpaceInputSchema.parse(rawInput);
        if ((await this.observations.observeSpaceExists(input.key, context)).exists) {
            rejectKnownMutation(
                'confluence.space_conflict',
                `Confluence space "${input.key}" already exists; refusing duplicate create.`,
            );
        }
        return CreateSpaceResultSchema.parse(
            await this.client.createSpace(input, context),
        );
    }

    @Tool({
        name: 'create_confluence_page',
        description: 'Create a Confluence page.',
        integrationIds: ['confluence'],
        effect: 'mutation',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        approvalFloor: 'normal',
        input: CreatePageInputSchema,
        output: CreatePageResultSchema,
    })
    public async createConfluencePage(
        rawInput: unknown,
        context: ConfluenceMutationContext,
    ) {
        const input = CreatePageInputSchema.parse(rawInput);
        return CreatePageResultSchema.parse(
            await this.client.createPage(input, context),
        );
    }

    @Tool({
        name: 'update_confluence_page',
        description: 'Update a Confluence page at an explicit version; '
            + 'a stale version returns a typed retryable conflict instead of failing.',
        integrationIds: ['confluence'],
        effect: 'mutation',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        approvalFloor: 'normal',
        input: UpdatePageInputSchema,
        output: SafeUpdateResultSchema,
    })
    public async updateConfluencePage(
        rawInput: unknown,
        context: ConfluenceMutationContext,
    ) {
        const input = UpdatePageInputSchema.parse(rawInput);
        const current = await this.observations.observePage(input.pageId, context);
        if (!current.exists) {
            rejectKnownMutation(
                'confluence.page_not_found',
                `Confluence page "${input.pageId}" is unavailable.`,
            );
        }
        if (this.observations.pageMatches(input, current)) {
            return SafeUpdateResultSchema.parse({
                ...pageUpdated(input.pageId, input.version),
                conflict: false,
            });
        }
        return SafeUpdateResultSchema.parse(
            await this.client.updatePageSafe(input, context),
        );
    }

    @Tool({
        name: 'add_page_label',
        description: 'Add a label to a Confluence page.',
        integrationIds: ['confluence'],
        effect: 'mutation',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        approvalFloor: 'normal',
        input: PageLabelInputSchema,
        output: MessageResultSchema,
    })
    public async addPageLabel(
        rawInput: unknown,
        context: ConfluenceMutationContext,
    ) {
        const input = PageLabelInputSchema.parse(rawInput);
        if ((await this.observations.observeLabel(input, context)).present) {
            return labelMutationResult(input.label, 'added');
        }
        return MessageResultSchema.parse(
            await this.client.addPageLabel(input, context),
        );
    }

    @Tool({
        name: 'remove_page_label',
        description: 'Remove a label from a Confluence page.',
        integrationIds: ['confluence'],
        effect: 'mutation',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        approvalFloor: 'normal',
        input: PageLabelInputSchema,
        output: MessageResultSchema,
    })
    public async removePageLabel(
        rawInput: unknown,
        context: ConfluenceMutationContext,
    ) {
        const input = PageLabelInputSchema.parse(rawInput);
        const current = await this.observations.observeLabel(input, context);
        if (!current.present && current.complete) {
            return labelMutationResult(input.label, 'removed');
        }
        return MessageResultSchema.parse(
            await this.client.removePageLabel(input, context),
        );
    }

    @Tool({
        name: 'add_page_comment',
        description: 'Add a comment to a Confluence page.',
        integrationIds: ['confluence'],
        effect: 'mutation',
        idempotent: false,
        surfaces: ['agent', 'workflow'],
        approvalFloor: 'normal',
        input: AddPageCommentInputSchema,
        output: CommentCreatedResultSchema,
    })
    public async addPageComment(
        rawInput: unknown,
        context: ConfluenceMutationContext,
    ) {
        const input = AddPageCommentInputSchema.parse(rawInput);
        return CommentCreatedResultSchema.parse(
            await this.client.addPageComment(input, context),
        );
    }

    @Tool({
        name: 'delete_confluence_page',
        description: 'Delete a Confluence page.',
        integrationIds: ['confluence'],
        effect: 'mutation',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        approvalFloor: 'critical',
        input: DeletePageInputSchema,
        output: MessageResultSchema,
    })
    public async deleteConfluencePage(
        rawInput: unknown,
        context: ConfluenceMutationContext,
    ) {
        const input = DeletePageInputSchema.parse(rawInput);
        if (!(await this.observations.observePageExists(input.pageId, context)).exists) {
            return MessageResultSchema.parse({
                ok: true,
                message: `Page ${input.pageId} deleted.`,
            });
        }
        return MessageResultSchema.parse(
            await this.client.deletePage(input.pageId, context),
        );
    }

    @Tool({
        name: 'move_confluence_page',
        description: 'Move a Confluence page relative to a target page.',
        integrationIds: ['confluence'],
        effect: 'mutation',
        idempotent: false,
        surfaces: ['agent', 'workflow'],
        approvalFloor: 'critical',
        input: MovePageInputSchema,
        output: MessageResultSchema,
    })
    public async moveConfluencePage(
        rawInput: unknown,
        context: ConfluenceMutationContext,
    ) {
        const input = MovePageInputSchema.parse(rawInput);
        return MessageResultSchema.parse(
            await this.client.movePage(input, context),
        );
    }

    @Tool({
        name: 'create_page_property',
        description: 'Create a content property on a Confluence page.',
        integrationIds: ['confluence'],
        effect: 'mutation',
        idempotent: false,
        surfaces: ['agent', 'workflow'],
        approvalFloor: 'normal',
        input: CreatePagePropertyInputSchema,
        output: PropertyMutationResultSchema,
    })
    public async createPageProperty(
        rawInput: unknown,
        context: ConfluenceMutationContext,
    ) {
        const input = CreatePagePropertyInputSchema.parse(rawInput);
        const observed = await this.observations.observeMatchingProperties(input, context);
        if (!observed.complete || observed.matchingIds.length > 0) {
            rejectKnownMutation(
                'confluence.page_property_precondition_failed',
                'Confluence page property preflight cannot prove a unique new create.',
            );
        }
        return PropertyMutationResultSchema.parse(
            await this.client.createPageProperty(input, context),
        );
    }

    @Tool({
        name: 'update_page_property',
        description: 'Update a content property on a Confluence page.',
        integrationIds: ['confluence'],
        effect: 'mutation',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        approvalFloor: 'normal',
        input: UpdatePagePropertyInputSchema,
        output: PropertyMutationResultSchema,
    })
    public async updatePageProperty(
        rawInput: unknown,
        context: ConfluenceMutationContext,
    ) {
        const input = UpdatePagePropertyInputSchema.parse(rawInput);
        const observed = await this.observations.observeProperty(input, context);
        if (!observed.exists) {
            rejectKnownMutation(
                'confluence.page_property_not_found',
                `Confluence page property "${input.propertyId}" is unavailable.`,
            );
        }
        if (this.observations.propertyMatches(input, observed)) {
            const property = await this.client.getPageProperty(input, context);
            if (
                this.observations.propertyMatches(
                    input,
                    this.observations.propertyObservation(property),
                )
            ) {
                return PropertyMutationResultSchema.parse({ok: true, property});
            }
        }
        return PropertyMutationResultSchema.parse(
            await this.client.updatePageProperty(input, context),
        );
    }

    @Tool({
        name: 'delete_page_property',
        description: 'Remove a Confluence page content property.',
        integrationIds: ['confluence'],
        effect: 'mutation',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        approvalFloor: 'critical',
        input: DeletePagePropertyInputSchema,
        output: MessageResultSchema,
    })
    public async deletePageProperty(
        rawInput: unknown,
        context: ConfluenceMutationContext,
    ) {
        const input = DeletePagePropertyInputSchema.parse(rawInput);
        if (!(await this.observations.observeProperty(input, context)).exists) {
            return MessageResultSchema.parse({
                ok: true,
                message: `Property ${input.propertyId} deleted from page ${input.pageId}.`,
            });
        }
        return MessageResultSchema.parse(
            await this.client.deletePageProperty(input, context),
        );
    }

    @Tool({
        name: 'create_confluence_blog_post',
        description: 'Create a Confluence blog post.',
        integrationIds: ['confluence'],
        effect: 'mutation',
        idempotent: false,
        surfaces: ['agent', 'workflow'],
        approvalFloor: 'normal',
        input: CreateBlogPostInputSchema,
        output: CreatePageResultSchema,
    })
    public async createConfluenceBlogPost(
        rawInput: unknown,
        context: ConfluenceMutationContext,
    ) {
        const input = CreateBlogPostInputSchema.parse(rawInput);
        return CreatePageResultSchema.parse(
            await this.client.createBlogPost(input, context),
        );
    }

    @Tool({
        name: 'update_confluence_blog_post',
        description: 'Update a Confluence blog post.',
        integrationIds: ['confluence'],
        effect: 'mutation',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        approvalFloor: 'normal',
        input: UpdateBlogPostInputSchema,
        output: MessageResultSchema,
    })
    public async updateConfluenceBlogPost(
        rawInput: unknown,
        context: ConfluenceMutationContext,
    ) {
        const input = UpdateBlogPostInputSchema.parse(rawInput);
        const current = await this.observations.observeBlogPost(
            input.blogPostId,
            context,
        );
        if (!current.exists) {
            rejectKnownMutation(
                'confluence.blog_post_not_found',
                `Confluence blog post "${input.blogPostId}" is unavailable.`,
            );
        }
        if (this.observations.blogPostMatches(input, current)) {
            return MessageResultSchema.parse({
                ok: true,
                message: `Blog post ${input.blogPostId} updated to version ${input.version}.`,
            });
        }
        return MessageResultSchema.parse(
            await this.client.updateBlogPost(input, context),
        );
    }

    @Tool({
        name: 'delete_confluence_blog_post',
        description: 'Delete a Confluence blog post.',
        integrationIds: ['confluence'],
        effect: 'mutation',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        approvalFloor: 'critical',
        input: DeleteBlogPostInputSchema,
        output: MessageResultSchema,
    })
    public async deleteConfluenceBlogPost(
        rawInput: unknown,
        context: ConfluenceMutationContext,
    ) {
        const input = DeleteBlogPostInputSchema.parse(rawInput);
        if (
            !(await this.observations.observeBlogPostExists(
                input.blogPostId,
                context,
            )).exists
        ) {
            return MessageResultSchema.parse({
                ok: true,
                message: `Blog post ${input.blogPostId} deleted.`,
            });
        }
        return MessageResultSchema.parse(
            await this.client.deleteBlogPost(input, context),
        );
    }

    @Tool({
        name: 'update_confluence_task_status',
        description: 'Update a Confluence task status.',
        integrationIds: ['confluence'],
        effect: 'mutation',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        approvalFloor: 'normal',
        input: UpdateTaskStatusInputSchema,
        output: MessageResultSchema,
    })
    public async updateConfluenceTaskStatus(
        rawInput: unknown,
        context: ConfluenceMutationContext,
    ) {
        const input = UpdateTaskStatusInputSchema.parse(rawInput);
        const current = await this.observations.observeTask(input.taskId, context);
        if (!current.exists) {
            rejectKnownMutation(
                'confluence.task_not_found',
                `Confluence task "${input.taskId}" is unavailable.`,
            );
        }
        if (current.exists && current.status === input.status) {
            return taskUpdated(input.taskId, input.status);
        }
        return MessageResultSchema.parse(
            await this.client.updateTaskStatus(input, context),
        );
    }

    @Tool({
        name: 'update_confluence_comment',
        description: 'Update a Confluence footer or inline comment.',
        integrationIds: ['confluence'],
        effect: 'mutation',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        approvalFloor: 'normal',
        input: UpdateCommentInputSchema,
        output: MessageResultSchema,
    })
    public async updateConfluenceComment(
        rawInput: unknown,
        context: ConfluenceMutationContext,
    ) {
        const input = UpdateCommentInputSchema.parse(rawInput);
        const current = await this.observations.observeComment(input, context);
        if (!current.exists) {
            rejectKnownMutation(
                'confluence.comment_not_found',
                `Confluence comment "${input.commentId}" is unavailable.`,
            );
        }
        if (this.observations.commentMatches(input, current)) {
            return MessageResultSchema.parse({
                ok: true,
                message: `Comment ${input.commentId} updated to version ${input.version}.`,
            });
        }
        return MessageResultSchema.parse(
            await this.client.updateComment(input, context),
        );
    }

    @Tool({
        name: 'delete_confluence_comment',
        description: 'Delete a Confluence footer or inline comment.',
        integrationIds: ['confluence'],
        effect: 'mutation',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        approvalFloor: 'critical',
        input: DeleteCommentInputSchema,
        output: MessageResultSchema,
    })
    public async deleteConfluenceComment(
        rawInput: unknown,
        context: ConfluenceMutationContext,
    ) {
        const input = DeleteCommentInputSchema.parse(rawInput);
        if (!(await this.observations.observeComment(input, context)).exists) {
            return MessageResultSchema.parse({
                ok: true,
                message: `Comment ${input.commentId} deleted.`,
            });
        }
        return MessageResultSchema.parse(
            await this.client.deleteComment(input, context),
        );
    }

    @Tool({
        name: 'publish_task_analysis_page',
        description: 'Render a finalized task-analysis plan into a Confluence page with '
            + 'rendered diagrams, creating it or updating the given page at an explicit version.',
        integrationIds: ['confluence'],
        effect: 'mutation',
        idempotent: true,
        surfaces: ['workflow'],
        approvalFloor: 'normal',
        input: PublishTaskAnalysisPageInputSchema,
        output: PublishTaskAnalysisPageResultSchema,
    })
    public async publishTaskAnalysisPage(
        rawInput: unknown,
        context: ConfluenceMutationContext,
    ) {
        const input = PublishTaskAnalysisPageInputSchema.parse(rawInput);
        return PublishTaskAnalysisPageResultSchema.parse(
            await this.taskAnalysis.publish(input, context),
        );
    }
}

function pageUpdated(pageId: string, version: number) {
    return MessageResultSchema.parse({
        ok: true,
        message: `Page ${pageId} updated to version ${version}.`,
    });
}

function labelMutationResult(label: string, operation: 'added' | 'removed') {
    return MessageResultSchema.parse({
        ok: true,
        message: `Label "${label}" ${operation}.`,
    });
}

function taskUpdated(taskId: string, status: string) {
    return MessageResultSchema.parse({
        ok: true,
        message: `Task ${taskId} marked ${status}.`,
    });
}

function rejectKnownMutation(code: string, message: string): never {
    throw new SproutWorkflowFailureError(message, {
        kind: 'external_terminal',
        code,
        retryable: false,
        sideEffectState: 'none',
    });
}
