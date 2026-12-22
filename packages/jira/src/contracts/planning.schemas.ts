import type {
    ImplementationStageResult,
    Task,
    TaskSourceVersionGuardSchema,
    TechnicalPlan,
} from '@sprout/core/contracts';
import type {
    PlanningRepositoryContextSchema,
} from '@sprout/scm/contracts';
import type {
    PlanningDocumentSetSchema,
} from '@sprout/confluence/contracts';
import {MutationReportSchema} from '@sprout/sdk';
import {ScmLocalCheckReportSchema} from '@sprout/scm/contracts';
import type {ReviewResult} from '@sprout/scm/contracts';
import {contractRef, defineContract, z} from '@sprout/sdk/package';

type TaskSourceVersionGuard = z.infer<typeof TaskSourceVersionGuardSchema>;
type PlanningRepositoryContext = z.infer<typeof PlanningRepositoryContextSchema>;
type PlanningDocumentSet = z.infer<typeof PlanningDocumentSetSchema>;

/**
 * Contracts for planning one Jira issue. The issue is the source of truth for
 * the task itself: nothing here may invent a field the ticket does not state,
 * and the only thing written back is the rendered plan block.
 */

export const ObserveIssueInputSchema = z.object({
    issueKey: z.string().trim().min(1).max(255)
        .describe('The Jira issue to read, for example PROJ-123.'),
}).strict();

export const RelatedSourceKindSchema = z.enum(['confluence', 'repository', 'web'])
    .describe('Which kind of source the link points at, derived from the URL shape.');

/**
 * A document or repository the issue points at. The kind is derived from the
 * link itself, never guessed: a URL that matches no known shape stays `web`.
 */
export const RelatedSourceSchema = z.object({
    kind: RelatedSourceKindSchema,
    title: z.string().trim().min(1).max(1_024)
        .describe('Link title as the issue states it, falling back to the URL.'),
    url: z.string().trim().min(1).max(2_048)
        .describe('The link exactly as the issue carries it.'),
}).strict();

/**
 * What the issue does not state. A planner can work around a declared gap but
 * not around an invented answer, so an absent acceptance criterion is reported
 * here rather than synthesised into the task.
 *
 * `no_reporter` is informational only: a ticket nobody is named on is still a
 * ticket that can be planned.
 */
export const TaskGapSchema = z.enum([
    'no_description',
    'no_acceptance_criteria',
    'no_reporter',
]).describe('One thing the issue does not state that a planner would want.');

/**
 * The Jira issue property Sprout stores the machine-readable plan under.
 *
 * The description block is for people: it is prose, it is truncated, and a
 * reader may edit it. The property is for the next run — it round-trips the
 * exact `technical-plan` value, so `jira-develop` can reuse a plan instead of
 * paying for a second planning pass. Neither is derived from the other, and
 * only the task digest decides whether the stored plan still applies.
 */
export const JIRA_STORED_PLAN_PROPERTY = 'sprout.technical-plan';

/**
 * The plan as the issue carries it, machine-readable.
 *
 * `repository` and `baseRef` travel with the plan because a plan is only
 * implementable against the source it was written for, and the description
 * block states neither.
 */
export const JiraStoredPlanSchema = defineContract(
    'sprout://contracts/jira-stored-plan',
    z.object({
        version: z.union([z.literal(1), z.literal(2)])
            .describe('Version 1 is legacy display-only; version 2 binds normalized requirements.'),
        task: contractRef<Task>('sprout://contracts/task').optional()
            .describe('The normalized task implemented by version 2 plans.'),
        normalizationVersion: z.literal(1).optional()
            .describe('Version of the task normalization contract.'),
        sourceHash: z.string().regex(/^sha256:[0-9a-f]{64}$/u).optional()
            .describe('Digest of the authored Jira task observed before normalization.'),
        repository: z.string().trim().min(1).max(1_024)
            .describe('Repository the plan was written for, as the SCM provider addresses it.'),
        baseRef: z.string().trim().min(1).max(512).nullable()
            .describe('Branch the plan was written against. Null means the default branch.'),
        plan: contractRef<TechnicalPlan>('sprout://contracts/technical-plan')
            .describe('The exact plan value, including the approval decision it carries.'),
    }).strict(),
);

type JiraStoredPlan = z.infer<typeof JiraStoredPlanSchema>;

/**
 * Whether a person changed the plan block in the issue description, and what
 * they changed.
 *
 * The block is prose a reader may edit, and until now such an edit was simply
 * lost: only the property decides what gets implemented. Reporting the edit as
 * a diff is what lets it be taken seriously without ever parsing prose back
 * into a plan — the diff is model input for one small interpreter, and the
 * planner is then re-run with the inputs it extracted.
 *
 * The comparison is on normalised text, so re-wrapping a paragraph in the Jira
 * editor is not an edit. `edited` is false when the issue carries no stored
 * plan and when the description carries no block: nothing can be said about a
 * plan whose published form is not there to compare against.
 */
export const JiraStoredPlanEditsSchema = z.object({
    edited: z.boolean()
        .describe(
            'True only when the published plan block says something other than what the '
            + 'stored plan renders to, ignoring whitespace and blank lines.',
        ),
    diff: z.string().max(12_288)
        .describe(
            'Unified-style line diff from the rendered stored plan to the block as the '
            + 'description carries it now, cut at 12 000 characters with the cut declared. '
            + 'Empty string when nothing was edited.',
        ),
}).strict();

export const ObserveIssueOutputSchema = defineContract(
    'sprout://contracts/jira-issue-observation',
    z.object({
        task: contractRef<Task>('sprout://contracts/task')
            .describe('The issue normalised as a provider-neutral planning task.'),
        guard: contractRef<TaskSourceVersionGuard>('sprout://contracts/task-source-version-guard')
            .describe('Exact snapshot identity of the issue at the moment it was read.'),
        relatedSources: z.array(RelatedSourceSchema).max(64)
            .describe('Documents and repositories the issue links or mentions.'),
        gaps: z.array(TaskGapSchema).max(8)
            .describe('What the issue does not state. Empty when it states everything.'),
        issueUrl: z.string().trim().max(2_048)
            .describe('Browse URL of the issue, or an empty string when Jira reported none.'),
        slug: z.string().trim().min(1).max(48)
            .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u)
            .describe(
                'Branch-safe slug derived from the issue summary, falling back to the issue '
                + 'key when the summary carries no ASCII word characters.',
            ),
        storedPlan: z.union([
            contractRef<JiraStoredPlan>('sprout://contracts/jira-stored-plan'),
            z.null(),
        ]).describe(
            'The machine-readable plan the issue already carries, or null when it carries '
            + 'none, carries one that no longer validates, or carries one written for a '
            + 'different task.',
        ),
        storedPlanEdits: JiraStoredPlanEditsSchema
            .describe(
                'What a person changed by hand in the published plan block, relative to '
                + 'the stored plan the issue carries.',
            ),
    }).strict(),
);

/**
 * The new inputs a planner has to honour, extracted from one human edit to a
 * published plan.
 *
 * This is deliberately *not* a plan. Reading an edited block back as a plan
 * would mean parsing prose into a contract nobody validated; instead the edit
 * is reduced to the intent behind it, and planning runs again from the task
 * plus these inputs. Every field is required, because an agent output contract
 * admits no optional property: nothing to say is an empty string or an empty
 * list.
 */
export const JiraPlanEditInputsSchema = defineContract(
    'sprout://contracts/jira-plan-edit-inputs',
    z.object({
        summary: z.string().max(2_000)
            .describe(
                'One or two sentences saying what the person changed and why, paraphrased. '
                + 'Empty string when the edit carries no intent at all.',
            ),
        requirements: z.array(z.string().trim().min(1).max(1_000)).max(16)
            .describe(
                'What the new plan must do that the previous one did not: added and '
                + 'rewritten steps, restated as requirements the planner has to honour.',
            ),
        constraints: z.array(z.string().trim().min(1).max(1_000)).max(16)
            .describe(
                'Limits the new plan must respect, such as a note not to touch something '
                + 'or to keep an approach the person named.',
            ),
        removedIntent: z.array(z.string().trim().min(1).max(1_000)).max(16)
            .describe(
                'What the person deleted from the plan and therefore does not want done.',
            ),
    }).strict(),
);

/**
 * The repository the planned work lands in, as intake established it.
 *
 * `evidence` is prose rather than a structured citation because the useful
 * content is the reasoning — which mention led here and what confirmed the
 * repository actually exists — and a caller-supplied repository needs no
 * citation at all, only a sentence saying so.
 */
export const JiraIntakePrimaryRepositorySchema = z.object({
    repository: z.string().trim().min(1).max(1_024)
        .describe('Repository the work lands in, exactly as the SCM provider addresses it.'),
    baseRef: z.string().trim().min(1).max(512).nullable()
        .describe('Branch to plan against. Null uses the repository default branch.'),
    evidence: z.string().max(4_000)
        .describe(
            'Where this repository was confirmed and why it is the right one. Empty string '
            + 'when the caller supplied it and nothing had to be established.',
        ),
}).strict();

/**
 * One thing intake could not resolve from Jira, Confluence or GitLab. A
 * blocking item is one the plan cannot responsibly be written without.
 */
export const JiraIntakeMissingInformationSchema = z.object({
    question: z.string().trim().min(1).max(2_000)
        .describe('What is missing, phrased as a question someone can answer.'),
    blocking: z.boolean()
        .describe('True when a plan written without the answer would be a guess.'),
}).strict();

/**
 * Everything the planner needs about one Jira issue that the issue itself does
 * not carry: which repositories the work touches, which linked documents were
 * readable, and what nobody could answer.
 *
 * The task is deliberately absent. `observe_jira_issue` already normalises the
 * issue into the core task contract, and routing that value back through a
 * model would let it drift from the snapshot the source guard is taken over.
 */
export const JiraTaskIntakeSchema = defineContract(
    'sprout://contracts/jira-task-intake',
    z.object({
        statements: z.array(z.object({
            kind: z.enum(['acceptance_criterion', 'requirement', 'constraint'])
                .describe('The role of an explicitly stated task requirement.'),
            text: z.string().trim().min(1).max(4_000)
                .describe('One requirement stated by the source, without added implementation choices.'),
            sourceQuote: z.string().trim().min(1).max(4_000)
                .describe('Exact supporting excerpt from the issue title or authored description.'),
        }).strict()).max(128)
            .describe('Requirements explicitly stated by the issue, with source excerpts.'),
        primaryRepository: JiraIntakePrimaryRepositorySchema.nullable()
            .describe('Confirmed target repository, or null when a human must identify it.'),
        repositoryContext: contractRef<PlanningRepositoryContext>(
            'sprout://contracts/scm-planning-repository-context',
        ).describe(
            'Other repositories the plan has to read, plus the dependencies whose '
            + 'repository could not be confirmed.',
        ),
        documents: contractRef<PlanningDocumentSet>(
            'sprout://contracts/confluence-planning-documents',
        ).describe(
            'Confluence pages that were read, and the links that could not be read.',
        ),
        notes: z.string().max(16_000)
            .describe(
                'What the planner should know that no other field carries, including the '
                + 'answers to any question intake had to ask. Empty when there is nothing.',
            ),
        missingInformation: z.array(JiraIntakeMissingInformationSchema).max(32)
            .describe('Questions intake could not resolve. Empty when nothing is unresolved.'),
    }).strict(),
);

/**
 * What the description mutation is asked to publish. The plan is passed whole
 * and rendered inside the Tool: the block is the ticket's own statement of the
 * work, so its wording is owned by one renderer rather than assembled by
 * whichever workflow calls it. The decision travels inside the plan, so there
 * is no second field a caller could pair with the wrong plan.
 */
export const JiraPlanBlockRequestSchema = z.object({
    issueKey: z.string().trim().min(1).max(255)
        .describe('The issue whose description carries the block.'),
    plan: contractRef<TechnicalPlan>('sprout://contracts/technical-plan')
        .describe('The plan to publish, including the approval decision rendered with it.'),
    task: contractRef<Task>('sprout://contracts/task')
        .describe('Exact normalized task bound by the plan.'),
    sourceHash: z.string().regex(/^sha256:[0-9a-f]{64}$/u)
        .describe('Authored Jira task digest to check again immediately before publication.'),
    repository: z.string().trim().min(1).max(1_024)
        .describe('Repository the plan was written for, stored with the machine-readable plan.'),
    baseRef: z.string().trim().min(1).max(512).nullable()
        .describe('Branch the plan was written against, or null for the default branch.'),
}).strict();

export const JiraDescriptionBlockOutputSchema = z.object({
    ok: z.literal(true)
        .describe('Always true; a refusal is reported as a Tool failure, not as a flag.'),
    action: z.enum(['existing', 'created', 'updated'])
        .describe('Whether the block was already current, newly added, or replaced.'),
    storedPlan: z.enum(['written', 'unchanged', 'skipped_too_large'])
        .describe(
            'What happened to the machine-readable plan property: written, already equal, '
            + 'or skipped because the plan exceeds the Jira property size limit.',
        ),
}).strict();

/**
 * The engine-owned `sprout://contracts/mutation-report` — the exact shape of
 * `steps.<id>.report` — plus the Jira reason code the engine cannot know.
 */
export const JiraPublicationReportSchema = defineContract(
    'sprout://contracts/jira-publication-report',
    MutationReportSchema.extend({
        reasonCode: z.string().trim().min(1).max(128)
            .describe(
                'Jira-domain reason for this outcome: why the block was not written, or '
                + 'that it was. Drives the reason code the requester finally sees.',
            ),
    }).strict(),
);

export const JiraPlanTaskStatusSchema = z.enum([
    'published',
    'planned_not_published',
    'not_plannable',
    'blocked',
]).describe(
    'What the run achieved: published wrote the block, planned_not_published produced a '
    + 'plan the issue did not receive, not_plannable never planned, blocked left the '
    + 'description in an outcome only reconciliation can settle.',
);

export const JiraPlanTaskReasonCodeSchema = z.enum([
    'plan_published',
    'source_changed',
    'issue_not_plannable',
    'publication_not_applied',
    'publication_recovery_required',
]).describe('Stable code naming the rule that produced the status, for reports and tests.');

export const JiraPlanTaskOutputSchema = defineContract(
    'sprout://contracts/jira-plan-task-output',
    z.object({
        sourceHash: z.string().regex(/^sha256:[0-9a-f]{64}$/u)
            .describe('Authored Jira task digest observed before normalization.'),
        task: z.union([contractRef<Task>('sprout://contracts/task'), z.null()])
            .describe('Normalized task bound by the returned plan, or null when not planned.'),
        status: JiraPlanTaskStatusSchema,
        reasonCode: JiraPlanTaskReasonCodeSchema,
        issueUrl: z.string().max(2_048)
            .describe('Browse URL of the planned issue, or an empty string when Jira gave none.'),
        plan: z.union([
            contractRef<TechnicalPlan>('sprout://contracts/technical-plan'),
            z.null(),
        ]).describe(
            'The settled plan and the decision it carries, or null when the issue was '
            + 'never plannable.',
        ),
        publication: JiraPublicationReportSchema
            .describe('What happened to the description block, including why it was skipped.'),
        repository: z.string().trim().min(1).max(1_024).nullable()
            .describe(
                'Repository the plan was written for, or null when no repository was established: the caller-supplied one when there was '
                + 'one, otherwise the repository intake established.',
            ),
        baseRef: z.string().trim().min(1).max(512).nullable()
            .describe('Branch the plan was written against, or null for the default branch.'),
    }).strict(),
);

/**
 * Which plan `jira-develop` is about to implement, and where it came from.
 *
 * The three sources are not interchangeable: `stored` skipped planning because
 * the issue already carried a plan bound to this exact task snapshot, `planned`
 * paid for a planning run, and `none` means nothing implementable was settled
 * — so the resolution carries the reason as well as the verdict.
 */
export const JiraDevelopPlanSourceSchema = z.enum(['stored', 'planned', 'none'])
    .describe(
        'Where the implemented plan came from: reused from the issue, produced by a '
        + 'planning run, or nothing implementable was settled.',
    );

export const JiraDevelopResolutionSchema = defineContract(
    'sprout://contracts/jira-develop-resolution',
    z.object({
        sourceHash: z.string().nullable()
            .describe('Authored Jira task digest bound by the selected plan.'),
        task: z.union([contractRef<Task>('sprout://contracts/task'), z.null()])
            .describe('The exact normalized task bound by the selected plan.'),
        source: JiraDevelopPlanSourceSchema,
        plan: z.union([
            contractRef<TechnicalPlan>('sprout://contracts/technical-plan'),
            z.null(),
        ]).describe(
            'The plan development will implement, or null when source is none.',
        ),
        repository: z.string().trim().min(1).max(1_024).nullable()
            .describe(
                'Repository the plan binds to, or null when source is none and no '
                + 'implementable plan was settled.',
            ),
        baseRef: z.string().trim().min(1).max(512).nullable()
            .describe('Branch the plan binds to, or null for the repository default branch.'),
        reasonCode: z.string().trim().min(1).max(128)
            .describe('Stable code naming the rule that selected this plan, or refused one.'),
    }).strict(),
);

export const JiraDevelopStatusSchema = z.enum([
    'developed',
    'blocked',
    'plan_not_ready',
    'not_plannable',
]).describe(
    'What the run achieved: developed pushed a change, blocked reached implementation and '
    + 'it did not settle, plan_not_ready never reached implementation because no admitted '
    + 'plan existed, not_plannable means the issue itself cannot be planned.',
);

export const JiraDevelopReasonCodeSchema = z.enum([
    'mergeability_not_ready',
    'ci_not_ready',
    'source_changed',
    'audit_approved',
    'audit_not_accepted',
    'stored_plan_reused',
    'plan_published',
    'merge_request_created',
    'branch_pushed_without_mr',
    // A run whose stored plan was discarded because a person had edited the
    // published block reports that as its rule even when it ends in a pushed
    // change: which merge request came out of it is in `implementation`, but
    // *why this run planned at all* is visible nowhere else.
    'stored_plan_edited_replanned',
    'implementation_blocked',
    'implementation_recovery_required',
    'plan_changes_requested',
    'plan_not_published',
    'issue_not_plannable',
    'develop_not_run',
]).describe('Stable code naming the rule that produced the status, for reports and tests.');

/**
 * What one `jira-develop` run hands back. The two transitions and the comment
 * are reported separately from the implementation on purpose: a status the Jira
 * project does not offer must not turn a pushed merge request into a failure,
 * so each mutation carries its own outcome instead of collapsing into one flag.
 */
export const JiraDevelopOutputSchema = defineContract(
    'sprout://contracts/jira-develop-output',
    z.object({
        review: z.union([contractRef<ReviewResult>('sprout://contracts/review-result'), z.null()]),
        verificationNotes: z.array(z.string().trim().min(1).max(2_000)).max(60).default([])
            .describe('Distinct local verification limitations from the initial implementation and latest repair; these checks were not confirmed successful.'),
        checks: ScmLocalCheckReportSchema.nullable(),
        repairAttempts: z.number().int().min(0).max(2),
        status: JiraDevelopStatusSchema,
        reasonCode: JiraDevelopReasonCodeSchema,
        issueUrl: z.string().max(2_048)
            .describe('Browse URL of the issue, or an empty string when Jira gave none.'),
        plan: z.union([
            contractRef<TechnicalPlan>('sprout://contracts/technical-plan'),
            z.null(),
        ]).describe('The plan that was implemented, or null when none was admitted.'),
        planSource: JiraDevelopPlanSourceSchema,
        implementation: z.union([
            contractRef<ImplementationStageResult>(
                'sprout://contracts/implementation-stage-result',
            ),
            z.null(),
        ]).describe(
            'Exact outcome of the implementation attempt, or null when development never ran.',
        ),
        transitions: z.object({
            start: MutationReportSchema
                .describe('The transition into the in-progress status, or why it was skipped.'),
            finish: MutationReportSchema
                .describe('The transition into the in-review status, or why it was skipped.'),
        }).strict()
            .describe('What happened to each issue status transition this run attempted.'),
        comment: MutationReportSchema
            .describe('What happened to the Sprout-owned development comment on the issue.'),
    }).strict(),
);

export type ObserveIssueOutput = z.infer<typeof ObserveIssueOutputSchema>;
export type JiraStoredPlanValue = JiraStoredPlan;
export type JiraDevelopResolution = z.infer<typeof JiraDevelopResolutionSchema>;
export type JiraDevelopOutput = z.infer<typeof JiraDevelopOutputSchema>;
export type RelatedSource = z.infer<typeof RelatedSourceSchema>;
export type TaskGap = z.infer<typeof TaskGapSchema>;
export const JiraIntakeClarificationStateSchema = defineContract(
    'sprout://contracts/jira-intake-clarification-state',
    z.object({
        intake: contractRef<z.infer<typeof JiraTaskIntakeSchema>>('sprout://contracts/jira-task-intake')
            .describe('Latest intake, including anything the answers have not resolved.'),
        questions: z.array(z.object({
            id: z.string().min(1).describe('Stable identifier of a clarification field.'),
            prompt: z.string().min(1).describe('Exact question presented to the requester.'),
            required: z.boolean().describe('Whether the form requires an answer.'),
        }).strict()).max(352).describe('Questions from the initial form and up to ten subsequent rounds.'),
        answers: z.array(z.object({
            response: z.object({}).catchall(z.string())
                .describe('Plain-text answers indexed by the question identifiers.'),
        }).strict()).max(11).describe('Normalized answers retained across clarification rounds.'),
    }).strict(),
);

export type JiraTaskIntake = z.infer<typeof JiraTaskIntakeSchema>;
export type JiraStoredPlanEdits = z.infer<typeof JiraStoredPlanEditsSchema>;
export type JiraPlanEditInputs = z.infer<typeof JiraPlanEditInputsSchema>;
export type JiraPlanBlockRequest = z.infer<typeof JiraPlanBlockRequestSchema>;
