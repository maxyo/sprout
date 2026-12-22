import {defineContract, z} from '@sprout/sdk/package';

/**
 * Contracts for reading Confluence pages as planning documents. The source
 * list comes from whoever linked the pages — this package never searches for
 * documents a task did not name.
 */

export const PlanningSourceSchema = z.object({
    title: z.string().trim().min(1).max(1_024).describe(
        'Human-readable name of the linked page, used when the page itself has no title.',
    ),
    url: z.string().trim().min(1).max(2_048).describe(
        'Link to the Confluence page exactly as it was given; the page ID is parsed out of it.',
    ),
}).strict();

export const FetchPlanningDocumentInputSchema = z.object({
    sources: z.array(PlanningSourceSchema).max(64).describe(
        'Pages to read, in priority order. Only links someone provided — never a search result.',
    ),
    maxDocuments: z.number().int().min(0).max(32).describe(
        'How many of the leading sources to fetch; the rest are ignored, not reported unreadable.',
    ),
}).strict();

export const PlanningDocumentSetSchema = defineContract(
    'sprout://contracts/confluence-planning-documents',
    z.object({
        documents: z.array(z.object({
            title: z.string().trim().min(1).max(1_024).describe(
                'Page title from Confluence, falling back to the title given in the source.',
            ),
            url: z.string().trim().min(1).max(4_096).nullable().describe(
                'Link the document was read from, or null when the source carried none.',
            ),
            content: z.string().max(200_000).describe(
                'Page body as plain text, truncated to 200000 bytes.',
            ),
        }).strict()).max(32).describe(
            'Pages that were read, in the order their sources were given.',
        ),
        /**
         * Pages that were linked but could not be read. Reported rather than
         * silently dropped: a planner that knows a document exists and is
         * unavailable can ask for it, one that never hears of it cannot.
         */
        unreadable: z.array(z.string().trim().min(1).max(2_048)).max(64).describe(
            'Links that could not be read, each with the reason appended when there is one. '
            + 'Reported rather than dropped so a planner can ask for the document.',
        ),
    }).strict(),
);
