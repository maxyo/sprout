import {defineEntity, z} from '@sprout/sdk/package';

export const CONFLUENCE_SPACE_ENTITY = defineEntity({
    id: 'sprout://entities/confluence-space',
    name: 'ConfluenceSpace',
    description: 'A stable Confluence space reference and its durable purpose.',
    schema: z.object({
        spaceKey: z.string().trim().min(1).max(512).describe(
            'Confluence space key, for example "ENG".',
        ),
        name: z.string().trim().min(1).max(1_024).describe('Space display name.'),
        url: z.string().url().max(4_096).optional().describe('Link to the space home.'),
        purpose: z.string().trim().min(1).max(4_000).optional().describe(
            'What this space is used for, so a later run knows where a document belongs.',
        ),
    }).strict(),
    searchable: ['name', 'purpose'],
    identity: ['spaceKey'],
});
