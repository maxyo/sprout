import {defineContract, z} from '@sprout/sdk/package';
import {
    UuidSchema,
} from './core-values';
import {sameJson} from './schema-refinements';

const FULL_COMMIT_SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export const RepositoryRefSchema = defineContract('sprout://contracts/repository-ref', z.object({
    kind: z.literal('sprout_storage'),
    storageId: UuidSchema,
}).strict());

export const FullCommitShaSchema = z.string().regex(FULL_COMMIT_SHA_PATTERN);

export const GitRevisionRefSchema = z.object({
    kind: z.literal('git'),
    repository: RepositoryRefSchema,
    commitSha: FullCommitShaSchema,
}).strict();

export const RevisionRefSchema = defineContract(
    'sprout://contracts/revision-ref',
    GitRevisionRefSchema,
);

export const RevisionRangeSchema = z.object({
    base: RevisionRefSchema,
    head: RevisionRefSchema,
}).strict().superRefine((range, context) => {
    if (!sameJson(range.base.repository, range.head.repository)) {
        context.addIssue({
            code: 'custom',
            message: 'base and head must reference the same repository',
            path: ['head', 'repository'],
        });
    }
    if (sameJson(range.base, range.head)) {
        context.addIssue({
            code: 'custom',
            message: 'base and head revisions must differ',
            path: ['head'],
        });
    }
});

export const RevisionSelectorSchema = z.discriminatedUnion('kind', [
    z.object({
        kind: z.literal('exact'),
        revision: RevisionRefSchema,
    }).strict(),
    z.object({
        kind: z.literal('symbolic'),
        repository: RepositoryRefSchema,
        selector: z.string().trim().min(1).max(512),
    }).strict(),
]);

export type RepositoryRef = z.infer<typeof RepositoryRefSchema>;
export type RevisionRef = z.infer<typeof RevisionRefSchema>;
