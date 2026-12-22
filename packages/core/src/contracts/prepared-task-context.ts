import {defineContract, z} from '@sprout/sdk/package';
import {
    HashValueSchema,
    ProvenanceEvidenceSchema,
    RepositoryRefSchema,
    TaskKeySchema,
    TaskReferenceSchema,
    TargetSchema,
    UuidSchema,
} from './core-contracts';
import {
    ProjectExecutionProfileSchema,
} from './project-execution-profile';
import {
    BoundedTaskIdentifierSchema,
    TaskRfc3339Schema,
} from './task-contract-shared';
import {TaskSourceVersionGuardSchema} from './task-source-version';
import {
    assertUnique,
    sameHashIdentity,
    sameJson,
    stableIdentity,
} from './schema-refinements';
import {
    MAX_TASK_COLLECTION_ITEMS,
} from './schema-constraints';

const ContextCollectionPolicyRefSchema = z.object({
    id: BoundedTaskIdentifierSchema,
    version: z.string().trim().regex(
        /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/,
    ),
    digest: HashValueSchema,
}).strict();

const ContextResolverReportSchema = z.object({
    id: UuidSchema,
    kind: z.enum([
        'task_references',
        'repository_dependencies',
        'service_catalog',
        'work_item_links',
        'documentation_search',
        'caller_sources',
    ]),
    required: z.boolean(),
    status: z.enum(['completed', 'missing', 'denied', 'truncated']),
    discoveredSourceIds: z.array(UuidSchema).max(MAX_TASK_COLLECTION_ITEMS),
    limitation: z.string().trim().min(1).max(2_000).nullable(),
}).strict().superRefine((resolver, context) => {
    assertUnique(resolver.discoveredSourceIds, context, ['discoveredSourceIds']);
    if ((resolver.status === 'completed') !== (resolver.limitation === null)) {
        context.addIssue({
            code: 'custom',
            message: 'limitation must be null only for a completed resolver',
            path: ['limitation'],
        });
    }
});

const ContextSourceReportSchema = z.object({
    id: UuidSchema,
    role: z.enum([
        'primary_repository',
        'related_repository',
        'documentation',
        'work_item',
        'artifact',
        'service_context',
    ]),
    reference: TaskReferenceSchema,
    origin: z.enum(['task_target', 'task_reference', 'dependency_discovery', 'caller']),
    required: z.boolean(),
    status: z.enum(['collected', 'missing', 'denied', 'stale', 'truncated']),
    evidenceIds: z.array(UuidSchema).max(MAX_TASK_COLLECTION_ITEMS),
    summary: z.string().trim().max(2_000),
    limitation: z.string().trim().min(1).max(2_000).nullable(),
}).strict().superRefine((source, context) => {
    assertUnique(source.evidenceIds, context, ['evidenceIds']);
    if (source.status === 'missing' || source.status === 'denied') {
        if (source.evidenceIds.length > 0) {
            context.addIssue({
                code: 'custom',
                message: 'missing or denied sources must not contain evidence',
                path: ['evidenceIds'],
            });
        }
    } else if (source.evidenceIds.length === 0) {
        context.addIssue({
            code: 'custom',
            message: 'collected, stale or truncated sources require evidence',
            path: ['evidenceIds'],
        });
    }
    if ((source.status === 'collected') !== (source.limitation === null)) {
        context.addIssue({
            code: 'custom',
            message: 'limitation must be null only for a collected source',
            path: ['limitation'],
        });
    }
});

const ContextFactSchema = z.object({
    id: UuidSchema,
    statement: z.string().trim().min(1).max(4_000),
    evidenceIds: z.array(UuidSchema).min(1).max(MAX_TASK_COLLECTION_ITEMS),
    repositoryScopes: z.array(RepositoryRefSchema).max(MAX_TASK_COLLECTION_ITEMS).default([]),
}).strict().superRefine((fact, context) => {
    assertUnique(fact.evidenceIds, context, ['evidenceIds']);
    assertUnique(fact.repositoryScopes.map(stableIdentity), context, ['repositoryScopes']);
});

const ContextContradictionSchema = z.object({
    id: UuidSchema,
    summary: z.string().trim().min(1).max(4_000),
    evidenceIds: z.array(UuidSchema).min(2).max(MAX_TASK_COLLECTION_ITEMS),
    blocking: z.boolean(),
}).strict().superRefine((contradiction, context) => {
    assertUnique(contradiction.evidenceIds, context, ['evidenceIds']);
});

const ContextCoverageSchema = z.object({
    complete: z.boolean(),
    requiredSourceIds: z.array(UuidSchema).max(MAX_TASK_COLLECTION_ITEMS),
    missingSourceIds: z.array(UuidSchema).max(MAX_TASK_COLLECTION_ITEMS),
    optionalOmittedSourceIds: z.array(UuidSchema).max(MAX_TASK_COLLECTION_ITEMS),
    missingResolverIds: z.array(UuidSchema).max(MAX_TASK_COLLECTION_ITEMS),
}).strict().superRefine((coverage, context) => {
    assertUnique(coverage.requiredSourceIds, context, ['requiredSourceIds']);
    assertUnique(coverage.missingSourceIds, context, ['missingSourceIds']);
    assertUnique(coverage.optionalOmittedSourceIds, context, ['optionalOmittedSourceIds']);
    assertUnique(coverage.missingResolverIds, context, ['missingResolverIds']);
});

export const PreparedTaskContextBaseSchema = z.object({
    taskKey: TaskKeySchema,
    taskSnapshotHash: HashValueSchema,
    lineageId: UuidSchema,
    revision: z.number().int().positive(),
    supersedesSnapshotHash: HashValueSchema.nullable(),
    refreshReason: z.enum([
        'initial',
        'task_changed',
        'source_changed',
        'repository_revision_changed',
    ]),
    primaryTarget: TargetSchema.nullable(),
    mutationRepository: RepositoryRefSchema.nullable(),
    taskSourceGuard: TaskSourceVersionGuardSchema.nullable(),
    collectionPolicy: ContextCollectionPolicyRefSchema,
    resolvers: z.array(ContextResolverReportSchema).max(MAX_TASK_COLLECTION_ITEMS),
    sources: z.array(ContextSourceReportSchema).max(MAX_TASK_COLLECTION_ITEMS),
    facts: z.array(ContextFactSchema).max(MAX_TASK_COLLECTION_ITEMS),
    contradictions: z.array(ContextContradictionSchema).max(MAX_TASK_COLLECTION_ITEMS),
    evidences: z.array(ProvenanceEvidenceSchema).max(MAX_TASK_COLLECTION_ITEMS),
    projectProfiles: z.array(ProjectExecutionProfileSchema).max(MAX_TASK_COLLECTION_ITEMS),
    coverage: ContextCoverageSchema,
    collectedAt: TaskRfc3339Schema,
    snapshotHash: HashValueSchema,
}).strict();

export const PreparedTaskContextSchema =
    defineContract(
    'sprout://contracts/prepared-task-context',
    PreparedTaskContextBaseSchema.superRefine((prepared, context) => {
            assertUnique(prepared.resolvers.map(({id}) => id), context, ['resolvers']);
            assertUnique(prepared.sources.map(({id}) => id), context, ['sources']);
            assertUnique(prepared.facts.map(({id}) => id), context, ['facts']);
            assertUnique(prepared.contradictions.map(({id}) => id), context, ['contradictions']);
            assertUnique(prepared.evidences.map(({id}) => id), context, ['evidences']);
            assertUnique(prepared.projectProfiles.map(({id}) => id), context, ['projectProfiles']);
            if (prepared.refreshReason === 'initial') {
                if (prepared.revision !== 1 || prepared.supersedesSnapshotHash !== null) {
                    context.addIssue({
                        code: 'custom',
                        message: 'initial context requires revision=1 and no superseded snapshot',
                        path: ['revision'],
                    });
                }
            } else if (prepared.revision <= 1 || prepared.supersedesSnapshotHash === null) {
                context.addIssue({
                    code: 'custom',
                    message: 'refreshed context requires revision>1 and a superseded snapshot',
                    path: ['revision'],
                });
            }
            if (prepared.mutationRepository !== null) {
                if (
                    prepared.primaryTarget?.type !== 'repository'
                    || !sameJson(prepared.primaryTarget.repository, prepared.mutationRepository)
                ) {
                    context.addIssue({
                        code: 'custom',
                        message: 'mutationRepository must match the repository primaryTarget',
                        path: ['mutationRepository'],
                    });
                }
            }
            if (prepared.taskSourceGuard !== null) {
                if (
                    prepared.taskSourceGuard.taskKey !== prepared.taskKey
                    || !sameHashIdentity(
                        prepared.taskSourceGuard.taskSnapshotHash,
                        prepared.taskSnapshotHash,
                    )
                ) {
                    context.addIssue({
                        code: 'custom',
                        message: 'taskSourceGuard must bind the same task key and snapshot',
                        path: ['taskSourceGuard'],
                    });
                }
            }
            const sourceIds = new Set(prepared.sources.map(({id}) => id));
            const evidenceIds = new Set(prepared.evidences.map(({id}) => id));
            for (let index = 0; index < prepared.resolvers.length; index += 1) {
                for (const sourceId of prepared.resolvers[index].discoveredSourceIds) {
                    if (!sourceIds.has(sourceId)) {
                        context.addIssue({
                            code: 'custom',
                            message: `unknown source "${sourceId}"`,
                            path: ['resolvers', index, 'discoveredSourceIds'],
                        });
                    }
                }
            }
            for (let index = 0; index < prepared.sources.length; index += 1) {
                for (const evidenceId of prepared.sources[index].evidenceIds) {
                    if (!evidenceIds.has(evidenceId)) {
                        context.addIssue({
                            code: 'custom',
                            message: `unknown evidence "${evidenceId}"`,
                            path: ['sources', index, 'evidenceIds'],
                        });
                    }
                }
            }
            for (let index = 0; index < prepared.facts.length; index += 1) {
                for (const evidenceId of prepared.facts[index].evidenceIds) {
                    if (!evidenceIds.has(evidenceId)) {
                        context.addIssue({
                            code: 'custom',
                            message: `unknown evidence "${evidenceId}"`,
                            path: ['facts', index, 'evidenceIds'],
                        });
                    }
                }
            }
            for (let index = 0; index < prepared.contradictions.length; index += 1) {
                for (const evidenceId of prepared.contradictions[index].evidenceIds) {
                    if (!evidenceIds.has(evidenceId)) {
                        context.addIssue({
                            code: 'custom',
                            message: `unknown evidence "${evidenceId}"`,
                            path: ['contradictions', index, 'evidenceIds'],
                        });
                    }
                }
            }
            assertCoverage(prepared, context);
            assertRepositoryProfiles(prepared, context);
        }),
);

export type PreparedTaskContext = z.infer<typeof PreparedTaskContextSchema>;

type PreparedContextSemanticInput = {
    readonly resolvers: Array<z.infer<typeof ContextResolverReportSchema>>;
    readonly sources: Array<z.infer<typeof ContextSourceReportSchema>>;
    readonly projectProfiles: Array<z.infer<typeof ProjectExecutionProfileSchema>>;
    readonly coverage: z.infer<typeof ContextCoverageSchema>;
};

function assertCoverage(
    prepared: PreparedContextSemanticInput,
    context: z.RefinementCtx,
): void {
    const requiredSourceIds = prepared.sources
        .filter(({required}) => required)
        .map(({id}) => id)
        .sort();
    const missingSourceIds = prepared.sources
        .filter(({required, status}) => required && status !== 'collected')
        .map(({id}) => id)
        .sort();
    const optionalOmittedSourceIds = prepared.sources
        .filter(({required, status}) => !required && status !== 'collected')
        .map(({id}) => id)
        .sort();
    const missingResolverIds = prepared.resolvers
        .filter(({required, status}) => required && status !== 'completed')
        .map(({id}) => id)
        .sort();
    const expectedComplete = missingSourceIds.length === 0 && missingResolverIds.length === 0;
    const comparisons: Array<{
        readonly field: keyof typeof prepared.coverage;
        readonly expected: boolean | string[];
    }> = [
        {field: 'complete', expected: expectedComplete},
        {field: 'requiredSourceIds', expected: requiredSourceIds},
        {field: 'missingSourceIds', expected: missingSourceIds},
        {field: 'optionalOmittedSourceIds', expected: optionalOmittedSourceIds},
        {field: 'missingResolverIds', expected: missingResolverIds},
    ];
    for (const {field, expected} of comparisons) {
        const actual = prepared.coverage[field];
        const matches = typeof expected === 'boolean'
            ? actual === expected
            : Array.isArray(actual) && sameStringSet(actual, expected);
        if (!matches) {
            context.addIssue({
                code: 'custom',
                message: `${field} must be derived from resolver and source statuses`,
                path: ['coverage', field],
            });
        }
    }
}

function assertRepositoryProfiles(
    prepared: PreparedContextSemanticInput,
    context: z.RefinementCtx,
): void {
    const profileIndexByRevision = new Map<string, number>();
    for (let index = 0; index < prepared.projectProfiles.length; index += 1) {
        const profile = prepared.projectProfiles[index];
        const identity = stableIdentity({
            repository: profile.repository,
            revision: profile.revision,
        });
        const previousIndex = profileIndexByRevision.get(identity);
        if (previousIndex !== undefined) {
            context.addIssue({
                code: 'custom',
                message: `duplicate project profile for repository revision at index ${previousIndex}`,
                path: ['projectProfiles', index],
            });
        } else {
            profileIndexByRevision.set(identity, index);
        }
    }
    for (let index = 0; index < prepared.sources.length; index += 1) {
        const source = prepared.sources[index];
        if (source.reference.kind !== 'repository' || source.status !== 'collected') continue;
        if (source.reference.revision === undefined) {
            context.addIssue({
                code: 'custom',
                message: 'a collected repository source requires an exact revision',
                path: ['sources', index, 'reference', 'revision'],
            });
            continue;
        }
        const identity = stableIdentity({
            repository: source.reference.repository,
            revision: source.reference.revision,
        });
        if (!profileIndexByRevision.has(identity)) {
            context.addIssue({
                code: 'custom',
                message: 'a collected repository source requires a project profile for its exact revision',
                path: ['sources', index],
            });
        }
    }
}

function sameStringSet(actual: readonly string[], expected: readonly string[]): boolean {
    if (actual.length !== expected.length) return false;
    const sorted = [...actual].sort();
    return sorted.every((value, index) => value === expected[index]);
}
