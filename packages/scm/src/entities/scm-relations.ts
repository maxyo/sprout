import {defineRelation} from '@sprout/sdk/package';

/**
 * Edges whose target is an SCM kind, including those whose *source* is declared
 * by `@sprout/core`.
 *
 * A relation endpoint is resolved against the entity map of the package that
 * declares the relation, so a core relation can never name `ScmRepository`.
 * `ReviewFinding` and `ProjectRule` are core kinds — review writes them, develop
 * and patch read them — but the edge that binds one to a concrete repository can
 * only live here, exactly as `taskRepository` binds the core `Task`.
 */
export const SCM_MEMORY_RELATIONS = Object.freeze([
    defineRelation({
        id: 'sprout://relations/repository-for-service',
        name: 'repositoryForService',
        description: 'Connects a repository to each service it implements; a repository may implement multiple services.',
        from: ['ScmRepository'],
        to: ['Service'],
        cardinality: 'many',
    }),
    defineRelation({
        id: 'sprout://relations/repository-for-project',
        name: 'repositoryForProject',
        description: 'Connects a repository to the project it implements.',
        from: ['ScmRepository'],
        to: ['Project'],
    }),
    defineRelation({
        id: 'sprout://relations/task-repository',
        name: 'taskRepository',
        description: 'Connects a task to the repository where it is implemented.',
        from: ['Task'],
        to: ['ScmRepository'],
    }),
    defineRelation({
        id: 'sprout://relations/codebase-knowledge-of',
        name: 'codebaseKnowledgeOf',
        description: 'Connects confirmed codebase knowledge to its repository.',
        from: ['CodebaseKnowledge'],
        to: ['ScmRepository'],
        cardinality: 'unique',
    }),
    defineRelation({
        id: 'sprout://relations/finding-of',
        name: 'findingOf',
        description: 'Connects a review finding to the repository it was raised against.',
        from: ['ReviewFinding'],
        to: ['ScmRepository'],
    }),
    defineRelation({
        id: 'sprout://relations/rule-of',
        name: 'ruleOf',
        description: 'Connects a standing project rule to the repository it governs.',
        from: ['ProjectRule'],
        to: ['ScmRepository'],
    }),
    defineRelation({
        id: 'sprout://relations/review-record-of',
        name: 'reviewRecordOf',
        description: 'Connects one reviewed change head to its repository.',
        from: ['ScmReviewRecord'],
        to: ['ScmRepository'],
    }),
]);
