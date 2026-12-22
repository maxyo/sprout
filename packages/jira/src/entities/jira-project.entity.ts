import {defineEntity, z} from '@sprout/sdk/package';

export const JIRA_PROJECT_ENTITY = defineEntity({
    id: 'sprout://entities/jira-project',
    name: 'JiraProject',
    description: 'A stable Jira project reference and its durable purpose.',
    schema: z.object({
        projectKey: z.string().trim().min(1).max(255),
        name: z.string().trim().min(1).max(1_024),
        url: z.string().url().max(4_096).optional(),
        purpose: z.string().trim().min(1).max(4_000).optional(),
    }).strict(),
    searchable: ['name', 'purpose'],
    identity: ['projectKey'],
});
