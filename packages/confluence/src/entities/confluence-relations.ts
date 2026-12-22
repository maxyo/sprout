import {defineRelation} from '@sprout/sdk/package';

export const CONFLUENCE_MEMORY_RELATIONS = Object.freeze([
    defineRelation({
        id: 'sprout://relations/confluence-document-in-space',
        name: 'confluenceDocumentInSpace',
        description: 'Connects a Confluence document to its space.',
        from: ['ConfluenceDocument'],
        to: ['ConfluenceSpace'],
    }),
    defineRelation({
        id: 'sprout://relations/confluence-document-about-project',
        name: 'confluenceDocumentAboutProject',
        description: 'Connects a Confluence document to the project it documents.',
        from: ['ConfluenceDocument'],
        to: ['Project'],
    }),
    defineRelation({
        id: 'sprout://relations/confluence-document-about-task',
        name: 'confluenceDocumentAboutTask',
        description: 'Connects a Confluence document to the task it informs.',
        from: ['ConfluenceDocument'],
        to: ['Task'],
    }),
]);
