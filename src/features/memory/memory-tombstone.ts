import {defineNode} from '@nicia-ai/typegraph/core';
import {z} from 'zod';

export const MEMORY_TOMBSTONE_KIND = 'SproutMemoryTombstone';

export const MEMORY_TOMBSTONE_REASSERTION_POLICIES = ['explicit_only'] as const;

const DigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);

export const MemoryTombstoneSchema = z.strictObject({
    keyDigest: DigestSchema,
    entityKind: z.string().min(1).max(64),
    slotDigest: DigestSchema.optional(),
    contentDigest: DigestSchema,
    sourceDigest: DigestSchema.optional(),
    createdAt: z.iso.datetime({offset: true}),
    reassertionPolicy: z.string().min(1).max(32),
});

export type MemoryTombstone = z.infer<typeof MemoryTombstoneSchema>;

export const MEMORY_TOMBSTONE_NODE = defineNode(MEMORY_TOMBSTONE_KIND, {
    schema: MemoryTombstoneSchema,
    description:
        'Internal contentless fence that prevents forgotten memory from being recreated by replay.',
});

export const MEMORY_TOMBSTONE_IDENTITY = Object.freeze({
    name: 'memory_tombstone_key_digest',
    fields: Object.freeze(['keyDigest']),
    scope: 'kind' as const,
    collation: 'binary' as const,
});
