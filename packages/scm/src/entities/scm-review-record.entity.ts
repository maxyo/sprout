import {defineEntity, z} from '@sprout/sdk/package';
import {SHA_PATTERN} from '../contracts/schema-primitives';

/**
 * One mechanical trace that an exact head of one change was reviewed.
 *
 * Published comments carry a `sprout-review-finding:<sha>` marker, so a review
 * that found nothing leaves no marker and the next delta run would re-audit
 * from the merge base. This record is that missing trace: the workflow writes
 * it after every audit and reads it back before deciding the delta baseline.
 *
 * `repository`, `headSha` and `changeRef` are the search surface because recall
 * is query-driven; the workflow still filters the hits mechanically on the exact
 * repository and change number.
 *
 * `changeNumber` itself cannot be indexed: the full-text index accepts only
 * non-nullable *string* properties, and retyping a populated numeric property
 * is exactly the migration the store refuses to apply. `changeRef` is the
 * additive answer — the same change stated as text, so a recall query naming a
 * merge request lands on its records without a second read to filter by.
 */
export const SCM_REVIEW_RECORD_ENTITY = defineEntity({
    id: 'sprout://entities/scm-review-record',
    name: 'ScmReviewRecord',
    memoryGuidance: {
        write: ['Record only a completed review of the exact provider, repository, change number and head; include the review result.'],
        recall: ['Use only an exact matching reviewed head and audit context as a delta baseline.'],
        update: ['Never overwrite a different head; retain the original reviewedAt and result on replay.'],
    },
    description: 'One exact change head that was reviewed, and what the review concluded.',
    schema: z.object({
        provider: z.enum(['gitlab', 'github', 'bitbucket']),
        repository: z.string().trim().min(1).max(1_024),
        changeNumber: z.number().int().positive(),
        headSha: z.string().regex(SHA_PATTERN),
        changeRef: z.string().trim().min(1).max(1_100).optional()
            .describe(
                'Lexical search handle for this change: "<repository>!<changeNumber>". Optional '
                + 'because rows written before it existed do not have it; write it always.',
            ),
        reviewedAt: z.iso.datetime({offset: true}).max(64),
        status: z.enum(['approved', 'changes_requested', 'blocked']),
        contextHash: z.string().regex(/^sha256:[0-9a-f]{64}$/u).optional()
            .describe('Digest of the repository source, base revision and requested audit contract.'),
    }).strict(),
    searchable: ['repository', 'headSha', 'changeRef'],
    identity: ['provider', 'repository', 'changeNumber', 'headSha'],
});
