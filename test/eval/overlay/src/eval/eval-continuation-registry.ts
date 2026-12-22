import {Injectable} from '@nestjs/common';
import {z} from 'zod';
import {ContinuationIdSchema} from '../features/agents/llm/continuations/continuation.contracts';

const EvalContinuationBindingSchema = z.object({
    continuationId: ContinuationIdSchema,
    principalUserId: z.string().trim().min(1).max(256).regex(/^eval:/u),
    teamId: z.string().trim().min(1).max(256).regex(/^eval(?::|$)/u).nullable(),
    agentName: z.string().trim().min(1).max(256),
    sessionKey: z.string().regex(/^s[0-9]{1,3}$/u).nullable(),
}).strict();

export type EvalContinuationBinding = z.infer<typeof EvalContinuationBindingSchema>;

const ExpectedContinuationBindingSchema = EvalContinuationBindingSchema
    .omit({continuationId: true, principalUserId: true, teamId: true})
    .extend({
        principalUserId: EvalContinuationBindingSchema.shape.principalUserId.optional(),
        teamId: EvalContinuationBindingSchema.shape.teamId.optional(),
    })
    .strict();
type ExpectedContinuationBinding = z.infer<typeof ExpectedContinuationBindingSchema>;

/**
 * Process-local fence for continuations created through eval endpoints.
 *
 * The durable continuation store still performs the authoritative access check. This registry
 * prevents an eval caller from accidentally handing a continuation head to another principal,
 * agent, or logical session before that store is reached.
 */
@Injectable()
export class EvalContinuationRegistry {
    private readonly bindings = new Map<string, EvalContinuationBinding>();

    register(input: EvalContinuationBinding): void {
        const binding = EvalContinuationBindingSchema.parse(input);
        const existing = this.bindings.get(binding.continuationId);
        if (existing !== undefined && !sameBinding(existing, binding)) {
            throw new Error(
                `Eval continuation ${binding.continuationId} was registered with conflicting ownership.`,
            );
        }
        this.bindings.set(binding.continuationId, binding);
    }

    require(
        continuationId: string,
        expected: ExpectedContinuationBinding,
    ): EvalContinuationBinding {
        const id = ContinuationIdSchema.parse(continuationId);
        const parsed = ExpectedContinuationBindingSchema.parse(expected);
        const binding = this.bindings.get(id);
        if (binding === undefined) {
            throw new Error('Eval source continuation is not associated with this process.');
        }
        if (
            binding.agentName !== parsed.agentName
            || binding.sessionKey !== parsed.sessionKey
            || (
                parsed.principalUserId !== undefined
                && binding.principalUserId !== parsed.principalUserId
            )
            || (parsed.teamId !== undefined && binding.teamId !== parsed.teamId)
        ) {
            throw new Error(
                'Eval continuation belongs to a different principal, agent, or logical session.',
            );
        }
        return binding;
    }
}

function sameBinding(
    left: EvalContinuationBinding,
    right: EvalContinuationBinding,
): boolean {
    return left.continuationId === right.continuationId
        && left.principalUserId === right.principalUserId
        && left.teamId === right.teamId
        && left.agentName === right.agentName
        && left.sessionKey === right.sessionKey;
}
