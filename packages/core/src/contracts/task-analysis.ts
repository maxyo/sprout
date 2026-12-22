import {createHash} from 'node:crypto';
import {defineContract, z} from '@sprout/sdk/package';
import {
    TASK_ANALYSIS_INPUT_CONTRACT_ID,
    TASK_ANALYSIS_PLAN_CONTRACT_ID,
    TASK_ANALYSIS_PLAN_DRAFT_CONTRACT_ID,
} from '../domain/task-analysis-contract-catalog';
import {
    SemanticIdentifierSchema,
    TaskKeySchema,
    UuidSchema,
} from './core-values';
import {RepositoryTargetSchema, type TaskReference} from './core-task-context';
import {PlanLevelSchema} from './plan-levels';
import {QuestionDraftSchema, hasCycle} from './technical-plan';
import {TaskSchema, type Task} from './task-definition';
import {TaskRfc3339Schema} from './task-contract-shared';
import {assertUnique} from './schema-refinements';
import {
    MAX_TASK_ANALYSIS_DIAGRAMS,
} from '../domain/task-analysis/diagram-catalog';
import {
    TaskAnalysisDiagramGapSchema,
    TaskAnalysisDiagramSchema,
    assertDiagramSetInvariants,
} from './task-analysis-diagrams';

export const MAX_TASK_ANALYSIS_SOURCES = 32;
export const MAX_TASK_ANALYSIS_OPTIONS = 4;
export const MAX_TASK_ANALYSIS_WORK_ITEMS = 32;
export const MAX_TASK_ANALYSIS_CITATIONS = 64;
export const MAX_TASK_ANALYSIS_COMPONENTS = 24;
export const MAX_TASK_ANALYSIS_DATA_CHANGES = 16;
export const MAX_TASK_ANALYSIS_ACTORS = 8;
export const MAX_TASK_ANALYSIS_EXTERNAL_SYSTEMS = 12;

const MAX_TASK_DESCRIPTION_LENGTH = 32_768;
const JIRA_ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/;
const JIRA_PROJECT_KEY_PATTERN = /^[A-Z][A-Z0-9_]*$/;
const CONFLUENCE_ID_PATTERN = /^[1-9][0-9]*$/;

const HttpUrlSchema = z.string().trim().min(1).max(2_048).superRefine((value, context) => {
    let parsed: URL;
    try {
        parsed = new URL(value);
    } catch {
        context.addIssue({code: 'custom', message: 'must be an absolute URL'});
        return;
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        context.addIssue({code: 'custom', message: 'URL must use HTTP or HTTPS'});
    }
    if (parsed.username.length > 0 || parsed.password.length > 0) {
        context.addIssue({code: 'custom', message: 'URL must not contain credentials'});
    }
});

const ConfluencePageIdSchema = z.string().trim().regex(CONFLUENCE_ID_PATTERN, 'must be a numeric Confluence id');

export const TaskAnalysisSourceSchema = z.discriminatedUnion('kind', [
    z.object({
        kind: z.literal('confluence').describe('A Confluence page to read as a planning document.'),
        url: HttpUrlSchema.describe('Link to the Confluence page, as copied from the browser.'),
    }).strict(),
    z.object({
        kind: z.literal('jira').describe('A Jira issue whose description and comments frame the task.'),
        issueKey: z.string().trim().max(255).regex(JIRA_ISSUE_KEY_PATTERN, 'must be a Jira issue key such as PROJ-123')
            .describe('Jira issue key, for example PROJ-123.'),
    }).strict(),
    z.object({
        kind: z.literal('gitlab').describe('A GitLab repository whose code the analysis must research.'),
        repository: z.string().trim().min(1).max(1_024)
            .describe('Repository path as the SCM provider addresses it, for example group/project.'),
        baseRef: z.string().trim().min(1).max(512).nullable().default(null)
            .describe('Branch or tag to research. Null uses the repository default branch.'),
        purpose: z.string().trim().min(1).max(2_000).nullable().default(null)
            .describe('Why this repository matters for the task. Null leaves its role to the research.'),
    }).strict(),
]);

export const TaskAnalysisHandoffSchema = z.enum([
    'none',
    'jira_issues',
    'jira_issues_and_plan',
    'jira_issues_and_develop',
]);

export const TaskAnalysisInputSchema = defineContract(TASK_ANALYSIS_INPUT_CONTRACT_ID, z.object({
    description: z.string().trim().min(1).max(16_000)
        .describe('What needs to be analysed: the problem, the desired outcome and any known constraints.'),
    sources: z.array(TaskAnalysisSourceSchema).min(1).max(MAX_TASK_ANALYSIS_SOURCES)
        .describe('Confluence pages, Jira issues and GitLab repositories the analysis is grounded in.'),
    space: z.string().trim().min(1).max(255)
        .describe('Key of the Confluence space where the analysis page is published.'),
    parentPageId: ConfluencePageIdSchema.nullable().default(null)
        .describe('Confluence page or folder the analysis page is created under; a folder id is the number after /folder/ in its URL. Null publishes at the space root.'),
    handoff: TaskAnalysisHandoffSchema.default('none')
        .describe('What happens after approval: nothing, Jira issues only, Jira issues with technical plans, or Jira issues with plans and development.'),
    jiraProjectKey: z.string().trim().min(1).max(255).regex(JIRA_PROJECT_KEY_PATTERN, 'must be a Jira project key')
        .nullable()
        .default(null)
        .describe('Jira project that receives the created issues. Required for every handoff except none.'),
}).strict().superRefine((input, context) => {
    assertUnique(input.sources.map(sourceIdentity), context, ['sources']);
    if (input.handoff !== 'none' && input.jiraProjectKey === null) {
        context.addIssue({
            code: 'custom',
            message: 'a Jira handoff requires jiraProjectKey',
            path: ['jiraProjectKey'],
        });
    }
}));

const VocabularyNameSchema = z.string().trim().min(1).max(120);

const LandscapePartySchema = z.object({
    name: VocabularyNameSchema.describe('Short unique name used to reference this party in diagrams.'),
    description: z.string().trim().min(1).max(2_000).describe('Who or what this is and how it relates to the system.'),
}).strict();

export const TaskAnalysisLandscapeSchema = z.object({
    system: LandscapePartySchema.describe('The system the task changes, as one black box.'),
    actors: z.array(LandscapePartySchema).max(MAX_TASK_ANALYSIS_ACTORS)
        .describe('People or roles that use the system. Use [] when nobody interacts with it directly.'),
    externalSystems: z.array(LandscapePartySchema).max(MAX_TASK_ANALYSIS_EXTERNAL_SYSTEMS)
        .describe('Neighbouring systems the system talks to. Use [] when there are none.'),
}).strict();

export const TaskAnalysisComponentTypeSchema = z.enum([
    'service',
    'module',
    'library',
    'datastore',
    'queue',
    'ui',
    'job',
    'external',
]);

export const TaskAnalysisComponentChangeSchema = z.enum(['added', 'changed', 'removed', 'unchanged']);

export const TaskAnalysisComponentSchema = z.object({
    name: VocabularyNameSchema.describe('Short unique name of the component within the option.'),
    type: TaskAnalysisComponentTypeSchema.describe('What kind of building block the component is.'),
    change: TaskAnalysisComponentChangeSchema
        .describe('What the option does to the component; unchanged for context the diagrams need.'),
    repository: z.string().trim().min(1).max(1_024).nullable()
        .describe('Repository that holds the component, or null when it is not in a researched repository.'),
    responsibility: z.string().trim().min(1).max(2_000)
        .describe('What the component does in this option.'),
}).strict();

export const TaskAnalysisDataChangeSchema = z.object({
    entity: VocabularyNameSchema.describe('Name of the entity, table or contract type.'),
    change: z.enum(['added', 'changed', 'removed']).describe('What the option does to the entity.'),
    description: z.string().trim().min(1).max(2_000)
        .describe('Which fields, relations or constraints change and why.'),
}).strict();

const CitationDraftSchema = z.object({
    kind: z.enum(['confluence', 'jira', 'repository', 'other'])
        .describe('Which kind of source the evidence comes from.'),
    title: z.string().trim().min(1).max(300)
        .describe('Human-readable name of the source: page title, issue key with summary, or file path.'),
    url: HttpUrlSchema.nullable()
        .describe('Link that opens the source, or null when it has no addressable URL.'),
    locator: z.string().trim().min(1).max(1_024).nullable()
        .describe('Where inside the source the evidence sits, such as path:line, a section heading or a comment id; null when the whole source applies.'),
}).strict();

const CitationIndexSchema = z.number().int().min(0).max(MAX_TASK_ANALYSIS_CITATIONS - 1);

const ContextFactDraftSchema = z.object({
    statement: z.string().trim().min(1).max(4_000)
        .describe('One established fact about the current state that the options depend on.'),
    citationIndices: z.array(CitationIndexSchema).min(1).max(MAX_TASK_ANALYSIS_CITATIONS)
        .describe('Zero-based indices into citations that support the fact. At least one is required.'),
}).strict();

const InterviewDecisionDraftSchema = z.object({
    question: z.string().trim().min(1).max(2_000)
        .describe('The question settled with the requester.'),
    decision: z.string().trim().min(1).max(4_000)
        .describe('What was decided, stated so an implementer can act on it.'),
    rationale: z.string().trim().min(1).max(4_000)
        .describe('Why it was decided this way, in the requester\'s terms where possible.'),
}).strict();

const OptionRiskDraftSchema = z.object({
    description: z.string().trim().min(1).max(4_000)
        .describe('The concrete failure mode this option can produce, not a generic concern.'),
    likelihood: PlanLevelSchema.describe('How likely the failure is if this option is chosen.'),
    impact: PlanLevelSchema.describe('How damaging the failure is if it happens.'),
    mitigation: z.string().trim().min(1).max(4_000)
        .describe('What the option would do to reduce the risk.'),
}).strict();

const AnalysisTextListSchema = z.array(z.string().trim().min(1).max(2_000)).max(16);

const SolutionOptionDraftSchema = z.object({
    title: z.string().trim().min(1).max(300)
        .describe('Short name that distinguishes this option from the others.'),
    approach: z.string().trim().min(1).max(16_000)
        .describe('How the option solves the task, grounded in the researched code and documents.'),
    pros: AnalysisTextListSchema.min(1)
        .describe('Concrete advantages of this option over the alternatives.'),
    cons: AnalysisTextListSchema.min(1)
        .describe('Concrete drawbacks and costs of this option.'),
    effort: PlanLevelSchema
        .describe('Relative implementation effort compared with the other options.'),
    risks: z.array(OptionRiskDraftSchema).max(16)
        .describe('Specific risks of this option. Use [] only when none apply.'),
    components: z.array(TaskAnalysisComponentSchema).min(1).max(MAX_TASK_ANALYSIS_COMPONENTS)
        .describe('Components the option adds, changes or removes, plus unchanged neighbours the diagrams need.'),
    dataChanges: z.array(TaskAnalysisDataChangeSchema).max(MAX_TASK_ANALYSIS_DATA_CHANGES)
        .describe('Entities, tables or contract types the option changes. Use [] when the data model stays the same.'),
}).strict();

const WorkItemIndexSchema = z.number().int().min(0).max(MAX_TASK_ANALYSIS_WORK_ITEMS - 1);

const WorkItemAcceptanceCriterionDraftSchema = z.object({
    description: z.string().trim().min(1).max(4_000)
        .describe('Observable condition that proves the work item is done.'),
    verification: z.string().trim().min(1).max(4_000).nullable()
        .describe('How to check the condition, or null when the description already says it.'),
}).strict();

const WorkItemDraftSchema = z.object({
    title: z.string().trim().min(1).max(300)
        .describe('Short imperative name of the work item; becomes the issue summary.'),
    description: z.string().trim().min(1).max(16_000)
        .describe('What to change and why, specific enough to plan without rereading the analysis.'),
    repository: z.string().trim().min(1).max(1_024)
        .describe('The single repository this work item lands in, as the SCM provider addresses it. Split work that spans repositories into separate items.'),
    acceptanceCriteria: z.array(WorkItemAcceptanceCriterionDraftSchema).min(1).max(32)
        .describe('Conditions that must all hold for the work item to be accepted.'),
    requirements: z.array(z.string().trim().min(1).max(4_000)).max(32)
        .describe('Functional or technical requirements the implementation must meet. Use [] when the criteria cover them.'),
    constraints: z.array(z.string().trim().min(1).max(4_000)).max(32)
        .describe('Limits the implementation must respect, such as compatibility or forbidden approaches. Use [] when there are none.'),
    dependsOnIndices: z.array(WorkItemIndexSchema).max(MAX_TASK_ANALYSIS_WORK_ITEMS)
        .describe('Zero-based indices of work items that must be finished first. Must stay acyclic; use [] for an independent item.'),
    steps: z.array(z.string().trim().min(1).max(2_000)).min(1).max(32)
        .describe('Ordered high-level implementation steps for this work item.'),
}).strict();

const TaskAnalysisPlanDraftShape = {
    summary: z.string().trim().min(1).max(4_000)
        .describe('TL;DR of the analysis and the recommendation, readable on its own.'),
    goal: z.string().trim().min(1).max(4_000)
        .describe('The outcome the task must achieve, independent of any option.'),
    landscape: TaskAnalysisLandscapeSchema
        .describe('The system, its users and its neighbouring systems, shared by every option.'),
    context: z.array(ContextFactDraftSchema).min(1).max(32)
        .describe('Established facts about the current state, each backed by citations.'),
    citations: z.array(CitationDraftSchema).min(1).max(MAX_TASK_ANALYSIS_CITATIONS)
        .describe('Sources the analysis relies on. Other fields refer to them by zero-based index.'),
    assumptions: z.array(z.string().trim().min(1).max(2_000)).max(32)
        .describe('Assumptions made where sources were silent. Use [] when nothing was assumed.'),
    openQuestions: z.array(QuestionDraftSchema).max(32)
        .describe('Questions the analysis could not resolve. Use [] when nothing is unresolved.'),
    decisions: z.array(InterviewDecisionDraftSchema).max(64)
        .describe('Decisions agreed with the requester during the interview. Use [] when there was none.'),
    options: z.array(SolutionOptionDraftSchema).min(2).max(MAX_TASK_ANALYSIS_OPTIONS)
        .describe('Two to four genuinely different solution options.'),
    recommendedOptionIndex: z.number().int().min(0).max(MAX_TASK_ANALYSIS_OPTIONS - 1)
        .describe('Zero-based index of the recommended option.'),
    recommendationRationale: z.string().trim().min(1).max(8_000)
        .describe('Why the recommended option beats the others for this task.'),
    workItems: z.array(WorkItemDraftSchema).min(1).max(MAX_TASK_ANALYSIS_WORK_ITEMS)
        .describe('Work items that implement the recommended option, each in exactly one repository.'),
} as const;

const TaskAnalysisPlanDraftObjectSchema = z.object(TaskAnalysisPlanDraftShape).strict();

type TaskAnalysisPlanDraftContent = z.infer<typeof TaskAnalysisPlanDraftObjectSchema>;

/**
 * The analyst's semantic output. Cross-references are draft indices, and every
 * property is required because the contract becomes a strict structured-output
 * schema.
 */
export const TaskAnalysisPlanDraftSchema = defineContract(
    TASK_ANALYSIS_PLAN_DRAFT_CONTRACT_ID,
    TaskAnalysisPlanDraftObjectSchema.superRefine(assertDraftConsistent),
);

export const TaskAnalysisApprovalStatusSchema = z.enum(['draft', 'approved', 'aborted']);

const TaskAnalysisApprovalSchema = z.object({
    status: TaskAnalysisApprovalStatusSchema
        .describe('"draft" until someone decides; "approved" admits handoff; "aborted" ends the analysis without one.'),
    decidedBy: z.string().trim().min(1).max(256).nullable()
        .describe('Who took the decision, non-null exactly when the status is not "draft".'),
    decidedAt: TaskRfc3339Schema.nullable()
        .describe('When the decision was taken, non-null exactly when the status is not "draft".'),
}).strict().superRefine((approval, context) => {
    const decided = approval.status !== 'draft';
    if (decided !== (approval.decidedBy !== null)) {
        context.addIssue({
            code: 'custom',
            message: 'decidedBy is required exactly for a decided approval',
            path: ['decidedBy'],
        });
    }
    if (decided !== (approval.decidedAt !== null)) {
        context.addIssue({
            code: 'custom',
            message: 'decidedAt is required exactly for a decided approval',
            path: ['decidedAt'],
        });
    }
});

const ConfluencePublicationSchema = z.object({
    id: ConfluencePageIdSchema.describe('Confluence page id.'),
    version: z.number().int().positive().describe('Confluence page version that holds this revision.'),
    url: HttpUrlSchema.describe('Link that opens the published page.'),
}).strict();

export const TaskAnalysisPlanSchema = defineContract(TASK_ANALYSIS_PLAN_CONTRACT_ID, z.object({
    id: UuidSchema.describe('Stable id of the analysis, shared by all its revisions.'),
    revision: z.number().int().positive().describe('Revision number, starting at 1 and growing with every published edit.'),
    ...TaskAnalysisPlanDraftShape,
    diagrams: z.array(TaskAnalysisDiagramSchema).max(MAX_TASK_ANALYSIS_DIAGRAMS)
        .describe('Diagrams built for the analysis, in page order.'),
    diagramGaps: z.array(TaskAnalysisDiagramGapSchema).max(MAX_TASK_ANALYSIS_DIAGRAMS)
        .describe('Planned diagrams that could not be built, and why.'),
    confluencePage: ConfluencePublicationSchema
        .describe('The Confluence page this revision is published on.'),
    approval: TaskAnalysisApprovalSchema
        .describe('Whether the analysis may be handed off, and who decided it.'),
}).strict().superRefine((plan, context) => {
    assertDraftConsistent(plan, context);
    assertDiagramSetInvariants([...plan.diagrams, ...plan.diagramGaps], context, ['diagrams'], plan.options.length);
}));

export type TaskAnalysisSource = z.infer<typeof TaskAnalysisSourceSchema>;
export type TaskAnalysisHandoff = z.infer<typeof TaskAnalysisHandoffSchema>;
export type TaskAnalysisInput = z.infer<typeof TaskAnalysisInputSchema>;
export type TaskAnalysisPlanDraft = z.infer<typeof TaskAnalysisPlanDraftSchema>;
export type TaskAnalysisPlan = z.infer<typeof TaskAnalysisPlanSchema>;
export type TaskAnalysisWorkItem = TaskAnalysisPlanDraft['workItems'][number];
export type TaskAnalysisOption = TaskAnalysisPlanDraft['options'][number];
export type TaskAnalysisLandscape = z.infer<typeof TaskAnalysisLandscapeSchema>;
export type TaskAnalysisComponent = z.infer<typeof TaskAnalysisComponentSchema>;
export type TaskAnalysisComponentChange = z.infer<typeof TaskAnalysisComponentChangeSchema>;
export type TaskAnalysisDataChange = z.infer<typeof TaskAnalysisDataChangeSchema>;

export function affectedComponents(option: Pick<TaskAnalysisOption, 'components'>): string[] {
    return option.components.filter(({change}) => change !== 'unchanged').map(({name}) => name);
}
export type TaskAnalysisApprovalStatus = z.infer<typeof TaskAnalysisApprovalStatusSchema>;

function sourceIdentity(source: TaskAnalysisSource): string {
    switch (source.kind) {
        case 'confluence':
            return `confluence\u0000${source.url}`;
        case 'jira':
            return `jira\u0000${source.issueKey}`;
        case 'gitlab':
            return `gitlab\u0000${source.repository}\u0000${source.baseRef ?? ''}`;
    }
}

function assertDraftConsistent(
    draft: TaskAnalysisPlanDraftContent,
    context: z.RefinementCtx,
): void {
    const citationCount = draft.citations.length;
    for (const [index, fact] of draft.context.entries()) {
        for (const [position, citationIndex] of fact.citationIndices.entries()) {
            if (citationIndex >= citationCount) {
                context.addIssue({
                    code: 'custom',
                    message: `citation index ${citationIndex} does not resolve to a citation`,
                    path: ['context', index, 'citationIndices', position],
                });
            }
        }
    }
    if (draft.recommendedOptionIndex >= draft.options.length) {
        context.addIssue({
            code: 'custom',
            message: `option index ${draft.recommendedOptionIndex} does not resolve to an option`,
            path: ['recommendedOptionIndex'],
        });
    }
    assertUnique(draft.options.map(({title}) => title.toLowerCase()), context, ['options']);
    assertLandscapeAndComponents(draft, context);
    assertWorkItemDependenciesResolve(draft.workItems, context);
}

function assertLandscapeAndComponents(
    draft: TaskAnalysisPlanDraftContent,
    context: z.RefinementCtx,
): void {
    const {system, actors, externalSystems} = draft.landscape;
    const landscapeNames = [system, ...actors, ...externalSystems].map(({name}) => name.toLowerCase());
    assertUnique(landscapeNames, context, ['landscape']);
    const reserved = new Set(landscapeNames);
    for (const [index, option] of draft.options.entries()) {
        const path = ['options', index];
        if (!option.components.some(({change}) => change !== 'unchanged')) {
            context.addIssue({
                code: 'custom',
                message: 'every option must add, change or remove at least one component',
                path: [...path, 'components'],
            });
        }
        assertUnique(option.components.map(({name}) => name.toLowerCase()), context, [...path, 'components']);
        for (const [position, component] of option.components.entries()) {
            if (reserved.has(component.name.toLowerCase())) {
                context.addIssue({
                    code: 'custom',
                    message: `component "${component.name}" collides with a landscape name`,
                    path: [...path, 'components', position, 'name'],
                });
            }
        }
        assertUnique(option.dataChanges.map(({entity}) => entity.toLowerCase()), context, [...path, 'dataChanges']);
    }
}

function assertWorkItemDependenciesResolve(
    workItems: TaskAnalysisPlanDraftContent['workItems'],
    context: z.RefinementCtx,
): void {
    for (const [index, item] of workItems.entries()) {
        const path = ['workItems', index, 'dependsOnIndices'];
        assertUnique(item.dependsOnIndices.map(String), context, path);
        for (const [position, dependency] of item.dependsOnIndices.entries()) {
            if (dependency >= workItems.length) {
                context.addIssue({
                    code: 'custom',
                    message: `work item index ${dependency} does not resolve to a work item`,
                    path: [...path, position],
                });
            } else if (dependency === index) {
                context.addIssue({
                    code: 'custom',
                    message: 'a work item cannot depend on itself',
                    path: [...path, position],
                });
            }
        }
    }
    const edges = workItems.map((item, index) =>
        item.dependsOnIndices.filter((dependency) => dependency < workItems.length && dependency !== index));
    if (hasCycle(edges)) {
        context.addIssue({
            code: 'custom',
            message: 'work item dependencies must form a directed acyclic graph',
            path: ['workItems'],
        });
    }
}

const WorkItemTaskRequestSchema = z.object({
    plan: TaskAnalysisPlanSchema,
    workItemIndex: WorkItemIndexSchema,
    taskKey: TaskKeySchema,
    dependencyTaskKeys: z.array(TaskKeySchema.nullable()).max(MAX_TASK_ANALYSIS_WORK_ITEMS),
    target: RepositoryTargetSchema.nullable(),
    decisionEvidence: z.object({
        runId: UuidSchema,
        workflowName: SemanticIdentifierSchema,
        observedAt: TaskRfc3339Schema,
    }).strict().nullable(),
}).strict();

export type WorkItemTaskRequest = z.input<typeof WorkItemTaskRequestSchema>;

/**
 * Maps one finalized work item onto `sprout://contracts/task`. Identifiers are
 * derived deterministically from the analysis id, so repeated mapping yields
 * the same task. `dependencyTaskKeys` is aligned with `plan.workItems`; a
 * dependency whose key is null is kept as text in the description. Decisions
 * become task decisions only when `decisionEvidence` names the analysis run
 * that recorded them; otherwise they are kept as text as well.
 */
export function workItemToTask(request: WorkItemTaskRequest): Task {
    const {
        plan,
        workItemIndex,
        taskKey,
        dependencyTaskKeys,
        target,
        decisionEvidence,
    } = WorkItemTaskRequestSchema.parse(request);
    const item = plan.workItems.at(workItemIndex);
    if (item === undefined) {
        throw new Error(`work item index ${workItemIndex} does not resolve to a work item`);
    }
    const id = (...parts: Array<string | number>): string =>
        deterministicUuid([plan.id, workItemIndex, ...parts].join('\u0000'));

    const unresolvedDependencies: string[] = [];
    const dependencies: Task['dependencies'] = [];
    for (const dependency of item.dependsOnIndices) {
        const key = dependencyTaskKeys.at(dependency) ?? null;
        if (key === null || key === taskKey) {
            unresolvedDependencies.push(plan.workItems[dependency].title);
            continue;
        }
        if (!dependencies.some((entry) => entry.taskKey === key)) {
            dependencies.push({taskKey: key, relation: 'blocked_by'});
        }
    }

    const references: TaskReference[] = [{
        id: id('reference', 'confluence-page'),
        kind: 'url',
        url: plan.confluencePage.url,
    }];
    const unlinkedSources: string[] = [];
    for (const [index, citation] of plan.citations.entries()) {
        const label = citation.locator === null ? citation.title : `${citation.title} (${citation.locator})`;
        if (
            citation.url !== null
            && citation.url.startsWith('https://')
            && !references.some((reference) => reference.kind === 'url' && reference.url === citation.url)
        ) {
            references.push({id: id('reference', index), kind: 'url', url: citation.url});
        } else if (citation.url === null || !citation.url.startsWith('https://')) {
            unlinkedSources.push(citation.url === null ? label : `${label}: ${citation.url}`);
        }
    }

    const decisions: Task['decisions'] = decisionEvidence === null
        ? []
        : plan.decisions.map((decision, index) => ({
            id: id('decision', index),
            decision: decision.decision,
            rationale: decision.rationale,
            evidences: [{
                id: id('decision-evidence', index),
                source: {
                    kind: 'workflow_run',
                    runId: decisionEvidence.runId,
                    workflowName: decisionEvidence.workflowName,
                    resultPath: `/decisions/${index}`,
                },
                summary: truncate(`Agreed during the analysis interview: ${decision.question}`, 2_000),
                observedAt: decisionEvidence.observedAt,
            }],
        }));

    const sections = [
        item.description,
        numberedSection('Steps', item.steps),
        decisionEvidence === null
            ? numberedSection('Decisions', plan.decisions.map((decision) =>
                `${decision.question} — ${decision.decision} (${decision.rationale})`))
            : null,
        numberedSection('Depends on', unresolvedDependencies),
        numberedSection('Sources', unlinkedSources),
        `Analysis: ${plan.confluencePage.url} (revision ${plan.revision})`,
    ].filter((section): section is string => section !== null);

    return TaskSchema.parse({
        key: taskKey,
        title: item.title,
        description: truncate(sections.join('\n\n'), MAX_TASK_DESCRIPTION_LENGTH),
        target,
        acceptanceCriteria: item.acceptanceCriteria.map((criterion, index) => ({
            id: id('acceptance-criterion', index),
            description: criterion.description,
            ...(criterion.verification === null ? {} : {verification: criterion.verification}),
        })),
        requirements: item.requirements.map((text, index) => ({id: id('requirement', index), text})),
        constraints: [
            {id: id('constraint', 'repository'), text: truncate(`Changes land only in repository ${item.repository}.`, 4_000)},
            ...item.constraints.map((text, index) => ({id: id('constraint', index), text})),
        ],
        decisions,
        dependencies,
        references,
        artifacts: [],
        openQuestions: [],
    });
}

function numberedSection(heading: string, lines: readonly string[]): string | null {
    if (lines.length === 0) return null;
    return [`${heading}:`, ...lines.map((line, index) => `${index + 1}. ${line}`)].join('\n');
}

function truncate(value: string, limit: number): string {
    return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;
}

function deterministicUuid(seed: string): string {
    const bytes = createHash('sha256').update(seed, 'utf8').digest().subarray(0, 16);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = bytes.toString('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
