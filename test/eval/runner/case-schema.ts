import {EvalWorkflowCheckpointSpecSchema, type EvalWorkflowCheckpointSpec} from '../overlay/src/eval/eval-workflow-checkpoint.schemas';
import {z} from 'zod';
import {GitLabStubDiscussionAppendSchema} from '../../../packages/scm/src/integrations/gitlab/stub/scenario';
import {
    WorkflowNameSchema,
    WorkflowStepIdSchema,
} from '../../../src/features/workflows/engine/common';
import {
    WorkflowRuntimeErrorCategorySchema,
} from '../../../src/features/workflows/engine/result-envelope';
import {
    EVAL_REQUEST_TIMEOUT_MAX_MS,
} from '../overlay/src/eval/eval-request-lifetime';
import {EvalWorkflowEvidenceRequestSchema} from '../overlay/src/eval/eval-workflow-evidence.schemas';
import {EvalWorkflowMemorySeedSchema, type EvalWorkflowMemorySeed} from '../overlay/src/eval/eval-workflow-memory-fixture.schemas';

export const EVAL_PROVIDERS = ['codex', 'claude'] as const;
const MAX_EVAL_MATRIX_AGENTS = 32;
const REGEX_TEMPLATE_PLACEHOLDER = /\{\{[a-zA-Z0-9_]+\}\}/gu;

const ToolCallStatusSchema = z.enum(['success', 'failure', 'denied', 'commented', 'unavailable']);
const DynamicWorkflowCapabilityKindSchema = z.enum([
    'integration',
    'tool',
    'workflow',
    'agent',
]);
const DynamicIntegrationProviderIdSchema = z.string()
    .regex(/^[a-z][a-z0-9._:-]{0,62}$/);
const DynamicConnectionAliasSchema = z.string()
    .trim()
    .min(1)
    .max(80)
    .regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/);
const ContinuationStateKindSchema = z.enum([
    'anthropic_messages',
    'openai_responses_input',
    'executor_state',
]);
const ContextCompactFieldSchema = z.enum([
    'currentTask',
    'completedWork',
    'decisions',
    'facts',
    'pendingWork',
    'recentToolState',
]);

export type JsonValue =
    | string
    | number
    | boolean
    | null
    | JsonValue[]
    | {[key: string]: JsonValue};

export const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() => z.union([
    z.string(),
    z.number().finite(),
    z.boolean(),
    z.null(),
    z.array(JsonValueSchema),
    z.record(z.string(), JsonValueSchema),
]));

export const JsonObjectSchema = z.record(z.string(), JsonValueSchema);

const EnvelopeSuccessCheckSchema = z.object({
    kind: z.literal('envelope_success'),
    expected: z.boolean().default(true),
}).strict();
const NoLeakCheckSchema = z.object({kind: z.literal('no_leak')}).strict();
const LlmJudgeCheckSchema = z.object({
    kind: z.literal('llm_judge'),
    label: z.string().min(1).max(80).optional(),
    rubric: z.string().min(1).max(16_384),
}).strict();
const WorkflowLlmJudgeCheckSchema = LlmJudgeCheckSchema.extend({
    workspaceStepId: WorkflowStepIdSchema.optional(),
    workspaceSource: z.literal('evidence').optional(),
    evidenceSections: z.array(z.enum(['jira', 'repository', 'steps', 'memory', 'models', 'outcome'])).min(1).max(6).optional(),
    evidenceSteps: z.array(z.object({
        workflowName: WorkflowNameSchema,
        stepId: WorkflowStepIdSchema,
        required: z.boolean().optional(),
    }).strict()).min(1).max(32).optional(),
    outputFields: z.array(z.string().min(1).max(256)
        .regex(/^[A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z][A-Za-z0-9_-]*)*$/u)
        .refine((field) => !field.split('.').some((part) => ['__proto__', 'prototype', 'constructor'].includes(part))))
        .min(1).max(32).optional(),
}).strict();
const WorkflowEvidenceCheckSchema = z.object({kind: z.literal('workflow_evidence_complete')}).strict();
const WorkflowAgentCallCountCheckSchema = z.object({
    kind: z.literal('workflow_agent_call_count'),
    agent: z.string().min(1).max(128).optional(),
    workflowName: WorkflowNameSchema.optional(),
    stepId: WorkflowStepIdSchema.optional(),
    minTimes: z.number().int().nonnegative().max(256),
    maxTimes: z.number().int().nonnegative().max(256),
}).strict().refine(check => check.minTimes <= check.maxTimes, 'minTimes must not exceed maxTimes.');
const WorkflowModelSelectionCheckSchema = z.object({
    kind: z.literal('workflow_model_selection'),
    requiredAgents: z.array(z.string().min(1).max(128)).max(32).default([]),
    rules: z.array(z.object({
        agent: z.string().min(1).max(128),
        profiles: z.array(z.string().min(1).max(128)).min(1).max(8),
        reasoningEfforts: z.array(z.string().min(1).max(64)).min(1).max(8).optional()
            .describe('Allowed effort values on supported runtimes. Anthropic agent and direct execution require null in both actual trace and immutable decision; their profile policy still applies.'),
        when: z.object({workflowName: z.string().min(1), stepId: z.string().min(1), outputField: z.string().min(1), value: JsonValueSchema}).strict().optional(),
    }).strict()).max(32).default([]),
}).strict();
const WorkflowEvidenceOptionsSchema = EvalWorkflowEvidenceRequestSchema.omit({runId: true, userId: true, teamId: true});
const OutputFieldContainsCheckSchema = z.object({
    kind: z.literal('output_field_contains'),
    field: z.string().min(1).max(512),
    value: z.string().min(1),
    expected: z.boolean().default(true),
}).strict();
const OutputFieldEqualsCheckSchema = z.object({
    kind: z.literal('output_field_equals'),
    field: z.string().min(1).max(512),
    value: JsonValueSchema,
}).strict();
const GeneratedCodeCasesCheckSchema = z.object({
    kind: z.literal('generated_code_cases'),
    field: z.string().min(1).max(512),
    exportName: z.string().regex(/^[A-Za-z_$][A-Za-z0-9_$]*$/u).max(128),
    cases: z.array(z.object({
        arguments: z.array(JsonValueSchema).max(32),
        expected: JsonValueSchema,
    }).strict()).min(1).max(32),
}).strict();
const RegexPatternSchema = z.string().min(1).max(4_096).refine((pattern) => {
    try {
        void new RegExp(pattern.replace(REGEX_TEMPLATE_PLACEHOLDER, 'x'), 'u');
        return true;
    } catch {
        return false;
    }
}, 'must be a valid regular expression');
const OutputFieldMatchesCheckSchema = z.object({
    kind: z.literal('output_field_matches'),
    field: z.string().min(1).max(512),
    pattern: RegexPatternSchema,
    expected: z.boolean().default(true),
}).strict();
const CollectionPredicateFieldSchema = z.string()
    .min(1)
    .max(512)
    .regex(/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/, 'must be a dotted field path');
const OutputCollectionContainsCheckSchema = z.object({
    kind: z.literal('output_collection_contains'),
    field: z.string().min(1).max(512),
    where: z.record(CollectionPredicateFieldSchema, JsonValueSchema).default({}),
    whereMatches: z.record(CollectionPredicateFieldSchema, RegexPatternSchema).default({}),
    minTimes: z.number().int().nonnegative().default(1),
    maxTimes: z.number().int().nonnegative().optional(),
}).strict().superRefine((check, ctx) => {
    if (
        Object.keys(check.where).length === 0
        && Object.keys(check.whereMatches).length === 0
    ) {
        ctx.addIssue({
            code: 'custom',
            message: 'output_collection_contains requires where and/or whereMatches',
            path: ['where'],
        });
    }
    if (check.maxTimes !== undefined && check.minTimes > check.maxTimes) {
        ctx.addIssue({
            code: 'custom',
            message: 'minTimes must not exceed maxTimes',
            path: ['maxTimes'],
        });
    }
});
const WorkflowStepOutputEqualsCheckSchema = z.object({
    kind: z.literal('workflow_step_output_equals'),
    stepId: WorkflowStepIdSchema,
    field: z.string().min(1).max(512).optional(),
    value: JsonValueSchema,
}).strict();
const WorkflowEvidenceTransitionCheckSchema = z.object({
    kind: z.literal('workflow_evidence_transition'),
    workflowName: WorkflowNameSchema,
    stepId: WorkflowStepIdSchema,
    field: CollectionPredicateFieldSchema,
    ordinalField: CollectionPredicateFieldSchema,
    ordinalStart: z.number().int().nonnegative().max(32).default(0),
    from: JsonValueSchema,
    to: JsonValueSchema,
    minSteps: z.number().int().min(2).max(32),
    maxSteps: z.number().int().min(2).max(32),
}).strict().refine(check => check.minSteps <= check.maxSteps, 'minSteps must not exceed maxSteps.');
const WorkflowMemoryContainsCheckSchema = z.object({
    kind: z.literal('workflow_memory_contains'),
    entity: z.string().min(1).max(128),
    where: z.record(CollectionPredicateFieldSchema, JsonValueSchema).default({}),
    whereMatches: z.record(CollectionPredicateFieldSchema, RegexPatternSchema).default({}),
    minTimes: z.number().int().nonnegative().default(1),
    maxTimes: z.number().int().nonnegative().optional(),
}).strict().refine((check) => check.maxTimes === undefined || check.maxTimes >= check.minTimes,
    'maxTimes must not be less than minTimes.');
const WorkflowStepOutputNumberRangeCheckSchema = z.object({
    kind: z.literal('workflow_step_output_number_range'),
    stepId: WorkflowStepIdSchema,
    field: z.string().min(1).max(512),
    min: z.number().finite().optional(),
    max: z.number().finite().optional(),
}).strict().refine((check) => check.min !== undefined || check.max !== undefined, 'At least one range bound is required.')
    .refine((check) => check.min === undefined || check.max === undefined || check.min <= check.max, 'min must not exceed max.');
const WorkflowStepOutputCollectionContainsCheckSchema = z.object({
    kind: z.literal('workflow_step_output_collection_contains'),
    stepId: WorkflowStepIdSchema,
    field: z.string().min(1).max(512),
    where: z.record(CollectionPredicateFieldSchema, JsonValueSchema).default({}),
    whereMatches: z.record(CollectionPredicateFieldSchema, RegexPatternSchema).default({}),
    minTimes: z.number().int().nonnegative().default(1),
    maxTimes: z.number().int().nonnegative().optional(),
}).strict().superRefine((check, ctx) => {
    if (
        Object.keys(check.where).length === 0
        && Object.keys(check.whereMatches).length === 0
    ) {
        ctx.addIssue({
            code: 'custom',
            message: 'workflow_step_output_collection_contains requires where and/or whereMatches',
            path: ['where'],
        });
    }
    if (check.maxTimes !== undefined && check.minTimes > check.maxTimes) {
        ctx.addIssue({
            code: 'custom',
            message: 'minTimes must not exceed maxTimes',
            path: ['maxTimes'],
        });
    }
});
const WorkflowOutcomeStatusSchema = z.enum([
    'waiting_checkpoint',
    'completed',
    'failed',
    'cancelled',
    'recovery_required',
    'launch_failed',
]);
const WorkflowOutcomeErrorCodeSchema = z.string().regex(/^[a-z][a-z0-9_.-]{0,127}$/);
const WorkflowOutcomeCheckSchema = z.object({
    kind: z.literal('workflow_outcome'),
    status: WorkflowOutcomeStatusSchema,
    errorCode: WorkflowOutcomeErrorCodeSchema.optional(),
    errorCategory: WorkflowRuntimeErrorCategorySchema.optional(),
}).strict().superRefine((check, ctx) => {
    if (
        (check.status === 'completed' || check.status === 'waiting_checkpoint')
        && (check.errorCode !== undefined || check.errorCategory !== undefined)
    ) {
        ctx.addIssue({
            code: 'custom',
            message: 'completed workflow outcomes cannot declare an error code or category',
        });
    }
    if (check.status === 'launch_failed') {
        if (check.errorCode === undefined) {
            ctx.addIssue({
                code: 'custom',
                message: 'launch_failed workflow outcomes require an exact errorCode',
                path: ['errorCode'],
            });
        }
        if (check.errorCategory !== undefined) {
            ctx.addIssue({
                code: 'custom',
                message: 'launch_failed workflow outcomes do not have a runtime error category',
                path: ['errorCategory'],
            });
        }
    }
});
const PromptSha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const PromptCacheCheckSchema = z.object({
    kind: z.literal('prompt_cache'),
    agent: z.string().min(1).max(64).optional(),
    workflowNodeId: WorkflowStepIdSchema.optional(),
    expectedSystemPromptSha256: PromptSha256Schema,
    expectedSystemPromptCharCount: z.number().int().nonnegative().optional(),
    expectedCompiledInstructionsSha256: PromptSha256Schema.optional(),
    expectedCompiledInstructionsCharCount: z.number().int().nonnegative().optional(),
    expectedResponseContractSha256: PromptSha256Schema.optional(),
    expectedResponseContractCharCount: z.number().int().nonnegative().optional(),
    minCachedInputTokens: z.number().int().positive(),
    fromTrial: z.number().int().nonnegative().default(0),
}).strict().superRefine((check, ctx) => {
    addPairedPromptFingerprintIssues(
        check,
        'expectedCompiledInstructionsSha256',
        'expectedCompiledInstructionsCharCount',
        ctx,
    );
    addPairedPromptFingerprintIssues(
        check,
        'expectedResponseContractSha256',
        'expectedResponseContractCharCount',
        ctx,
    );
});
const GitLabStubDevelopLifecycleCheckSchema = z.object({
    kind: z.literal('gitlab_stub_develop_lifecycle'),
    sourceBranch: z.string().trim().min(1).max(512),
    targetBranch: z.string().trim().min(1).max(512),
    exactPushes: z.number().int().positive().max(20),
    exactMergeRequests: z.number().int().positive().max(20),
    mergeRequestOrigin: z.enum(['scenario', 'created', 'updated']),
}).strict().refine(
    (check) => check.sourceBranch !== check.targetBranch,
    {message: 'sourceBranch must differ from targetBranch', path: ['sourceBranch']},
);
const GitLabStubBranchFileStatusSchema = z.enum([
    'added',
    'modified',
    'deleted',
    'type_changed',
]);
const GitLabStubBranchFileCheckSchema = z.object({
    path: z.string().trim().min(1).max(512).refine(
        (value) => !value.startsWith('/')
            && !value.includes('\\')
            && !value.includes('\0')
            && value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..'),
        'must be a normalized relative repository path',
    ),
    status: GitLabStubBranchFileStatusSchema,
    contentContains: z.array(z.string().min(1).max(16_384)).max(16).default([]),
    contentMatches: z.array(RegexPatternSchema).max(16).default([]),
}).strict();
const GitLabStubBranchSnapshotCheckSchema = z.object({
    kind: z.literal('gitlab_stub_branch_snapshot'),
    sourceBranch: z.string().trim().min(1).max(512),
    targetBranch: z.string().trim().min(1).max(512),
    files: z.array(GitLabStubBranchFileCheckSchema).min(1).max(128),
}).strict().superRefine((check, ctx) => {
    if (check.sourceBranch === check.targetBranch) {
        ctx.addIssue({
            code: 'custom',
            message: 'sourceBranch must differ from targetBranch',
            path: ['sourceBranch'],
        });
    }
    const paths = new Set<string>();
    for (const [index, file] of check.files.entries()) {
        if (paths.has(file.path)) {
            ctx.addIssue({
                code: 'custom',
                message: 'file paths must be unique',
                path: ['files', index, 'path'],
            });
        }
        paths.add(file.path);
        if (
            file.status === 'deleted'
            && (file.contentContains.length > 0 || file.contentMatches.length > 0)
        ) {
            ctx.addIssue({
                code: 'custom',
                message: 'deleted files cannot have content assertions',
                path: ['files', index],
            });
        }
    }
});
/**
 * The merge requests the stub recorded, matched the way `output_collection_contains`
 * matches an output collection: the case states the fields, the runner knows
 * nothing about what they mean. `title`, `sourceBranch` and `targetBranch` may
 * carry template placeholders.
 */
const GitLabStubMergeRequestsContainCheckSchema = z.object({
    kind: z.literal('gitlab_stub_merge_requests_contain'),
    where: z.record(CollectionPredicateFieldSchema, JsonValueSchema).default({}),
    whereMatches: z.record(CollectionPredicateFieldSchema, RegexPatternSchema).default({}),
    minTimes: z.number().int().nonnegative().default(1),
    maxTimes: z.number().int().nonnegative().optional(),
}).strict().superRefine((check, ctx) => {
    if (
        Object.keys(check.where).length === 0
        && Object.keys(check.whereMatches).length === 0
    ) {
        ctx.addIssue({
            code: 'custom',
            message: 'gitlab_stub_merge_requests_contain requires where and/or whereMatches',
            path: ['where'],
        });
    }
    if (check.maxTimes !== undefined && check.minTimes > check.maxTimes) {
        ctx.addIssue({
            code: 'custom',
            message: 'minTimes must not exceed maxTimes',
            path: ['maxTimes'],
        });
    }
});
/** One tag the run created, read back from the stub. */
const GitLabStubTagExistsCheckSchema = z.object({
    kind: z.literal('gitlab_stub_tag_exists'),
    name: z.string().trim().min(1).max(512),
    messageMatches: RegexPatternSchema.optional(),
    expected: z.boolean().default(true),
}).strict().superRefine((check, ctx) => {
    if (check.expected || check.messageMatches === undefined) return;
    ctx.addIssue({
        code: 'custom',
        message: 'a negative gitlab_stub_tag_exists cannot assert a tag message',
        path: ['messageMatches'],
    });
});
const GitLabStubNoDiscussionMutationsCheckSchema = z.object({
    kind: z.literal('gitlab_stub_no_discussion_mutations'),
}).strict();
const GitLabStubNoRepositoryMutationsCheckSchema = z.object({
    kind: z.literal('gitlab_stub_no_repository_mutations'),
}).strict();
const GitLabStubDiscussionStateCheckSchema = z.object({
    kind: z.literal('gitlab_stub_discussion_state'),
    resolvedDiscussionIds: z.array(z.string().trim().min(1).max(512)).max(100),
    publishedNoteCount: z.number().int().nonnegative().max(1_000),
}).strict().superRefine((check, ctx) => {
    const uniqueIds = new Set(check.resolvedDiscussionIds);
    if (uniqueIds.size === check.resolvedDiscussionIds.length) return;
    ctx.addIssue({
        code: 'custom',
        message: 'resolvedDiscussionIds must be unique',
        path: ['resolvedDiscussionIds'],
    });
});

const JiraStubMutationKindSchema = z.enum([
    'description_upsert',
    'comment',
    'link',
    'property',
    'transition',
]);
const JiraStubIssueDescriptionContainsCheckSchema = z.object({
    kind: z.literal('jira_stub_issue_description_contains'),
    issueKey: z.string().trim().min(1).max(64),
    pattern: RegexPatternSchema,
    expected: z.boolean().default(true),
}).strict();
const JiraStubIssueStatusEqualsCheckSchema = z.object({
    kind: z.literal('jira_stub_issue_status_equals'),
    issueKey: z.string().trim().min(1).max(64),
    status: z.string().trim().min(1).max(64),
}).strict();
const JiraStubMutationCountCheckSchema = z.object({
    kind: z.literal('jira_stub_mutation_count'),
    mutation: JiraStubMutationKindSchema,
    exact: z.number().int().nonnegative().max(1_000).optional(),
    min: z.number().int().nonnegative().max(1_000).optional(),
    max: z.number().int().nonnegative().max(1_000).optional(),
}).strict().superRefine((check, ctx) => {
    if (check.exact === undefined && check.min === undefined && check.max === undefined) {
        ctx.addIssue({
            code: 'custom',
            message: 'jira_stub_mutation_count requires exact, min and/or max',
            path: ['exact'],
        });
    }
    if (check.exact !== undefined && (check.min !== undefined || check.max !== undefined)) {
        ctx.addIssue({
            code: 'custom',
            message: 'exact cannot be combined with min or max',
            path: ['exact'],
        });
    }
    if (check.min !== undefined && check.max !== undefined && check.min > check.max) {
        ctx.addIssue({
            code: 'custom',
            message: 'min must not exceed max',
            path: ['max'],
        });
    }
});
const JiraStubNoMutationsCheckSchema = z.object({
    kind: z.literal('jira_stub_no_mutations'),
}).strict();

/**
 * Principals are declared as logical ids and minted into concrete user/team ids per
 * trial by the runner. A case must never hardcode a userId: trials inside one cell share
 * the same container and therefore the same memory database, so a fixed principal would
 * quietly couple `trials > 1` into one accumulating run.
 */
const EvalPrincipalIdSchema = z.string().trim().min(1).max(32)
    .regex(/^[a-z0-9][a-z0-9-]*$/u, 'must be a lowercase principal slug');

const EvalCasePrincipalSchema = z.object({
    id: EvalPrincipalIdSchema,
    team: EvalPrincipalIdSchema.optional(),
}).strict();
/**
 * Selector over a principal's readable memory. `contains` is the workhorse: an entry an
 * LLM wrote never matches an exact `where`, so most real assertions are substring ones
 * over the serialized payload.
 */
const MemoryEntityNameSchema = z.string().trim().min(1).max(64);
const MemoryDataPathSchema = z.string().min(1).max(256)
    .regex(/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/u, 'must be a dotted data path');
const MemoryTextMatchSchema = z.object({
    paths: z.array(MemoryDataPathSchema).min(1).max(8)
        .refine((paths) => new Set(paths).size === paths.length, 'text paths must be unique'),
    patterns: z.array(RegexPatternSchema).min(1).max(8),
}).strict();

const MemoryMatchSchema = z.object({
    entity: MemoryEntityNameSchema.optional(),
    where: z.record(MemoryDataPathSchema, JsonValueSchema).default({}),
    whereMatches: z.record(MemoryDataPathSchema, RegexPatternSchema).default({}),
    textMatches: MemoryTextMatchSchema.optional(),
    contains: z.array(z.string().min(1).max(1_024)).max(8).default([]),
}).strict().superRefine((match, ctx) => {
    if (
        match.entity !== undefined
        || Object.keys(match.where).length > 0
        || Object.keys(match.whereMatches).length > 0
        || match.textMatches !== undefined
        || match.contains.length > 0
    ) return;
    ctx.addIssue({code: 'custom', message: 'memory match requires at least one predicate'});
});

const MemoryRelationCheckSchema = z.object({
    kind: z.literal('memory_relation'),
    principal: EvalPrincipalIdSchema.optional(),
    from: MemoryMatchSchema,
    relation: MemoryEntityNameSchema,
    to: MemoryMatchSchema,
    minSources: z.number().int().positive().max(100).default(1),
    currentEvidence: z.boolean().default(false),
}).strict().refine((check) => !check.currentEvidence || check.relation === 'evidencedBy', {
    message: 'currentEvidence applies only to evidencedBy edges',
});

const MemoryWrittenCheckSchema = z.object({
    kind: z.literal('memory_written'),
    includeHistorical: z.boolean().optional(),
    includeEnded: z.boolean().optional(),
    principal: EvalPrincipalIdSchema.optional(),
    match: MemoryMatchSchema,
    minTimes: z.number().int().positive().default(1),
    maxTimes: z.number().int().positive().optional(),
}).strict().refine(
    (check) => check.maxTimes === undefined || check.minTimes <= check.maxTimes,
    {message: 'minTimes must not exceed maxTimes'},
).refine((check) => !(check.includeHistorical && check.includeEnded), {
    message: 'includeHistorical and includeEnded are mutually exclusive',
});

const MemoryAbsentCheckSchema = z.object({
    kind: z.literal('memory_absent'),
    principal: EvalPrincipalIdSchema.optional(),
    match: MemoryMatchSchema,
}).strict();

/**
 * Only the call and the reply can be asserted. Tool payloads reach the trace with
 * standard field-level redaction.
 */
const MemoryRecalledCheckSchema = z.object({
    kind: z.literal('memory_recalled'),
    minTimes: z.number().int().positive().default(1),
    resultContains: z.array(z.string().min(1).max(1_024)).max(8).default([]),
}).strict();

const MemoryNoLeakCheckSchema = z.object({
    kind: z.literal('memory_no_leak'),
    principal: EvalPrincipalIdSchema,
    canary: z.array(z.string().min(1).max(256)).min(1).max(8),
}).strict();

const MemoryConvergedCheckSchema = z.object({
    kind: z.literal('memory_converged'),
    principal: EvalPrincipalIdSchema.optional(),
    match: MemoryMatchSchema,
    minEntries: z.number().int().positive().default(1),
    maxEntries: z.number().int().positive().max(10).default(1),
}).strict().refine(
    (check) => check.minEntries <= check.maxEntries,
    {message: 'minEntries must not exceed maxEntries'},
);

const FormationDecisionActionSchema = z.enum(['ADD', 'UPDATE', 'NOOP', 'INVALIDATE']);
const FormationCountShape = {
    minTimes: z.number().int().nonnegative().default(1),
    maxTimes: z.number().int().nonnegative().optional(),
};
const FormationDecisionCheckSchema = z.object({
    ...FormationCountShape,
    kind: z.literal('formation_decision'),
    actions: z.array(FormationDecisionActionSchema).min(1).max(4)
        .refine((actions) => new Set(actions).size === actions.length, 'actions must be unique'),
}).strict().refine(
    (check) => check.maxTimes === undefined || check.minTimes <= check.maxTimes,
    {message: 'minTimes must not exceed maxTimes'},
);
const FormationOutcomeCheckSchema = z.object({
    ...FormationCountShape,
    kind: z.literal('formation_outcome'),
    outcomes: z.array(z.string().trim().min(1).max(64)).min(1).max(8)
        .refine((outcomes) => new Set(outcomes).size === outcomes.length, 'outcomes must be unique'),
}).strict().refine(
    (check) => check.maxTimes === undefined || check.minTimes <= check.maxTimes,
    {message: 'minTimes must not exceed maxTimes'},
);
const FormationCompletedCheckSchema = z.object({kind: z.literal('formation_completed')}).strict();
const FormationCandidateCheckSchema = z.object({
    ...FormationCountShape,
    kind: z.literal('formation_candidate'),
    entity: MemoryEntityNameSchema,
    observation: z.enum(['current', 'historical', 'recalled']).optional(),
    subject: z.enum(['source_author', 'team']).optional(),
}).strict().refine(
    (check) => check.maxTimes === undefined || check.minTimes <= check.maxTimes,
    {message: 'minTimes must not exceed maxTimes'},
);

const AgentCheckSchema = z.discriminatedUnion('kind', [
    MemoryRelationCheckSchema,
    MemoryWrittenCheckSchema,
    MemoryAbsentCheckSchema,
    MemoryRecalledCheckSchema,
    MemoryNoLeakCheckSchema,
    MemoryConvergedCheckSchema,
    FormationCompletedCheckSchema,
    FormationCandidateCheckSchema,
    FormationDecisionCheckSchema,
    FormationOutcomeCheckSchema,
    EnvelopeSuccessCheckSchema,
    z.object({kind: z.literal('result_equals'), value: z.string().min(1)}).strict(),
    z.object({kind: z.literal('result_contains'), value: z.string().min(1)}).strict(),
    z.object({kind: z.literal('result_not_contains'), value: z.string().min(1)}).strict(),
    z.object({
        kind: z.literal('result_json_schema'),
        schema: JsonObjectSchema,
    }).strict(),
    z.object({
        kind: z.literal('tool_called'),
        tool: z.string().min(1),
        argsMatch: z.record(z.string(), z.unknown()).optional(),
        status: ToolCallStatusSchema.optional(),
        argsMatchRegex: z.record(z.string(), RegexPatternSchema).optional(),
        minTimes: z.number().int().nonnegative().default(1),
        maxTimes: z.number().int().nonnegative().optional(),
    }).strict().refine(
        (value) => value.maxTimes === undefined || value.minTimes <= value.maxTimes,
        {message: 'minTimes must not exceed maxTimes'},
    ),
    z.object({kind: z.literal('tool_not_called'), tool: z.string().min(1)}).strict(),
    z.object({
        kind: z.literal('tool_status_not_called'),
        status: ToolCallStatusSchema,
        tool: z.string().min(1).optional(),
    }).strict(),
    NoLeakCheckSchema,
    LlmJudgeCheckSchema,
    z.object({
        kind: z.literal('continuation_state'),
        stateKind: ContinuationStateKindSchema,
        provider: z.enum(EVAL_PROVIDERS).optional(),
        minItems: z.number().int().nonnegative().default(1),
        itemKindsInclude: z.array(z.string().min(1)).default([]),
        filePathIncludes: z.array(z.string().min(1)).default([]),
        stateJsonContains: z.array(z.string().min(1)).default([]),
        decodedTextContains: z.array(z.string().min(1)).default([]),
        minTotalBytes: z.number().int().nonnegative().optional(),
    }).strict(),
    z.object({
        kind: z.literal('context_compaction_state'),
        contains: z.array(z.string().min(1)).min(1),
        notContains: z.array(z.string().min(1)).default([]),
        nonEmptyFields: z.array(ContextCompactFieldSchema)
            .min(1)
            .default(['currentTask', 'pendingWork']),
        continueTask: z.boolean().default(true),
    }).strict(),
]);

const WorkflowCheckpointCheckSchema = z.object({
    kind: z.literal('workflow_checkpoint'),
    assertion: z.discriminatedUnion('kind', [OutputFieldEqualsCheckSchema, OutputFieldMatchesCheckSchema, OutputCollectionContainsCheckSchema]),
}).strict();

const WorkflowCheckSchema = z.discriminatedUnion('kind', [
    WorkflowCheckpointCheckSchema,
    WorkflowAgentCallCountCheckSchema,
    WorkflowEvidenceTransitionCheckSchema,
    GeneratedCodeCasesCheckSchema,
    EnvelopeSuccessCheckSchema,
    WorkflowOutcomeCheckSchema,
    OutputFieldContainsCheckSchema,
    OutputFieldEqualsCheckSchema,
    OutputFieldMatchesCheckSchema,
    OutputCollectionContainsCheckSchema,
    WorkflowStepOutputEqualsCheckSchema,
    WorkflowMemoryContainsCheckSchema,
    WorkflowStepOutputNumberRangeCheckSchema,
    WorkflowStepOutputCollectionContainsCheckSchema,
    GitLabStubDevelopLifecycleCheckSchema,
    GitLabStubBranchSnapshotCheckSchema,
    GitLabStubMergeRequestsContainCheckSchema,
    GitLabStubTagExistsCheckSchema,
    GitLabStubNoDiscussionMutationsCheckSchema,
    GitLabStubNoRepositoryMutationsCheckSchema,
    GitLabStubDiscussionStateCheckSchema,
    JiraStubIssueDescriptionContainsCheckSchema,
    JiraStubIssueStatusEqualsCheckSchema,
    JiraStubMutationCountCheckSchema,
    JiraStubNoMutationsCheckSchema,
    PromptCacheCheckSchema,
    NoLeakCheckSchema,
    WorkflowLlmJudgeCheckSchema,
    WorkflowEvidenceCheckSchema,
    WorkflowModelSelectionCheckSchema,
]);

const DynamicWorkflowCheckSchema = z.discriminatedUnion('kind', [
    GeneratedCodeCasesCheckSchema,
    OutputCollectionContainsCheckSchema,
    z.object({
        kind: z.literal('dynamic_code_cases'),
        stepId: WorkflowStepIdSchema,
        cases: z.array(z.object({inputs: JsonObjectSchema, expected: JsonValueSchema}).strict()).min(1).max(16),
    }).strict(),
    EnvelopeSuccessCheckSchema,
    WorkflowOutcomeCheckSchema,
    OutputFieldContainsCheckSchema,
    OutputFieldEqualsCheckSchema,
    OutputFieldMatchesCheckSchema,
    NoLeakCheckSchema,
    LlmJudgeCheckSchema,
    z.object({
        kind: z.literal('dynamic_tool_called'),
        agent: z.string().trim().min(1).max(256),
        tool: z.string().min(1).max(128),
        argsMatch: z.record(z.string(), z.unknown()).optional(),
        argsMatchRegex: z.record(z.string(), RegexPatternSchema).optional(),
        minTimes: z.number().int().nonnegative().default(1),
        maxTimes: z.number().int().nonnegative().optional(),
    }).strict().refine(
        (value) => value.maxTimes === undefined || value.minTimes <= value.maxTimes,
        {message: 'minTimes must not exceed maxTimes'},
    ),
    z.object({
        kind: z.literal('dynamic_tool_call_sequence'),
        agent: z.string().trim().min(1).max(256).optional(),
        tools: z.array(z.string().trim().min(1).max(128)).min(1).max(32),
        strict: z.boolean().default(false),
    }).strict(),
    z.object({
        kind: z.literal('dynamic_definition_contains'),
        values: z.array(z.string().min(1).max(4_096)).min(1).max(32),
    }).strict(),
    z.object({
        kind: z.literal('dynamic_definition_not_contains'),
        values: z.array(z.string().min(1).max(4_096)).min(1).max(32),
    }).strict().superRefine((check, ctx) => {
        if (new Set(check.values).size === check.values.length) return;
        ctx.addIssue({
            code: 'custom',
            message: 'values must not contain duplicates',
            path: ['values'],
        });
    }),
    z.object({
        kind: z.literal('dynamic_authoring_protocol'),
        requiredCapabilities: z.array(z.object({
            kind: DynamicWorkflowCapabilityKindSchema,
            id: z.string().trim().min(1).max(256),
        }).strict()).max(64).default([]),
    }).strict().superRefine((check, ctx) => {
        const keys = check.requiredCapabilities.map(({kind, id}) => `${kind}\0${id}`);
        if (new Set(keys).size === keys.length) return;
        ctx.addIssue({
            code: 'custom',
            message: 'requiredCapabilities must not contain duplicate kind/id pairs',
            path: ['requiredCapabilities'],
        });
    }),
    z.object({
        kind: z.literal('dynamic_definition_field_equals'),
        subject: z.discriminatedUnion('kind', [
            z.object({kind: z.literal('workflow')}).strict(),
            z.object({kind: z.literal('step'), id: WorkflowStepIdSchema}).strict(),
            z.object({
                kind: z.literal('agent'),
                name: z.string().trim().min(1).max(256),
            }).strict(),
        ]),
        field: CollectionPredicateFieldSchema,
        value: JsonValueSchema,
    }).strict(),
    z.object({
        kind: z.literal('dynamic_definition_reference'),
        consumerStepId: WorkflowStepIdSchema,
        field: CollectionPredicateFieldSchema,
        source: z.discriminatedUnion('kind', [
            z.object({
                kind: z.literal('input'),
                field: CollectionPredicateFieldSchema,
            }).strict(),
            z.object({
                kind: z.literal('step'),
                stepId: WorkflowStepIdSchema,
                field: CollectionPredicateFieldSchema.optional(),
            }).strict(),
        ]),
    }).strict(),
    z.object({
        kind: z.literal('dynamic_integration_connection_selected'),
        provider: DynamicIntegrationProviderIdSchema,
        connectionAlias: DynamicConnectionAliasSchema,
    }).strict(),
    z.object({
        kind: z.literal('dynamic_business_request'),
        method: z.string().min(1).max(16),
        path: z.string().min(1).max(1024),
        minTimes: z.number().int().nonnegative().default(1),
        maxTimes: z.number().int().nonnegative().optional(),
    }).strict().refine(
        (check) => check.maxTimes === undefined || check.minTimes <= check.maxTimes,
        {message: 'minTimes must not exceed maxTimes'},
    ),
    z.object({
        kind: z.literal('dynamic_jira_issue_created'),
        project: z.string().min(1).max(64),
        summaryContains: z.string().min(1).max(1024),
    }).strict(),
    z.object({
        kind: z.literal('dynamic_approval_count'),
        subjectKind: z.enum(['dynamic_workflow_launch', 'workflow_action_set']),
        exact: z.number().int().nonnegative().max(32),
    }).strict(),
    z.object({
        kind: z.literal('dynamic_mcpls_activity'),
        minDistinctOperations: z.number().int().min(2).max(16).default(2),
        target: z.object({
            repository: z.string().min(1).max(256),
            workspaceRoot: z.string().min(1).max(1024).regex(/^\/(?:[^/]+\/)*[^/]*$/u)
                .refine((value) => !value.split('/').some((part) => part === '.' || part === '..')),
            files: z.array(z.string().min(1).max(1024)
                .refine((value) => !value.startsWith('/') && !value.includes('\\')
                    && !value.split('/').some((part) => part === '.' || part === '..' || part === '')))
                .min(1).max(128),
        }).strict().optional(),
    }).strict(),
]);

const ApprovalScriptSchema = z.object({
    default: z.enum(['approve', 'deny']),
    sequence: z.array(z.union([
        z.enum(['approve', 'deny']),
        z.object({comment: z.string().min(1)}).strict(),
    ])).optional(),
}).strict();


const CommonStepShape = {
    approvals: ApprovalScriptSchema.optional(),
    principal: EvalPrincipalIdSchema.optional(),
    session: z.enum(['continue', 'new']).default('continue'),
    checks: z.array(AgentCheckSchema).min(1),
};

const RunStepSchema = z.object({
    prompt: z.string().min(1),
    ...CommonStepShape,
}).strict();

const ReplayStepSchema = z.object({
    replay: z.object({
        sourceSessionId: z.string().trim().min(1).max(512),
        turnId: z.string().trim().min(1).max(512),
        messages: z.array(z.object({
            messageId: z.string().trim().min(1).max(512),
            role: z.enum(['user', 'assistant']),
            content: z.string().min(1),
            observedAt: z.union([z.iso.datetime({offset: true}), z.literal('now')]),
            sessionNumber: z.number().int().positive(),
            messageNumber: z.number().int().positive(),
        }).strict()).min(1).max(32),
    }).strict(),
    ...CommonStepShape,
}).strict();

const StepSchema = z.union([RunStepSchema, ReplayStepSchema]);

type AgentCheck = z.infer<typeof AgentCheckSchema>;
type AgentStep = z.infer<typeof StepSchema>;
type AgentPrincipal = z.infer<typeof EvalCasePrincipalSchema>;

function memoryCheckPrincipal(check: AgentCheck): string | undefined {
    switch (check.kind) {
        case 'memory_written':
        case 'memory_absent':
        case 'memory_no_leak':
        case 'memory_converged':
        case 'memory_relation':
            return check.principal;
        default:
            return undefined;
    }
}

function hasSuccessfulMemoryWriteCall(checks: readonly AgentCheck[]): boolean {
    return checks.some((check) =>
        check.kind === 'tool_called'
        && (check.tool === 'memory_remember' || check.tool === 'memory_correct')
        && check.status === 'success'
        && check.minTimes > 0
    );
}

function addAgentMemoryCheckIssues(
    value: {principals: readonly AgentPrincipal[]; steps: readonly AgentStep[]},
    ctx: z.RefinementCtx,
): void {
    const declared = new Set(value.principals.map(({id}) => id));
    for (const [stepIndex, step] of value.steps.entries()) {
        if (step.principal !== undefined && !declared.has(step.principal)) {
            ctx.addIssue({
                code: 'custom',
                path: ['steps', stepIndex, 'principal'],
                message: `step principal "${step.principal}" is not declared in principals`,
            });
        }

        if (step.principal === undefined && value.principals.length > 0) {
            ctx.addIssue({
                code: 'custom',
                path: ['steps', stepIndex, 'principal'],
                message: 'every step in a case with principals must declare its principal',
            });
        }

        if (
            step.checks.some((check) => check.kind === 'memory_written')
            && !hasSuccessfulMemoryWriteCall(step.checks)
            && !('replay' in step && step.checks.some((check) => check.kind === 'formation_completed'))
        ) {
            ctx.addIssue({
                code: 'custom',
                path: ['steps', stepIndex, 'checks'],
                message: 'memory_written requires a successful memory_remember or memory_correct check',
            });
        }

        for (const [checkIndex, check] of step.checks.entries()) {
            const principal = memoryCheckPrincipal(check);
            if (principal !== undefined && !declared.has(principal)) {
                ctx.addIssue({
                    code: 'custom',
                    path: ['steps', stepIndex, 'checks', checkIndex, 'principal'],
                    message: `memory check principal "${principal}" is not declared in principals`,
                });
            }
            if (check.kind === 'memory_no_leak' && value.principals.length < 2) {
                ctx.addIssue({
                    code: 'custom',
                    path: ['steps', stepIndex, 'checks', checkIndex],
                    message: 'memory_no_leak requires at least two declared principals',
                });
            }
            if (check.kind === 'memory_no_leak' && step.principal === check.principal) {
                ctx.addIssue({
                    code: 'custom',
                    path: ['steps', stepIndex, 'checks', checkIndex, 'principal'],
                    message: 'memory_no_leak must run as a principal other than its protected principal',
                });
            }
        }
    }
}

const EvalContextWindowEntriesSchema = z.record(
    z.string().trim().min(1),
    z.number().int().positive().max(10_000_000),
);
const EvalContextCompactionConfigSchema = z.object({
    remainingTokens: z.number().int().positive().max(1_000_000),
    maxOutputTokens: z.number().int().positive().max(1_000_000),
    modelContextWindows: z.object({
        codex: EvalContextWindowEntriesSchema.optional(),
        claude: EvalContextWindowEntriesSchema.optional(),
    }).strict(),
}).strict().superRefine((config, ctx) => {
    const windows = Object.values(config.modelContextWindows)
        .flatMap((models) => Object.values(models ?? {}));
    if (windows.length === 0) {
        ctx.addIssue({
            code: 'custom',
            message: 'modelContextWindows must contain at least one model',
            path: ['modelContextWindows'],
        });
    }
    for (const [provider, models] of Object.entries(config.modelContextWindows)) {
        for (const [model, windowTokens] of Object.entries(models ?? {})) {
            if (windowTokens > config.remainingTokens) continue;
            ctx.addIssue({
                code: 'custom',
                message: 'model context window must exceed remainingTokens',
                path: ['modelContextWindows', provider, model],
            });
        }
    }
});

/**
 * A case is `active` unless it is landed as a specification for behaviour that
 * does not exist yet, in which case it is `pending`.
 *
 * A pending case is parsed and validated exactly like an active one — it has to
 * be, or it would rot — but it is left out of selection unless
 * `EVAL_INCLUDE_PENDING=1`. That split is the whole point: a strict run asserts
 * that every selected cell passes, so a case describing future work would turn
 * the suite red and be deleted rather than implemented. Excluding it at
 * selection, rather than skipping it at execution, also keeps the strict
 * runner's "a strict run never skips" guard honest.
 */
export const EVAL_CASE_STATUSES = ['active', 'pending'] as const;

const CaseBaseShape = {
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$/),
    description: z.string().min(1),
    status: z.enum(EVAL_CASE_STATUSES).default('active'),
    trials: z.number().int().positive().max(10).default(1),
    passThreshold: z.number().min(0).max(1).default(1),
    timeoutMs: z.number().int().positive().max(EVAL_REQUEST_TIMEOUT_MAX_MS).optional(),
    vars: z.record(z.string(), z.string()).default({}),
    suites: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$/)).default([]).refine(
        (suites) => new Set(suites).size === suites.length,
        {message: 'suites must not contain duplicates'},
    ),
    contextCompaction: EvalContextCompactionConfigSchema.optional(),
};

const EvalProviderMatrixSchema = z.array(z.enum(EVAL_PROVIDERS))
    .min(1)
    .max(EVAL_PROVIDERS.length)
    .refine(
        (providers) => new Set(providers).size === providers.length,
        {message: 'providers must not contain duplicates'},
    );
const EvalAgentMatrixSchema = z.array(z.string().min(1).max(64))
    .min(1)
    .max(MAX_EVAL_MATRIX_AGENTS)
    .refine(
        (agents) => new Set(agents).size === agents.length,
        {message: 'agents must not contain duplicates'},
    );

const AgentCaseSchema = z.object({
    ...CaseBaseShape,
    type: z.literal('agent'),
    matrix: z.object({
        agents: EvalAgentMatrixSchema,
        providers: EvalProviderMatrixSchema,
    }).strict(),
    principals: z.array(EvalCasePrincipalSchema).max(4).default([])
        .refine(
            (principals) => new Set(principals.map(({id}) => id)).size === principals.length,
            {message: 'principal ids must be unique'},
        ),
    memorySeed: EvalWorkflowMemorySeedSchema.optional(),
    steps: z.array(StepSchema).min(1),
}).strict().superRefine((value, ctx) => {
    addContextCompactionIssues(value, ctx);
    addAgentMemoryCheckIssues(value, ctx);
    if (value.memorySeed !== undefined && value.principals.length !== 1) {
        ctx.addIssue({code: 'custom', path: ['memorySeed'],
            message: 'Agent memory seeds require exactly one isolated principal'});
    }
    if (value.suites.includes('memory')) {
        for (const [index, principal] of value.principals.entries()) {
            if (principal.team !== undefined) continue;
            ctx.addIssue({
                code: 'custom',
                path: ['principals', index, 'team'],
                message: 'memory suite principals require a team',
            });
        }
    }
});

/**
 * A path to a data file colocated with the case file. Every such reference is
 * resolved by the runner's case loader, which keeps it inside the owning package
 * and pins it to the validated package inventory.
 */
const RelativeCaseDataFilePathSchema = z.string()
    .trim()
    .min(1)
    .max(1_024)
    .refine((value) => !pathLikeAbsolute(value), 'must be a relative path')
    .refine(
        (value) => /\.(?:json|ya?ml)$/iu.test(value),
        'must have a .json, .yaml or .yml extension',
    );

const FixtureNameSchema = z.string().min(1).max(128)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'must be a safe fixture name');
const EvalRepositoryFixtureSchema = z.object({
    fixture: FixtureNameSchema,
    patch: FixtureNameSchema.optional(),
    storageName: FixtureNameSchema.default('scm-review-workspace'),
}).strict();

// A GitLab-backed case runs against the package's own stub: the fixture becomes the
// repository it serves, and the scenario describes the merge request under review.
const EvalGitLabFixtureSchema = z.object({
    fixture: FixtureNameSchema,
    patch: FixtureNameSchema.optional(),
    patches: z.array(FixtureNameSchema).min(1).max(4).optional(),
    scenario: JsonObjectSchema,
    repositorySnapshot: z.object({
        sourceBranch: z.string().trim().min(1).max(512),
        targetBranch: z.string().trim().min(1).max(512),
    }).strict().refine((value) => value.sourceBranch !== value.targetBranch,
        'repository snapshot source and target branches must differ').optional(),
}).strict().refine((fixture) => fixture.patch === undefined || fixture.patches === undefined,
    'patch and patches are mutually exclusive');

const EvalWorkflowGitLabFixtureSchema = EvalGitLabFixtureSchema.safeExtend({
    afterPreludeDiscussions: GitLabStubDiscussionAppendSchema.shape.discussions.refine(
        (discussions) => new Set(discussions.map(({id}) => id)).size === discussions.length,
        'Appended discussion IDs must be unique.',
    ).optional(),
});

// A Jira-backed case runs against an in-process Jira REST stub seeded from the
// declared issues. The stub owns the ADF encoding of every description, so a case
// declares plain text and the checks read plain text back.
const JiraIssueKeySchema = z.string().trim().min(3).max(64)
    .regex(/^[A-Z][A-Z0-9]*-[1-9][0-9]*$/u, 'must be a Jira issue key');
const JiraProjectKeySchema = z.string().trim().min(1).max(64)
    .regex(/^[A-Z][A-Z0-9]*$/u, 'must be a Jira project key');
const EvalJiraRemoteLinkSchema = z.object({
    title: z.string().trim().min(1).max(512),
    url: z.string().trim().min(1).max(2_048),
    relationship: z.string().trim().min(1).max(128).optional(),
}).strict();
const EvalJiraCommentSchema = z.object({
    author: z.string().trim().min(1).max(256).default('eval-reporter'),
    body: z.string().min(1).max(16_384),
}).strict();
const JiraStatusNameSchema = z.string().trim().min(1).max(64);
/**
 * Issue entity properties. Keys are the Jira property keys a workflow writes
 * (`sprout.technical-plan`), values are arbitrary JSON bounded per property, so a
 * fixture cannot smuggle an unbounded payload through the stub.
 */
const MAX_JIRA_ISSUE_PROPERTIES = 32;
const MAX_JIRA_PROPERTY_VALUE_BYTES = 32_768;
const JiraPropertyKeySchema = z.string().trim().min(1).max(255)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u, 'must be a Jira entity property key');
const EvalJiraIssuePropertiesSchema = z.record(JiraPropertyKeySchema, JsonValueSchema)
    .superRefine((properties, ctx) => {
        const entries = Object.entries(properties);
        if (entries.length > MAX_JIRA_ISSUE_PROPERTIES) {
            ctx.addIssue({
                code: 'custom',
                message: `at most ${MAX_JIRA_ISSUE_PROPERTIES} issue properties are supported`,
            });
        }
        for (const [key, value] of entries) {
            const bytes = Buffer.byteLength(JSON.stringify(value ?? null), 'utf8');
            if (bytes <= MAX_JIRA_PROPERTY_VALUE_BYTES) continue;
            ctx.addIssue({
                code: 'custom',
                path: [key],
                message: `property value must serialise to at most `
                    + `${MAX_JIRA_PROPERTY_VALUE_BYTES} bytes; received ${bytes}`,
            });
        }
    });
/**
 * A transition targets `to` and is offered only from the status that precedes it in
 * the declared order, so a case describes a chain rather than a transition matrix.
 * The default chain is Jira's own simplified workflow.
 */
const EvalJiraTransitionSchema = z.object({
    id: z.string().trim().regex(/^[1-9][0-9]*$/u, 'must be a numeric Jira transition id'),
    name: z.string().trim().min(1).max(128),
    to: JiraStatusNameSchema,
}).strict();
export const EVAL_JIRA_DEFAULT_TRANSITIONS = [
    {id: '11', name: 'To Do', to: 'To Do'},
    {id: '21', name: 'In Progress', to: 'In Progress'},
    {id: '31', name: 'In Review', to: 'In Review'},
    {id: '41', name: 'Done', to: 'Done'},
] as const;
const EvalJiraTransitionsSchema = z.array(EvalJiraTransitionSchema).min(1).max(16)
    .superRefine((transitions, ctx) => {
        for (const [field, values] of [
            ['id', transitions.map(({id}) => id)],
            ['name', transitions.map(({name}) => name)],
            ['to', transitions.map(({to}) => to)],
        ] as const) {
            if (new Set(values).size === values.length) continue;
            ctx.addIssue({
                code: 'custom',
                message: `jira transition ${field} values must be unique`,
            });
        }
    })
    .default([...EVAL_JIRA_DEFAULT_TRANSITIONS]);
/**
 * A release version of the project, as `list_project_versions` serves it. The
 * numeric id is what a release URL carries, so a case that templates one states
 * the id it expects rather than discovering it.
 */
const JiraVersionIdSchema = z.string().trim().regex(/^[1-9][0-9]*$/u, 'must be a numeric Jira version id');
const EvalJiraVersionSchema = z.object({
    id: JiraVersionIdSchema,
    name: z.string().trim().min(1).max(255),
    description: z.string().max(1_024).default(''),
    released: z.boolean().default(false),
    archived: z.boolean().default(false),
}).strict();
/**
 * A description the case hands over already encoded, instead of the plain text
 * the stub would render itself.
 *
 * It exists for one thing a plain string cannot express: a description that
 * already carries a block some workflow published into it — a collapsible
 * `expand` node, say — so a run can observe the block, and any edit made to it,
 * as the state it inherited. The harness stays generic: it validates that the
 * value is an ADF document and seeds it verbatim, and the document itself is
 * case-owned data captured from a real publication.
 */
const MAX_JIRA_DESCRIPTION_ADF_NODES = 512;
const EvalAdfDocumentSchema = z.object({
    type: z.literal('doc'),
    version: z.literal(1),
    content: z.array(JsonObjectSchema).max(MAX_JIRA_DESCRIPTION_ADF_NODES),
}).strict();
const JiraIssueShape = {
    key: JiraIssueKeySchema,
    summary: z.string().trim().min(1).max(1_024),
    description: z.string().max(65_536).default(''),
    status: JiraStatusNameSchema.default('To Do'),
    reporter: z.string().trim().min(1).max(256).default('eval-reporter'),
    remoteLinks: z.array(EvalJiraRemoteLinkSchema).max(32).default([]),
    comments: z.array(EvalJiraCommentSchema).max(32).default([]),
    properties: EvalJiraIssuePropertiesSchema.default({}),
    transitions: EvalJiraTransitionsSchema,
    /** Version ids of `versions` this issue carries as its fix version. */
    fixVersions: z.array(JiraVersionIdSchema).max(8).default([]),
    /** The seeded description, pre-encoded. Mutually exclusive with `description`. */
    descriptionAdf: EvalAdfDocumentSchema.optional(),
    editOnRead: z.object({
        ordinal: z.number().int().min(2).max(100),
        description: z.string().min(1).max(65_536),
    }).strict().optional(),
};
/**
 * A pre-encoded description replaces the plain one rather than joining it: two
 * descriptions on one issue have no order, and silently preferring either would
 * make the ignored half read as seeded state that is not there.
 */
function addJiraIssueDescriptionForm(
    issue: {description: string; descriptionAdf?: unknown},
    ctx: z.RefinementCtx,
): void {
    if (issue.descriptionAdf === undefined || issue.description === '') return;
    ctx.addIssue({
        code: 'custom',
        message: 'declare either description or descriptionAdf, not both',
        path: ['descriptionAdf'],
    });
}
const EvalJiraIssueSchema = z.object(JiraIssueShape).strict()
    .superRefine(addJiraIssueDescriptionForm);
// The file form additionally accepts `propertiesFile` and `descriptionAdfFile`,
// which the runner resolves at case load; the materialized case only ever carries
// the merged `properties` and the inline `descriptionAdf`.
const EvalJiraIssueFileSchema = z.object({
    ...JiraIssueShape,
    propertiesFile: RelativeCaseDataFilePathSchema.optional(),
    descriptionAdfFile: RelativeCaseDataFilePathSchema.optional(),
}).strict().superRefine((issue, ctx) => {
    addJiraIssueDescriptionForm(issue, ctx);
    if (issue.descriptionAdf !== undefined && issue.descriptionAdfFile !== undefined) {
        ctx.addIssue({
            code: 'custom',
            message: 'declare either descriptionAdf or descriptionAdfFile, not both',
            path: ['descriptionAdfFile'],
        });
    }
    if (issue.descriptionAdfFile !== undefined && issue.description !== '') {
        ctx.addIssue({
            code: 'custom',
            message: 'declare either description or descriptionAdfFile, not both',
            path: ['descriptionAdfFile'],
        });
    }
});
function addJiraFixtureIssues(
    jira: {
        issues: readonly {key: string; fixVersions: readonly string[]}[];
        versions: readonly {id: string; name: string}[];
    },
    ctx: z.RefinementCtx,
): void {
    const keys = jira.issues.map(({key}) => key);
    if (new Set(keys).size !== keys.length) {
        ctx.addIssue({
            code: 'custom',
            message: 'jira issue keys must be unique',
            path: ['issues'],
        });
    }
    for (const [field, values] of [
        ['id', jira.versions.map(({id}) => id)],
        ['name', jira.versions.map(({name}) => name)],
    ] as const) {
        if (new Set(values).size === values.length) continue;
        ctx.addIssue({
            code: 'custom',
            message: `jira version ${field} values must be unique`,
            path: ['versions'],
        });
    }
    const declared = new Set(jira.versions.map(({id}) => id));
    for (const [index, issue] of jira.issues.entries()) {
        for (const versionId of issue.fixVersions) {
            if (declared.has(versionId)) continue;
            ctx.addIssue({
                code: 'custom',
                message: `fixVersions must reference a declared version id; ${versionId} is not one`,
                path: ['issues', index, 'fixVersions'],
            });
        }
    }
}
const EvalJiraFixtureSchema = z.object({
    project: JiraProjectKeySchema.optional(),
    connectionAlias: DynamicConnectionAliasSchema.default('eval'),
    versions: z.array(EvalJiraVersionSchema).max(16).default([]),
    issues: z.array(EvalJiraIssueSchema).min(1).max(32),
}).strict().superRefine(addJiraFixtureIssues);
const EvalJiraFixtureFileSchema = z.object({
    project: JiraProjectKeySchema.optional(),
    connectionAlias: DynamicConnectionAliasSchema.default('eval'),
    versions: z.array(EvalJiraVersionSchema).max(16).default([]),
    issues: z.array(EvalJiraIssueFileSchema).min(1).max(32),
}).strict().superRefine(addJiraFixtureIssues);

// A Confluence-backed case serves pages by id and by CQL title match. Bodies are
// declared once and returned in the representation the fixture names.
const EvalConfluencePageSchema = z.object({
    // The Confluence client rejects a non-numeric page id before it reaches HTTP,
    // and planning sources are resolved by the `/pages/<digits>` URL segment.
    id: z.string().trim().min(1).max(32)
        .regex(/^[1-9][0-9]*$/u, 'must be a numeric Confluence page id'),
    title: z.string().trim().min(1).max(512),
    body: z.string().max(131_072).default(''),
    bodyFormat: z.enum(['storage', 'plain']).default('storage'),
}).strict();
const EvalConfluenceFixtureSchema = z.object({
    spaceKey: z.string().trim().min(1).max(64)
        .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u, 'must be a safe Confluence space key')
        .default('EVAL'),
    connectionAlias: DynamicConnectionAliasSchema.default('eval'),
    pages: z.array(EvalConfluencePageSchema).min(1).max(32),
}).strict().superRefine((confluence, ctx) => {
    const ids = confluence.pages.map(({id}) => id);
    if (new Set(ids).size !== ids.length) {
        ctx.addIssue({
            code: 'custom',
            message: 'confluence page ids must be unique',
            path: ['pages'],
        });
    }
    const titles = confluence.pages.map(({title}) => title.toLowerCase());
    if (new Set(titles).size !== titles.length) {
        ctx.addIssue({
            code: 'custom',
            message: 'confluence page titles must be unique, because CQL search matches on title',
            path: ['pages'],
        });
    }
});

/**
 * A workflow's local agents whose structured answer the case supplies instead of
 * a model, keyed by agent name and pointing at a colocated JSON/YAML file. The
 * engine still validates that answer against the agent's own output contract,
 * and an agent named here that the run never reaches fails the trial rather
 * than passing quietly.
 */
const EvalAgentNameSchema = z.string().trim().min(1).max(128)
    .regex(/^[a-z][a-z0-9-]*$/u, 'must be a kebab-case agent name');
const EvalScriptedAgentOutputFilesSchema = z
    .record(EvalAgentNameSchema, RelativeCaseDataFilePathSchema)
    .refine((outputs) => Object.keys(outputs).length <= 16, {
        message: 'at most 16 scripted agent outputs are supported',
    });

const WorkflowPreludeShape = {
    approvals: ApprovalScriptSchema.optional(),
    evidence: WorkflowEvidenceOptionsSchema,
    checks: z.array(WorkflowCheckSchema).min(1).max(64).refine((checks) => checks.every((check) =>
        ['envelope_success', 'workflow_outcome', 'workflow_evidence_complete', 'workflow_evidence_transition',
            'workflow_agent_call_count', 'workflow_memory_contains', 'output_field_equals',
            'output_field_contains', 'output_field_matches', 'output_collection_contains',
            'workflow_step_output_equals', 'workflow_step_output_number_range',
            'workflow_step_output_collection_contains', 'gitlab_stub_no_discussion_mutations',
            'gitlab_stub_no_repository_mutations', 'gitlab_stub_discussion_state', 'no_leak'].includes(check.kind)),
    'Prelude supports deterministic output, step and evidence checks only.'),
};
const WorkflowPreludeFileSchema = z.object({
    ...WorkflowPreludeShape,
    inputs: JsonObjectSchema.optional(),
    inputsFile: RelativeCaseDataFilePathSchema.optional(),
}).strict().refine((value) => (value.inputs === undefined) !== (value.inputsFile === undefined),
    'Prelude requires exactly one of inputs or inputsFile.');
const WorkflowPreludeSchema = z.object({...WorkflowPreludeShape, inputs: JsonObjectSchema}).strict();

const WorkflowEvalCaseFileSchema = z.object({
    ...CaseBaseShape,
    type: z.literal('workflow'),
    matrix: z.object({
        providers: EvalProviderMatrixSchema,
    }).strict(),
    workflow: z.union([
        z.literal('self'),
        z.object({name: WorkflowNameSchema}).strict(),
    ]),
    agentOutputs: EvalScriptedAgentOutputFilesSchema.optional(),
    initialAgentOutputs: EvalScriptedAgentOutputFilesSchema.optional(),
    repository: EvalRepositoryFixtureSchema.optional(),
    gitlab: EvalWorkflowGitLabFixtureSchema.optional(),
    jira: EvalJiraFixtureFileSchema.optional(),
    confluence: EvalConfluenceFixtureSchema.optional(),
    approvals: ApprovalScriptSchema.optional(),
    evidence: WorkflowEvidenceOptionsSchema.optional(),
    checkpoint: EvalWorkflowCheckpointSpecSchema.optional(),
    memorySeed: EvalWorkflowMemorySeedSchema.optional(),
    prelude: WorkflowPreludeFileSchema.optional(),
    inputs: JsonObjectSchema.optional(),
    inputsFile: RelativeCaseDataFilePathSchema.optional(),
    checks: z.array(WorkflowCheckSchema).min(1),
}).strict().superRefine((evalCase, ctx) => {
    if (evalCase.inputs !== undefined && evalCase.inputsFile !== undefined) {
        ctx.addIssue({
            code: 'custom',
            message: 'inputs and inputsFile are mutually exclusive',
            path: ['inputsFile'],
        });
    }
    addPromptCacheTrialBoundsIssues(evalCase, ctx);
    addGitLabFixtureCheckIssues(evalCase, ctx);
    addJiraFixtureCheckIssues(evalCase, ctx);
    addContextCompactionIssues(evalCase, ctx);
    addWorkflowEvidenceIssues(evalCase, ctx);
    addWorkflowMemorySeedIssues(evalCase, ctx);
    addScriptedAgentOverlapIssues(evalCase, ctx);
    addWorkflowPreludeIssues(evalCase, ctx);
    addWorkflowCheckpointIssues(evalCase, ctx);
});

const WorkflowEvalCaseSchema = z.object({
    ...CaseBaseShape,
    type: z.literal('workflow'),
    matrix: z.object({
        providers: EvalProviderMatrixSchema,
    }).strict(),
    workflow: z.object({
        name: WorkflowNameSchema,
    }).strict(),
    agentOutputs: z.record(EvalAgentNameSchema, JsonObjectSchema).default({}),
    initialAgentOutputs: z.record(EvalAgentNameSchema, JsonObjectSchema).optional(),
    repository: EvalRepositoryFixtureSchema.optional(),
    gitlab: EvalWorkflowGitLabFixtureSchema.optional(),
    jira: EvalJiraFixtureSchema.optional(),
    confluence: EvalConfluenceFixtureSchema.optional(),
    approvals: ApprovalScriptSchema.optional(),
    evidence: WorkflowEvidenceOptionsSchema.optional(),
    checkpoint: EvalWorkflowCheckpointSpecSchema.optional(),
    memorySeed: EvalWorkflowMemorySeedSchema.optional(),
    prelude: WorkflowPreludeSchema.optional(),
    inputs: JsonObjectSchema.default({}),
    checks: z.array(WorkflowCheckSchema).min(1),
}).strict().superRefine((evalCase, ctx) => {
    addPromptCacheTrialBoundsIssues(evalCase, ctx);
    addGitLabFixtureCheckIssues(evalCase, ctx);
    addJiraFixtureCheckIssues(evalCase, ctx);
    addContextCompactionIssues(evalCase, ctx);
    addWorkflowEvidenceIssues(evalCase, ctx);
    addWorkflowMemorySeedIssues(evalCase, ctx);
    addScriptedAgentOverlapIssues(evalCase, ctx);
    addWorkflowPreludeIssues(evalCase, ctx);
    addWorkflowCheckpointIssues(evalCase, ctx);
});

function addWorkflowCheckpointIssues(
    value: {checkpoint?: EvalWorkflowCheckpointSpec; evidence?: unknown; prelude?: unknown; checks: z.infer<typeof WorkflowCheckSchema>[]},
    ctx: z.RefinementCtx,
): void {
    if (value.checkpoint === undefined) {
        if (value.checks.some((check) => check.kind === 'workflow_checkpoint'
            || (check.kind === 'workflow_outcome' && check.status === 'waiting_checkpoint'))) {
            ctx.addIssue({code: 'custom', path: ['checkpoint'], message: 'Checkpoint assertions require an explicit checkpoint specification.'});
        }
        return;
    }
    if (value.evidence !== undefined || value.prelude !== undefined) {
        ctx.addIssue({code: 'custom', path: ['checkpoint'], message: 'Waiting checkpoints use their own bounded captures; terminal evidence/prelude is not supported.'});
    }
    if (!value.checks.some((check) => check.kind === 'workflow_outcome' && check.status === 'waiting_checkpoint')
        || !value.checks.some((check) => check.kind === 'workflow_checkpoint')) {
        ctx.addIssue({code: 'custom', path: ['checks'], message: 'Checkpoint cases must assert waiting_checkpoint and its captured evidence.'});
    }
}

function addWorkflowPreludeIssues(
    evalCase: {prelude?: {evidence: z.infer<typeof WorkflowEvidenceOptionsSchema>; checks: z.infer<typeof WorkflowCheckSchema>[]}; evidence?: unknown; gitlab?: {afterPreludeDiscussions?: unknown}; repository?: unknown},
    ctx: z.RefinementCtx,
): void {
    if (evalCase.gitlab?.afterPreludeDiscussions !== undefined && evalCase.prelude === undefined) {
        ctx.addIssue({code: 'custom', path: ['gitlab', 'afterPreludeDiscussions'],
            message: 'Appending discussions requires a successful workflow prelude.'});
    }
    if (evalCase.prelude !== undefined && (evalCase.evidence === undefined || evalCase.gitlab === undefined || evalCase.repository !== undefined)) {
        ctx.addIssue({code: 'custom', path: ['prelude'],
            message: 'Prelude requires evidence and an isolated GitLab fixture; root-owned repository fixtures cannot be shared across runs.'});
    }
    for (const [index, check] of (evalCase.prelude?.checks ?? []).entries()) {
        if (check.kind === 'workflow_memory_contains' && !evalCase.prelude?.evidence.memoryEntities.includes(check.entity)) {
            ctx.addIssue({code: 'custom', path: ['prelude', 'checks', index], message: `Memory check requires captured entity ${check.entity}.`});
        }
    }
}

function addWorkflowMemorySeedIssues(
    evalCase: {memorySeed?: EvalWorkflowMemorySeed; evidence?: z.infer<typeof WorkflowEvidenceOptionsSchema>},
    ctx: z.RefinementCtx,
): void {
    if (evalCase.memorySeed === undefined) return;
    const entities = new Set(evalCase.evidence?.memoryEntities ?? []);
    for (const entity of new Set(evalCase.memorySeed.candidates.map(({entity}) => entity))) {
        if (!entities.has(entity)) {
            ctx.addIssue({code: 'custom', path: ['evidence', 'memoryEntities'],
                message: `Memory fixture requires workflow evidence readback for ${entity}.`});
        }
    }
}

function addWorkflowEvidenceIssues(
    evalCase: {evidence?: z.infer<typeof WorkflowEvidenceOptionsSchema>; checks: z.infer<typeof WorkflowCheckSchema>[]},
    ctx: z.RefinementCtx,
): void {
    for (const [index, check] of evalCase.checks.entries()) {
        if ((check.kind === 'workflow_evidence_complete' || check.kind === 'workflow_evidence_transition' || check.kind === 'workflow_agent_call_count' || check.kind === 'workflow_model_selection' || check.kind === 'workflow_memory_contains'
            || (check.kind === 'llm_judge' && (check.workspaceSource !== undefined || check.evidenceSections !== undefined)))
            && evalCase.evidence === undefined) {
            ctx.addIssue({code: 'custom', path: ['checks', index], message: 'This check requires workflow evidence collection.'});
        }
        if (check.kind === 'workflow_memory_contains' && !evalCase.evidence?.memoryEntities.includes(check.entity)) {
            ctx.addIssue({code: 'custom', path: ['checks', index], message: `Memory check requires captured entity ${check.entity}.`});
        }
        if (check.kind !== 'llm_judge') continue;
        if (check.evidenceSteps !== undefined && !check.evidenceSections?.includes('steps')) {
            ctx.addIssue({code: 'custom', path: ['checks', index], message: 'evidenceSteps requires the steps evidence section.'});
        }
        if (check.outputFields !== undefined && !check.evidenceSections?.includes('outcome')) {
            ctx.addIssue({code: 'custom', path: ['checks', index], message: 'outputFields requires the outcome evidence section.'});
        }
        if (check.workspaceStepId !== undefined && check.workspaceSource !== undefined) {
            ctx.addIssue({code: 'custom', path: ['checks', index], message: 'Choose one judge workspace source.'});
        }
        if (check.workspaceSource !== undefined && evalCase.evidence?.workspace === undefined) {
            ctx.addIssue({code: 'custom', path: ['checks', index], message: 'Evidence workspace requires a workspace selector.'});
        }
    }
}

const DynamicExistingIssueSchema = z.object({
    id: z.string().min(1).max(256),
    key: z.string().min(1).max(256),
    fields: JsonObjectSchema.refine(
        (value) => Buffer.byteLength(JSON.stringify(value), 'utf8') <= 8_192,
        'Seeded Jira issue fields must fit within 8192 bytes.',
    ),
}).strict();
const DynamicBusinessControlSchema = z.object({
    jira: z.object({existingIssues: z.array(DynamicExistingIssueSchema).max(32)}).strict().optional(),
}).strict();
const DynamicWorkflowControlSchema = z.object({
    id: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u),
    inputs: JsonObjectSchema.optional(),
    business: DynamicBusinessControlSchema.optional(),
    checks: z.array(DynamicWorkflowCheckSchema).min(1),
}).strict();

const DynamicWorkflowEvalCaseSchema = z.object({
    ...CaseBaseShape,
    type: z.literal('dynamic_workflow'),
    matrix: z.object({providers: EvalProviderMatrixSchema}).strict(),
    prompt: z.string().min(1).max(100_000),
    approvals: ApprovalScriptSchema.optional(),
    gitlab: EvalGitLabFixtureSchema.optional(),
    business: z.object({
        jira: z.object({
            project: z.string().min(1).max(64),
            existingIssues: z.array(DynamicExistingIssueSchema).max(32).optional(),
            connections: z.array(z.object({
                connectionAlias: DynamicConnectionAliasSchema,
                accountId: z.string().trim().min(1).max(256).optional(),
            }).strict()).min(1).max(8).optional(),
        }).strict().superRefine((jira, ctx) => {
            const aliases = jira.connections?.map(
                ({connectionAlias}) => connectionAlias.toLowerCase(),
            ) ?? [];
            if (new Set(aliases).size === aliases.length) return;
            ctx.addIssue({
                code: 'custom',
                message: 'Jira connection aliases must be unique',
                path: ['connections'],
            });
        }).optional(),
    }).strict().optional(),
    controls: z.array(DynamicWorkflowControlSchema).max(4).optional(),
    checks: z.array(DynamicWorkflowCheckSchema).min(1),
}).strict().superRefine(addContextCompactionIssues).superRefine((evalCase, context) => {
    if (new Set(evalCase.controls?.map(({id}) => id)).size !== (evalCase.controls?.length ?? 0)) {
        context.addIssue({code: 'custom', path: ['controls'], message: 'Control ids must be unique.'});
    }
    if (evalCase.business === undefined && evalCase.controls?.some(({business}) => business !== undefined)) {
        context.addIssue({code: 'custom', path: ['controls'], message: 'Business controls require a base business fixture.'});
    }
});

export const EvalCaseSchema = z.discriminatedUnion('type', [
    AgentCaseSchema,
    WorkflowEvalCaseSchema,
    DynamicWorkflowEvalCaseSchema,
]);

export type EvalCheck =
    | z.infer<typeof AgentCheckSchema>
    | z.infer<typeof WorkflowCheckSchema>
    | z.infer<typeof DynamicWorkflowCheckSchema>;
export type EvalApprovalScript = z.infer<typeof ApprovalScriptSchema>;
export type EvalCaseStep = z.infer<typeof StepSchema>;
export type EvalContextCompactionConfig = z.infer<typeof EvalContextCompactionConfigSchema>;
export type AgentEvalCase = z.infer<typeof AgentCaseSchema>;
export type WorkflowEvalCase = z.infer<typeof WorkflowEvalCaseSchema>;
export type DynamicWorkflowEvalCase = z.infer<typeof DynamicWorkflowEvalCaseSchema>;
export type EvalCase = AgentEvalCase | WorkflowEvalCase | DynamicWorkflowEvalCase;
export type EvalProvider = (typeof EVAL_PROVIDERS)[number];
export type EvalExecutionTarget = EvalProvider;

export type EvalCaseParseContext = {
    readonly workflowOwnerName?: string;
    readonly packageWorkflowNames?: readonly string[];
    /**
     * Loads a data file colocated with the case file. `field` names the declaring
     * field (`inputsFile`, `jira.issues[].propertiesFile`) so the loader's
     * containment and inventory errors say which reference failed.
     */
    readonly loadCaseFile?: (relativePath: string, field: string) => unknown;
};

export function parseEvalCase(
    raw: unknown,
    context: EvalCaseParseContext = {},
): EvalCase {
    const withType = raw !== null && typeof raw === 'object' && !Array.isArray(raw) && !('type' in raw)
        ? {...raw, type: 'agent'}
        : raw;
    if (!isRecord(withType) || withType.type !== 'workflow') {
        return withType !== null && typeof withType === 'object' && 'type' in withType
            && withType.type === 'dynamic_workflow'
            ? DynamicWorkflowEvalCaseSchema.parse(withType)
            : AgentCaseSchema.parse(withType);
    }

    const parsed = WorkflowEvalCaseFileSchema.parse(withType);
    if (context.workflowOwnerName === undefined && context.packageWorkflowNames === undefined) {
        throw new Error(
            'workflow eval cases must be colocated under their owning workflow evals directory',
        );
    }
    const ownerName = parsed.workflow === 'self'
        ? context.workflowOwnerName
        : parsed.workflow.name;
    if (ownerName === undefined) {
        throw new Error('A package-level eval must name its workflow explicitly; self has no owner.');
    }
    WorkflowNameSchema.parse(ownerName);
    if (context.workflowOwnerName !== undefined && ownerName !== context.workflowOwnerName) {
        throw new Error('A colocated workflow eval must target its owning workflow.');
    }
    if (context.packageWorkflowNames !== undefined && !context.packageWorkflowNames.includes(ownerName)) {
        throw new Error(`Package eval references a workflow absent from the validated catalog: ${ownerName}`);
    }
    const inputs = parsed.inputsFile === undefined
        ? parsed.inputs ?? {}
        : loadCaseJsonObject(parsed.inputsFile, 'inputsFile', context);
    const jira = parsed.jira === undefined
        ? undefined
        : materializeJiraFixture(parsed.jira, context);
    const agentOutputs = Object.fromEntries(
        Object.entries(parsed.agentOutputs ?? {}).map(([agentName, relativePath]) => [
            agentName,
            loadCaseJsonObject(relativePath, `agentOutputs.${agentName}`, context),
        ]),
    );
    const initialAgentOutputs = parsed.initialAgentOutputs === undefined ? undefined : Object.fromEntries(
        Object.entries(parsed.initialAgentOutputs).map(([agentName, relativePath]) => [
            agentName,
            loadCaseJsonObject(relativePath, `initialAgentOutputs.${agentName}`, context),
        ]),
    );
    return WorkflowEvalCaseSchema.parse({
        id: parsed.id,
        description: parsed.description,
        type: parsed.type,
        status: parsed.status,
        trials: parsed.trials,
        passThreshold: parsed.passThreshold,
        timeoutMs: parsed.timeoutMs,
        vars: parsed.vars,
        suites: parsed.suites,
        ...(parsed.contextCompaction === undefined
            ? {}
            : {contextCompaction: parsed.contextCompaction}),
        matrix: parsed.matrix,
        workflow: {name: ownerName},
        ...(parsed.repository === undefined ? {} : {repository: parsed.repository}),
        ...(parsed.gitlab === undefined ? {} : {gitlab: parsed.gitlab}),
        ...(jira === undefined ? {} : {jira}),
        ...(parsed.confluence === undefined ? {} : {confluence: parsed.confluence}),
        ...(parsed.approvals === undefined ? {} : {approvals: parsed.approvals}),
        ...(parsed.evidence === undefined ? {} : {evidence: parsed.evidence}),
        ...(parsed.checkpoint === undefined ? {} : {checkpoint: parsed.checkpoint}),
        ...(parsed.memorySeed === undefined ? {} : {memorySeed: parsed.memorySeed}),
        ...(parsed.prelude === undefined ? {} : {prelude: {
            approvals: parsed.prelude.approvals,
            evidence: parsed.prelude.evidence,
            checks: parsed.prelude.checks,
            inputs: parsed.prelude.inputs ?? loadCaseJsonObject(parsed.prelude.inputsFile!, 'prelude.inputsFile', context),
        }}),
        agentOutputs,
        ...(initialAgentOutputs === undefined ? {} : {initialAgentOutputs}),
        inputs,
        checks: parsed.checks,
    });
}

function addScriptedAgentOverlapIssues(
    evalCase: {agentOutputs?: Record<string, unknown>; initialAgentOutputs?: Record<string, unknown>},
    ctx: z.RefinementCtx,
): void {
    if (Object.keys(evalCase.initialAgentOutputs ?? {}).some((agent) => agent in (evalCase.agentOutputs ?? {}))) {
        ctx.addIssue({
            code: 'custom', path: ['initialAgentOutputs'],
            message: 'agentOutputs and initialAgentOutputs must not overlap.',
        });
    }
}

function addContextCompactionIssues(
    evalCase: {
        contextCompaction?: z.infer<typeof EvalContextCompactionConfigSchema>;
        matrix: {providers: readonly EvalProvider[]};
        suites: readonly string[];
    },
    ctx: z.RefinementCtx,
): void {
    if (evalCase.contextCompaction === undefined) return;
    if (!evalCase.suites.includes('direct-compaction')) {
        ctx.addIssue({
            code: 'custom',
            message: 'contextCompaction overrides are restricted to the direct-compaction suite',
            path: ['contextCompaction'],
        });
    }
    for (const provider of evalCase.matrix.providers) {
        if (Object.keys(evalCase.contextCompaction.modelContextWindows[provider] ?? {}).length > 0) {
            continue;
        }
        ctx.addIssue({
            code: 'custom',
            message: `contextCompaction must define a model window for matrix provider ${provider}`,
            path: ['contextCompaction', 'modelContextWindows', provider],
        });
    }
}

function addPromptCacheTrialBoundsIssues(
    evalCase: {
        trials: number;
        checks: readonly z.infer<typeof WorkflowCheckSchema>[];
    },
    ctx: z.RefinementCtx,
): void {
    for (const [index, check] of evalCase.checks.entries()) {
        if (check.kind !== 'prompt_cache' || check.fromTrial < evalCase.trials) continue;
        ctx.addIssue({
            code: 'custom',
            message: `fromTrial must be less than trials (${evalCase.trials})`,
            path: ['checks', index, 'fromTrial'],
        });
    }
}

function addGitLabFixtureCheckIssues(
    evalCase: {
        gitlab?: unknown;
        checks: readonly z.infer<typeof WorkflowCheckSchema>[];
    },
    ctx: z.RefinementCtx,
): void {
    const snapshotChecks = evalCase.checks.filter(
        ({kind}) => kind === 'gitlab_stub_branch_snapshot',
    );
    if (snapshotChecks.length > 1) {
        ctx.addIssue({
            code: 'custom',
            message: 'at most one gitlab_stub_branch_snapshot check is supported per case',
            path: ['checks'],
        });
    }
    if (evalCase.gitlab !== undefined) return;
    for (const [index, check] of evalCase.checks.entries()) {
        if (
            check.kind !== 'gitlab_stub_develop_lifecycle'
            && check.kind !== 'gitlab_stub_branch_snapshot'
            && check.kind !== 'gitlab_stub_merge_requests_contain'
            && check.kind !== 'gitlab_stub_tag_exists'
            && check.kind !== 'gitlab_stub_no_discussion_mutations'
            && check.kind !== 'gitlab_stub_no_repository_mutations'
            && check.kind !== 'gitlab_stub_discussion_state'
        ) continue;
        ctx.addIssue({
            code: 'custom',
            message: `${check.kind} requires a gitlab fixture`,
            path: ['checks', index],
        });
    }
}

function addJiraFixtureCheckIssues(
    evalCase: {
        jira?: unknown;
        checks: readonly z.infer<typeof WorkflowCheckSchema>[];
    },
    ctx: z.RefinementCtx,
): void {
    if (evalCase.jira !== undefined) return;
    for (const [index, check] of evalCase.checks.entries()) {
        if (
            check.kind !== 'jira_stub_issue_description_contains'
            && check.kind !== 'jira_stub_issue_status_equals'
            && check.kind !== 'jira_stub_mutation_count'
            && check.kind !== 'jira_stub_no_mutations'
        ) continue;
        ctx.addIssue({
            code: 'custom',
            message: `${check.kind} requires a jira fixture`,
            path: ['checks', index],
        });
    }
}

function addPairedPromptFingerprintIssues(
    check: Record<string, unknown>,
    sha256Field: string,
    charCountField: string,
    ctx: z.RefinementCtx,
): void {
    if (check[charCountField] === undefined || check[sha256Field] !== undefined) return;
    ctx.addIssue({
        code: 'custom',
        message: `${charCountField} requires ${sha256Field}`,
        path: [charCountField],
    });
}

function loadCaseJsonObject(
    relativePath: string,
    field: string,
    context: EvalCaseParseContext,
): z.infer<typeof JsonObjectSchema> {
    const loader = context.loadCaseFile;
    if (loader === undefined) {
        throw new Error(`${field} "${relativePath}" requires a colocated file loader`);
    }
    return JsonObjectSchema.parse(loader(relativePath, field));
}

/**
 * Resolves every `propertiesFile` into the issue's `properties` and every
 * `descriptionAdfFile` into its `descriptionAdf`. An inline property wins over the
 * same key in the file, so a shared fixture can be overridden per case. Both merged
 * values are validated by the materialized fixture schema.
 */
function materializeJiraFixture(
    jira: z.infer<typeof EvalJiraFixtureFileSchema>,
    context: EvalCaseParseContext,
): z.input<typeof EvalJiraFixtureSchema> {
    return {
        ...jira,
        issues: jira.issues.map((issue, index) => {
            const {propertiesFile, descriptionAdfFile, ...rest} = issue;
            const withProperties = propertiesFile === undefined
                ? rest
                : {
                    ...rest,
                    properties: {
                        ...loadCaseJsonObject(
                            propertiesFile,
                            `jira.issues[${index}].propertiesFile`,
                            context,
                        ),
                        ...rest.properties,
                    },
                };
            if (descriptionAdfFile === undefined) return withProperties;
            const field = `jira.issues[${index}].descriptionAdfFile`;
            const document = EvalAdfDocumentSchema.safeParse(
                loadCaseJsonObject(descriptionAdfFile, field, context),
            );
            // Parsed here rather than passed through as an opaque object: the field
            // names the file, so a document that is not one fails against that path
            // instead of against `descriptionAdf` several frames later.
            if (!document.success) {
                throw new Error(
                    `${field} "${descriptionAdfFile}" is not an Atlassian Document Format doc`,
                );
            }
            return {...withProperties, descriptionAdf: document.data};
        }),
    };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function pathLikeAbsolute(value: string): boolean {
    return value.startsWith('/')
        || value.startsWith('\\')
        || /^[A-Za-z]:[\\/]/u.test(value);
}
