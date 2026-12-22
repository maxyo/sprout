import {defineNode} from '@nicia-ai/typegraph/core';
import {z} from 'zod';
import {MemoryNodeRefSchema} from './memory.contracts';
import {MemoryRememberConflictSchema} from './memory-remember-precondition';

export const MEMORY_REMEMBER_JOURNAL_KIND = 'SproutMemoryRememberCommit';

const MemoryRememberJournalRelationRefSchema = z.strictObject({
    relation: z.string().min(1).max(64),
    id: z.string().min(1).max(256),
});

export const MemoryRememberJournalReceiptSchema = z.strictObject({
    version: z.union([z.literal(1), z.literal(2)]),
    replayReceiptId: z.string().optional(),
    memoryDefinitionDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    requestDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    entries: z.array(MemoryNodeRefSchema).max(5),
    relations: z.array(MemoryRememberJournalRelationRefSchema).max(160),
    conflict: MemoryRememberConflictSchema.optional(),
}).refine((receipt) => receipt.conflict === undefined || (receipt.entries.length === 0 && receipt.relations.length === 0),
    'A remember conflict receipt cannot contain applied entries or relations.');

export type MemoryRememberJournalReceipt = z.infer<
    typeof MemoryRememberJournalReceiptSchema
>;

export const MEMORY_REMEMBER_JOURNAL_NODE = defineNode(
    MEMORY_REMEMBER_JOURNAL_KIND,
    {
        schema: MemoryRememberJournalReceiptSchema,
        description: 'Internal atomic receipt for one explicit memory remember commit.',
    },
);

export function memoryRememberJournalId(retryIdentity: string): string {
    return `memory_remember_commit_${retryIdentity.slice('sha256:'.length)}`;
}
