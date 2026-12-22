import {defineEntity, MEMORY_EMBEDDING_DIMENSIONS, MEMORY_EMBEDDING_FIELD, z} from '@sprout/sdk/package';

/**
 * The vector slot is filled by the memory feature from the `searchable` fields
 * below and is absent from the payload schema on purpose: an agent supplies
 * prose, never a raw embedding.
 */
export const CONFLUENCE_DOCUMENT_ENTITY = defineEntity({
    id: 'sprout://entities/confluence-document',
    name: 'ConfluenceDocument',
    description: 'A stable Confluence document reference without a cached page body.',
    schema: z.object({
        key: z.string().trim().min(1).max(512).describe(
            'Stable content id when available, otherwise the canonical document URL.',
        ),
        title: z.string().trim().min(1).max(1_024).describe(
            'Document title as it reads in Confluence.',
        ),
        url: z.string().url().max(4_096).describe('Canonical link to the document.'),
        contentId: z.string().trim().min(1).max(512).optional().describe(
            'Numeric Confluence content id when it is known.',
        ),
        summary: z.string().trim().min(1).max(8_000).optional().describe(
            'What the document is for and when to reach for it — never a copy of its body.',
        ),
    }).strict(),
    searchable: ['title', 'summary'],
    embeddings: [{field: MEMORY_EMBEDDING_FIELD, dimensions: MEMORY_EMBEDDING_DIMENSIONS}],
    identity: ['key'],
});
