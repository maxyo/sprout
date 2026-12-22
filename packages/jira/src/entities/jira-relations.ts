import {defineRelation} from '@sprout/sdk/package';

export const JIRA_MEMORY_RELATIONS = Object.freeze([
    defineRelation({
        id: 'sprout://relations/task-in-jira-project',
        name: 'taskInJiraProject',
        description: 'Connects a provider-neutral task to its Jira project.',
        from: ['Task'],
        to: ['JiraProject'],
    }),
]);
