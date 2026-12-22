import {contractRef, defineContract, z} from '@sprout/sdk/package';
import {
    StorageGitShaSchema,
    StorageOwnerSchema,
    StorageReferenceSchema,
    StorageRepositoryIdentitySchema,
} from '@sprout/sdk';
import {OpenApiContractDigestSchema} from './openapi';

/**
 * Which providers a manual-test session may use. It is an enum rather than a
 * free string on purpose: the set of agents, their tools and the integrations
 * those tools require are sealed when the catalog is activated, so this input
 * *selects* from what the workflow already supports. An unknown name must fail
 * validation rather than be silently ignored.
 */
export const QaIntegrationProviderSchema = z.enum([
    'http-target',
    'gitlab',
]);

export const QaIntegrationEntrySchema = z.object({
    provider: QaIntegrationProviderSchema
        .describe('Which system the session may reach.'),
    purpose: z.string().trim().min(1).max(1_000)
        .describe('Why this access was granted. Shown to the tester so it knows what the access is for.'),
    repository: z.string().trim().max(1_024)
        .describe('For a code integration, the repository to check out. Empty otherwise.'),
    baseRef: z.string().trim().max(512)
        .describe('For a code integration, the branch to read. Empty means the default branch.'),
}).strict();

export const QaSessionLimitsSchema = z.object({
    maxRequests: z.number().int().min(1).max(400)
        .describe('Upper bound on requests the tester may send.'),
    maxWallClockMs: z.number().int().min(60_000).max(3_600_000)
        .describe('Upper bound on the tester session in milliseconds.'),
}).strict();

export const ManualTestInputSchema = defineContract(
    'sprout://contracts/manual-test-input',
    z.object({
        task: contractRef('sprout://contracts/task'),
        plan: z.union([contractRef('sprout://contracts/technical-plan'), z.null()])
            .describe('The technical plan the change was built from, or null when there is none.'),
        integrations: z.array(QaIntegrationEntrySchema).min(1).max(8)
            .describe('The access this session gets. Exactly one entry must be http-target.'),
        focus: z.array(z.string().trim().min(1).max(500)).max(20)
            .describe('Specific things to settle. Use [] to let the tester derive them from the task and plan.'),
        limits: QaSessionLimitsSchema,
    }).strict().superRefine((input, context) => {
        const targets = input.integrations.filter(({provider}) => provider === 'http-target');
        if (targets.length !== 1) {
            context.addIssue({
                code: 'custom',
                message: 'exactly one http-target integration is required: it is the system under test',
                path: ['integrations'],
            });
        }
        const providers = input.integrations.map(({provider}) => provider);
        if (new Set(providers).size !== providers.length) {
            context.addIssue({
                code: 'custom',
                message: 'each provider may appear once; one connection binds per provider per run',
                path: ['integrations'],
            });
        }
    }),
);

export const QaCheckSchema = z.object({
    id: z.string().trim().min(1).max(128),
    statement: z.string().trim().min(1).max(2_000),
    source: z.enum(['acceptance_criterion', 'plan_step', 'caller_focus']),
}).strict();

/**
 * Where the code that serves the target lives. All-empty when no code access
 * was granted: the checkout steps are pruned in that case, so nothing ever
 * reads these values.
 */
export const QaCodeAccessSchema = z.object({
    repository: z.string().trim().max(1_024),
    baseRef: z.string().trim().max(512).nullable(),
    branchName: z.string().trim().max(512),
}).strict();

/** The workflow-owned workspace the tester mounts, as an exact reference. */
export const QaWorkspaceSchema = defineContract('sprout://contracts/qa-workspace', z.object({
    storage: StorageReferenceSchema.extend({
        owner: StorageOwnerSchema.extend({
            kind: z.literal('workflow'),
        }).strict(),
    }).strict(),
}).strict());

export const QaCheckoutResultSchema = defineContract(
    'sprout://contracts/qa-checkout-result',
    z.object({
        checkedOut: z.boolean(),
        repository: StorageRepositoryIdentitySchema.shape.path,
        headSha: StorageGitShaSchema,
    }).strict(),
);

export const QaTestCharterSchema = defineContract('sprout://contracts/qa-test-charter', z.object({
    task: contractRef('sprout://contracts/task'),
    plan: z.union([contractRef('sprout://contracts/technical-plan'), z.null()]),
    targetLabel: z.string().trim().min(1).max(128),
    swaggerUrl: z.string().trim().min(1).max(2_048),
    targetUrl: z.string().trim().min(1).max(2_048),
    contractDigest: OpenApiContractDigestSchema,
    operationCount: z.number().int().positive().max(400),
    checks: z.array(QaCheckSchema).max(64),
    workspacePopulated: z.boolean(),
    limits: QaSessionLimitsSchema,
    access: z.array(QaIntegrationEntrySchema).max(8),
    code: QaCodeAccessSchema,
}).strict());

const QaSeveritySchema = z.enum(['blocker', 'major', 'minor', 'observation']);

/**
 * Every property is required, at every depth. A contract bound to an agent
 * `outputSchema` becomes the provider's structured-output schema, and strict
 * mode requires exactly that — the catalog build refuses anything else.
 */
export const QaSessionDraftSchema = defineContract('sprout://contracts/qa-session-draft', z.object({
    summary: z.string().trim().min(1).max(8_000)
        .describe('What you exercised and what you concluded, in a few sentences.'),
    completed: z.boolean()
        .describe('False when you stopped before settling what you could.'),
    attemptedRequestCount: z.number().int().min(0).max(1_000)
        .describe('How many requests you sent. The platform compares this with its own recording.'),
    findings: z.array(z.object({
        title: z.string().trim().min(1).max(300)
            .describe('One line naming the defect.'),
        severity: QaSeveritySchema
            .describe('How much it matters, judged against the task.'),
        disposition: z.enum(['confirmed', 'uncertain'])
            .describe('"confirmed" only with a request that shows it. Never promote "uncertain".'),
        expected: z.string().trim().min(1).max(2_000)
            .describe('What the task or plan says must happen.'),
        observed: z.string().trim().min(1).max(2_000)
            .describe('What the service actually did.'),
        requestDigests: z.array(z.string().trim().min(1).max(128)).max(20)
            .describe('The requestDigest of every request that evidences this. Use [] only for "uncertain".'),
    }).strict()).max(50)
        .describe('Differences between what was required and what happened. Use [] when there are none.'),
    settledCheckIds: z.array(z.string().trim().min(1).max(128)).max(64)
        .describe('Ids of the charter checks you settled either way.'),
    notExercised: z.array(z.object({
        checkId: z.string().trim().min(1).max(128),
        reason: z.string().trim().min(1).max(1_000),
    }).strict()).max(64)
        .describe('Checks you could not settle, with the reason. Use [] when you settled everything.'),
    blockers: z.array(z.string().trim().min(1).max(1_000)).max(20)
        .describe('What stopped you. Use [] when nothing did.'),
}).strict());

export const QaLogCorrelationDraftSchema = defineContract(
    'sprout://contracts/qa-log-correlation-draft',
    z.object({
        summary: z.string().trim().min(1).max(8_000)
            .describe('What the logs and metrics show for this session.'),
        correlations: z.array(z.object({
            requestDigest: z.string().trim().min(1).max(128)
                .describe('The request this evidence belongs to.'),
            evidence: z.string().trim().min(1).max(2_000)
                .describe('What the logs show for it.'),
            severity: QaSeveritySchema,
        }).strict()).max(50)
            .describe('Log evidence tied to specific requests. Use [] when there is none.'),
        unexplained: z.array(z.string().trim().min(1).max(1_000)).max(20)
            .describe('Log signals you could not tie to any request. Use [] when there are none.'),
    }).strict(),
);

export type QaIntegrationEntry = z.infer<typeof QaIntegrationEntrySchema>;
export type QaCheck = z.infer<typeof QaCheckSchema>;
export type QaSessionDraft = z.infer<typeof QaSessionDraftSchema>;
