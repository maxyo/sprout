import {defineContract, z} from '@sprout/sdk/package';
import {
    ClassificationEvidenceSchema,
    TaskKeySchema,
} from './core-contracts';
import {assertUnique} from './schema-refinements';
import {
    MAX_TASK_COLLECTION_ITEMS,
} from './schema-constraints';

export const AuditDomainSchema = z.enum([
    'architecture',
    'correctness',
    'security',
    'tests',
    'docs',
    'operations',
    'dependencies',
    'performance',
    'observability',
]);

export const AuditDomainRefSchema = z.object({
    kind: z.literal('standard'),
    domain: AuditDomainSchema,
}).strict();

export const ConfidenceLevelSchema = z.enum(['low', 'medium', 'high', 'very_high']);

export const RiskFlagSchema = z.enum([
    'breaking_change',
    'data_migration',
    'public_api_change',
    'authentication',
    'authorization',
    'sensitive_data',
    'concurrency',
    'external_dependency',
    'irreversible_side_effect',
    'production_runtime',
    'insufficient_tests',
    'unknown_ownership',
]);

export const AnalysisTaxonomySchema = defineContract(
    'sprout://contracts/analysis-taxonomy',
    z.union([
        AuditDomainRefSchema,
        ConfidenceLevelSchema,
        RiskFlagSchema,
    ]),
);

export const TaskKindSchema = z.enum([
    'bug',
    'feature',
    'refactor',
    'dependency',
    'operations',
    'documentation',
    'research',
]);

export const TaskScopeSchema = z.enum(['local', 'component', 'cross_component', 'system']);
export const TaskCriticalitySchema = z.enum(['low', 'medium', 'high']);

export const TaskProfileSchema = defineContract('sprout://contracts/task-profile', z.object({
    taskKey: TaskKeySchema,
    kind: TaskKindSchema,
    scope: TaskScopeSchema,
    criticality: TaskCriticalitySchema,
    confidence: ConfidenceLevelSchema,
    evidences: z.array(ClassificationEvidenceSchema).max(MAX_TASK_COLLECTION_ITEMS),
}).strict().superRefine((profile, context) => {
    assertUnique(profile.evidences.map(({id}) => id), context, ['evidences']);
    if (
        (profile.confidence === 'high' || profile.confidence === 'very_high')
        && profile.evidences.length === 0
    ) {
        context.addIssue({
            code: 'custom',
            message: 'high and very_high confidence require classification evidence',
            path: ['evidences'],
        });
    }
}));

export type TaskProfile = z.infer<typeof TaskProfileSchema>;
