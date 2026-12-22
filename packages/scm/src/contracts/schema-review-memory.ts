import {defineContract, z} from '@sprout/sdk/package';
import {AuditFindingSchema} from './schema-review-audit';
import {CommitShaSchema, ScmProviderSchema, RepositorySchema} from './schema-primitives';
import {stableSha256} from '../domain/review-hashing';

export function reviewFindingMemoryIdentity(finding: Pick<z.infer<typeof AuditFindingSchema>, 'domainRef' | 'path' | 'title'>): string {
    return stableSha256({domain: finding.domainRef, path: finding.path,
        title: finding.title.trim().replace(/[A-Z]/gu, (letter) => letter.toLowerCase())});
}

const ReviewFindingObservationTimeSchema = z.iso.datetime({offset: true});
const NormalizedReviewFindingObservationTimeSchema = ReviewFindingObservationTimeSchema
    .overwrite((value) => ReviewFindingObservationTimeSchema.safeParse(value).success ? new Date(value).toISOString() : value);

export const ReviewFindingMemoryPreviousSchema = defineContract('sprout://contracts/scm-review-finding-memory-previous',
    z.record(z.string(), z.json()).nullable()
        .superRefine((previous, context) => {
            if (previous !== null && !ReviewFindingObservationTimeSchema.safeParse(previous.lastSeenAt).success) {
                context.addIssue({code: 'custom', path: ['lastSeenAt'], message: 'A previous finding requires a valid observation timestamp.'});
            }
        })
        .overwrite((previous) => {
            if (previous === null) return null;
            const observation = NormalizedReviewFindingObservationTimeSchema.safeParse(previous.lastSeenAt);
            return observation.success ? {...previous, lastSeenAt: observation.data} : previous;
        })
        .describe('Previously persisted ReviewFinding JSON payload with a UTC last-observation projection, or null when exact recall found no current entry.'));

export const ReviewFindingMemoryInputSchema = defineContract('sprout://contracts/scm-review-finding-memory-input', z.object({
    change: z.object({provider: ScmProviderSchema, repository: RepositorySchema,
        changeNumber: z.number().int().positive()}).strict(),
    headSha: CommitShaSchema.describe('Exact head whose audit or verified discussion resolution is being remembered.'),
    reviewedAt: NormalizedReviewFindingObservationTimeSchema.describe('Start of the observing workflow run, normalized to UTC to preserve observation ordering.'),
    fingerprint: z.string().refine((value) => /^[0-9a-f]{64}$/u.test(value), 'A memory fingerprint must contain exactly 64 lowercase hexadecimal characters.')
        .describe('Memory identity digest of domain, path and trimmed ASCII-lowercase title; excludes line and description.'),
    disposition: z.enum(['raised', 'resolved']).describe('Raise an evidenced audit finding or resolve a verified prior finding.'),
    finding: AuditFindingSchema.nullable().describe('Required for raised observations; null for a discussion-backed resolution.'),
    previousHeadSha: z.string().refine((value) => CommitShaSchema.safeParse(value).success, 'A prior marked head must be a valid commit SHA.')
        .nullable().describe('Head from the resolved discussion marker; required for resolution.'),
}).strict().superRefine((input, context) => {
    if (input.disposition === 'raised' && (input.finding === null
        || reviewFindingMemoryIdentity(input.finding) !== `sha256:${input.fingerprint}`
        || input.finding.disposition !== 'confirmed' || !input.finding.requiresAction)) {
        context.addIssue({code: 'custom', path: ['finding'], message: 'Raising memory requires the matching confirmed actionable finding.'});
    }
    if (input.disposition === 'resolved' && (input.finding !== null || input.previousHeadSha === null)) {
        context.addIssue({code: 'custom', path: ['previousHeadSha'], message: 'Resolution requires a prior marked head and no new finding.'});
    }
}));

const ReviewFindingMemoryResultShape = {
    remembered: z.boolean().describe('Whether the memory write produced a persisted entry receipt.'),
    entryId: z.string().nullable().describe('Stable memory entry id, or null if this observation was not stored.'),
};

export const ReviewFindingMemoryAttemptSchema = defineContract('sprout://contracts/scm-review-finding-memory-attempt', z.object({
    ...ReviewFindingMemoryResultShape,
    conflict: z.boolean().describe('The expected entry changed; a fresh recall can retry the observation.'),
    reason: z.enum(['saved', 'conflict', 'stale', 'not_applicable', 'unavailable'])
        .describe('Why this single memory attempt stored or skipped the observation.'),
}).strict());

export const ReviewFindingMemoryOutputSchema = defineContract('sprout://contracts/scm-review-finding-memory-output', z.object({
    ...ReviewFindingMemoryResultShape,
    reason: z.enum(['saved', 'stale', 'not_applicable', 'unavailable', 'conflict_exhausted'])
        .describe('Final nonblocking memory outcome after at most three attempts; stale observations never replace newer state.'),
}).strict());
