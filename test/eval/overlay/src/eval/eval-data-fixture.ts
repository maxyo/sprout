import {z} from 'zod';

export const EvalDataFixtureSchema = z.object({
    team: z.object({id: z.literal('eval'), language: z.literal('en')}).strict(),
    actorUserId: z.literal('eval:bootstrap'),
    connections: z.array(z.object({
        provider: z.enum(['gitlab', 'jira', 'confluence']),
        config: z.record(z.string(), z.union([z.string(), z.number()])),
        credential: z.object({authType: z.literal('pat_bearer'), accessToken: z.literal('eval-token')}).strict(),
    }).strict()).length(3),
}).strict();

export const EVAL_DATA_FIXTURE = EvalDataFixtureSchema.parse({
    team: {id: 'eval', language: 'en'}, actorUserId: 'eval:bootstrap',
    connections: [
        {provider: 'gitlab', config: {baseUrl: 'https://gitlab.eval.invalid', requestTimeoutMs: 30_000}},
        {provider: 'jira', config: {url: 'https://jira.eval.invalid', httpTimeoutMs: 30_000}},
        {provider: 'confluence', config: {baseUrl: 'https://confluence.eval.invalid', httpTimeoutMs: 30_000}},
    ].map((connection) => ({...connection, credential: {authType: 'pat_bearer', accessToken: 'eval-token'}})),
});
