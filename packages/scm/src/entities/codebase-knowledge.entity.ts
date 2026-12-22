import {defineEntity, MEMORY_EMBEDDING_DIMENSIONS, MEMORY_EMBEDDING_FIELD, z} from '@sprout/sdk/package';

/**
 * The vector slot is filled by the memory feature from the `searchable` fields
 * below and is absent from the payload schema on purpose: an agent supplies
 * prose, never a raw embedding.
 */
export const CODEBASE_KNOWLEDGE_ENTITY = defineEntity({
    id: 'sprout://entities/codebase-knowledge',
    name: 'CodebaseKnowledge',
    memoryGuidance: {
        write: [
            'Save exact provider, repository, revision and observedAt with codebaseKnowledgeOf. Put inspected files and their support in evidence; preserve openQuestions and caveats rather than inventing missing answers.',
            'For explicit writes, match intent.observedAt to the inspection time stored in data.observedAt. Publish observations with different inspection times in separate calls; a batch shares one system observation clock. If the source does not give an inspection time, leave that time unknown; do not substitute the time of this conversation.',
            'In explicit memory_remember, cite supporting handles from memory_recall.contract.evidenceSources in candidate.evidenceRefs. File paths, data.evidence and repository links do not create engine evidencedBy edges. Never invent handles.',
        ],
        recall: ['Require the exact repository and compare revision before using architecture or conventions.'],
        update: [
            'Update the same repository from a newly researched revision; replace supporting evidence with evidence for that content.',
            'In explicit memory_correct, cite handles supporting the corrected content from memory_recall.contract.evidenceSources in evidenceRefs. File evidence and repository links do not replace engine evidencedBy edges. Never invent handles.',
        ],
    },
    description: 'Repository orientation confirmed against one exact revision.',
    schema: z.object({
        provider: z.enum(['gitlab', 'github', 'bitbucket']),
        repository: z.string().trim().min(1).max(1_024),
        revision: z.string().trim().min(1).max(512),
        observedAt: z.iso.datetime({offset: true}).optional()
            .describe('When this exact repository revision was inspected.'),
        summary: z.string().trim().min(1).max(8_000),
        entryPoints: z.array(z.string().trim().min(1).max(1_024)).max(40).default([]),
        conventions: z.array(z.string().trim().min(1).max(2_000)).max(30).default([]),
        testLayout: z.string().trim().min(1).max(4_000).optional(),
        evidence: z.array(z.object({
            path: z.string().trim().min(1).max(1_024)
                .describe('Inspected repository-relative file path.'),
            why: z.string().trim().min(1).max(2_000)
                .describe('Which orientation statement this file supports.'),
        }).strict()).max(40).optional()
            .describe('File evidence from the recorded revision; not an engine source registry.'),
        openQuestions: z.array(z.string().trim().min(1).max(2_000)).max(30).optional()
            .describe('Questions the inspected files did not resolve.'),
        caveats: z.array(z.string().trim().min(1).max(2_000)).max(30).optional()
            .describe('Limits or uncertainty that must accompany this orientation.'),
    }).strict(),
    searchable: ['summary', 'testLayout'],
    embeddings: [{field: MEMORY_EMBEDDING_FIELD, dimensions: MEMORY_EMBEDDING_DIMENSIONS}],
    identity: ['provider', 'repository'],
});
