import {createHash} from 'node:crypto';
import {Injectable} from '@nestjs/common';
import {SproutWorkflowFailureError, type z} from '@sprout/sdk/package';
import type {
    PublishTaskAnalysisPageInputSchema,
    PublishTaskAnalysisPageResultSchema,
} from '../contracts/schema-task-analysis';
import {
    diagramFilenames,
    renderTaskAnalysisStorage,
    type DiagramPublication,
} from '../rendering/task-analysis-storage';
import {
    ConfluenceClientService,
    ConfluenceHttpError,
    type ConfluenceAttachmentUpload,
} from './client';
import {
    ConfluenceConfigSchema,
    type ConfluenceMutationContext,
} from './context';
import {ConfluenceDiagramRendererService} from './diagram-renderer';

type PublishInput = z.output<typeof PublishTaskAnalysisPageInputSchema>;
type PublishResult = z.output<typeof PublishTaskAnalysisPageResultSchema>;

type PreparedPage = Readonly<{
    body: string;
    marker: string;
    attachments: readonly ConfluenceAttachmentUpload[];
    warnings: readonly string[];
}>;

@Injectable()
export class ConfluenceTaskAnalysisPublisher {
    public constructor(
        private readonly client: ConfluenceClientService,
        private readonly renderer: ConfluenceDiagramRendererService,
    ) {}

    public async publish(
        input: PublishInput,
        context: ConfluenceMutationContext,
    ): Promise<PublishResult> {
        const prepared = await this.prepare(input, context);
        return input.existingPage === null
            ? await this.create(input, prepared, context)
            : await this.update(input, input.existingPage, prepared, context);
    }

    private async prepare(
        input: PublishInput,
        context: ConfluenceMutationContext,
    ): Promise<PreparedPage> {
        const publications = new Map<string, DiagramPublication>();
        const attachments = new Map<string, ConfluenceAttachmentUpload>();
        const warnings: string[] = [];
        for (const diagram of input.plan.diagrams) {
            const files = diagramFilenames(diagram.mermaid);
            attachments.set(files.source, {
                filename: files.source,
                mediaType: 'text/plain',
                content: diagram.mermaid,
            });
            if (diagram.status === 'code_only') {
                warnings.push(
                    `Diagram "${diagram.title}" (${diagram.id}) was published as Mermaid source only: `
                    + 'it did not pass syntax validation during generation.',
                );
                publications.set(diagram.id, {
                    sourceFilename: files.source,
                    imageFilename: null,
                    failure: 'Схема не прошла проверку синтаксиса Mermaid при генерации '
                        + 'или рендерер был недоступен.',
                });
                continue;
            }
            const rendered = await this.renderer.renderMermaidSvg(diagram.mermaid, context.signal);
            if (rendered.ok) {
                attachments.set(files.image, {
                    filename: files.image,
                    mediaType: 'image/svg+xml',
                    content: rendered.svg,
                });
                publications.set(diagram.id, {
                    sourceFilename: files.source,
                    imageFilename: files.image,
                    failure: null,
                });
                continue;
            }
            warnings.push(
                `Diagram "${diagram.title}" (${diagram.id}) was published `
                + `as Mermaid source only (${rendered.reason}): ${rendered.error}`,
            );
            publications.set(diagram.id, {
                sourceFilename: files.source,
                imageFilename: null,
                failure: rendered.reason === 'syntax'
                    ? `Mermaid не разобрался: ${rendered.error}`
                    : `Рендерер диаграмм не смог отрисовать диаграмму: ${rendered.error}`,
            });
        }
        for (const gap of input.plan.diagramGaps) {
            warnings.push(`Diagram ${gap.id} was not generated: ${gap.reason}`);
        }
        const marker = `<!-- sprout:task-analysis=${publicationHash(input)} -->`;
        return {
            body: `${renderTaskAnalysisStorage(input.plan, publications)}\n${marker}`,
            marker,
            attachments: [...attachments.values()],
            warnings,
        };
    }

    private async create(
        input: PublishInput,
        prepared: PreparedPage,
        context: ConfluenceMutationContext,
    ): Promise<PublishResult> {
        const created = await this.client.createPage({
            spaceKey: input.spaceKey,
            title: input.title,
            body: prepared.body,
            ...(input.parentPageId === null ? {} : {parentId: input.parentPageId}),
        }, context);
        await this.uploadAll(created.id, prepared.attachments, context);
        const page = await this.client.getPage(created.id, context);
        return {
            pageId: created.id,
            version: page.versionNumber ?? 1,
            url: this.pageUrl(created.id, page.webUrl ?? created.webUrl, context),
            warnings: [...prepared.warnings],
        };
    }

    private async update(
        input: PublishInput,
        existing: NonNullable<PublishInput['existingPage']>,
        prepared: PreparedPage,
        context: ConfluenceMutationContext,
    ): Promise<PublishResult> {
        const targetVersion = existing.version + 1;
        const current = await this.readExistingPage(existing.id, context);
        const alreadyPublished = current.versionNumber === targetVersion
            && current.body.includes(prepared.marker);
        if (!alreadyPublished && current.versionNumber !== existing.version) {
            throw versionConflict(existing.id, existing.version, current.versionNumber, 'none');
        }
        await this.uploadAll(existing.id, prepared.attachments, context);
        if (!alreadyPublished) {
            const updated = await this.client.updatePageSafe({
                pageId: existing.id,
                title: input.title,
                body: prepared.body,
                version: targetVersion,
            }, context);
            if (updated.conflict) {
                throw versionConflict(existing.id, existing.version, null, 'observed');
            }
        }
        return {
            pageId: existing.id,
            version: targetVersion,
            url: this.pageUrl(existing.id, current.webUrl, context),
            warnings: [...prepared.warnings],
        };
    }

    private async readExistingPage(pageId: string, context: ConfluenceMutationContext) {
        try {
            return await this.client.getPage(pageId, context);
        } catch (error) {
            if (error instanceof ConfluenceHttpError && error.status === 404) {
                throw new SproutWorkflowFailureError(
                    `Confluence page "${pageId}" is unavailable.`,
                    {
                        kind: 'external_terminal',
                        code: 'confluence.page_not_found',
                        retryable: false,
                        sideEffectState: 'none',
                    },
                    error,
                );
            }
            throw error;
        }
    }

    private async uploadAll(
        pageId: string,
        attachments: readonly ConfluenceAttachmentUpload[],
        context: ConfluenceMutationContext,
    ): Promise<void> {
        for (const attachment of attachments) {
            await this.client.uploadAttachment(pageId, attachment, context);
        }
    }

    private pageUrl(
        pageId: string,
        webUrl: string | null,
        context: ConfluenceMutationContext,
    ): string {
        const baseUrl = ConfluenceConfigSchema.parse(context.integration?.config).baseUrl
            .replace(/\/+$/u, '');
        if (webUrl !== null && /^https?:\/\//u.test(webUrl)) return webUrl;
        if (webUrl !== null && webUrl.startsWith('/wiki/')) return `${baseUrl}${webUrl}`;
        if (webUrl !== null && webUrl.startsWith('/')) return `${baseUrl}/wiki${webUrl}`;
        return `${baseUrl}/wiki/pages/viewpage.action?pageId=${encodeURIComponent(pageId)}`;
    }
}

function publicationHash(input: PublishInput): string {
    return createHash('sha256')
        .update(JSON.stringify({plan: input.plan, title: input.title}), 'utf8')
        .digest('hex');
}

function versionConflict(
    pageId: string,
    expected: number,
    actual: number | null,
    sideEffectState: 'none' | 'observed',
): SproutWorkflowFailureError {
    return new SproutWorkflowFailureError(
        `Confluence page "${pageId}" is no longer at version ${expected}`
        + `${actual === null ? '' : ` (now ${actual})`}; it was edited outside this workflow. `
        + 'Re-read the page before publishing again.',
        {
            kind: 'external_terminal',
            code: 'confluence.page_version_conflict',
            retryable: false,
            sideEffectState,
        },
    );
}
