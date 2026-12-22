import {defineContract, z} from '@sprout/sdk/package';
import {CommitShaSchema, RepositorySchema} from './schema-primitives';

export const ScmReviewObservationSchema = z.object({
    repositoryExternalId: z.string().trim().min(1).max(512),
    title: z.string().trim().min(1).max(1000),
    description: z.string().max(100_000),
    state: z.string().trim().min(1).max(64),
    draft: z.boolean(),
    hasConflicts: z.boolean(),
    merged: z.boolean(),
    detailedMergeStatus: z.string().trim().min(1).max(128),
    sourceBranch: z.string().trim().min(1).max(512),
    targetBranch: z.string().trim().min(1).max(512),
    baseSha: CommitShaSchema,
    startSha: CommitShaSchema,
    headSha: CommitShaSchema,
    checksStatus: z.enum(['unknown', 'pending', 'success', 'failure']),
    requiredChecksPresent: z.boolean(),
    discussions: z.array(z.object({
        id: z.string().trim().min(1).max(512),
        resolvable: z.boolean(),
        resolved: z.boolean(),
        bodies: z.array(z.string().max(100_000)).max(100),
    }).strict()).max(1000),
    nonResolvableNoteCount: z.number().int().nonnegative(),
}).strict();

/**
 * One normalized change, as any caller sees it.
 *
 * The review flow, its state snapshot and the agent-facing read all describe the
 * same merge request, so they describe it once. Everything a caller can learn
 * from the provider in a single read lives here; anything a workflow adds on top
 * (storage, digests, prior-review markers) composes with this rather than
 * restating a subset of it.
 */
export const ScmChangeObservationOutputSchema = defineContract(
    'sprout://contracts/scm-change-observation',
    ScmReviewObservationSchema.extend({
        repository: RepositorySchema,
        changeNumber: z.number().int().positive(),
    }).strict(),
);
