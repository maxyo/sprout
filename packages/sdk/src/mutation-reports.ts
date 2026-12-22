import {z} from 'zod';

/**
 * The engine-owned projection every mutation step exposes as
 * `steps.<id>.report`. Workflows that need domain reason codes extend this
 * schema instead of restating its shape.
 */
export const MUTATION_REPORT_CONTRACT_ID = 'sprout://contracts/mutation-report';

const MUTATION_REPORT_ACTION_SET_ID_PATTERN =
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const MUTATION_REPORT_REQUEST_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/u;
const MUTATION_REPORT_TOOL_ID_PATTERN = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/u;

export const MutationReportStatusSchema = z.enum([
    'applied',
    'not_applied',
    'recovery_required',
    'skipped',
]).describe(
    'How the mutation ended: applied when the provider accepted the request, '
    + 'not_applied when it refused and nothing changed, recovery_required when '
    + 'the provider outcome stayed uncertain and reconciliation must settle it, '
    + 'skipped when the step never ran because its guard or branch excluded it.',
);

export const MutationReportActionRefSchema = z.object({
    actionSetId: z.string().regex(MUTATION_REPORT_ACTION_SET_ID_PATTERN).describe(
        'Durable action set this mutation was journalled under; together with '
        + 'actionId it locates the journal record for audit and reconciliation.',
    ),
    actionId: z.literal('invoke').describe(
        'Action slot inside the action set. A mutation step journals exactly '
        + 'one invoke action.',
    ),
    toolId: z.string().regex(MUTATION_REPORT_TOOL_ID_PATTERN).max(256).describe(
        'Mutation Tool that was dispatched for this action.',
    ),
    requestDigest: z.string().regex(MUTATION_REPORT_REQUEST_DIGEST_PATTERN).describe(
        'sha256 digest of the exact dispatched request, so a fenced replay can '
        + 'be told apart from a second, different attempt.',
    ),
}).strict();

export const MutationReportSchema = z.object({
    status: MutationReportStatusSchema,
    errorCode: z.string().trim().min(1).max(128).nullable().describe(
        'Stable failure code copied from the Tool execution failure, meant for '
        + 'branching and alert routing. Null unless status is not_applied.',
    ),
    errorMessage: z.string().trim().min(1).max(1_500).nullable().describe(
        'Bounded, redacted diagnostic explaining the refusal, safe to publish '
        + 'to a channel. Null unless status is not_applied.',
    ),
    actionRefs: z.array(MutationReportActionRefSchema).describe(
        'Durable action references this step produced: empty when it was '
        + 'skipped or refused before an action existed, otherwise the single '
        + 'invoke reference of this step.',
    ),
}).strict();

export type MutationReportStatus = z.infer<typeof MutationReportStatusSchema>;
export type MutationReportActionRef = z.infer<typeof MutationReportActionRefSchema>;
export type MutationReport = z.infer<typeof MutationReportSchema>;
