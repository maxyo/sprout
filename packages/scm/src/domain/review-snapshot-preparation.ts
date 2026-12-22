import type {z} from '@sprout/sdk/package';
import type {ScmReviewObservationSchema} from '../contracts/schema-observation';

const REVIEW_FINDING_MARKER = /<!--\s*sprout-review-finding:([0-9a-f]{40}|[0-9a-f]{64}):/gu;

/**
 * The head a previous review of this change was anchored to, read back off the
 * merge request itself.
 *
 * Every published finding carries its reviewed head in the marker, so the
 * change is its own record of what has already been reviewed and no separate
 * store has to stay in sync with it. A head that is no longer the current one
 * still counts: it is exactly the base a delta review measures from.
 */
export function lastReviewedHeadSha(
    observation: z.infer<typeof ScmReviewObservationSchema>,
): string | null {
    let latest: string | null = null;
    for (const discussion of observation.discussions) {
        for (const body of discussion.bodies) {
            for (const [, headSha] of body.matchAll(REVIEW_FINDING_MARKER)) {
                if (headSha === undefined) continue;
                // The current head ends the search: nothing was pushed since.
                if (headSha === observation.headSha) return headSha;
                latest = headSha;
            }
        }
    }
    // Otherwise the newest marker the provider listed wins. Ordering is the
    // provider's creation order rather than a proof, but the failure direction
    // is safe: an older base only widens what a delta review re-reads.
    return latest;
}
