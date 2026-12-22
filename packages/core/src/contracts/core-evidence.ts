import {defineContract, z} from '@sprout/sdk/package';
import {
    HashValueSchema,
    PrincipalRefSchema,
    Rfc3339Schema,
    SemanticIdentifierSchema,
    UuidSchema,
} from './core-values';
import {
    RepositoryRefSchema,
    RevisionRefSchema,
} from './core-revisions';
import {sameJson} from './schema-refinements';
import {
    RESTRICTED_JSON_POINTER_PATTERN,
} from './schema-constraints';

export const LineRangeSchema = z.object({
    start: z.number().int().positive(),
    end: z.number().int().positive(),
}).strict().superRefine((range, context) => {
    if (range.end < range.start) {
        context.addIssue({
            code: 'custom',
            message: 'line range end must not precede start',
            path: ['end'],
        });
    }
});

export const RepositoryPathSchema = z.string()
    .trim()
    .min(1)
    .max(2_048)
    .refine((value) => !value.startsWith('/'), 'must be repository-relative')
    .refine((value) => !value.includes('\\'), 'must use POSIX separators')
    .refine(
        (value) => value.split('/').every((segment) =>
            segment.length > 0 && segment !== '.' && segment !== '..'
        ),
        'must not contain empty, current-directory, or parent-directory segments',
    );

const RestrictedResultPathSchema = z.string()
    .max(1_024)
    .regex(RESTRICTED_JSON_POINTER_PATTERN);

export const RepositoryEvidenceSourceSchema = z.object({
    kind: z.literal('repository'),
    repository: RepositoryRefSchema,
    revision: RevisionRefSchema,
    path: RepositoryPathSchema,
    lineRange: LineRangeSchema.optional(),
    symbol: z.string().trim().min(1).max(1_024).optional(),
    contentHash: HashValueSchema.optional(),
}).strict().superRefine((source, context) => {
    if (!sameJson(source.repository, source.revision.repository)) {
        context.addIssue({
            code: 'custom',
            message: 'revision repository must match source repository',
            path: ['revision', 'repository'],
        });
    }
});

export const WorkflowRunEvidenceSourceSchema = z.object({
    kind: z.literal('workflow_run'),
    runId: UuidSchema,
    workflowName: SemanticIdentifierSchema,
    resultPath: RestrictedResultPathSchema,
    contentHash: HashValueSchema.optional(),
}).strict();

export const WorkflowActionEvidenceSourceSchema = z.object({
    kind: z.literal('workflow_action'),
    runId: UuidSchema,
    actionId: UuidSchema,
    actionType: SemanticIdentifierSchema,
    resultPath: RestrictedResultPathSchema,
    contentHash: HashValueSchema.optional(),
}).strict();

export const ToolResultEvidenceSourceSchema = z.object({
    kind: z.literal('tool_result'),
    runId: UuidSchema,
    actionId: UuidSchema,
    toolName: SemanticIdentifierSchema,
    resultPath: RestrictedResultPathSchema,
    contentHash: HashValueSchema.optional(),
}).strict();

export const RuntimeLogEvidenceSourceSchema = z.object({
    kind: z.literal('runtime_log'),
    runId: UuidSchema,
    eventId: UuidSchema,
    stream: z.enum(['application', 'agent', 'tool', 'worker', 'external_adapter']),
    contentHash: HashValueSchema.optional(),
}).strict();

export const RuntimeMetricEvidenceSourceSchema = z.object({
    kind: z.literal('runtime_metric'),
    runId: UuidSchema,
    metricName: SemanticIdentifierSchema,
    sampledAt: Rfc3339Schema,
    value: z.number(),
    unit: SemanticIdentifierSchema,
    aggregation: z.enum(['instant', 'sum', 'average', 'min', 'max', 'rate']),
    windowStart: Rfc3339Schema.nullable(),
    windowEnd: Rfc3339Schema.nullable(),
    labels: z.record(
        z.string().trim().min(1).max(128),
        z.string().trim().max(512),
    ),
    contentHash: HashValueSchema.optional(),
}).strict().superRefine((source, context) => {
    if (Object.keys(source.labels).length > 64) {
        context.addIssue({
            code: 'custom',
            message: 'labels may contain at most 64 entries',
            path: ['labels'],
        });
    }
    if (source.aggregation === 'instant') {
        if (source.windowStart !== null || source.windowEnd !== null) {
            context.addIssue({
                code: 'custom',
                message: 'instant samples require null window bounds',
                path: ['windowStart'],
            });
        }
        return;
    }
    if (source.windowStart === null || source.windowEnd === null) {
        context.addIssue({
            code: 'custom',
            message: 'non-instant samples require both window bounds',
            path: ['windowStart'],
        });
    } else if (Date.parse(source.windowEnd) < Date.parse(source.windowStart)) {
        context.addIssue({
            code: 'custom',
            message: 'windowEnd must not precede windowStart',
            path: ['windowEnd'],
        });
    }
});

export const HumanPrincipalEvidenceSourceSchema = z.object({
    kind: z.literal('human_principal'),
    principal: PrincipalRefSchema,
}).strict();

export const WaitResponseEvidenceSourceSchema = z.object({
    kind: z.literal('wait_response'),
    waitRequestId: UuidSchema,
    responseId: UuidSchema,
    principal: PrincipalRefSchema,
    receivedAt: Rfc3339Schema,
    contentHash: HashValueSchema,
}).strict();

export const EvidenceSourceSchema = z.discriminatedUnion('kind', [
    RepositoryEvidenceSourceSchema,
    WorkflowRunEvidenceSourceSchema,
    WorkflowActionEvidenceSourceSchema,
    ToolResultEvidenceSourceSchema,
    RuntimeLogEvidenceSourceSchema,
    RuntimeMetricEvidenceSourceSchema,
    HumanPrincipalEvidenceSourceSchema,
    WaitResponseEvidenceSourceSchema,
]);

export const ClassificationEvidenceSourceSchema = z.discriminatedUnion('kind', [
    RepositoryEvidenceSourceSchema,
    WorkflowRunEvidenceSourceSchema,
    WorkflowActionEvidenceSourceSchema,
    ToolResultEvidenceSourceSchema,
    HumanPrincipalEvidenceSourceSchema,
]);

export const ProvenanceEvidenceSourceSchema = z.discriminatedUnion('kind', [
    RepositoryEvidenceSourceSchema,
    WorkflowRunEvidenceSourceSchema,
    WorkflowActionEvidenceSourceSchema,
    HumanPrincipalEvidenceSourceSchema,
]);

export const DecisionEvidenceSourceSchema = z.discriminatedUnion('kind', [
    RepositoryEvidenceSourceSchema,
    WorkflowRunEvidenceSourceSchema,
    WorkflowActionEvidenceSourceSchema,
    ToolResultEvidenceSourceSchema,
    RuntimeLogEvidenceSourceSchema,
    RuntimeMetricEvidenceSourceSchema,
    HumanPrincipalEvidenceSourceSchema,
    WaitResponseEvidenceSourceSchema,
]);

export const AnalysisEvidenceSourceSchema = z.discriminatedUnion('kind', [
    RepositoryEvidenceSourceSchema,
    WorkflowRunEvidenceSourceSchema,
    WorkflowActionEvidenceSourceSchema,
    ToolResultEvidenceSourceSchema,
    RuntimeLogEvidenceSourceSchema,
    RuntimeMetricEvidenceSourceSchema,
]);

function createEvidenceSchema<TSource extends z.ZodType>(source: TSource) {
    return z.object({
        id: UuidSchema,
        source,
        summary: z.string().trim().min(1).max(2_000),
        observedAt: Rfc3339Schema,
    }).strict();
}

export const EvidenceSchema = defineContract(
    'sprout://contracts/evidence',
    createEvidenceSchema(EvidenceSourceSchema),
);
export const ClassificationEvidenceSchema =
    createEvidenceSchema(ClassificationEvidenceSourceSchema);
export const ProvenanceEvidenceSchema = createEvidenceSchema(ProvenanceEvidenceSourceSchema);
export const DecisionEvidenceSchema = createEvidenceSchema(DecisionEvidenceSourceSchema);
export const AnalysisEvidenceSchema = createEvidenceSchema(AnalysisEvidenceSourceSchema);

export type Evidence = z.infer<typeof EvidenceSchema>;
export type ClassificationEvidence = z.infer<typeof ClassificationEvidenceSchema>;
export type ProvenanceEvidence = z.infer<typeof ProvenanceEvidenceSchema>;
