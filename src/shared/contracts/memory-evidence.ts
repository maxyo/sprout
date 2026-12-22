import {z} from 'zod';
import {IanaTimeZoneSchema} from './iana-time-zone';

export const MemoryEvidenceRefSchema = z.string()
    .regex(/^source:[mr][1-9][0-9]{0,4}$/u)
    .describe('Opaque source token copied from the formation source registry.');

export const MemorySubjectRefSchema = z.string()
    .regex(/^subject:a[1-9][0-9]{0,4}$/u)
    .describe('Opaque author token copied from the formation source registry.');

export const MEMORY_REVIEW_CONFIRMABLE_ENTITIES = [
    'OperatingRule',
    'Preference',
] as const;

export const MemoryReviewConfirmationDirectiveSchema = z.strictObject({
    entity: z.enum(MEMORY_REVIEW_CONFIRMABLE_ENTITIES),
    id: z.string().trim().min(1).max(256).regex(/^\S+$/u),
    expectedVersion: z.number().int().positive(),
});

export const MemoryPersonIdentityConfirmationDirectiveSchema = z.strictObject({
    identifier: z.string().trim().min(2).max(320).refine(
        (value) => /^@[^\s@]+$/u.test(value) || /^[^\s@]+@[^\s@]+$/u.test(value),
        'Person identity confirmation requires one exact @handle or email.',
    ),
});

export const MemoryExternalEvidenceSchema = z.strictObject({
    kind: z.string().trim().min(1).max(64),
    locator: z.string().trim().min(1).max(2_000),
    externalId: z.string().trim().min(1).max(512).optional(),
    label: z.string().trim().min(1).max(500).optional(),
});

const MemoryEvidenceAuthorSchema = z.strictObject({
    ref: MemorySubjectRefSchema,
    platform: z.string().trim().min(1).max(64),
    externalId: z.string().trim().min(1).max(512),
    canonicalUserId: z.string().trim().min(1).max(256).optional(),
    displayName: z.string().trim().min(1).max(500).optional(),
    handle: z.string().trim().min(1).max(200).optional(),
    email: z.string().trim().min(1).max(320).optional(),
    timezone: IanaTimeZoneSchema.optional(),
}).superRefine((author, context) => {
    if (author.timezone === undefined || author.canonicalUserId !== undefined) return;
    context.addIssue({
        code: 'custom',
        path: ['timezone'],
        message: 'An author timezone requires a canonical user identity.',
    });
});

const MemoryMessageEvidenceSchema = z.strictObject({
    kind: z.literal('message'),
    ref: MemoryEvidenceRefSchema,
    sourceType: z.string().trim().min(1).max(64),
    sessionId: z.string().trim().min(1).max(512),
    messageId: z.string().trim().min(1).max(512),
    sessionNumber: z.number().int().positive(),
    messageNumber: z.number().int().positive(),
    role: z.enum(['system', 'assistant', 'user']),
    observedAt: z.iso.datetime({offset: true}).optional(),
    channelId: z.string().trim().min(1).max(512).optional(),
    threadId: z.string().trim().min(1).max(512).optional(),
    contentDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    author: MemoryEvidenceAuthorSchema.optional(),
    reviewConfirmation: MemoryReviewConfirmationDirectiveSchema.optional(),
    personIdentityConfirmation: MemoryPersonIdentityConfirmationDirectiveSchema.optional(),
});

export const MemoryReviewConfirmationEvidenceSchema = MemoryMessageEvidenceSchema.safeExtend({
    role: z.literal('user'),
    author: MemoryEvidenceAuthorSchema.safeExtend({
        canonicalUserId: z.string().trim().min(1).max(256),
    }),
    reviewConfirmation: MemoryReviewConfirmationDirectiveSchema,
});

const MemoryAgentRunEvidenceSchema = z.strictObject({
    kind: z.literal('agent_run'),
    ref: MemoryEvidenceRefSchema,
    runId: z.string().trim().min(1).max(256),
    agentName: z.string().trim().min(1).max(200),
    model: z.string().trim().min(1).max(256).optional(),
    continuationId: z.string().trim().min(1).max(512).optional(),
});

export const MemoryEvidenceRegistryEntrySchema = z.discriminatedUnion('kind', [
    MemoryMessageEvidenceSchema,
    MemoryAgentRunEvidenceSchema,
]);

export const MemoryEvidenceRegistrySchema = z.strictObject({
    version: z.literal(1),
    entries: z.array(MemoryEvidenceRegistryEntrySchema).max(65),
}).superRefine((registry, context) => {
    const refs = new Set<string>();
    const subjects = new Map<string, Readonly<{
        platform: string;
        externalId: string;
        canonicalUserId?: string;
    }>>();
    const messages = new Set<string>();
    for (const [index, entry] of registry.entries.entries()) {
        if (refs.has(entry.ref)) {
            context.addIssue({
                code: 'custom',
                path: ['entries', index, 'ref'],
                message: `Duplicate evidence ref "${entry.ref}".`,
            });
        }
        refs.add(entry.ref);
        if (entry.kind !== 'message') continue;
        const messageKey = `${entry.sourceType}\u0000${entry.sessionId}\u0000${entry.messageId}`;
        if (messages.has(messageKey)) {
            context.addIssue({
                code: 'custom',
                path: ['entries', index, 'messageId'],
                message: 'The same source message appears more than once.',
            });
        }
        messages.add(messageKey);
        if (entry.author === undefined) continue;
        const existing = subjects.get(entry.author.ref);
        if (existing !== undefined) {
            if (
                existing.platform !== entry.author.platform
                || existing.externalId !== entry.author.externalId
                || (
                    existing.canonicalUserId !== undefined
                    && entry.author.canonicalUserId !== undefined
                    && existing.canonicalUserId !== entry.author.canonicalUserId
                )
            ) {
                context.addIssue({
                    code: 'custom',
                    path: ['entries', index, 'author', 'ref'],
                    message: `Subject ref "${entry.author.ref}" resolves to different identities.`,
                });
            }
        }
        subjects.set(entry.author.ref, {
            platform: entry.author.platform,
            externalId: entry.author.externalId,
            canonicalUserId: existing?.canonicalUserId ?? entry.author.canonicalUserId,
        });
    }
});

export type MemoryEvidenceRef = z.infer<typeof MemoryEvidenceRefSchema>;
export type MemorySubjectRef = z.infer<typeof MemorySubjectRefSchema>;
export type MemoryExternalEvidence = z.infer<typeof MemoryExternalEvidenceSchema>;
export type MemoryReviewConfirmationDirective = z.infer<
    typeof MemoryReviewConfirmationDirectiveSchema
>;
export type MemoryPersonIdentityConfirmationDirective = z.infer<
    typeof MemoryPersonIdentityConfirmationDirectiveSchema
>;
export type MemoryReviewConfirmationEvidence = z.infer<
    typeof MemoryReviewConfirmationEvidenceSchema
>;
export type MemoryEvidenceRegistryEntry = z.infer<typeof MemoryEvidenceRegistryEntrySchema>;
export type MemoryEvidenceRegistry = z.infer<typeof MemoryEvidenceRegistrySchema>;

export const EMPTY_MEMORY_EVIDENCE_REGISTRY: MemoryEvidenceRegistry =
    MemoryEvidenceRegistrySchema.parse({version: 1, entries: []});
