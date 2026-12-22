import {
    MAX_MERMAID_SOURCE_LENGTH,
    assertDiagramSetInvariants,
    TaskAnalysisPlanDraftSchema,
    TaskAnalysisPlanSchema,
} from '@sprout/core/contracts';
import {z} from '@sprout/sdk/package';
import {NonEmptyStringSchema} from './schema-common';

export const DiagramKeySchema = z.string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u)
    .describe('Caller-chosen identifier echoed back in the result; for task-analysis diagrams, the diagram id such as "component-option-0".');

export const MermaidSourceSchema = NonEmptyStringSchema.max(MAX_MERMAID_SOURCE_LENGTH)
    .describe('Mermaid diagram source, without a ```mermaid fence.');

const PlanShape = TaskAnalysisPlanSchema.shape;

/**
 * `sprout://contracts/task-analysis-plan` before its first publication: the
 * draft content plus identity and the generated diagrams. The page target is a
 * separate tool input, so `confluencePage` and `approval` are accepted but not
 * required. Diagram-set invariants are the same as the finalized plan's.
 */
export const PublishableTaskAnalysisPlanSchema = TaskAnalysisPlanDraftSchema.safeExtend({
    id: PlanShape.id,
    revision: PlanShape.revision,
    diagrams: PlanShape.diagrams,
    diagramGaps: PlanShape.diagramGaps,
    confluencePage: PlanShape.confluencePage.optional(),
    approval: PlanShape.approval.optional(),
}).superRefine((plan, context) => {
    assertDiagramSetInvariants(
        [...plan.diagrams, ...plan.diagramGaps],
        context,
        ['diagrams'],
        plan.options.length,
    );
});

export const ExistingTaskAnalysisPageSchema = z.object({
    id: NonEmptyStringSchema.describe('Numeric ID of the page published earlier.'),
    version: z.number().int().min(1).describe(
        'Version of the page as last published; the update writes version + 1.',
    ),
}).strict();

export const PublishTaskAnalysisPageInputSchema = z.object({
    plan: PublishableTaskAnalysisPlanSchema.describe(
        'Task-analysis plan to render: a finalized plan, or the draft content with id and revision.',
    ),
    title: NonEmptyStringSchema.max(255).describe('Page title.'),
    spaceKey: NonEmptyStringSchema.max(255).describe('Key of the space holding the page.'),
    parentPageId: NonEmptyStringSchema.nullable().describe(
        'Page or folder ID to nest a new page under (Confluence Cloud accepts a folder id as the V2 parentId), or null for the space root. Ignored on update.',
    ),
    existingPage: ExistingTaskAnalysisPageSchema.nullable().describe(
        'Page published earlier to update in place, or null to create a new page.',
    ),
}).strict();

export const PublishTaskAnalysisPageResultSchema = z.object({
    pageId: z.string().min(1).describe('Numeric ID of the published page.'),
    version: z.number().int().min(1).describe('Page version after publishing.'),
    url: z.string().min(1).describe('Browser link to the page.'),
    warnings: z.array(z.string()).describe(
        'Diagrams published as source code only or not generated at all, and why. '
        + 'Empty when every planned diagram rendered.',
    ),
}).strict();

export const ValidateMermaidDiagramsInputSchema = z.object({
    diagrams: z.array(z.object({
        key: DiagramKeySchema,
        mermaid: MermaidSourceSchema,
        asciiPreview: z.boolean().default(false).describe(
            'Also return a plain-text rendering for a chat preview. Defaults to false.',
        ),
    }).strict()).max(32).describe('Diagrams to check; keys must be unique.'),
}).strict().superRefine((input, context) => {
    const seen = new Set<string>();
    input.diagrams.forEach(({key}, index) => {
        if (seen.has(key)) {
            context.addIssue({
                code: 'custom',
                message: `Duplicate diagram key "${key}".`,
                path: ['diagrams', index, 'key'],
            });
        }
        seen.add(key);
    });
});

export const ValidateMermaidDiagramsResultSchema = z.object({
    renderer: z.literal('beautiful-mermaid').describe(
        'In-process renderer that checked the diagrams; the same one renders page attachments.',
    ),
    results: z.array(z.object({
        key: z.string().describe('Key of the checked diagram.'),
        ok: z.boolean().describe(
            'True when the diagram renders; false when its header is unsupported, '
            + 'its structure is malformed or the renderer rejects it.',
        ),
        error: z.string().nullable().describe(
            'Why the diagram was rejected, or null when it rendered.',
        ),
        asciiPreview: z.string().nullable().describe(
            'Plain-text rendering of the diagram for a chat preview; null unless requested, '
            + 'rendered and short enough.',
        ),
    }).strict()).describe('One result per input diagram, in input order.'),
}).strict();
