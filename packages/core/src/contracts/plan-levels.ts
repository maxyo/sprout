import {z} from '@sprout/sdk/package';

/**
 * The bounds and the one ordinal scale every planning contract shares.
 *
 * They live apart from the plan itself because a finished `technical-plan`
 * embeds the review verdict that admitted it, while the reviewer's verdict
 * schema needs the same scale to state its own complexity judgement. Keeping
 * the scale here is what lets the plan reference the review without the review
 * having to reference the plan back.
 */
export const MAX_PLAN_STEPS = 100;
export const MAX_PLAN_RISKS = 64;
export const MAX_PLAN_TEST_CASES = 128;
export const MAX_PLAN_AUDIT_FOCUS = 12;

export const PlanLevelSchema = z.enum(['low', 'medium', 'high']);

/**
 * `exposure` is derived, never asserted by a model: high for high/high,
 * high/medium and medium/high; medium for medium/medium, high/low and low/high;
 * low otherwise.
 */
export function riskExposure(
    likelihood: z.infer<typeof PlanLevelSchema>,
    impact: z.infer<typeof PlanLevelSchema>,
): z.infer<typeof PlanLevelSchema> {
    const score = {low: 0, medium: 1, high: 2} as const;
    const total = score[likelihood] + score[impact];
    if (total >= 3) return 'high';
    if (total === 2) return 'medium';
    return 'low';
}

export type PlanLevel = z.infer<typeof PlanLevelSchema>;
