import {defineNode} from '@nicia-ai/typegraph/core';
import {
    MemoryFormationPublicationReceiptSchema,
    type MemoryFormationPublicationReceipt,
} from './memory-formation-publication';

export const MEMORY_FORMATION_JOURNAL_KIND = 'SproutMemoryFormationCommit';

export const MemoryFormationJournalReceiptSchema = MemoryFormationPublicationReceiptSchema;

export type MemoryFormationJournalReceipt = MemoryFormationPublicationReceipt;

export const MEMORY_FORMATION_JOURNAL_NODE = defineNode(
    MEMORY_FORMATION_JOURNAL_KIND,
    {
        schema: MemoryFormationJournalReceiptSchema,
        description: 'Internal atomic receipt for one automatic memory formation commit.',
    },
);

export function memoryFormationJournalId(operationId: string): string {
    return `memory_formation_commit_${operationId.slice('sha256:'.length)}`;
}
