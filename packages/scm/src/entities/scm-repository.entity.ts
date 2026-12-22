import {defineEntity, MEMORY_EMBEDDING_DIMENSIONS, MEMORY_EMBEDDING_FIELD, z} from '@sprout/sdk/package';

/**
 * The vector slot is filled by the memory feature from the `searchable` fields
 * below and is absent from the payload schema on purpose: an agent supplies
 * prose, never a raw embedding.
 */
export const SCM_REPOSITORY_ENTITY = defineEntity({
    id: 'sprout://entities/scm-repository',
    name: 'ScmRepository',
    memoryGuidance: {
        write: [
            'Reuse provider plus full repository path. Link each evidenced service with repositoryForService and a project with repositoryForProject; a repository may implement several services. Do not invent ownership.',
            'An existing repository is not necessarily linked. When research identifies its service, inspect persisted repositoryForService edges and add missing ones even if both cards already exist or their text is unchanged. Use memory_correct with the existing repository ID and an out relation to the exact Service ID. Verify the returned or recalled graph before reporting the relationship saved.',
            'In explicit memory_remember, cite supporting handles from memory_recall.contract.evidenceSources in candidate.evidenceRefs. File paths, data.evidence and repository links do not create engine evidencedBy edges. Never invent handles.',
        ],
        recall: ['Match provider and full path, not only a short name or lexical similarity.'],
        update: [
            'Keep repository identity stable; update orientation only from attributable repository evidence.',
            'Check repositoryForService when enriching an existing repository. Service.repositories, matching names, and CodebaseKnowledge.about do not replace this edge. Preserve other evidenced service links; never infer ownership from name similarity.',
            'In explicit memory_correct, cite handles supporting the corrected content from memory_recall.contract.evidenceSources in evidenceRefs. File evidence and repository links do not replace engine evidencedBy edges. Never invent handles.',
        ],
    },
    contextSubject: {fields: ['name', 'repository'], labels: ['repository', 'repo', 'репозиторий', 'репозитория', 'репозитории']},
    description: 'A stable source-control repository reference.',
    schema: z.object({
        provider: z.enum(['gitlab', 'github', 'bitbucket']),
        repository: z.string().trim().min(1).max(1_024),
        name: z.string().trim().min(1).max(512),
        url: z.string().url().max(4_096).optional(),
        purpose: z.string().trim().min(1).max(4_000).optional(),
    }).strict(),
    searchable: ['name', 'purpose'],
    preview: {title: {kind: 'field', field: 'name'}, summaryField: 'purpose'},
    embeddings: [{field: MEMORY_EMBEDDING_FIELD, dimensions: MEMORY_EMBEDDING_DIMENSIONS}],
    identity: ['provider', 'repository'],
});
