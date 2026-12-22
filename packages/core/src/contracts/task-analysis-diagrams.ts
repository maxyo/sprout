import {defineContract, z} from '@sprout/sdk/package';
import {
    MAX_MERMAID_SOURCE_LENGTH,
    MAX_TASK_ANALYSIS_DIAGRAM_ATTEMPTS,
    MAX_TASK_ANALYSIS_DIAGRAM_ELEMENTS,
    MAX_TASK_ANALYSIS_DIAGRAM_PROPOSALS,
    MAX_TASK_ANALYSIS_DIAGRAMS,
    MAX_TASK_ANALYSIS_DIAGRAMS_PER_OPTION,
    MERMAID_DIALECTS,
    TASK_ANALYSIS_DIAGRAM_CATALOG,
    TASK_ANALYSIS_DIAGRAM_KINDS,
    TASK_ANALYSIS_DIAGRAM_SCOPES,
    taskAnalysisDiagramAllowsScope,
    type TaskAnalysisDiagramKind,
    type TaskAnalysisDiagramScope,
} from '../domain/task-analysis/diagram-catalog';
import {
    TASK_ANALYSIS_DIAGRAM_ATTEMPT_STATE_CONTRACT_ID,
    TASK_ANALYSIS_DIAGRAM_CHECK_RESULT_CONTRACT_ID,
    TASK_ANALYSIS_DIAGRAM_DRAFT_CONTRACT_ID,
    TASK_ANALYSIS_DIAGRAM_PLAN_CONTRACT_ID,
    TASK_ANALYSIS_DIAGRAM_PROPOSAL_CONTRACT_ID,
    TASK_ANALYSIS_DIAGRAM_REQUEST_CONTRACT_ID,
    TASK_ANALYSIS_DIAGRAM_RESULT_CONTRACT_ID,
    TASK_ANALYSIS_DIAGRAM_SET_CONTRACT_ID,
} from '../domain/task-analysis-contract-catalog';
import {assertUnique} from './schema-refinements';

const DIAGRAM_ID_PATTERN = /^(context|component|sequence|state|data|flow|rollout)-(overview|option-[0-9])(-[2-9])?$/;
const ELEMENT_ID_PATTERN = /^[a-z][a-z0-9_]*$/;
const MAX_OPTION_INDEX = 3;

export const TaskAnalysisDiagramKindSchema = z.enum(TASK_ANALYSIS_DIAGRAM_KINDS)
    .describe('Diagram kind from the task-analysis diagram catalog.');
export const TaskAnalysisDiagramScopeSchema = z.enum(TASK_ANALYSIS_DIAGRAM_SCOPES)
    .describe('overview for a diagram about the whole task, option for a diagram about one solution option.');
export const MermaidDialectSchema = z.enum(MERMAID_DIALECTS);
export const TaskAnalysisElementChangeSchema = z.enum(['added', 'changed', 'removed', 'unchanged']);

const DiagramIdSchema = z.string().regex(DIAGRAM_ID_PATTERN, 'must be a catalog diagram id')
    .describe('Deterministic diagram id: <kind>-overview or <kind>-option-<index>, with -<n> for repeats.');
const OptionIndexSchema = z.number().int().min(0).max(MAX_OPTION_INDEX);
const MermaidSourceSchema = z.string().trim().min(1).max(MAX_MERMAID_SOURCE_LENGTH);
const TitleSchema = z.string().trim().min(1).max(200);
const PurposeSchema = z.string().trim().min(1).max(300);
const FocusSchema = z.string().trim().min(1).max(500);
const MessageListSchema = z.array(z.string().trim().min(1).max(2_000)).max(64);

interface ScopedDiagram {
    readonly id: string;
    readonly kind: TaskAnalysisDiagramKind;
    readonly scope: TaskAnalysisDiagramScope;
    readonly optionIndex: number | null;
}

export const TaskAnalysisDiagramSchema = z.object({
    id: DiagramIdSchema,
    kind: TaskAnalysisDiagramKindSchema,
    scope: TaskAnalysisDiagramScopeSchema,
    optionIndex: OptionIndexSchema.nullable()
        .describe('Zero-based option index for an option diagram, null for an overview diagram.'),
    title: TitleSchema.describe('Caption shown above the diagram.'),
    purpose: PurposeSchema.describe('Which question the reader answers with this diagram.'),
    mermaid: MermaidSourceSchema.describe('Mermaid source of the diagram without code fences.'),
    status: z.enum(['rendered', 'code_only'])
        .describe('rendered when the renderer accepted the source; code_only when it failed or no renderer was available.'),
    warnings: MessageListSchema.describe('Unresolved check findings shown next to the diagram.'),
}).strict().superRefine((diagram, context) => assertScoped(diagram, context, []));

export const TaskAnalysisDiagramGapSchema = z.object({
    id: DiagramIdSchema,
    kind: TaskAnalysisDiagramKindSchema,
    scope: TaskAnalysisDiagramScopeSchema,
    optionIndex: OptionIndexSchema.nullable()
        .describe('Zero-based option index for an option diagram, null for an overview diagram.'),
    reason: z.string().trim().min(1).max(4_000).describe('Why the diagram could not be built.'),
}).strict().superRefine((gap, context) => assertScoped(gap, context, []));

export const TaskAnalysisDiagramProposalSchema = defineContract(
    TASK_ANALYSIS_DIAGRAM_PROPOSAL_CONTRACT_ID,
    z.object({
        diagrams: z.array(z.object({
            kind: TaskAnalysisDiagramKindSchema,
            scope: TaskAnalysisDiagramScopeSchema,
            optionIndex: z.number().int().min(0).max(MAX_OPTION_INDEX).nullable()
                .describe('Zero-based option index for an option diagram; null for an overview diagram.'),
            purpose: PurposeSchema
                .describe('Why this diagram helps understand this task: the question the reader answers with it.'),
            focus: FocusSchema
                .describe('What exactly to show and what to leave out.'),
        }).strict()).max(MAX_TASK_ANALYSIS_DIAGRAM_PROPOSALS)
            .describe('Requested diagrams, most important first.'),
        rationale: z.string().trim().min(1).max(4_000)
            .describe('Why this set of diagrams fits the task.'),
    }).strict(),
);

const LimitsSchema = z.object({
    maxNodes: z.number().int().positive().describe('Maximum declared nodes, states, entities or participants.'),
    maxEdges: z.number().int().positive().nullable().describe('Maximum edges or transitions, null when unlimited.'),
    maxParticipants: z.number().int().positive().nullable().describe('Maximum sequence participants, null when not applicable.'),
    maxMessages: z.number().int().positive().nullable().describe('Maximum sequence messages, null when not applicable.'),
    maxGroups: z.number().int().positive().nullable().describe('Maximum subgraphs or phases, null when unlimited.'),
}).strict();

export const TaskAnalysisDiagramSpecSchema = z.object({
    id: DiagramIdSchema,
    kind: TaskAnalysisDiagramKindSchema,
    scope: TaskAnalysisDiagramScopeSchema,
    optionIndex: OptionIndexSchema.nullable()
        .describe('Zero-based option index for an option diagram, null for an overview diagram.'),
    purpose: PurposeSchema.describe('Which question the reader answers with this diagram.'),
    focus: FocusSchema.describe('What exactly to show and what to leave out.'),
    title: TitleSchema.describe('Suggested caption.'),
    dialects: z.array(MermaidDialectSchema).min(1).max(MERMAID_DIALECTS.length)
        .describe('Mermaid dialects allowed for this kind; the first is preferred.'),
    limits: LimitsSchema.describe('Size limits the diagram must respect.'),
}).strict().superRefine((spec, context) => assertScoped(spec, context, []));

export const TaskAnalysisVocabularyEntrySchema = z.object({
    ref: z.string().min(1).max(400)
        .describe('Reference to copy verbatim into elements[].ref, such as component:billing-service.'),
    label: z.string().min(1).max(300).describe('Name of the referenced thing.'),
    change: TaskAnalysisElementChangeSchema.nullable()
        .describe('How the option changes it, null when change does not apply.'),
    description: z.string().min(1).max(4_000).describe('What the referenced thing is.'),
}).strict();

export const TaskAnalysisDiagramRequestSchema = defineContract(
    TASK_ANALYSIS_DIAGRAM_REQUEST_CONTRACT_ID,
    z.object({
        spec: TaskAnalysisDiagramSpecSchema.describe('Which diagram to draw and its limits.'),
        context: z.object({
            goal: z.string().min(1).max(4_000).describe('Outcome the task must achieve.'),
            summary: z.string().min(1).max(4_000).describe('TL;DR of the analysis.'),
            optionTitle: z.string().min(1).max(300).nullable()
                .describe('Title of the option an option diagram describes, null for overview diagrams.'),
            optionApproach: z.string().min(1).max(16_000).nullable()
                .describe('Approach of the option an option diagram describes, null for overview diagrams.'),
            vocabulary: z.array(TaskAnalysisVocabularyEntrySchema).max(256)
                .describe('The only things the diagram may reference.'),
            workItems: z.array(z.object({
                index: z.number().int().min(0).describe('Zero-based work item index; its ref is work-item:<index>.'),
                title: z.string().min(1).max(300).describe('Work item title.'),
                repository: z.string().min(1).max(1_024).describe('Repository the work item lands in.'),
                dependsOnIndices: z.array(z.number().int().min(0)).max(32)
                    .describe('Indices of work items that must finish first.'),
            }).strict()).max(32).nullable()
                .describe('Work items for a rollout diagram, null for other kinds.'),
            decisions: z.array(z.string().min(1).max(8_000)).max(64)
                .describe('Decisions agreed with the requester.'),
        }).strict().describe('What the diagram is about and the vocabulary it may draw.'),
    }).strict(),
);

export const TaskAnalysisDiagramElementSchema = z.object({
    id: z.string().regex(ELEMENT_ID_PATTERN, 'must match [a-z][a-z0-9_]*').max(64)
        .describe('Mermaid id of the node, participant, state or entity.'),
    label: z.string().trim().min(1).max(200).describe('Label drawn for the element.'),
    ref: z.string().min(1).max(400).nullable()
        .describe('Vocabulary ref the element depicts, copied verbatim; null for elements outside the vocabulary.'),
    change: TaskAnalysisElementChangeSchema.nullable()
        .describe('Change marking drawn on the element, null when the element carries none.'),
}).strict();

export const TaskAnalysisDiagramDraftSchema = defineContract(
    TASK_ANALYSIS_DIAGRAM_DRAFT_CONTRACT_ID,
    z.object({
        title: TitleSchema.describe('Caption shown above the diagram.'),
        mermaid: MermaidSourceSchema.describe('Mermaid source of the diagram without code fences.'),
        elements: z.array(TaskAnalysisDiagramElementSchema).max(MAX_TASK_ANALYSIS_DIAGRAM_ELEMENTS)
            .describe('One entry per declared node, participant, state or entity.'),
        notes: z.string().trim().min(1).max(2_000).nullable()
            .describe('Anything the reviewer should know about omissions, or null.'),
    }).strict(),
);

export const TaskAnalysisDiagramCheckErrorSchema = z.object({
    code: z.string().min(1).max(64).describe('Stable finding code.'),
    message: z.string().min(1).max(2_000).describe('What is wrong.'),
    hint: z.string().min(1).max(2_000).describe('How to fix it in the next attempt.'),
}).strict();

export const TaskAnalysisDiagramCheckResultSchema = defineContract(
    TASK_ANALYSIS_DIAGRAM_CHECK_RESULT_CONTRACT_ID,
    z.object({
        ok: z.boolean().describe('True when the diagram passed every check that could run.'),
        errors: z.array(TaskAnalysisDiagramCheckErrorSchema).max(64)
            .describe('Findings the next attempt must fix.'),
        warnings: MessageListSchema.describe('Findings that do not block the diagram.'),
        diagram: TaskAnalysisDiagramSchema.describe('The diagram as it would be published now.'),
    }).strict(),
);

const DiagramAttemptSchema = z.object({
    draft: TaskAnalysisDiagramDraftSchema.describe('The drawn diagram.'),
    check: TaskAnalysisDiagramCheckResultSchema.describe('The check of the drawn diagram.'),
}).strict();

export const TaskAnalysisDiagramAttemptStateSchema = defineContract(
    TASK_ANALYSIS_DIAGRAM_ATTEMPT_STATE_CONTRACT_ID,
    z.object({
        attempt: z.number().int().min(0).max(MAX_TASK_ANALYSIS_DIAGRAM_ATTEMPTS)
            .describe('Number of attempts made so far.'),
        done: z.boolean().describe('True when no further attempt is needed.'),
        last: DiagramAttemptSchema.nullable()
            .describe('The latest draft and its check, the input of the next repair; null before the first attempt.'),
        best: DiagramAttemptSchema.nullable()
            .describe('The best attempt so far: passed first, then rendered, then fewest errors; null before the first attempt.'),
    }).strict().superRefine((state, context) => {
        if ((state.last === null) !== (state.best === null)) {
            context.addIssue({
                code: 'custom',
                message: 'last and best are both set after the first attempt and both null before it',
                path: ['best'],
            });
        }
    }),
);

export const TaskAnalysisDiagramResultSchema = defineContract(
    TASK_ANALYSIS_DIAGRAM_RESULT_CONTRACT_ID,
    z.object({
        diagram: TaskAnalysisDiagramSchema.nullable().describe('The built diagram, null when it failed.'),
        gap: TaskAnalysisDiagramGapSchema.nullable().describe('Why the diagram is missing, null when it was built.'),
    }).strict().superRefine((result, context) => {
        if ((result.diagram === null) === (result.gap === null)) {
            context.addIssue({
                code: 'custom',
                message: 'exactly one of diagram and gap must be set',
                path: ['diagram'],
            });
        }
    }),
);

export const TaskAnalysisDiagramSetSchema = defineContract(
    TASK_ANALYSIS_DIAGRAM_SET_CONTRACT_ID,
    z.object({
        diagrams: z.array(TaskAnalysisDiagramSchema).max(MAX_TASK_ANALYSIS_DIAGRAMS)
            .describe('Diagrams that were built, in page order.'),
        diagramGaps: z.array(TaskAnalysisDiagramGapSchema).max(MAX_TASK_ANALYSIS_DIAGRAMS)
            .describe('Planned diagrams that could not be built, in page order, each with the reason.'),
        warnings: MessageListSchema.describe('Proposal entries the planner dropped or adjusted, and why.'),
    }).strict().superRefine((set, context) => {
        assertDiagramSetInvariants([...set.diagrams, ...set.diagramGaps], context, ['diagrams']);
    }),
);

export const TaskAnalysisDiagramPlanSchema = defineContract(
    TASK_ANALYSIS_DIAGRAM_PLAN_CONTRACT_ID,
    z.object({
        entries: z.array(TaskAnalysisDiagramSpecSchema).min(1).max(MAX_TASK_ANALYSIS_DIAGRAMS)
            .describe('Diagrams to draw, in page order.'),
        requests: z.array(TaskAnalysisDiagramRequestSchema).min(1).max(MAX_TASK_ANALYSIS_DIAGRAMS)
            .describe('One generation request per entry, aligned by position.'),
        warnings: MessageListSchema.describe('Proposal entries that were dropped or adjusted, and why.'),
    }).strict().superRefine((plan, context) => {
        assertDiagramSetInvariants(plan.entries, context, ['entries']);
        if (plan.requests.length !== plan.entries.length) {
            context.addIssue({
                code: 'custom',
                message: 'every entry requires exactly one request',
                path: ['requests'],
            });
        }
        for (const [index, request] of plan.requests.entries()) {
            if (request.spec.id !== plan.entries.at(index)?.id) {
                context.addIssue({
                    code: 'custom',
                    message: 'request spec must match the entry at the same position',
                    path: ['requests', index, 'spec', 'id'],
                });
            }
        }
        if (plan.entries.filter(({kind}) => kind === 'context').length !== 1) {
            context.addIssue({
                code: 'custom',
                message: 'the plan requires exactly one context diagram',
                path: ['entries'],
            });
        }
    }),
);

export type TaskAnalysisElementChange = z.infer<typeof TaskAnalysisElementChangeSchema>;
export type TaskAnalysisDiagram = z.infer<typeof TaskAnalysisDiagramSchema>;
export type TaskAnalysisDiagramGap = z.infer<typeof TaskAnalysisDiagramGapSchema>;
export type TaskAnalysisDiagramProposal = z.infer<typeof TaskAnalysisDiagramProposalSchema>;
export type TaskAnalysisDiagramSpec = z.infer<typeof TaskAnalysisDiagramSpecSchema>;
export type TaskAnalysisVocabularyEntry = z.infer<typeof TaskAnalysisVocabularyEntrySchema>;
export type TaskAnalysisDiagramRequest = z.infer<typeof TaskAnalysisDiagramRequestSchema>;
export type TaskAnalysisDiagramElement = z.infer<typeof TaskAnalysisDiagramElementSchema>;
export type TaskAnalysisDiagramDraft = z.infer<typeof TaskAnalysisDiagramDraftSchema>;
export type TaskAnalysisDiagramCheckError = z.infer<typeof TaskAnalysisDiagramCheckErrorSchema>;
export type TaskAnalysisDiagramCheckResult = z.infer<typeof TaskAnalysisDiagramCheckResultSchema>;
export type TaskAnalysisDiagramAttemptState = z.infer<typeof TaskAnalysisDiagramAttemptStateSchema>;
export type TaskAnalysisDiagramResult = z.infer<typeof TaskAnalysisDiagramResultSchema>;
export type TaskAnalysisDiagramPlan = z.infer<typeof TaskAnalysisDiagramPlanSchema>;
export type TaskAnalysisDiagramSet = z.infer<typeof TaskAnalysisDiagramSetSchema>;

export function taskAnalysisDiagramId(
    kind: TaskAnalysisDiagramKind,
    scope: TaskAnalysisDiagramScope,
    optionIndex: number | null,
    occurrence = 1,
): string {
    const base = scope === 'overview' ? `${kind}-overview` : `${kind}-option-${optionIndex ?? 0}`;
    return occurrence > 1 ? `${base}-${occurrence}` : base;
}

/**
 * Checks the catalog caps that hold for any set of planned, built or missing
 * diagrams. Mandatory kinds are not required here: a failed diagram must be
 * able to degrade into a gap.
 */
export function assertDiagramSetInvariants(
    diagrams: readonly ScopedDiagram[],
    context: z.RefinementCtx,
    path: Array<string | number>,
    optionCount: number | null = null,
): void {
    assertUnique(diagrams.map(({id}) => id), context, path);
    if (diagrams.length > MAX_TASK_ANALYSIS_DIAGRAMS) {
        context.addIssue({
            code: 'custom',
            message: `at most ${MAX_TASK_ANALYSIS_DIAGRAMS} diagrams are allowed`,
            path,
        });
    }
    const perScope = new Map<string, number>();
    const perOption = new Map<number, number>();
    const overviewKinds = new Set(diagrams.filter(({scope}) => scope === 'overview').map(({kind}) => kind));
    for (const [index, diagram] of diagrams.entries()) {
        const scopeKey = diagram.scope === 'overview' ? 'overview' : `option-${diagram.optionIndex ?? 0}`;
        const kindKey = `${diagram.kind}\u0000${scopeKey}`;
        const count = (perScope.get(kindKey) ?? 0) + 1;
        perScope.set(kindKey, count);
        if (count > TASK_ANALYSIS_DIAGRAM_CATALOG[diagram.kind].maxPerScope) {
            context.addIssue({
                code: 'custom',
                message: `too many ${diagram.kind} diagrams in ${scopeKey}`,
                path: [...path, index],
            });
        }
        const baseId = taskAnalysisDiagramId(diagram.kind, diagram.scope, diagram.optionIndex);
        if (diagram.id !== baseId && !new RegExp(`^${baseId}-[2-9]$`).test(diagram.id)) {
            context.addIssue({
                code: 'custom',
                message: `diagram id must be ${baseId} or ${baseId}-<n>`,
                path: [...path, index, 'id'],
            });
        }
        if (diagram.scope === 'option' && diagram.optionIndex !== null) {
            const optionTotal = (perOption.get(diagram.optionIndex) ?? 0) + 1;
            perOption.set(diagram.optionIndex, optionTotal);
            if (optionTotal > MAX_TASK_ANALYSIS_DIAGRAMS_PER_OPTION) {
                context.addIssue({
                    code: 'custom',
                    message: `at most ${MAX_TASK_ANALYSIS_DIAGRAMS_PER_OPTION} diagrams are allowed per option`,
                    path: [...path, index],
                });
            }
            if (overviewKinds.has(diagram.kind)) {
                context.addIssue({
                    code: 'custom',
                    message: `${diagram.kind} is already drawn as an overview diagram`,
                    path: [...path, index],
                });
            }
            if (optionCount !== null && diagram.optionIndex >= optionCount) {
                context.addIssue({
                    code: 'custom',
                    message: `option index ${diagram.optionIndex} does not resolve to an option`,
                    path: [...path, index, 'optionIndex'],
                });
            }
        }
    }
}

function assertScoped(
    diagram: ScopedDiagram,
    context: z.RefinementCtx,
    path: Array<string | number>,
): void {
    if (!taskAnalysisDiagramAllowsScope(diagram.kind, diagram.scope)) {
        context.addIssue({
            code: 'custom',
            message: `${diagram.kind} diagrams are not allowed in ${diagram.scope} scope`,
            path: [...path, 'scope'],
        });
    }
    if ((diagram.scope === 'option') !== (diagram.optionIndex !== null)) {
        context.addIssue({
            code: 'custom',
            message: 'optionIndex is required exactly for option diagrams',
            path: [...path, 'optionIndex'],
        });
    }
    if (!diagram.id.startsWith(`${diagram.kind}-`)) {
        context.addIssue({
            code: 'custom',
            message: 'diagram id must start with its kind',
            path: [...path, 'id'],
        });
    }
}
