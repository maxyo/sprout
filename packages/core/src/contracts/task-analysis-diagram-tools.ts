import {z} from '@sprout/sdk/package';
import {TaskAnalysisPlanDraftSchema} from './task-analysis';
import {
    TaskAnalysisDiagramDraftSchema,
    TaskAnalysisDiagramProposalSchema,
    TaskAnalysisDiagramRequestSchema,
} from './task-analysis-diagrams';

export const PlanTaskAnalysisDiagramsInputSchema = z.object({
    draft: TaskAnalysisPlanDraftSchema.describe('The analysis draft whose options and work items the diagrams describe.'),
    proposal: TaskAnalysisDiagramProposalSchema.describe('The diagram planner\'s proposal.'),
}).strict();

export const TaskAnalysisDiagramSyntaxSchema = z.object({
    ok: z.boolean().nullable()
        .describe('Renderer verdict: true when it rendered, false when it rejected the source, null when no renderer was available.'),
    error: z.string().max(4_000).nullable()
        .describe('Renderer error for a rejected source, otherwise null.'),
}).strict();

export const CheckTaskAnalysisDiagramInputSchema = z.object({
    request: TaskAnalysisDiagramRequestSchema.describe('The request the diagram was drawn for.'),
    draft: TaskAnalysisDiagramDraftSchema.describe('The drawn diagram.'),
    syntax: TaskAnalysisDiagramSyntaxSchema.describe('Result of rendering the draft.'),
}).strict();

export type PlanTaskAnalysisDiagramsInput = z.infer<typeof PlanTaskAnalysisDiagramsInputSchema>;
export type CheckTaskAnalysisDiagramInput = z.infer<typeof CheckTaskAnalysisDiagramInputSchema>;
