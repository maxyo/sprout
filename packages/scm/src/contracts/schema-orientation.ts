import {defineContract, z} from '@sprout/sdk/package';

export const ResearchAliasSchema = z.string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-z][a-z0-9-]*$/u, 'must be a lowercase kebab-case alias');

/**
 * What the scout leaves for the probes. It is orientation, never a verdict: the
 * probes fork its session, so this repeats what it already knows rather than
 * making them rediscover the project.
 */
export const RepositoryOrientationSchema = defineContract(
    'sprout://contracts/repository-orientation',
    z.object({
        summary: z.string().trim().min(1).max(8_000)
            .describe('What this project is and how it is laid out, in a few paragraphs.'),
        entryPoints: z.array(z.object({
            repositoryAlias: ResearchAliasSchema
                .describe('Alias of the mounted repository containing this path.'),
            path: z.string().trim().min(1).max(1_024)
                .describe('Repository-relative path.'),
            role: z.string().trim().min(1).max(500)
                .describe('What this file or directory is responsible for.'),
        }).strict()).max(40)
            .describe('The files a newcomer would read first for this task. Use [] when nothing stands out.'),
        conventions: z.array(z.string().trim().min(1).max(2_000)).max(30)
            .describe('Naming, layout, error-handling and testing conventions the code actually follows.'),
        testLayout: z.string().trim().min(1).max(4_000)
            .describe('Where tests live, how they are named and how they are run.'),
        openQuestions: z.array(z.string().trim().min(1).max(2_000)).max(20)
            .describe('What you could not determine from the repository. Use [] when nothing is unclear.'),
        repositorySummaries: z.array(z.object({
            alias: ResearchAliasSchema,
            summary: z.string().trim().min(1).max(4_000),
        }).strict()).min(1).max(17),
    }).strict(),
);
