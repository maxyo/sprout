import {createHash} from 'node:crypto';
import {Injectable} from '@nestjs/common';
import {z} from '@sprout/sdk/package';
import {
    AddPageCommentInputSchema,
    BlogPostObservationSchema,
    CommentObservationSchema,
    ContentPropertySchema,
    CreatePagePropertyInputSchema,
    DeleteCommentInputSchema,
    DeletePagePropertyInputSchema,
    ExistsObservationSchema,
    LabelObservationSchema,
    MatchingIdsObservationSchema,
    PageLabelInputSchema,
    PageObservationSchema,
    PropertyObservationSchema,
    TaskObservationSchema,
    UpdateBlogPostInputSchema,
    UpdateCommentInputSchema,
    UpdatePageInputSchema,
    UpdatePagePropertyInputSchema,
} from '../contracts';
import {ConfluenceClientService, ConfluenceHttpError} from './client';
import type {PackageContext, UnknownRecord} from './context';

@Injectable()
export class ConfluenceObservationService {
    public constructor(private readonly client: ConfluenceClientService) {}

    public async observeSpaceExists(
        spaceKey: string,
        context: PackageContext,
    ): Promise<z.infer<typeof ExistsObservationSchema>> {
        try {
            await this.client.getSpaceInfo(spaceKey, context);
            return {exists: true};
        } catch (error) {
            if (!isNotFound(error)) throw error;
            return {exists: false};
        }
    }

    public async observePageExists(
        pageId: string,
        context: PackageContext,
    ): Promise<z.infer<typeof ExistsObservationSchema>> {
        try {
            await this.client.getPage(pageId, context);
            return {exists: true};
        } catch (error) {
            if (!isNotFound(error)) throw error;
            return {exists: false};
        }
    }

    public async observeBlogPostExists(
        blogPostId: string,
        context: PackageContext,
    ): Promise<z.infer<typeof ExistsObservationSchema>> {
        try {
            await this.client.getBlogPost(blogPostId, context);
            return {exists: true};
        } catch (error) {
            if (!isNotFound(error)) throw error;
            return {exists: false};
        }
    }

    public async observePage(
        pageId: string,
        context: PackageContext,
    ): Promise<z.infer<typeof PageObservationSchema>> {
        try {
            const page = await this.client.getPage(pageId, context);
            return {
                exists: true,
                titleHash: hashUnknown(page.title),
                bodyHash: hashUnknown(page.body),
                versionNumber: page.versionNumber,
            };
        } catch (error) {
            if (!isNotFound(error)) throw error;
            return {
                exists: false,
                titleHash: null,
                bodyHash: null,
                versionNumber: null,
            };
        }
    }

    public pageMatches(
        input: z.infer<typeof UpdatePageInputSchema>,
        observation: z.infer<typeof PageObservationSchema>,
    ): boolean {
        return observation.exists
            && observation.versionNumber === input.version
            && observation.titleHash === hashUnknown(input.title)
            && observation.bodyHash === hashUnknown(input.body);
    }

    public async observeLabel(
        input: z.infer<typeof PageLabelInputSchema>,
        context: PackageContext,
    ): Promise<z.infer<typeof LabelObservationSchema>> {
        const limit = 200;
        const page = await this.client.getPageLabelsPage(
            input.pageId,
            limit,
            context,
        );
        return {
            present: page.items.some(({name}) => name === input.label),
            complete: listResponseComplete(
                page.nextLink,
                page.items.length,
                limit,
            ),
        };
    }

    public async observeMatchingComments(
        input: z.infer<typeof AddPageCommentInputSchema>,
        context: PackageContext,
    ): Promise<z.infer<typeof MatchingIdsObservationSchema>> {
        const limit = 100;
        const page = await this.client.getPageCommentsPage(
            input.pageId,
            limit,
            context,
        );
        return {
            matchingIds: page.items
                .filter(({body}) => body === input.body)
                .map(({id}) => id)
                .filter((id) => id.length > 0),
            complete: listResponseComplete(
                page.nextLink,
                page.items.length,
                limit,
            ),
        };
    }

    public async observeTask(
        taskId: string,
        context: PackageContext,
    ): Promise<z.infer<typeof TaskObservationSchema>> {
        try {
            const task = await this.client.getTask(taskId, context);
            return {exists: true, status: task.status};
        } catch (error) {
            if (!isNotFound(error)) throw error;
            return {exists: false, status: null};
        }
    }

    public async observeComment(
        input: Pick<
            z.infer<typeof DeleteCommentInputSchema>,
            'commentId' | 'type'
        >,
        context: PackageContext,
    ): Promise<z.infer<typeof CommentObservationSchema>> {
        try {
            const comment = await this.client.getComment(
                input.commentId,
                input.type,
                context,
            );
            return {
                exists: true,
                bodyHash: hashUnknown(comment.body ?? ''),
                versionNumber: comment.versionNumber,
                resolved: comment.resolved,
            };
        } catch (error) {
            if (!isNotFound(error)) throw error;
            return {
                exists: false,
                bodyHash: null,
                versionNumber: null,
                resolved: null,
            };
        }
    }

    public commentMatches(
        input: z.infer<typeof UpdateCommentInputSchema>,
        observation: z.infer<typeof CommentObservationSchema>,
    ): boolean {
        return observation.exists
            && observation.versionNumber === input.version
            && observation.bodyHash === hashUnknown(input.body)
            && (
                input.type === 'footer'
                || input.resolved === undefined
                || observation.resolved === input.resolved
            );
    }

    public async observeBlogPost(
        blogPostId: string,
        context: PackageContext,
    ): Promise<z.infer<typeof BlogPostObservationSchema>> {
        try {
            const post = await this.client.getBlogPost(blogPostId, context);
            return {
                exists: true,
                titleHash: hashUnknown(post.title),
                bodyHash: hashUnknown(post.body ?? ''),
                status: post.status,
                versionNumber: post.versionNumber,
            };
        } catch (error) {
            if (!isNotFound(error)) throw error;
            return {
                exists: false,
                titleHash: null,
                bodyHash: null,
                status: null,
                versionNumber: null,
            };
        }
    }

    public blogPostMatches(
        input: z.infer<typeof UpdateBlogPostInputSchema>,
        observation: z.infer<typeof BlogPostObservationSchema>,
    ): boolean {
        return observation.exists
            && observation.versionNumber === input.version
            && observation.status === (input.status ?? 'current')
            && observation.titleHash === hashUnknown(input.title)
            && observation.bodyHash === hashUnknown(input.body);
    }

    public async observeProperty(
        input: Pick<
            z.infer<typeof DeletePagePropertyInputSchema>,
            'pageId' | 'propertyId'
        >,
        context: PackageContext,
    ): Promise<z.infer<typeof PropertyObservationSchema>> {
        try {
            const property = await this.client.getPageProperty(input, context);
            return this.propertyObservation(property);
        } catch (error) {
            if (!isNotFound(error)) throw error;
            return {
                exists: false,
                keyHash: null,
                valueHash: null,
                versionNumber: null,
            };
        }
    }

    public propertyObservation(
        property: z.infer<typeof ContentPropertySchema>,
    ): z.infer<typeof PropertyObservationSchema> {
        return {
            exists: true,
            keyHash: hashUnknown(property.key),
            valueHash: hashUnknown(property.value),
            versionNumber: property.versionNumber,
        };
    }

    public propertyMatches(
        input: z.infer<typeof UpdatePagePropertyInputSchema>,
        observation: z.infer<typeof PropertyObservationSchema>,
    ): boolean {
        return observation.exists
            && observation.versionNumber === input.version
            && observation.keyHash === hashUnknown(input.key)
            && observation.valueHash === hashUnknown(input.value);
    }

    public async observeMatchingProperties(
        input: z.infer<typeof CreatePagePropertyInputSchema>,
        context: PackageContext,
    ): Promise<z.infer<typeof MatchingIdsObservationSchema>> {
        const limit = 100;
        const page = await this.client.listPagePropertiesPage(
            input.pageId,
            input.key,
            limit,
            context,
        );
        const expectedValueHash = hashUnknown(input.value);
        return {
            matchingIds: page.items
                .filter((property) =>
                    property.key === input.key
                    && hashUnknown(property.value) === expectedValueHash
                )
                .map(({id}) => id)
                .filter((id) => id.length > 0),
            complete: listResponseComplete(
                page.nextLink,
                page.items.length,
                limit,
            ),
        };
    }
}

function isNotFound(error: unknown): boolean {
    return error instanceof ConfluenceHttpError && error.status === 404;
}

function hashUnknown(value: unknown): string {
    return createHash('sha256')
        .update(JSON.stringify(canonicalize(value)))
        .digest('hex');
}

function canonicalize(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(canonicalize);
    if (isRecord(value)) {
        return Object.fromEntries(
            Object.entries(value)
                .sort(([left], [right]) => left.localeCompare(right))
                .map(([key, nested]) => [key, canonicalize(nested)]),
        );
    }
    if (value === undefined) return {type: 'undefined'};
    if (typeof value === 'number' && !Number.isFinite(value)) {
        return {type: 'non_finite_number', value: String(value)};
    }
    return value;
}

function isRecord(value: unknown): value is UnknownRecord {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function listResponseComplete(
    nextLink: string | null,
    resultCount: number,
    limit: number,
): boolean {
    return nextLink === null && resultCount < limit;
}
