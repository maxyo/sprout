import {z} from 'zod';

export const ContinuationDigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);
export const ContinuationIdSchema = z.string().trim().min(1).max(256);

export const ContinuationPolicySchema = z.enum(['prefer', 'required']);
export type ContinuationPolicy = z.infer<typeof ContinuationPolicySchema>;

export const ContinuationBindingSchema = z.strictObject({
  usage: z.enum([
    'interactive',
    'workflow',
    'formation_attempt',
  ]),
  bindingDigest: ContinuationDigestSchema.nullable(),
});
export type ContinuationBinding = z.infer<typeof ContinuationBindingSchema>;

export const ContinuationRequestSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('disabled'),
  }),
  z.strictObject({
    kind: z.literal('fresh'),
    policy: ContinuationPolicySchema,
  }),
  z.strictObject({
    kind: z.literal('branch'),
    sourceContinuationId: ContinuationIdSchema,
    policy: ContinuationPolicySchema,
  }),
]);
export type ContinuationRequest = z.infer<typeof ContinuationRequestSchema>;

export const ContinuationOutcomeSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('none'),
  }),
  z.strictObject({
    kind: z.literal('fresh'),
    continuationId: ContinuationIdSchema,
  }),
  z.strictObject({
    kind: z.literal('branched'),
    sourceContinuationId: ContinuationIdSchema,
    continuationId: ContinuationIdSchema,
  }),
]);
export type ContinuationOutcome = z.infer<typeof ContinuationOutcomeSchema>;
