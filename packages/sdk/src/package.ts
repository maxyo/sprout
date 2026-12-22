import {z, type ZodType} from 'zod';
import type {
    IntegrationPatHints,
    IntegrationProviderCapabilities,
    IntegrationProviderId,
    IntegrationUsernamePasswordHints,
} from './integrations';
import {VersionStringSchema} from './version';
import {VersionRangeSchema} from './version-range';
import {
    canonicalToolIntegrationIds,
    McpToolAnnotationsSchema,
    McpToolVisibilitySchema,
    TOOL_METADATA_KEY,
    type McpToolAnnotations,
    type McpToolVisibility,
    type ToolApprovalFloor,
    type ToolMetadata,
    type ToolSurface,
} from './tools';
import {
    ENTITY_EMBEDDING_MAX_DIMENSIONS,
    ENTITY_EMBEDDING_MIN_DIMENSIONS,
    EntityMemoryGuidanceSchema,
    EntityContextSubjectSchema,
    EntityNameSchema,
    EntityPropertyNameSchema,
    MEMORY_SYSTEM_PROPERTY_NAMES,
    RelationCardinalitySchema,
    RelationNameSchema,
    type SproutEntitiesContribution,
    type SproutEntity,
    type SproutEntityDefinition,
    type SproutRelation,
    type SproutRelationDefinition,
} from './entities';

const DescriptorIdSchema = z.string()
    .min(1)
    .max(256)
    .refine((value) => value === value.trim(), 'Descriptor IDs cannot contain surrounding whitespace.')
    .regex(/^[A-Za-z][A-Za-z0-9]*(?:[._/-][A-Za-z0-9_-]+)*$/u);

const ContractIdSchema = z.string()
    .min(1)
    .max(512)
    .refine((value) => value === value.trim(), 'Contract IDs cannot contain surrounding whitespace.')
    .regex(/^[A-Za-z][A-Za-z0-9+.-]*:\/\/\S+$/u)
    .refine((value) => !value.includes('${'), 'Contract IDs must be literal.')
    .refine(
        (value) => !/(?:\/v[0-9]+(?:\/|$)|\.v[0-9]+(?:[./]|$))/iu.test(value),
        'Contract IDs cannot contain a contract version.',
    );

const ProviderIdSchema = z.string()
    .min(1)
    .max(63)
    .refine((value) => value === value.trim(), 'Provider IDs cannot contain surrounding whitespace.')
    .regex(/^[a-z][a-z0-9._:-]*$/u);

const SecretFieldSchema = z.string()
    .min(1)
    .max(256)
    .refine((value) => value === value.trim(), 'Secret fields cannot contain surrounding whitespace.')
    .regex(
        /^[A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z_][A-Za-z0-9_-]*)*$/u,
        'Secret fields must use dot-separated object property paths.',
    );

const DescriptorRedactionPathSchema = z.string()
    .min(1)
    .max(256)
    .refine(
        (value) => value === value.trim(),
        'Redaction paths cannot contain surrounding whitespace.',
    )
    .regex(
        /^(?:\*|[A-Za-z_][A-Za-z0-9_-]*)(?:\.(?:\*|[A-Za-z_][A-Za-z0-9_-]*))*$/u,
        'Redaction paths must use dot-separated object property or wildcard segments.',
    );

const SproutNestPackageNameSchema = z.string()
    .min(1)
    .max(214)
    .regex(
        /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u,
        'Expected a valid lowercase npm package name.',
    );

const SproutNestPackageDirectorySchema = z.string()
    .min(1)
    .max(512)
    .refine(
        (value) => value === value.trim(),
        'Package directories cannot contain surrounding whitespace.',
    )
    .refine(
        (value) => !value.includes('\0'),
        'Package directories cannot contain null bytes.',
    )
    .refine(
        (value) => !value.includes('\\'),
        'Package directories must use forward slashes.',
    )
    .refine(
        (value) => !value.startsWith('/') && !/^[A-Za-z][A-Za-z\d+.-]*:/u.test(value),
        'Package directories must be relative to the package root.',
    )
    .refine(
        (value) => value.split('/').every(
            (segment) => segment.length > 0 && segment !== '.' && segment !== '..',
        ),
        'Package directories must be normalized and cannot contain traversal segments.',
    );

const SproutNestPackageDependencySchema = z.object({
    name: SproutNestPackageNameSchema,
    range: VersionRangeSchema,
}).strict();

const SproutNestPackageWorkflowsSchema = z.object({
    directory: SproutNestPackageDirectorySchema,
}).strict();

const SproutNestPackageAgentsSchema = z.object({
    directory: SproutNestPackageDirectorySchema,
}).strict();

const SproutNestPackageMetadataSchema = z.object({
    apiVersion: z.literal(1),
    name: SproutNestPackageNameSchema,
    version: VersionStringSchema,
    engineRange: VersionRangeSchema,
    sdkRange: VersionRangeSchema,
    dependencies: z.array(SproutNestPackageDependencySchema),
    workflows: SproutNestPackageWorkflowsSchema.optional(),
    agents: SproutNestPackageAgentsSchema.optional(),
}).strict().superRefine((metadata, context) => {
    const firstIndexes = new Map<string, number>();
    metadata.dependencies.forEach((dependency, index) => {
        const firstIndex = firstIndexes.get(dependency.name);
        if (firstIndex === undefined) {
            firstIndexes.set(dependency.name, index);
            return;
        }
        context.addIssue({
            code: 'custom',
            path: ['dependencies', index, 'name'],
            message: `Duplicate package dependency "${dependency.name}"; `
                + `it was first declared at index ${firstIndex}.`,
        });
    });
});

export const SPROUT_NEST_PACKAGE_METADATA = Symbol.for(
    '@sprout/sdk/package/nest-package-metadata/v1',
);
export const SPROUT_NEST_PACKAGE_RUNTIME_PROVIDER = Symbol.for(
    '@sprout/sdk/package/nest-package-runtime-provider/v1',
);
export const SPROUT_PACKAGE_PROVIDER_METADATA = Symbol.for(
    '@sprout/sdk/package/provider-metadata/v1',
);
export const SPROUT_WORKFLOW_DIRECTORY = Symbol.for(
    '@sprout/sdk/package/workflow-directory/v1',
);
export const SPROUT_AGENT_DIRECTORY = Symbol.for(
    '@sprout/sdk/package/agent-directory/v1',
);
export const SPROUT_PACKAGE_CONTRACTS = Symbol.for(
    '@sprout/sdk/package/contracts/v1',
);
export const SPROUT_PACKAGE_ENTITIES = Symbol.for(
    '@sprout/sdk/package/entities/v1',
);
export const SPROUT_PACKAGE_INVOCATION = Symbol.for(
    '@sprout/sdk/package/invocation/v1',
);
export const SPROUT_PACKAGE_HOST_CAPABILITIES = Symbol.for(
    '@sprout/sdk/package/host-capabilities/v1',
);
export const SPROUT_WORKFLOW_FAILURE = Symbol.for(
    '@sprout/sdk/package/workflow-failure/v1',
);

export const SproutWorkflowFailureEvidenceKindSchema = z.enum([
    'schema_validation',
    'assertion',
    'budget',
    'timeout',
    'provider_transient',
    'provider_quota',
    'external_transient',
    'external_terminal',
    'lease_expired',
    'runtime_resource',
    'input_validation',
    'credentials',
    'approval',
    'cancelled',
    'unsafe_side_effect',
    'unknown',
]);

export const SproutWorkflowSideEffectStateSchema = z.enum([
    'none',
    'planned',
    'dispatching',
    'observed',
    'reconciled',
    'ambiguous',
]);

export const SproutWorkflowFailureEvidenceSchema = z.object({
    kind: SproutWorkflowFailureEvidenceKindSchema,
    code: z.string().min(1).max(256),
    retryable: z.boolean(),
    sideEffectState: SproutWorkflowSideEffectStateSchema,
    evidenceRefs: z.array(z.string().min(1).max(2_048)).optional(),
    stepPath: z.array(z.string().min(1).max(512)).optional(),
}).strict();

export type SproutWorkflowFailureEvidenceKind =
    z.infer<typeof SproutWorkflowFailureEvidenceKindSchema>;
export type SproutWorkflowSideEffectState =
    z.infer<typeof SproutWorkflowSideEffectStateSchema>;
export type SproutWorkflowFailureEvidence =
    z.infer<typeof SproutWorkflowFailureEvidenceSchema>;

export class SproutWorkflowFailureError extends Error {
    readonly workflowFailure: SproutWorkflowFailureEvidence;
    readonly cause?: unknown;

    constructor(
        message: string,
        workflowFailure: SproutWorkflowFailureEvidence,
        cause?: unknown,
    ) {
        super(message);
        this.name = 'SproutWorkflowFailureError';
        this.workflowFailure = SproutWorkflowFailureEvidenceSchema.parse(workflowFailure);
        this.cause = cause;
        Object.defineProperty(this, SPROUT_WORKFLOW_FAILURE, {
            value: 1,
            configurable: false,
            enumerable: false,
            writable: false,
        });
    }
}

export function isSproutWorkflowFailureError(
    value: unknown,
): value is SproutWorkflowFailureError {
    if (
        !isRecord(value)
        || typeof value.message !== 'string'
        || Reflect.get(value, SPROUT_WORKFLOW_FAILURE) !== 1
    ) {
        return false;
    }
    return SproutWorkflowFailureEvidenceSchema.safeParse(value.workflowFailure).success;
}

export const SPROUT_INTEGRATION_HTTP_CAPABILITY = 'integration.http';
export const SPROUT_INTEGRATION_HTTP_OPERATION = 'request';
export const SPROUT_CONTRACT_REF_METADATA_KEY = 'x-sprout-contract-ref';
export const SPROUT_REPOSITORY_AUTH_REQUEST_CONTRACT_ID =
    'sprout://contracts/integration/repository-auth-request';
export const SPROUT_REPOSITORY_AUTH_RESULT_CONTRACT_ID =
    'sprout://contracts/integration/repository-auth-result';

export const SproutIntegrationHttpRequestSchema = z.object({
    url: z.url().refine(
        (value) => value.startsWith('https://') || value.startsWith('http://'),
        'HTTP request URL must use http or https.',
    ),
    method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']),
    headers: z.record(z.string(), z.string()),
    body: z.string().optional(),
    timeoutMs: z.number().int().min(1).max(120_000),
    idempotencyKey: z.string().min(1).max(512).optional(),
}).strict();

export const SproutIntegrationHttpResponseSchema = z.object({
    status: z.number().int().min(100).max(599),
    headers: z.record(z.string(), z.string()),
    body: z.string(),
}).strict();

export const SproutRepositoryAuthRequestSchema = z.object({
    purpose: z.enum(['read', 'commit']).optional(),
    repositoryUrl: z.url()
        .refine(
            (value) => value.startsWith('https://'),
            'Repository URL must use https.',
        )
        .superRefine((value, context) => {
            const parsed = new URL(value);
            if (parsed.username !== '' || parsed.password !== '') {
                context.addIssue({
                    code: 'custom',
                    message: 'Repository URL must not contain credentials.',
                });
            }
            if (parsed.search !== '' || parsed.hash !== '') {
                context.addIssue({
                    code: 'custom',
                    message: 'Repository URL must not contain query or fragment data.',
                });
            }
        }),
}).strict();

export const SproutRepositoryAuthResultSchema = z.object({
    kind: z.literal('git_http'),
    username: z.string().min(1).max(512),
    password: z.string().min(1).max(16_384),
    commitIdentity: z.object({
        name: z.string().trim().min(1).max(512).regex(/^[^\r\n]+$/u),
        email: z.email().max(512),
    }).strict().optional(),
}).strict();

export type SproutIntegrationHttpRequest = z.infer<typeof SproutIntegrationHttpRequestSchema>;
export type SproutIntegrationHttpResponse = z.infer<typeof SproutIntegrationHttpResponseSchema>;
export type SproutRepositoryAuthRequest = z.infer<typeof SproutRepositoryAuthRequestSchema>;
export type SproutRepositoryAuthResult = z.infer<typeof SproutRepositoryAuthResultSchema>;

export type SproutSchema<T = unknown> = ZodType<T>;

export type SproutHostCapabilityRequest = Readonly<{
    capability: string;
    operation: string;
    input: unknown;
}>;

export type SproutHostCapabilityDispatcher = Readonly<{
    invoke(request: SproutHostCapabilityRequest): Promise<unknown>;
}>;

export type SproutIntegrationConnectionIdentity = Readonly<{
    ref: string;
    packageName: string;
    packageVersion: string;
    credentialSchemaVersion: number;
    configRevision: string;
}>;

export type SproutIntegrationInvocation<
    TConfig = unknown,
    TCredential = unknown,
> = Readonly<{
    provider: string;
    config: TConfig;
    credential: TCredential;
    connection: SproutIntegrationConnectionIdentity;
}>;

export type SproutWorkflowInvocation = Readonly<{
    name: string;
    catalogSnapshotId: string;
    stepAttemptId: string;
    /**
     * RFC 3339 instant at which the run started, persisted with the run. It is
     * the only clock a handler may read: it is identical across retries and
     * replays, so a result derived from it stays canonical, whereas reading the
     * host clock would make the same inputs produce a different result on every
     * attempt. It is null outside an engine run (an MCP tool invocation), and a
     * handler that needs it must fail closed rather than substitute a value.
     */
    runStartedAt: string | null;
}>;

export type SproutPackageInvocation = Readonly<{
    name: string;
    version: string;
    configRevision: string;
    config?: unknown;
    credential?: unknown;
}>;

export type SproutInvocationContext<
    TConfig = unknown,
    TCredential = unknown,
> = Readonly<{
    signal: AbortSignal;
    host: SproutHostCapabilityDispatcher;
    package: SproutPackageInvocation;
    integration?: SproutIntegrationInvocation<TConfig, TCredential>;
}>;

export type SproutBoundIntegrationInvocationContext<
    TConfig = unknown,
    TCredential = unknown,
> = Readonly<{
    signal: AbortSignal;
    host: SproutHostCapabilityDispatcher;
    package: SproutPackageInvocation;
    integration: SproutIntegrationInvocation<TConfig, TCredential>;
}>;

export type AgentToolOrigin = Readonly<{kind: 'agent'; agentName: string}>;
export type WorkflowToolOrigin = Readonly<{
    kind: 'workflow';
    runId: string;
    stepId: string;
    workflow: SproutWorkflowInvocation;
}>;
export type ExactCallerContext = Readonly<{
    userId?: string;
    teamId?: string;
    sessionId?: string;
}>;
export type ExactPackageSnapshot = Readonly<{
    name: string;
    version: string;
    artifactDigest: string;
    configRevision: string;
}>;
export type BoundIntegration = Readonly<{
    id: string;
    invocation: SproutIntegrationInvocation;
}>;
type SproutToolContextBase<
    TConfig = unknown,
    TCredential = unknown,
> = SproutInvocationContext<TConfig, TCredential> & Readonly<{
    caller: ExactCallerContext;
    integrations: ReadonlyMap<string, BoundIntegration>;
    packageSnapshot: ExactPackageSnapshot;
}>;

export type SproutAgentToolContext<
    TConfig = unknown,
    TCredential = unknown,
> = SproutToolContextBase<TConfig, TCredential> & Readonly<{
    origin: AgentToolOrigin;
}>;

export type SproutWorkflowToolContext<
    TConfig = unknown,
    TCredential = unknown,
> = SproutToolContextBase<TConfig, TCredential> & Readonly<{
    origin: WorkflowToolOrigin;
}>;

export type SproutToolContext<
    TConfig = unknown,
    TCredential = unknown,
> = SproutAgentToolContext<TConfig, TCredential>
    | SproutWorkflowToolContext<TConfig, TCredential>;

export type SproutMutationActionContext = Readonly<{
    idempotencyKey: string;
    actionSetId: string;
    actionId: string;
    approvalLevel: 'none' | 'normal' | 'critical';
}>;

export type SproutMutationToolContext<
    TConfig = unknown,
    TCredential = unknown,
> = SproutToolContext<TConfig, TCredential> & Readonly<{
    action: SproutMutationActionContext;
}>;

export type SproutWebhookContext<
    TConfig = unknown,
    TCredential = unknown,
> = SproutInvocationContext<TConfig, TCredential>;

export type SproutIntegrationConnectorContext<TConfig = unknown> = Readonly<{
    signal: AbortSignal;
    host: SproutHostCapabilityDispatcher;
    integration: Readonly<{
        provider: string;
        config: TConfig;
    }>;
}>;

export type SproutIntegrationOAuthConfig = Readonly<{
    provider: string;
    clientId: string;
    clientSecret: string;
    redirectUri: string;
    authorizeUrl: string;
    tokenUrl: string;
    scopes: readonly string[];
    tokenAuth: 'body' | 'basic';
    authorizationParams?: Readonly<Record<string, string>>;
    accountInfoUrl?: string;
    accountIdField?: string;
    useProxy?: boolean;
}>;

export type SproutIntegrationTokenCredential = Readonly<{
    authType: 'oauth' | 'pat_bearer' | 'pat_basic';
    accessToken: string;
    refreshToken: string | null;
    expiresAt: string | null;
    scopes: string | null;
    accountId: string | null;
}>;

export type SproutIntegrationUsernamePasswordCredential = Readonly<{
    authType: 'username_password';
    username: string;
    password: string;
}>;

export type SproutIntegrationSavedCredential =
    | SproutIntegrationTokenCredential
    | SproutIntegrationUsernamePasswordCredential;

export type SproutIntegrationUsernamePasswordInput = Readonly<{
    username: string;
    password: string;
}>;

export type SproutIntegrationSetupPreparation = Readonly<{
    config: Readonly<Record<string, unknown>>;
    editableConfigPaths: readonly string[];
    connectionAlias: string;
    patHints?: IntegrationPatHints;
}>;

export type SproutContract<T = unknown> = Readonly<{
    kind: 'contract';
    id: string;
    schema: SproutSchema<T>;
}>;

type BivariantHandler<TArguments extends readonly unknown[], TResult> = {
    bivarianceHack(...args: TArguments): TResult;
}['bivarianceHack'];

export type SproutIntegrationConnector<
    TConfig = unknown,
    TCredential = unknown,
> = Readonly<{
    getSetupBootstrapConfigPaths?: BivariantHandler<[], readonly string[]>;
    prepareSetup?: BivariantHandler<
        [
            config: Readonly<Record<string, unknown>>,
            context: SproutIntegrationConnectorContext<Readonly<Record<string, unknown>>>,
        ],
        Promise<SproutIntegrationSetupPreparation>
    >;
    getOAuthConfig?: BivariantHandler<
        [redirectUri: string, context: SproutIntegrationConnectorContext<TConfig>],
        SproutIntegrationOAuthConfig | null
    >;
    isPatAvailable?: BivariantHandler<
        [context: SproutIntegrationConnectorContext<TConfig>],
        boolean
    >;
    getPatHints?: BivariantHandler<
        [context: SproutIntegrationConnectorContext<TConfig>],
        IntegrationPatHints
    >;
    validatePat?: BivariantHandler<
        [input: string, context: SproutIntegrationConnectorContext<TConfig>],
        Promise<SproutIntegrationTokenCredential>
    >;
    isUsernamePasswordAvailable?: BivariantHandler<
        [context: SproutIntegrationConnectorContext<TConfig>],
        boolean
    >;
    getUsernamePasswordHints?: BivariantHandler<
        [context: SproutIntegrationConnectorContext<TConfig>],
        IntegrationUsernamePasswordHints
    >;
    validateUsernamePassword?: BivariantHandler<
        [
            input: SproutIntegrationUsernamePasswordInput,
            context: SproutIntegrationConnectorContext<TConfig>,
        ],
        Promise<SproutIntegrationUsernamePasswordCredential>
    >;
    resolveRepositoryAuth?: BivariantHandler<
        [
            request: SproutRepositoryAuthRequest,
            context: SproutBoundIntegrationInvocationContext<TConfig, TCredential>,
        ],
        Promise<SproutRepositoryAuthResult> | SproutRepositoryAuthResult
    >;
}>;

export type SproutIntegrationConnectorClass<
    TConfig = unknown,
    TCredential = unknown,
> = abstract new (...args: never[]) => SproutIntegrationConnector<TConfig, TCredential>;

export type SproutDescriptorRedaction = Readonly<{
    input?: readonly string[];
    output?: readonly string[];
}>;

type SproutInputSchemaSelection<T> =
    | Readonly<{input: SproutSchema<T>; inputContractId?: never}>
    | Readonly<{input?: never; inputContractId: string}>;

type SproutOutputSchemaSelection<T> =
    | Readonly<{output: SproutSchema<T>; outputContractId?: never}>
    | Readonly<{output?: never; outputContractId: string}>;

export type SproutInputValidator<TInput = unknown> = Readonly<{
    kind: 'validator';
    id: string;
    input: SproutSchema<TInput>;
    validate: BivariantHandler<[input: TInput], Promise<void> | void>;
}>;

export type SproutIntegration<TConfig = unknown, TCredential = unknown> = Readonly<{
    kind: 'integration';
    id: string;
    label: string;
    order?: number;
    capabilities?: IntegrationProviderCapabilities;
    config: SproutSchema<TConfig>;
    credential: SproutSchema<TCredential>;
    credentialSchemaVersion: number;
    configSecretFields: readonly string[];
    credentialSecretFields: readonly string[];
    entities: readonly SproutEntity[];
    relations: readonly SproutRelation[];
    connector: SproutIntegrationConnector<TConfig, TCredential>;
}>;

type SproutToolCommon = Readonly<{
    kind: 'tool';
    id: string;
    description?: string;
    redaction?: SproutDescriptorRedaction;
    visibility?: McpToolVisibility;
    annotations?: McpToolAnnotations;
    integrationIds?: readonly IntegrationProviderId[];
    idempotent: boolean;
    surfaces: readonly ToolSurface[];
}>;

export type SproutToolApprovalResolver<TInput = unknown> = BivariantHandler<
    [input: TInput, context: SproutToolContext],
    ToolApprovalFloor | Promise<ToolApprovalFloor>
>;

type SproutToolEffect<TInput, TOutput> =
    | Readonly<{
        effect: 'read';
        approvalFloor?: never;
        resolveApproval?: never;
        handler: BivariantHandler<
            [input: TInput, context: SproutToolContext],
            Promise<TOutput> | TOutput
        >;
    }>
    | Readonly<{
        effect: 'mutation';
        approvalFloor: 'none' | 'normal' | 'critical';
        resolveApproval?: SproutToolApprovalResolver<TInput>;
        handler: BivariantHandler<
            [input: TInput, context: SproutMutationToolContext],
            Promise<TOutput> | TOutput
        >;
    }>;

type SproutToolBase<TInput, TOutput> =
    SproutToolCommon
    & SproutToolEffect<TInput, TOutput>;

export type SproutTool<TInput = unknown, TOutput = unknown> =
    SproutToolBase<TInput, TOutput>
    & SproutInputSchemaSelection<TInput>
    & SproutOutputSchemaSelection<TOutput>;

export type SproutToolDefinition<TInput = unknown, TOutput = unknown> =
    Omit<SproutToolCommon, 'kind'>
    & SproutToolEffect<TInput, TOutput>
    & SproutInputSchemaSelection<TInput>
    & SproutOutputSchemaSelection<TOutput>;

export type SproutWebhook<TEvent = unknown> = Readonly<{
    kind: 'webhook';
    id: string;
    provider: string;
    event: SproutSchema<TEvent>;
    verifyAndNormalize: BivariantHandler<
        [request: Readonly<{
            headers: Readonly<Record<string, string | readonly string[] | undefined>>;
            body: Uint8Array;
        }>, context: SproutWebhookContext],
        Promise<TEvent | readonly TEvent[]> | TEvent | readonly TEvent[]
    >;
}>;

export type SproutTrigger<TEvent = unknown> = Readonly<{
    kind: 'trigger';
    id: string;
    provider: string;
    event: SproutSchema<TEvent>;
    idempotencyKey: BivariantHandler<[event: TEvent], string>;
}>;

export type SproutPackageDefinition = Readonly<{
    invocation?: SproutPackageInvocationDefinition;
    contracts?: readonly SproutContract[];
    entities?: readonly SproutEntity[];
    relations?: readonly SproutRelation[];
    validators?: readonly SproutInputValidator[];
    integrations?: readonly SproutIntegration[];
    tools?: readonly SproutTool[];
    webhooks?: readonly SproutWebhook[];
    triggers?: readonly SproutTrigger[];
    requiredHostCapabilities?: readonly string[];
}>;

export type SproutPackageInvocationDefinition = Readonly<{
    config?: SproutSchema;
    credential?: SproutSchema;
    configSecretFields: readonly string[];
    credentialSecretFields: readonly string[];
}>;

export type DefinedSproutPackage = Readonly<
    Omit<Required<SproutPackageDefinition>, 'invocation'>
    & {invocation?: SproutPackageInvocationDefinition}
>;

export type SproutNestPackageDependency = Readonly<{
    name: string;
    range: string;
}>;

export type SproutNestPackageWorkflows = Readonly<{
    directory: string;
}>;

export type SproutNestPackageAgents = Readonly<{
    directory: string;
}>;

export type SproutNestPackageMetadata = Readonly<{
    apiVersion: 1;
    name: string;
    version: string;
    engineRange: string;
    sdkRange: string;
    dependencies: readonly SproutNestPackageDependency[];
    workflows?: SproutNestPackageWorkflows;
    agents?: SproutNestPackageAgents;
}>;

export type SproutNestPackageDefinition = Readonly<{
    metadata: SproutNestPackageMetadata;
    contribution: DefinedSproutPackage;
}>;

export type DefinedSproutNestPackage = SproutNestPackageDefinition;

export type SproutNestModuleClass = abstract new (...args: never[]) => object;

export type SproutDescriptorProviderClass =
    abstract new (...args: never[]) => object;

export type SproutWorkflowDirectory = Readonly<{
    directory: string;
}>;

export type SproutWorkflowDirectoryProvider = Readonly<{
    provide: typeof SPROUT_WORKFLOW_DIRECTORY;
    useValue: SproutWorkflowDirectory;
}>;

export type SproutAgentDirectory = Readonly<{
    directory: string;
}>;

export type SproutAgentDirectoryProvider = Readonly<{
    provide: typeof SPROUT_AGENT_DIRECTORY;
    useValue: SproutAgentDirectory;
}>;

export type SproutContractsProvider = Readonly<{
    provide: typeof SPROUT_PACKAGE_CONTRACTS;
    useValue: readonly SproutContract[];
}>;

export type SproutEntitiesProvider = Readonly<{
    provide: typeof SPROUT_PACKAGE_ENTITIES;
    useValue: SproutEntitiesContribution;
}>;

export type SproutInvocationProvider = Readonly<{
    provide: typeof SPROUT_PACKAGE_INVOCATION;
    useValue: SproutPackageInvocationDefinition;
}>;

export type SproutHostCapabilitiesProvider = Readonly<{
    provide: typeof SPROUT_PACKAGE_HOST_CAPABILITIES;
    useValue: readonly string[];
}>;

export type SproutCollectedPackageModule = Readonly<{
    workflows?: SproutWorkflowDirectory;
    agents?: SproutAgentDirectory;
    contribution: DefinedSproutPackage;
}>;

export type SproutInputValidatorDescriptorDefinition<TInput = unknown> =
    Omit<SproutInputValidator<TInput>, 'kind' | 'validate'>;

export type SproutWebhookDescriptorDefinition<TEvent = unknown> =
    Omit<SproutWebhook<TEvent>, 'kind' | 'verifyAndNormalize'>;

export type SproutTriggerDescriptorDefinition<TEvent = unknown> =
    Omit<SproutTrigger<TEvent>, 'kind' | 'idempotencyKey'>;

export type SproutIntegrationDescriptorDefinition<
    TConfig = unknown,
    TCredential = unknown,
> = Readonly<{
    descriptor: Omit<SproutIntegration<TConfig, TCredential>, 'kind' | 'connector'>;
    methods?: Readonly<Partial<Record<keyof SproutIntegrationConnector, string>>>;
}>;

export type PackageIntegrationDefinition<
    TConfig = unknown,
    TCredential = unknown,
> = Omit<
    SproutIntegration<TConfig, TCredential>,
    'kind' | 'connector' | 'entities' | 'relations'
> & Readonly<{
    entities?: readonly SproutEntity[];
    relations?: readonly SproutRelation[];
}>;

export type WebhookDefinition<TEvent = unknown> =
    SproutWebhookDescriptorDefinition<TEvent>;

export type TriggerDefinition<TEvent = unknown> =
    SproutTriggerDescriptorDefinition<TEvent>;

export type SproutPackageRuntimeProvider = Readonly<{
    getSproutPackageContribution(): DefinedSproutPackage;
}>;

export type SproutPackageProviderClass =
    abstract new (...args: never[]) => SproutPackageRuntimeService;

export type SproutPackageDecoratorDefinition =
    | Readonly<{
        metadata: SproutNestPackageMetadata;
        contribution?: never;
        runtimeProvider?: never;
    }>
    | Readonly<{
        metadata: SproutNestPackageMetadata;
        contribution: DefinedSproutPackage;
        runtimeProvider: SproutPackageProviderClass;
    }>;

export type SproutPackageExecutableHandler = (...args: never[]) => unknown;

export type SproutPackageHandlerInvocation =
    | Readonly<{
        descriptorKind: 'validator';
        descriptorId: string;
        operation: 'validate';
    }>
    | Readonly<{
        descriptorKind: 'integration';
        descriptorId: string;
        operation:
            | 'getOAuthConfig'
            | 'isPatAvailable'
            | 'getPatHints'
            | 'validatePat'
            | 'isUsernamePasswordAvailable'
            | 'getUsernamePasswordHints'
            | 'validateUsernamePassword'
            | 'resolveRepositoryAuth';
    }>
    | Readonly<{
        descriptorKind: 'tool';
        descriptorId: string;
        operation: 'handler' | 'resolveApproval';
    }>
    | Readonly<{
        descriptorKind: 'webhook';
        descriptorId: string;
        operation: 'verifyAndNormalize';
    }>
    | Readonly<{
        descriptorKind: 'trigger';
        descriptorId: string;
        operation: 'idempotencyKey';
    }>;

export function contractRef<T = unknown>(contractId: string): SproutSchema<T> {
    const parsed = ContractIdSchema.parse(contractId);
    return z.unknown().meta({
        [SPROUT_CONTRACT_REF_METADATA_KEY]: parsed,
    }) as unknown as SproutSchema<T>;
}

const contractIdBySchema = new WeakMap<object, string>();

export function defineContract<S extends ZodType>(id: string, schema: S): S {
    const parsed = ContractIdSchema.parse(id);
    assertSproutSchema(schema, `contract "${parsed}" schema`);
    const existing = contractIdBySchema.get(schema);
    if (existing !== undefined && existing !== parsed) {
        throw new TypeError(
            `Zod schema is already declared as contract "${existing}" and cannot also be `
            + `declared as "${parsed}". Give each contract its own schema.`,
        );
    }
    contractIdBySchema.set(schema, parsed);
    return schema;
}

export function getContractId(schema: unknown): string | undefined {
    if (typeof schema !== 'object' || schema === null) return undefined;
    return contractIdBySchema.get(schema);
}

export function requireContractId(schema: unknown): string {
    const id = getContractId(schema);
    if (id === undefined) {
        throw new TypeError('Schema is not declared with defineContract().');
    }
    return id;
}

export function getSchemas(
    ...namespaces: readonly Readonly<Record<string, unknown>>[]
): readonly SproutContract[] {
    const byId = new Map<string, SproutContract>();
    namespaces.forEach((namespace, index) => {
        if (!isRecord(namespace)) {
            throw new TypeError(
                `getSchemas argument ${index} must be a module namespace object.`,
            );
        }
        for (const key of Object.keys(namespace)) {
            const value = namespace[key];
            const id = getContractId(value);
            if (id === undefined) continue;
            const existing = byId.get(id);
            if (existing === undefined) {
                byId.set(id, Object.freeze({
                    kind: 'contract' as const,
                    id,
                    schema: value as SproutSchema,
                }));
                continue;
            }
            if (existing.schema !== value) {
                throw new TypeError(
                    `getSchemas found two different schemas declared as contract "${id}".`,
                );
            }
        }
    });
    return Object.freeze(
        [...byId.values()].sort((left, right) => {
            if (left.id < right.id) return -1;
            return left.id > right.id ? 1 : 0;
        }),
    );
}

export function defineEntity<T>(definition: SproutEntityDefinition<T>): SproutEntity<T> {
    assertExactKeys(
        definition,
        [
            'id',
            'name',
            'description',
            'schema',
            'contractId',
            'searchable',
            'embeddings',
            'identity',
            'preview',
            'claim',
            'memoryGuidance',
            'contextSubject',
            'review',
            'retention',
            'model',
        ],
        'entity definition',
    );
    const descriptor = {kind: 'entity' as const, ...definition} as SproutEntity<T>;
    assertEntity(descriptor, 'entity definition');
    return Object.freeze(descriptor);
}

export function defineRelation<T>(definition: SproutRelationDefinition<T>): SproutRelation<T> {
    assertExactKeys(
        definition,
        ['id', 'name', 'description', 'from', 'to', 'cardinality', 'schema', 'expansion', 'model'],
        'relation definition',
    );
    const descriptor = {kind: 'relation' as const, ...definition} as SproutRelation<T>;
    assertRelation(descriptor, 'relation definition');
    return Object.freeze(descriptor);
}

export function defineInputValidator<TInput>(
    definition: Omit<SproutInputValidator<TInput>, 'kind'>,
): SproutInputValidator<TInput> {
    assertExactKeys(definition, ['id', 'input', 'validate'], 'validator definition');
    const descriptor = {kind: 'validator' as const, ...definition};
    assertInputValidator(descriptor, 'validator definition');
    return Object.freeze(descriptor);
}

export function defineIntegration<TConfig, TCredential>(
    definition: Omit<
        SproutIntegration<TConfig, TCredential>,
        'kind' | 'entities' | 'relations'
    > & Readonly<{
        entities?: readonly SproutEntity[];
        relations?: readonly SproutRelation[];
    }>,
): SproutIntegration<TConfig, TCredential> {
    assertExactKeys(
        definition,
        [
            'id',
            'label',
            'order',
            'capabilities',
            'config',
            'credential',
            'credentialSchemaVersion',
            'configSecretFields',
            'credentialSecretFields',
            'entities',
            'relations',
            'connector',
        ],
        'integration definition',
    );
    const descriptor = {
        kind: 'integration' as const,
        ...definition,
        configSecretFields: Object.freeze([...definition.configSecretFields]),
        credentialSecretFields: Object.freeze([...definition.credentialSecretFields]),
        entities: normalizeDescriptors(definition.entities, 'integration entities', assertEntity),
        relations: normalizeDescriptors(definition.relations, 'integration relations', assertRelation),
        connector: Object.freeze({...definition.connector}),
    };
    assertIntegration(descriptor, 'integration definition');
    return Object.freeze(descriptor);
}

export function defineTool<TInput, TOutput>(
    definition: SproutToolDefinition<TInput, TOutput>,
): SproutTool<TInput, TOutput> {
    assertExactKeys(
        definition,
        [
            'id',
            'description',
            'redaction',
            'visibility',
            'annotations',
            'integrationIds',
            'effect',
            'idempotent',
            'surfaces',
            'input',
            'inputContractId',
            'output',
            'outputContractId',
            'handler',
            'approvalFloor',
            'resolveApproval',
        ],
        'tool definition',
    );
    const descriptor = normalizeDescriptorIntegrationIds(
        {
            kind: 'tool' as const,
            ...definition,
            surfaces: Object.freeze([...definition.surfaces]),
        },
        'tool definition',
    );
    assertTool(descriptor, 'tool definition');
    return Object.freeze(descriptor);
}

export function defineWebhook<TEvent>(
    definition: Omit<SproutWebhook<TEvent>, 'kind'>,
): SproutWebhook<TEvent> {
    assertExactKeys(
        definition,
        ['id', 'provider', 'event', 'verifyAndNormalize'],
        'webhook definition',
    );
    const descriptor = {kind: 'webhook' as const, ...definition};
    assertWebhook(descriptor, 'webhook definition');
    return Object.freeze(descriptor);
}

export function defineTrigger<TEvent>(
    definition: Omit<SproutTrigger<TEvent>, 'kind'>,
): SproutTrigger<TEvent> {
    assertExactKeys(
        definition,
        ['id', 'provider', 'event', 'idempotencyKey'],
        'trigger definition',
    );
    const descriptor = {kind: 'trigger' as const, ...definition};
    assertTrigger(descriptor, 'trigger definition');
    return Object.freeze(descriptor);
}

export function defineSproutPackage(definition: SproutPackageDefinition): DefinedSproutPackage {
    assertExactKeys(
        definition,
        [
            'invocation',
            'contracts',
            'entities',
            'relations',
            'validators',
            'integrations',
            'tools',
            'webhooks',
            'triggers',
            'requiredHostCapabilities',
        ],
        'package definition',
    );
    const invocation = normalizePackageInvocation(definition.invocation);
    const normalized: DefinedSproutPackage = {
        ...(invocation === undefined ? {} : {invocation}),
        contracts: normalizeDescriptors(definition.contracts, 'contracts', assertContract),
        entities: normalizeDescriptors(definition.entities, 'entities', assertEntity),
        relations: normalizeDescriptors(definition.relations, 'relations', assertRelation),
        validators: normalizeDescriptors(definition.validators, 'validators', assertInputValidator),
        integrations: normalizeDescriptors(definition.integrations, 'integrations', assertIntegration),
        tools: normalizeIntegrationBoundDescriptors(
            definition.tools,
            'tools',
            assertTool,
        ),
        webhooks: normalizeDescriptors(definition.webhooks, 'webhooks', assertWebhook),
        triggers: normalizeDescriptors(definition.triggers, 'triggers', assertTrigger),
        requiredHostCapabilities: normalizeHostCapabilities(definition.requiredHostCapabilities),
    };
    assertUniquePackageDescriptorIds(normalized);
    assertUniquePackageGraphNames(normalized);
    assertDescriptorIntegrationBindings(normalized);
    return Object.freeze(normalized);
}

export function defineSproutNestPackage(
    definition: SproutNestPackageDefinition,
): DefinedSproutNestPackage {
    if (!isRecord(definition)) {
        throw new TypeError('Sprout Nest package definition must be an object.');
    }
    assertExactKeys(definition, ['metadata', 'contribution'], 'Sprout Nest package definition');
    if (!isRecord(definition.metadata)) {
        throw new TypeError('Sprout Nest package metadata must be an object.');
    }
    if (!isRecord(definition.contribution)) {
        throw new TypeError('Sprout Nest package contribution must be an object.');
    }

    const metadata = normalizeSproutNestPackageMetadata(definition.metadata);
    assertDefinedSproutPackageContribution(definition.contribution);
    const contribution = defineSproutPackage(
        definition.contribution as SproutPackageDefinition,
    );
    return Object.freeze({
        metadata,
        contribution,
    });
}

export function attachSproutNestPackage<TModule extends SproutNestModuleClass>(
    moduleClass: TModule,
    definition: DefinedSproutNestPackage,
): TModule {
    if (typeof moduleClass !== 'function' || !isRecord(moduleClass.prototype)) {
        throw new TypeError('Sprout Nest package metadata can only be attached to a module class.');
    }
    assertDefinedSproutNestPackage(definition);

    const existing = readSproutNestPackage(moduleClass);
    if (existing !== undefined) {
        if (existing === definition) return moduleClass;
        throw new TypeError(
            `Module class "${moduleClass.name}" already has Sprout Nest package metadata.`,
        );
    }

    Object.defineProperty(moduleClass, SPROUT_NEST_PACKAGE_METADATA, {
        value: definition,
        configurable: false,
        enumerable: false,
        writable: false,
    });
    return moduleClass;
}

export function readSproutNestPackage(
    moduleClass: unknown,
): DefinedSproutNestPackage | undefined {
    if (typeof moduleClass !== 'function') return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(
        moduleClass,
        SPROUT_NEST_PACKAGE_METADATA,
    );
    if (descriptor === undefined) return undefined;
    if (
        !('value' in descriptor)
        || descriptor.configurable
        || descriptor.enumerable
        || descriptor.writable
    ) {
        throw new TypeError('Sprout Nest package module metadata was tampered with.');
    }
    assertDefinedSproutNestPackage(descriptor.value);
    return descriptor.value;
}

type SproutDecoratedMethodDescriptor =
    | Readonly<{
        kind: 'validator';
        propertyKey: string;
        descriptor: SproutInputValidator;
    }>
    | Readonly<{
        kind: 'tool';
        propertyKey: string;
        descriptor: SproutTool;
    }>
    | Readonly<{
        kind: 'webhook';
        propertyKey: string;
        descriptor: SproutWebhook;
    }>
    | Readonly<{
        kind: 'trigger';
        propertyKey: string;
        descriptor: SproutTrigger;
    }>;

type SproutDecoratedClassDescriptor = Readonly<{
    kind: 'integration';
    descriptor: SproutIntegration;
    methods: Readonly<Partial<Record<keyof SproutIntegrationConnector, string>>>;
}>;

type DecoratedDescriptorProvider = Readonly<{
    providerClass: SproutDescriptorProviderClass;
    receiver: object;
    handlerRuntime: SproutDecoratedHandlerRuntime;
}>;

type SproutDecoratedHandlerRuntime = 'live_nest' | 'artifact_only';

type NestMetadataReflect = typeof Reflect & {
    getOwnMetadata?: (
        metadataKey: unknown,
        target: object,
        propertyKey?: string | symbol,
    ) => unknown;
    getOwnMetadataKeys?: (target: object) => unknown[];
};

const NEST_MODULE_METADATA_KEYS = new Set<unknown>([
    'imports',
    'providers',
    'controllers',
    'exports',
]);
const sproutDescriptorProviderClasses = new WeakSet<Function>();
const sproutDecoratedMethodDescriptors = new WeakMap<
    object,
    readonly SproutDecoratedMethodDescriptor[]
>();
const sproutDecoratedClassDescriptors = new WeakMap<
    Function,
    readonly SproutDecoratedClassDescriptor[]
>();
const sproutDecoratedHandlerSources = new WeakMap<Function, string>();
const sproutArtifactOnlyHandlers = new WeakSet<Function>();
const sproutArtifactOnlyContributions = new WeakSet<object>();

export class SproutArtifactHandlerUnavailableError extends Error {
    readonly code = 'sprout_artifact_handler_unavailable' as const;

    public constructor(path: string) {
        super(
            `Sprout artifact handler ${path} cannot execute without an exact live Nest DI runtime.`,
        );
        this.name = 'SproutArtifactHandlerUnavailableError';
    }
}

export function provideSproutWorkflowDirectory(
    directory: string,
): SproutWorkflowDirectoryProvider {
    return Object.freeze({
        provide: SPROUT_WORKFLOW_DIRECTORY,
        useValue: normalizeSproutWorkflowDirectory({directory}),
    });
}

export function provideSproutAgentDirectory(
    directory: string,
): SproutAgentDirectoryProvider {
    return Object.freeze({
        provide: SPROUT_AGENT_DIRECTORY,
        useValue: normalizeSproutAgentDirectory({directory}),
    });
}

export function provideSproutContracts(
    contracts: readonly SproutContract[],
): SproutContractsProvider {
    const normalized = defineSproutPackage({contracts}).contracts;
    return Object.freeze({
        provide: SPROUT_PACKAGE_CONTRACTS,
        useValue: normalized,
    });
}

export function provideSproutEntities(
    entities: readonly SproutEntity[],
    relations: readonly SproutRelation[] = [],
): SproutEntitiesProvider {
    const normalized = defineSproutPackage({entities, relations});
    return Object.freeze({
        provide: SPROUT_PACKAGE_ENTITIES,
        useValue: Object.freeze({
            entities: normalized.entities,
            relations: normalized.relations,
        }),
    });
}

export function provideSproutInvocation(
    invocation: SproutPackageInvocationDefinition,
): SproutInvocationProvider {
    const normalized = defineSproutPackage({invocation}).invocation;
    if (normalized === undefined) {
        throw new TypeError('Sprout package invocation provider requires invocation metadata.');
    }
    return Object.freeze({
        provide: SPROUT_PACKAGE_INVOCATION,
        useValue: normalized,
    });
}

export function provideSproutHostCapabilities(
    capabilities: readonly string[],
): SproutHostCapabilitiesProvider {
    const normalized = defineSproutPackage({
        requiredHostCapabilities: capabilities,
    }).requiredHostCapabilities;
    return Object.freeze({
        provide: SPROUT_PACKAGE_HOST_CAPABILITIES,
        useValue: normalized,
    });
}

export function readSproutWorkflowDirectory(
    moduleClass: unknown,
): SproutWorkflowDirectory | undefined {
    const value = readSproutPackageModuleValue(
        moduleClass,
        SPROUT_WORKFLOW_DIRECTORY,
        'workflow directory',
    );
    return value === undefined ? undefined : normalizeSproutWorkflowDirectory(value);
}

export function readSproutAgentDirectory(
    moduleClass: unknown,
): SproutAgentDirectory | undefined {
    const value = readSproutPackageModuleValue(
        moduleClass,
        SPROUT_AGENT_DIRECTORY,
        'agent directory',
    );
    return value === undefined ? undefined : normalizeSproutAgentDirectory(value);
}

export function readSproutPackageContracts(
    moduleClass: unknown,
): readonly SproutContract[] {
    const value = readSproutPackageModuleValue(
        moduleClass,
        SPROUT_PACKAGE_CONTRACTS,
        'contracts',
    );
    return value === undefined
        ? Object.freeze([])
        : defineSproutPackage({contracts: value as readonly SproutContract[]}).contracts;
}

export function readSproutPackageEntities(
    moduleClass: unknown,
): SproutEntitiesContribution {
    const value = readSproutPackageModuleValue(
        moduleClass,
        SPROUT_PACKAGE_ENTITIES,
        'entities',
    );
    if (value === undefined) {
        return Object.freeze({entities: Object.freeze([]), relations: Object.freeze([])});
    }
    if (!isRecord(value)) {
        throw new TypeError('Sprout package entities provider must expose an object.');
    }
    assertExactKeys(value, ['entities', 'relations'], 'entities provider');
    const normalized = defineSproutPackage({
        entities: value.entities as readonly SproutEntity[],
        relations: value.relations as readonly SproutRelation[],
    });
    return Object.freeze({
        entities: normalized.entities,
        relations: normalized.relations,
    });
}

export function readSproutPackageInvocation(
    moduleClass: unknown,
): SproutPackageInvocationDefinition | undefined {
    const value = readSproutPackageModuleValue(
        moduleClass,
        SPROUT_PACKAGE_INVOCATION,
        'invocation',
    );
    return value === undefined
        ? undefined
        : defineSproutPackage({
            invocation: value as SproutPackageInvocationDefinition,
        }).invocation;
}

export function readSproutHostCapabilities(
    moduleClass: unknown,
): readonly string[] {
    const value = readSproutPackageModuleValue(
        moduleClass,
        SPROUT_PACKAGE_HOST_CAPABILITIES,
        'host capabilities',
    );
    return value === undefined
        ? Object.freeze([])
        : defineSproutPackage({
            requiredHostCapabilities: value as readonly string[],
        }).requiredHostCapabilities;
}

export function SproutDescriptorProvider(): <
    TProvider extends SproutDescriptorProviderClass,
>(
    providerClass: TProvider,
) => TProvider {
    return <TProvider extends SproutDescriptorProviderClass>(
        providerClass: TProvider,
    ): TProvider => {
        assertSproutDescriptorProviderClass(providerClass);
        sproutDescriptorProviderClasses.add(providerClass as unknown as Function);
        return providerClass;
    };
}

export function readSproutDescriptorProvider(
    providerClass: unknown,
): SproutDescriptorProviderClass | undefined {
    if (typeof providerClass !== 'function') return undefined;
    return sproutDescriptorProviderClasses.has(providerClass)
        ? providerClass as SproutDescriptorProviderClass
        : undefined;
}

function readCanonicalDescriptorProvider(
    providerClass: unknown,
): SproutDescriptorProviderClass | undefined {
    if (
        typeof providerClass !== 'function'
        || !isRecord(providerClass.prototype)
    ) {
        return undefined;
    }
    return readCanonicalMethodDescriptors(
        providerClass as SproutDescriptorProviderClass,
    ).length > 0
        ? providerClass as SproutDescriptorProviderClass
        : undefined;
}

export function readSproutDescriptorHandlerSource(
    handler: unknown,
): string | undefined {
    if (typeof handler !== 'function') return undefined;
    return sproutDecoratedHandlerSources.get(handler);
}

export function isSproutArtifactOnlyHandler(handler: unknown): boolean {
    return typeof handler === 'function' && sproutArtifactOnlyHandlers.has(handler);
}

export function isSproutArtifactOnlyContribution(contribution: unknown): boolean {
    return isRecord(contribution) && sproutArtifactOnlyContributions.has(contribution);
}

export function SproutInputValidatorDescriptor<TInput>(
    definition: SproutInputValidatorDescriptorDefinition<TInput>,
): MethodDecorator {
    const descriptor = defineInputValidator({
        ...(definition),
        validate: unsupportedDecoratedHandler as never,
    });
    return decoratedMethod('validator', descriptor);
}

export function SproutWebhookDescriptor<TEvent>(
    definition: SproutWebhookDescriptorDefinition<TEvent>,
): MethodDecorator {
    const descriptor = defineWebhook({
        ...(definition),
        verifyAndNormalize: unsupportedDecoratedHandler as never,
    });
    return decoratedMethod('webhook', descriptor);
}

export function SproutTriggerDescriptor<TEvent>(
    definition: SproutTriggerDescriptorDefinition<TEvent>,
): MethodDecorator {
    const descriptor = defineTrigger({
        ...(definition),
        idempotencyKey: unsupportedDecoratedHandler as never,
    });
    return decoratedMethod('trigger', descriptor);
}

export function SproutIntegrationDescriptor<TConfig, TCredential>(
    definition: SproutIntegrationDescriptorDefinition<TConfig, TCredential>,
): ClassDecorator {
    const normalized = normalizeSproutIntegrationDescriptorDefinition(definition);
    return (providerClass) => {
        assertSproutDescriptorProviderClass(providerClass);
        appendDecoratedClassDescriptor(providerClass, normalized);
    };
}

export function PackageIntegration<TConfig, TCredential>(
    definition: PackageIntegrationDefinition<TConfig, TCredential>,
): <TClass extends SproutDescriptorProviderClass & SproutIntegrationConnectorClass<
    TConfig,
    TCredential
>>(providerClass: TClass) => void {
    return (providerClass) => {
        SproutDescriptorProvider()(providerClass);
        const methods: Partial<Record<keyof SproutIntegrationConnector, string>> = {};
        for (const methodName of INTEGRATION_CONNECTOR_METHOD_NAMES) {
            if (typeof providerClass.prototype[methodName] === 'function') {
                methods[methodName] = methodName;
            }
        }
        SproutIntegrationDescriptor({
            descriptor: {
                ...definition,
                entities: definition.entities ?? [],
                relations: definition.relations ?? [],
            },
            methods,
        })(providerClass);
    };
}

export function Webhook<TEvent>(
    definition: WebhookDefinition<TEvent>,
): MethodDecorator {
    return SproutWebhookDescriptor(definition);
}

export function Trigger<TEvent>(
    definition: TriggerDefinition<TEvent>,
): MethodDecorator {
    return SproutTriggerDescriptor(definition);
}

export function readSproutPackageModuleDescriptorProviders(
    moduleClass: unknown,
): readonly SproutDescriptorProviderClass[] {
    const providers = readNestModuleGraphProviders(moduleClass);
    const classes = providers.flatMap((provider) => {
        const descriptorProvider = readSproutDescriptorProvider(provider)
            ?? readCanonicalDescriptorProvider(provider);
        return descriptorProvider === undefined ? [] : [descriptorProvider];
    });
    assertUniqueDescriptorProviderClasses(classes);
    return Object.freeze(classes);
}

export function collectSproutDescriptorContribution(
    providerInstances: readonly object[],
): DefinedSproutPackage {
    if (!Array.isArray(providerInstances)) {
        throw new TypeError('Sprout descriptor provider instances must be an array.');
    }
    const providers = providerInstances.map((instance, index) => {
        const providerClass = readSproutDescriptorProviderClassFromInstance(instance);
        if (providerClass === undefined) {
            throw new TypeError(
                `Sprout descriptor provider instances[${index}] must be decorated with `
                + '@SproutDescriptorProvider().',
            );
        }
        return Object.freeze({
            providerClass,
            receiver: instance,
            handlerRuntime: 'live_nest',
        });
    });
    assertUniqueDescriptorProviderClasses(providers.map((provider) => provider.providerClass));
    return collectDecoratedDescriptorContribution(providers);
}

export function collectSproutDescriptorArtifactContribution(
    providerClasses: readonly SproutDescriptorProviderClass[],
): DefinedSproutPackage {
    if (!Array.isArray(providerClasses)) {
        throw new TypeError('Sprout descriptor provider classes must be an array.');
    }
    providerClasses.forEach((providerClass, index) => {
        if (
            readSproutDescriptorProvider(providerClass) === undefined
            && readCanonicalDescriptorProvider(providerClass) === undefined
        ) {
            throw new TypeError(
                `Sprout descriptor provider classes[${index}] must expose package `
                + 'descriptor metadata.',
            );
        }
    });
    assertUniqueDescriptorProviderClasses(providerClasses);
    const contribution = collectDecoratedDescriptorContribution(providerClasses.map((providerClass) => (
        Object.freeze({
            providerClass,
            receiver: providerClass.prototype,
            handlerRuntime: 'artifact_only',
        })
    )));
    sproutArtifactOnlyContributions.add(contribution);
    return contribution;
}

export function collectSproutPackageModuleArtifactContribution(
    moduleClass: SproutNestModuleClass,
): SproutCollectedPackageModule {
    const contribution = mergeSproutPackageModuleContribution(
        moduleClass,
        collectSproutDescriptorArtifactContribution(
            readSproutPackageModuleDescriptorProviders(moduleClass),
        ),
    );
    sproutArtifactOnlyContributions.add(contribution);
    return createCollectedSproutPackageModule(
        resolveSproutPackageModuleWorkflowDirectory(moduleClass),
        resolveSproutPackageModuleAgentDirectory(moduleClass),
        contribution,
    );
}

export function collectSproutPackageModuleContribution(
    moduleClass: SproutNestModuleClass,
    providerInstances: readonly object[],
): SproutCollectedPackageModule {
    if (!Array.isArray(providerInstances)) {
        throw new TypeError('Sprout package module provider instances must be an array.');
    }
    const providerClasses = readSproutPackageModuleDescriptorProviders(moduleClass);
    const selected = providerClasses.map((providerClass) => {
        const matches = providerInstances.filter((instance) => (
            instance instanceof (providerClass as unknown as Function)
        ));
        if (matches.length !== 1) {
            throw new TypeError(
                `Sprout package module must provide exactly one instance of ${providerClass.name}.`,
            );
        }
        return matches[0];
    });
    return createCollectedSproutPackageModule(
        resolveSproutPackageModuleWorkflowDirectory(moduleClass),
        resolveSproutPackageModuleAgentDirectory(moduleClass),
        mergeSproutPackageModuleContribution(
            moduleClass,
            collectSproutDescriptorContribution(selected),
        ),
    );
}

export function SproutPackageProvider(): <
    TProvider extends SproutPackageProviderClass,
>(
    providerClass: TProvider,
) => TProvider {
    return <TProvider extends SproutPackageProviderClass>(
        providerClass: TProvider,
    ): TProvider => {
        assertSproutPackageProviderDecoratorTarget(providerClass);
        const existing = readSproutPackageProvider(providerClass);
        if (existing !== undefined) return providerClass;

        const contributionGetter = readSproutPackageContributionGetter(providerClass);
        const metadata = Object.freeze({
            providerClass,
            contributionGetter,
        });
        Object.defineProperty(providerClass, SPROUT_PACKAGE_PROVIDER_METADATA, {
            value: metadata,
            configurable: false,
            enumerable: false,
            writable: false,
        });
        return providerClass;
    };
}

export function readSproutPackageProvider(
    providerClass: unknown,
): SproutPackageProviderClass | undefined {
    if (typeof providerClass !== 'function') return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(
        providerClass,
        SPROUT_PACKAGE_PROVIDER_METADATA,
    );
    if (descriptor === undefined) return undefined;
    if (
        !('value' in descriptor)
        || descriptor.configurable
        || descriptor.enumerable
        || descriptor.writable
        || !isRecord(descriptor.value)
        || !Object.isFrozen(descriptor.value)
    ) {
        throw new TypeError('Sprout package provider metadata was tampered with.');
    }
    assertExactKeys(
        descriptor.value,
        ['providerClass', 'contributionGetter'],
        'Sprout package provider metadata',
    );
    if (
        descriptor.value.providerClass !== providerClass
        || typeof descriptor.value.contributionGetter !== 'function'
    ) {
        throw new TypeError('Sprout package provider metadata was tampered with.');
    }
    assertSproutPackageProviderClass(providerClass);
    if (
        readSproutPackageContributionGetter(providerClass)
        !== descriptor.value.contributionGetter
    ) {
        throw new TypeError('Sprout package provider method contract was tampered with.');
    }
    return providerClass;
}

export function readSproutNestPackageRuntimeProvider(
    moduleClass: unknown,
): SproutPackageProviderClass | undefined {
    if (typeof moduleClass !== 'function') return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(
        moduleClass,
        SPROUT_NEST_PACKAGE_RUNTIME_PROVIDER,
    );
    if (descriptor === undefined) return undefined;
    if (
        !('value' in descriptor)
        || descriptor.configurable
        || descriptor.enumerable
        || descriptor.writable
    ) {
        throw new TypeError('Sprout Nest package runtime provider metadata was tampered with.');
    }
    const providerClass = readSproutPackageProvider(descriptor.value);
    if (providerClass === undefined || providerClass !== descriptor.value) {
        throw new TypeError('Sprout Nest package runtime provider metadata was tampered with.');
    }
    return providerClass;
}

export function SproutPackage(
    definition: SproutPackageDecoratorDefinition,
): <TModule extends SproutNestModuleClass>(moduleClass: TModule) => TModule {
    if (!isRecord(definition)) {
        throw new TypeError('Sprout package decorator definition must be an object.');
    }
    const hasContribution = Object.prototype.hasOwnProperty.call(
        definition,
        'contribution',
    );
    const hasRuntimeProvider = Object.prototype.hasOwnProperty.call(
        definition,
        'runtimeProvider',
    );
    if (hasContribution !== hasRuntimeProvider) {
        throw new TypeError(
            'Sprout package contribution and runtimeProvider must be declared together.',
        );
    }
    assertExactKeys(
        definition,
        hasContribution
            ? ['metadata', 'contribution', 'runtimeProvider']
            : ['metadata'],
        'Sprout package decorator definition',
    );
    let runtimeProvider: SproutPackageProviderClass | undefined;
    let contribution: DefinedSproutPackage;
    if (hasContribution && hasRuntimeProvider) {
        const runtimeDefinition = definition as Extract<
            SproutPackageDecoratorDefinition,
            {contribution: DefinedSproutPackage}
        >;
        runtimeProvider = readSproutPackageProvider(runtimeDefinition.runtimeProvider);
        if (runtimeProvider === undefined) {
            throw new TypeError(
                'Sprout package runtimeProvider must be decorated with '
                + '@SproutPackageProvider().',
            );
        }
        contribution = runtimeDefinition.contribution;
    } else {
        contribution = defineSproutPackage({});
    }
    const nestPackage = defineSproutNestPackage({
        metadata: definition.metadata,
        contribution,
    });

    return <TModule extends SproutNestModuleClass>(moduleClass: TModule): TModule => {
        const existingRuntimeProvider = readSproutNestPackageRuntimeProvider(moduleClass);
        if (
            runtimeProvider !== undefined
            && existingRuntimeProvider !== undefined
            && existingRuntimeProvider !== runtimeProvider
        ) {
            throw new TypeError(
                `Module class "${moduleClass.name}" already has a Sprout package runtime provider.`,
            );
        }
        attachSproutNestPackage(moduleClass, nestPackage);
        if (runtimeProvider !== undefined && existingRuntimeProvider === undefined) {
            Object.defineProperty(moduleClass, SPROUT_NEST_PACKAGE_RUNTIME_PROVIDER, {
                value: runtimeProvider,
                configurable: false,
                enumerable: false,
                writable: false,
            });
        }
        return moduleClass;
    };
}

export class SproutPackageRuntimeService implements SproutPackageRuntimeProvider {
    private readonly packageContribution: DefinedSproutPackage;

    constructor(artifactContribution: DefinedSproutPackage) {
        assertDefinedSproutPackageContribution(artifactContribution);
        this.packageContribution = this.buildLiveContribution(artifactContribution);
    }

    getSproutPackageContribution(): DefinedSproutPackage {
        return this.packageContribution;
    }

    protected invokePackageHandler(
        _invocation: SproutPackageHandlerInvocation,
        handler: SproutPackageExecutableHandler,
        receiver: object,
        args: readonly unknown[],
    ): unknown {
        return Reflect.apply(
            handler as (...handlerArgs: unknown[]) => unknown,
            receiver,
            args,
        );
    }

    private buildLiveContribution(
        artifactContribution: DefinedSproutPackage,
    ): DefinedSproutPackage {
        return defineSproutPackage({
            ...(artifactContribution.invocation === undefined
                ? {}
                : {invocation: artifactContribution.invocation}),
            contracts: artifactContribution.contracts,
            entities: artifactContribution.entities,
            relations: artifactContribution.relations,
            validators: artifactContribution.validators.map((descriptor) => {
                const receiver = descriptor;
                return Object.freeze({
                    ...descriptor,
                    validate: this.wrapPackageHandler(
                        Object.freeze({
                            descriptorKind: 'validator',
                            descriptorId: descriptor.id,
                            operation: 'validate',
                        }),
                        descriptor.validate,
                        receiver,
                    ),
                });
            }),
            integrations: artifactContribution.integrations.map((descriptor) => {
                const receiver = descriptor.connector;
                const connector = Object.freeze({
                    ...(receiver.getOAuthConfig === undefined
                        ? {}
                        : {
                            getOAuthConfig: this.wrapPackageHandler(
                                Object.freeze({
                                    descriptorKind: 'integration',
                                    descriptorId: descriptor.id,
                                    operation: 'getOAuthConfig',
                                }),
                                receiver.getOAuthConfig,
                                receiver,
                            ),
                        }),
                    ...(receiver.isPatAvailable === undefined
                        ? {}
                        : {
                            isPatAvailable: this.wrapPackageHandler(
                                Object.freeze({
                                    descriptorKind: 'integration',
                                    descriptorId: descriptor.id,
                                    operation: 'isPatAvailable',
                                }),
                                receiver.isPatAvailable,
                                receiver,
                            ),
                        }),
                    ...(receiver.getPatHints === undefined
                        ? {}
                        : {
                            getPatHints: this.wrapPackageHandler(
                                Object.freeze({
                                    descriptorKind: 'integration',
                                    descriptorId: descriptor.id,
                                    operation: 'getPatHints',
                                }),
                                receiver.getPatHints,
                                receiver,
                            ),
                        }),
                    ...(receiver.validatePat === undefined
                        ? {}
                        : {
                            validatePat: this.wrapPackageHandler(
                                Object.freeze({
                                    descriptorKind: 'integration',
                                    descriptorId: descriptor.id,
                                    operation: 'validatePat',
                                }),
                                receiver.validatePat,
                                receiver,
                            ),
                        }),
                    ...(receiver.isUsernamePasswordAvailable === undefined
                        ? {}
                        : {
                            isUsernamePasswordAvailable: this.wrapPackageHandler(
                                Object.freeze({
                                    descriptorKind: 'integration',
                                    descriptorId: descriptor.id,
                                    operation: 'isUsernamePasswordAvailable',
                                }),
                                receiver.isUsernamePasswordAvailable,
                                receiver,
                            ),
                        }),
                    ...(receiver.getUsernamePasswordHints === undefined
                        ? {}
                        : {
                            getUsernamePasswordHints: this.wrapPackageHandler(
                                Object.freeze({
                                    descriptorKind: 'integration',
                                    descriptorId: descriptor.id,
                                    operation: 'getUsernamePasswordHints',
                                }),
                                receiver.getUsernamePasswordHints,
                                receiver,
                            ),
                        }),
                    ...(receiver.validateUsernamePassword === undefined
                        ? {}
                        : {
                            validateUsernamePassword: this.wrapPackageHandler(
                                Object.freeze({
                                    descriptorKind: 'integration',
                                    descriptorId: descriptor.id,
                                    operation: 'validateUsernamePassword',
                                }),
                                receiver.validateUsernamePassword,
                                receiver,
                            ),
                        }),
                    ...(receiver.resolveRepositoryAuth === undefined
                        ? {}
                        : {
                            resolveRepositoryAuth: this.wrapPackageHandler(
                                Object.freeze({
                                    descriptorKind: 'integration',
                                    descriptorId: descriptor.id,
                                    operation: 'resolveRepositoryAuth',
                                }),
                                receiver.resolveRepositoryAuth,
                                receiver,
                            ),
                        }),
                });
                return Object.freeze({...descriptor, connector});
            }),
            tools: artifactContribution.tools.map((descriptor) => {
                const receiver = descriptor;
                const tool = {
                    ...descriptor,
                    handler: this.wrapPackageHandler(
                        Object.freeze({
                            descriptorKind: 'tool',
                            descriptorId: descriptor.id,
                            operation: 'handler',
                        }),
                        descriptor.handler,
                        receiver,
                    ),
                };
                if (descriptor.effect === 'mutation' && descriptor.resolveApproval !== undefined) {
                    return Object.freeze({
                        ...tool,
                        effect: 'mutation' as const,
                        approvalFloor: descriptor.approvalFloor,
                        resolveApproval: this.wrapPackageHandler(
                            Object.freeze({
                                descriptorKind: 'tool',
                                descriptorId: descriptor.id,
                                operation: 'resolveApproval',
                            }),
                            descriptor.resolveApproval,
                            receiver,
                        ),
                    });
                }
                return Object.freeze(tool);
            }),
            webhooks: artifactContribution.webhooks.map((descriptor) => {
                const receiver = descriptor;
                return Object.freeze({
                    ...descriptor,
                    verifyAndNormalize: this.wrapPackageHandler(
                        Object.freeze({
                            descriptorKind: 'webhook',
                            descriptorId: descriptor.id,
                            operation: 'verifyAndNormalize',
                        }),
                        descriptor.verifyAndNormalize,
                        receiver,
                    ),
                });
            }),
            triggers: artifactContribution.triggers.map((descriptor) => {
                const receiver = descriptor;
                return Object.freeze({
                    ...descriptor,
                    idempotencyKey: this.wrapPackageHandler(
                        Object.freeze({
                            descriptorKind: 'trigger',
                            descriptorId: descriptor.id,
                            operation: 'idempotencyKey',
                        }),
                        descriptor.idempotencyKey,
                        receiver,
                    ),
                });
            }),
            requiredHostCapabilities: artifactContribution.requiredHostCapabilities,
        });
    }

    private wrapPackageHandler<THandler extends SproutPackageExecutableHandler>(
        invocation: SproutPackageHandlerInvocation,
        handler: THandler,
        receiver: object,
    ): THandler {
        const delegate = (...args: Parameters<THandler>): ReturnType<THandler> => (
            this.invokePackageHandler(invocation, handler, receiver, args) as ReturnType<THandler>
        );
        return delegate as THandler;
    }
}

function normalizeSproutWorkflowDirectory(value: unknown): SproutWorkflowDirectory {
    const parsed = SproutNestPackageWorkflowsSchema.parse(value);
    return Object.freeze({directory: parsed.directory});
}

function normalizeSproutAgentDirectory(value: unknown): SproutAgentDirectory {
    const parsed = SproutNestPackageAgentsSchema.parse(value);
    return Object.freeze({directory: parsed.directory});
}

function readNestModuleProviders(
    moduleClass: unknown,
    dynamicModuleClass = false,
): readonly unknown[] {
    if (dynamicModuleClass) {
        if (typeof moduleClass !== 'function') {
            throw new TypeError('Nest dynamic module.module must be a class.');
        }
    } else {
        assertNestModuleClass(moduleClass);
    }
    const metadataReflect = Reflect as NestMetadataReflect;
    const providers = metadataReflect.getOwnMetadata?.('providers', moduleClass);
    if (providers === undefined) return Object.freeze([]);
    if (!Array.isArray(providers)) {
        throw new TypeError('Nest package module providers metadata must be an array.');
    }
    return Object.freeze([...providers]);
}

function readNestModuleGraphProviders(moduleClass: unknown): readonly unknown[] {
    assertNestModuleClass(moduleClass);
    const rootModule = moduleClass;
    const visitedModules = new Set<Function>();
    const visitedDynamicModules = new Set<object>();
    const visitedProvidersByModule = new Map<
        Function,
        Map<unknown, unknown[]>
    >();
    const providers: unknown[] = [];

    const appendProviders = (
        ownerModule: Function,
        candidates: readonly unknown[],
    ): void => {
        const visited: Map<unknown, unknown[]> =
            visitedProvidersByModule.get(ownerModule)
            ?? new Map<unknown, unknown[]>();
        visitedProvidersByModule.set(ownerModule, visited);
        for (const provider of candidates) {
            const identity = nestProviderIdentity(provider);
            const matches: unknown[] = visited.get(identity) ?? [];
            if (matches.some((candidate) => equivalentNestProvider(candidate, provider))) {
                continue;
            }
            matches.push(provider);
            visited.set(identity, matches);
            providers.push(provider);
        }
    };

    const visitModule = (
        candidate: Function,
        root: boolean,
        dynamicModuleClass = false,
    ): boolean => {
        if (!dynamicModuleClass) assertNestModuleClass(candidate);
        if (!root && readSproutNestPackage(candidate) !== undefined) return false;
        if (visitedModules.has(candidate)) return true;
        visitedModules.add(candidate);
        for (const [index, imported] of readNestModuleImports(
            candidate,
            dynamicModuleClass,
        ).entries()) {
            visitImport(imported, `Nest package module imports[${index}]`, false);
        }
        appendProviders(
            candidate,
            readNestModuleProviders(candidate, dynamicModuleClass),
        );
        return true;
    };

    const visitImport = (value: unknown, path: string, root: boolean): void => {
        const resolved = resolveNestModuleImport(value, path);
        if (
            !root
            && readSproutNestPackage(resolved.moduleClass) !== undefined
        ) {
            return;
        }
        if (resolved.dynamicModule === undefined) {
            visitModule(resolved.moduleClass, root);
            return;
        }
        if (visitedDynamicModules.has(resolved.dynamicModule)) return;
        visitedDynamicModules.add(resolved.dynamicModule);
        if (!visitModule(resolved.moduleClass, root, true)) return;
        for (const [index, imported] of readDynamicModuleArray(
            resolved.dynamicModule,
            'imports',
            path,
        ).entries()) {
            visitImport(imported, `${path}.imports[${index}]`, false);
        }
        appendProviders(
            resolved.moduleClass,
            readDynamicModuleArray(
                resolved.dynamicModule,
                'providers',
                path,
            ),
        );
    };

    visitImport(rootModule, 'Sprout package module', true);
    return Object.freeze(providers);
}

function nestProviderIdentity(provider: unknown): unknown {
    if (typeof provider === 'function') return provider;
    if (isRecord(provider) && Object.prototype.hasOwnProperty.call(provider, 'provide')) {
        return provider.provide;
    }
    return provider;
}

function equivalentNestProvider(left: unknown, right: unknown): boolean {
    if (left === right) return true;
    if (!isRecord(left) || !isRecord(right)) return false;
    const leftKeys = Object.keys(left).sort();
    const rightKeys = Object.keys(right).sort();
    return leftKeys.length === rightKeys.length
        && leftKeys.every((key, index) =>
            key === rightKeys[index] && left[key] === right[key]
        );
}

function readNestModuleImports(
    moduleClass: unknown,
    dynamicModuleClass = false,
): readonly unknown[] {
    if (dynamicModuleClass) {
        if (typeof moduleClass !== 'function') {
            throw new TypeError('Nest dynamic module.module must be a class.');
        }
    } else {
        assertNestModuleClass(moduleClass);
    }
    const metadataReflect = Reflect as NestMetadataReflect;
    const imports = metadataReflect.getOwnMetadata?.('imports', moduleClass);
    if (imports === undefined) return Object.freeze([]);
    if (!Array.isArray(imports)) {
        throw new TypeError('Nest package module imports metadata must be an array.');
    }
    return Object.freeze([...imports]);
}

type ResolvedNestModuleImport = Readonly<{
    moduleClass: Function;
    dynamicModule?: Readonly<Record<string, unknown>>;
}>;

function resolveNestModuleImport(value: unknown, path: string): ResolvedNestModuleImport {
    if (typeof value === 'function') return Object.freeze({moduleClass: value});
    if (!isRecord(value)) {
        throw new TypeError(`${path} must be a Nest module class.`);
    }
    if (typeof value.forwardRef === 'function') {
        const resolved = value.forwardRef();
        return resolveNestModuleImport(resolved, `${path}.forwardRef()`);
    }
    if (typeof value.module === 'function') {
        return Object.freeze({
            moduleClass: value.module,
            dynamicModule: value,
        });
    }
    throw new TypeError(`${path} must be a Nest module class or dynamic module.`);
}

function readDynamicModuleArray(
    dynamicModule: Readonly<Record<string, unknown>>,
    field: 'imports' | 'providers',
    path: string,
): readonly unknown[] {
    const value = dynamicModule[field];
    if (value === undefined) return Object.freeze([]);
    if (!Array.isArray(value)) {
        throw new TypeError(`${path}.${field} must be an array.`);
    }
    return Object.freeze([...value]);
}

function assertNestModuleClass(moduleClass: unknown): asserts moduleClass is Function {
    if (typeof moduleClass !== 'function') {
        throw new TypeError('Sprout package module must be a Nest @Module class.');
    }
    const metadataReflect = Reflect as NestMetadataReflect;
    if (
        metadataReflect.getOwnMetadata === undefined
        || metadataReflect.getOwnMetadataKeys === undefined
    ) {
        throw new Error(
            'Sprout package module collection requires reflect-metadata to be loaded.',
        );
    }
    const metadataKeys = metadataReflect.getOwnMetadataKeys(moduleClass);
    if (!metadataKeys.some((key) => NEST_MODULE_METADATA_KEYS.has(key))) {
        throw new TypeError('Sprout package module must be decorated with Nest @Module().');
    }
}

function readSproutPackageModuleValue(
    moduleClass: unknown,
    token: symbol,
    label: string,
): unknown | undefined {
    const matches = readNestModuleGraphProviders(moduleClass).filter((provider) => (
        isRecord(provider) && provider.provide === token
    ));
    if (matches.length === 0) return undefined;
    if (matches.length > 1) {
        throw new TypeError(`Sprout package module can declare only one ${label} provider.`);
    }
    const [provider] = matches;
    if (!isRecord(provider)) {
        throw new TypeError(`Sprout package ${label} provider must be an object.`);
    }
    assertExactKeys(provider, ['provide', 'useValue'], `Sprout package ${label} provider`);
    if (provider.provide !== token) {
        throw new TypeError(`Sprout package ${label} provider token is invalid.`);
    }
    return provider.useValue;
}

function mergeSproutPackageModuleContribution(
    moduleClass: SproutNestModuleClass,
    descriptors: DefinedSproutPackage,
): DefinedSproutPackage {
    const attached = readSproutNestPackage(moduleClass)?.contribution
        ?? defineSproutPackage({});
    const providedInvocation = readSproutPackageInvocation(moduleClass);
    if (attached.invocation !== undefined && providedInvocation !== undefined) {
        throw new TypeError(
            'Sprout package invocation must be declared either in @SproutPackage '
            + 'or as a Nest provider, not both.',
        );
    }
    const invocation = providedInvocation ?? attached.invocation;
    const providedGraph = readSproutPackageEntities(moduleClass);
    return defineSproutPackage({
        ...(invocation === undefined ? {} : {invocation}),
        contracts: [
            ...attached.contracts,
            ...readSproutPackageContracts(moduleClass),
        ],
        entities: [...attached.entities, ...providedGraph.entities, ...descriptors.entities],
        relations: [...attached.relations, ...providedGraph.relations, ...descriptors.relations],
        validators: [...attached.validators, ...descriptors.validators],
        integrations: [...attached.integrations, ...descriptors.integrations],
        tools: [...attached.tools, ...descriptors.tools],
        webhooks: [...attached.webhooks, ...descriptors.webhooks],
        triggers: [...attached.triggers, ...descriptors.triggers],
        requiredHostCapabilities: [
            ...attached.requiredHostCapabilities,
            ...readSproutHostCapabilities(moduleClass),
        ],
    });
}

function resolveSproutPackageModuleWorkflowDirectory(
    moduleClass: SproutNestModuleClass,
): SproutWorkflowDirectory | undefined {
    const provided = readSproutWorkflowDirectory(moduleClass);
    const attached = readSproutNestPackage(moduleClass)?.metadata.workflows;
    if (
        provided !== undefined
        && attached !== undefined
        && provided.directory !== attached.directory
    ) {
        throw new TypeError(
            'Sprout package workflow directory differs between @SproutPackage '
            + 'metadata and the Nest provider.',
        );
    }
    return provided ?? attached;
}

function resolveSproutPackageModuleAgentDirectory(
    moduleClass: SproutNestModuleClass,
): SproutAgentDirectory | undefined {
    const provided = readSproutAgentDirectory(moduleClass);
    const attached = readSproutNestPackage(moduleClass)?.metadata.agents;
    if (
        provided !== undefined
        && attached !== undefined
        && provided.directory !== attached.directory
    ) {
        throw new TypeError(
            'Sprout package agent directory differs between @SproutPackage '
            + 'metadata and the Nest provider.',
        );
    }
    return provided ?? attached;
}

function assertSproutDescriptorProviderClass(
    value: unknown,
): asserts value is SproutDescriptorProviderClass {
    if (typeof value !== 'function' || !isRecord(value.prototype)) {
        throw new TypeError('Sprout descriptor provider must be a class.');
    }
}

function readSproutDescriptorProviderClassFromInstance(
    value: unknown,
): SproutDescriptorProviderClass | undefined {
    if (!isRecord(value)) return undefined;
    const prototype = Object.getPrototypeOf(value);
    if (!isRecord(prototype)) return undefined;
    const constructor = Object.getOwnPropertyDescriptor(prototype, 'constructor')?.value;
    return readSproutDescriptorProvider(constructor)
        ?? readCanonicalDescriptorProvider(constructor);
}

function normalizeSproutIntegrationDescriptorDefinition(
    value: unknown,
): Extract<SproutDecoratedClassDescriptor, {kind: 'integration'}> {
    if (!isRecord(value)) {
        throw new TypeError('Sprout integration descriptor decorator definition must be an object.');
    }
    assertExactKeys(value, ['descriptor', 'methods'], 'Sprout integration descriptor decorator');
    if (!isRecord(value.descriptor)) {
        throw new TypeError('Sprout integration descriptor decorator.descriptor must be an object.');
    }
    const methods = normalizeSproutIntegrationDescriptorMethods(value.methods);
    const descriptor = defineIntegration({
        ...value.descriptor,
        connector: createDecoratedIntegrationConnector(methods),
    } as Omit<SproutIntegration, 'kind'>);
    return Object.freeze({kind: 'integration' as const, descriptor, methods});
}

function normalizeSproutIntegrationDescriptorMethods(
    value: unknown,
): Readonly<Partial<Record<keyof SproutIntegrationConnector, string>>> {
    if (value === undefined) return Object.freeze({});
    if (!isRecord(value)) {
        throw new TypeError('Sprout integration descriptor decorator.methods must be an object.');
    }
    assertExactKeys(
        value,
        INTEGRATION_CONNECTOR_METHOD_NAMES,
        'Sprout integration descriptor decorator.methods',
    );
    const methods: Partial<Record<keyof SproutIntegrationConnector, string>> = {};
    for (const methodName of INTEGRATION_CONNECTOR_METHOD_NAMES) {
        if (value[methodName] === undefined) continue;
        methods[methodName] = normalizeDecoratedMethodName(
            value[methodName],
            `Sprout integration descriptor decorator.methods.${methodName}`,
        );
    }
    return Object.freeze(methods);
}

const INTEGRATION_CONNECTOR_METHOD_NAMES = [
    'getSetupBootstrapConfigPaths',
    'prepareSetup',
    'getOAuthConfig',
    'isPatAvailable',
    'getPatHints',
    'validatePat',
    'isUsernamePasswordAvailable',
    'getUsernamePasswordHints',
    'validateUsernamePassword',
    'resolveRepositoryAuth',
] as const satisfies readonly (keyof SproutIntegrationConnector)[];

function normalizeDecoratedMethodName(value: unknown, path: string): string {
    if (
        typeof value !== 'string'
        || value.length === 0
        || value.length > 256
        || value !== value.trim()
    ) {
        throw new TypeError(`${path} must be a trimmed non-empty method name.`);
    }
    return value;
}

function unsupportedDecoratedHandler(): never {
    throw new Error('Decorated Sprout descriptor handler was invoked before collection.');
}

function decoratedMethod(
    kind: SproutDecoratedMethodDescriptor['kind'],
    descriptor:
        | SproutInputValidator
        | SproutTool
        | SproutWebhook
        | SproutTrigger,
): MethodDecorator {
    return (target, propertyKey, propertyDescriptor) => {
        if (typeof propertyKey !== 'string') {
            throw new TypeError('Sprout descriptor methods must use string property names.');
        }
        if (propertyDescriptor === undefined || typeof propertyDescriptor.value !== 'function') {
            throw new TypeError(
                `Sprout ${kind} descriptor decorator can only decorate a class method.`,
            );
        }
        const providerClass = target.constructor;
        if (typeof providerClass !== 'function') {
            throw new TypeError('Sprout descriptor method must belong to a class provider.');
        }
        sproutDescriptorProviderClasses.add(providerClass);
        const decorated = Object.freeze({
            kind,
            propertyKey,
            descriptor,
        }) as SproutDecoratedMethodDescriptor;
        appendDecoratedMethodDescriptor(target, decorated);
    };
}

function appendDecoratedMethodDescriptor(
    target: object,
    descriptor: SproutDecoratedMethodDescriptor,
): void {
    const existing = sproutDecoratedMethodDescriptors.get(target) ?? [];
    if (existing.some((candidate) => (
        candidate.kind === descriptor.kind
        && candidate.propertyKey === descriptor.propertyKey
        && candidate.descriptor.id === descriptor.descriptor.id
    ))) {
        throw new TypeError(
            `Duplicate decorated ${descriptor.kind} descriptor "${descriptor.descriptor.id}".`,
        );
    }
    sproutDecoratedMethodDescriptors.set(target, Object.freeze([...existing, descriptor]));
}

function appendDecoratedClassDescriptor(
    providerClass: Function,
    descriptor: SproutDecoratedClassDescriptor,
): void {
    sproutDescriptorProviderClasses.add(providerClass);
    const existing = sproutDecoratedClassDescriptors.get(providerClass) ?? [];
    if (existing.some((candidate) => (
        candidate.kind === descriptor.kind && candidate.descriptor.id === descriptor.descriptor.id
    ))) {
        throw new TypeError(
            `Duplicate decorated ${descriptor.kind} descriptor "${descriptor.descriptor.id}".`,
        );
    }
    sproutDecoratedClassDescriptors.set(
        providerClass,
        Object.freeze([...existing, descriptor]),
    );
}

function assertUniqueDescriptorProviderClasses(
    providerClasses: readonly SproutDescriptorProviderClass[],
): void {
    const seen = new Set<Function>();
    providerClasses.forEach((providerClass) => {
        const candidate = providerClass as unknown as Function;
        if (seen.has(candidate)) {
            throw new TypeError(`Duplicate Sprout descriptor provider ${providerClass.name}.`);
        }
        seen.add(candidate);
    });
}

function collectDecoratedDescriptorContribution(
    providers: readonly DecoratedDescriptorProvider[],
): DefinedSproutPackage {
    const validators: SproutInputValidator[] = [];
    const integrations: SproutIntegration[] = [];
    const entities: SproutEntity[] = [];
    const relations: SproutRelation[] = [];
    const tools: SproutTool[] = [];
    const webhooks: SproutWebhook[] = [];
    const triggers: SproutTrigger[] = [];

    for (const provider of providers) {
        for (const descriptor of readDecoratedMethodDescriptors(provider.providerClass)) {
            const handler = bindDecoratedMethod(
                provider.receiver,
                descriptor.propertyKey,
                `${descriptor.kind} descriptor "${descriptor.descriptor.id}"`,
                provider.handlerRuntime,
            );
            switch (descriptor.kind) {
                case 'validator': {
                    const {kind: _kind, validate: _validate, ...definition} = descriptor.descriptor;
                    validators.push(defineInputValidator({
                        ...definition,
                        validate: handler as never,
                    }));
                    break;
                }
                case 'tool': {
                    const {kind: _kind, handler: _handler, ...definition} = descriptor.descriptor;
                    if (definition.effect === 'mutation' && definition.resolveApproval !== undefined) {
                        tools.push(defineTool({
                            ...definition,
                            resolveApproval: bindDecoratedHandler(
                                definition.resolveApproval,
                                provider.receiver,
                                `tool descriptor "${definition.id}" resolveApproval`,
                                provider.handlerRuntime,
                            ),
                            handler: handler as never,
                        }));
                    } else {
                        tools.push(defineTool({...definition, handler: handler as never}));
                    }
                    break;
                }
                case 'webhook': {
                    const {kind: _kind, verifyAndNormalize: _handler, ...definition} = descriptor.descriptor;
                    webhooks.push(defineWebhook({
                        ...definition,
                        verifyAndNormalize: handler as never,
                    }));
                    break;
                }
                case 'trigger': {
                    const {kind: _kind, idempotencyKey: _handler, ...definition} = descriptor.descriptor;
                    triggers.push(defineTrigger({
                        ...definition,
                        idempotencyKey: handler as never,
                    }));
                    break;
                }
            }
        }
        for (const descriptor of readDecoratedClassDescriptors(provider.providerClass)) {
            switch (descriptor.kind) {
                case 'integration': {
                    const {kind: _kind, connector: _connector, ...definition} = descriptor.descriptor;
                    const integration = defineIntegration({
                        ...definition,
                        connector: createDecoratedIntegrationConnector(
                            descriptor.methods,
                            provider.receiver,
                            descriptor.descriptor.id,
                            provider.handlerRuntime,
                        ),
                    });
                    integrations.push(integration);
                    entities.push(...integration.entities);
                    relations.push(...integration.relations);
                    break;
                }
            }
        }
    }
    return defineSproutPackage({
        entities,
        relations,
        validators,
        integrations,
        tools,
        webhooks,
        triggers,
    });
}

function readDecoratedMethodDescriptors(
    providerClass: SproutDescriptorProviderClass,
): readonly SproutDecoratedMethodDescriptor[] {
    const descriptors: SproutDecoratedMethodDescriptor[] = [
        ...readCanonicalMethodDescriptors(providerClass),
    ];
    let prototype: unknown = providerClass.prototype;
    while (isRecord(prototype) && prototype !== Object.prototype) {
        descriptors.push(...(sproutDecoratedMethodDescriptors.get(prototype) ?? []));
        prototype = Object.getPrototypeOf(prototype);
    }
    return Object.freeze(descriptors);
}

function readCanonicalMethodDescriptors(
    providerClass: SproutDescriptorProviderClass,
): readonly SproutDecoratedMethodDescriptor[] {
    const metadataReflect = Reflect as NestMetadataReflect;
    if (metadataReflect.getOwnMetadata === undefined) return Object.freeze([]);
    const descriptors: SproutDecoratedMethodDescriptor[] = [];
    let prototype: unknown = providerClass.prototype;
    while (isRecord(prototype) && prototype !== Object.prototype) {
        for (const propertyKey of Object.getOwnPropertyNames(prototype)) {
            if (propertyKey === 'constructor') continue;
            const toolMetadata = metadataReflect.getOwnMetadata(
                TOOL_METADATA_KEY,
                prototype,
                propertyKey,
            );
            if (toolMetadata !== undefined) {
                descriptors.push(
                    canonicalToolDescriptor(
                        providerClass,
                        propertyKey,
                        toolMetadata,
                    ),
                );
            }
        }
        prototype = Object.getPrototypeOf(prototype);
    }
    return Object.freeze(descriptors);
}

function canonicalToolDescriptor(
    providerClass: SproutDescriptorProviderClass,
    propertyKey: string,
    value: unknown,
): SproutDecoratedMethodDescriptor {
    if (!isRecord(value)) {
        throw new TypeError(`${providerClass.name}.${propertyKey} @Tool metadata must be an object.`);
    }
    const metadata = value as ToolMetadata;
    if (metadata.effect !== 'read' && metadata.effect !== 'mutation') {
        throw new TypeError(
            `${providerClass.name}.${propertyKey} package @Tool requires effect.`,
        );
    }
    if (typeof metadata.idempotent !== 'boolean') {
        throw new TypeError(
            `${providerClass.name}.${propertyKey} package @Tool requires idempotent.`,
        );
    }
    if (metadata.surfaces === undefined) {
        throw new TypeError(
            `${providerClass.name}.${propertyKey} package @Tool requires surfaces.`,
        );
    }
    if (metadata.approval !== undefined) {
        throw new TypeError(
            `${providerClass.name}.${propertyKey} package @Tool cannot declare approval; `
            + 'use approvalFloor.',
        );
    }
    const input = canonicalSchemaSelection(
        metadata.input,
        metadata.inputContractId,
        'input',
        'inputContractId',
        `${providerClass.name}.${propertyKey}`,
    );
    const output = canonicalSchemaSelection(
        metadata.output,
        metadata.outputContractId,
        'output',
        'outputContractId',
        `${providerClass.name}.${propertyKey}`,
    );
    const integrationIds = canonicalToolIntegrationIds(metadata);
    return Object.freeze({
        kind: 'tool' as const,
        propertyKey,
        descriptor: defineTool({
            id: metadata.name,
            description: metadata.description,
            ...input,
            ...output,
            effect: metadata.effect,
            idempotent: metadata.idempotent,
            surfaces: metadata.surfaces,
            ...(metadata.approvalFloor === undefined
                ? {}
                : {approvalFloor: metadata.approvalFloor}),
            ...(metadata.resolveApproval === undefined
                ? {}
                : {resolveApproval: metadata.resolveApproval}),
            ...(integrationIds === undefined ? {} : {integrationIds}),
            ...(metadata.redaction === undefined
                ? {}
                : {redaction: metadata.redaction}),
            ...(metadata.visibility === undefined
                ? {}
                : {visibility: metadata.visibility}),
            ...(metadata.annotations === undefined
                ? {}
                : {annotations: metadata.annotations}),
            handler: unsupportedDecoratedHandler as never,
        } as unknown as SproutToolDefinition),
    });
}

function canonicalSchemaSelection(
    schema: SproutSchema | undefined,
    contractId: string | undefined,
    schemaKey: 'input' | 'output',
    contractKey: 'inputContractId' | 'outputContractId',
    path: string,
): Record<string, SproutSchema | string> {
    if ((schema === undefined) === (contractId === undefined)) {
        throw new TypeError(
            `${path} requires exactly one ${schemaKey} schema or ${contractKey}.`,
        );
    }
    return schema === undefined
        ? {[contractKey]: contractId as string}
        : {[schemaKey]: schema};
}

function readDecoratedClassDescriptors(
    providerClass: SproutDescriptorProviderClass,
): readonly SproutDecoratedClassDescriptor[] {
    const descriptors: SproutDecoratedClassDescriptor[] = [];
    let current: unknown = providerClass;
    while (typeof current === 'function' && current !== Function.prototype) {
        descriptors.push(...(sproutDecoratedClassDescriptors.get(current) ?? []));
        current = Object.getPrototypeOf(current);
    }
    return Object.freeze(descriptors);
}

function bindDecoratedMethod(
    receiver: object,
    propertyKey: string,
    path: string,
    handlerRuntime: SproutDecoratedHandlerRuntime,
): SproutPackageExecutableHandler {
    const handler = readDecoratedMethod(receiver, propertyKey);
    if (handler === undefined) {
        throw new TypeError(`${path} references missing method "${propertyKey}".`);
    }
    return bindDecoratedHandler(handler, receiver, path, handlerRuntime);
}

function bindDecoratedHandler<THandler extends SproutPackageExecutableHandler>(
    handler: THandler,
    receiver: object,
    path: string,
    handlerRuntime: SproutDecoratedHandlerRuntime,
): THandler {
    const bound = (...args: Parameters<THandler>): ReturnType<THandler> => {
        if (handlerRuntime === 'artifact_only') {
            throw new SproutArtifactHandlerUnavailableError(path);
        }
        return Reflect.apply(handler, receiver, args) as ReturnType<THandler>;
    };
    sproutDecoratedHandlerSources.set(bound, Function.prototype.toString.call(handler));
    if (handlerRuntime === 'artifact_only') {
        sproutArtifactOnlyHandlers.add(bound);
    }
    return bound as THandler;
}

function readDecoratedMethod(
    receiver: object,
    propertyKey: string,
): SproutPackageExecutableHandler | undefined {
    let target: unknown = receiver;
    while (isRecord(target) && target !== Object.prototype) {
        const descriptor = Object.getOwnPropertyDescriptor(target, propertyKey);
        if (descriptor !== undefined) {
            return 'value' in descriptor && typeof descriptor.value === 'function'
                ? descriptor.value as SproutPackageExecutableHandler
                : undefined;
        }
        target = Object.getPrototypeOf(target);
    }
    return undefined;
}

function createDecoratedIntegrationConnector(
    methods: Readonly<Partial<Record<keyof SproutIntegrationConnector, string>>>,
    receiver?: object,
    integrationId?: string,
    handlerRuntime: SproutDecoratedHandlerRuntime = 'live_nest',
): SproutIntegrationConnector {
    const connector: Record<string, SproutPackageExecutableHandler> = {};
    for (const operation of [
        'getSetupBootstrapConfigPaths',
        'prepareSetup',
        'getOAuthConfig',
        'isPatAvailable',
        'getPatHints',
        'validatePat',
        'isUsernamePasswordAvailable',
        'getUsernamePasswordHints',
        'validateUsernamePassword',
        'resolveRepositoryAuth',
    ] as const) {
        const method = methods[operation];
        if (method === undefined) continue;
        connector[operation] = receiver === undefined
            ? unsupportedDecoratedHandler
            : bindDecoratedMethod(
                receiver,
                method,
                `integration descriptor "${integrationId ?? 'unknown'}" ${operation}`,
                handlerRuntime,
            );
    }
    return Object.freeze(connector) as SproutIntegrationConnector;
}

function createCollectedSproutPackageModule(
    workflows: SproutWorkflowDirectory | undefined,
    agents: SproutAgentDirectory | undefined,
    contribution: DefinedSproutPackage,
): SproutCollectedPackageModule {
    return Object.freeze({
        ...(workflows === undefined ? {} : {workflows}),
        ...(agents === undefined ? {} : {agents}),
        contribution,
    });
}

function normalizeSproutNestPackageMetadata(
    value: Record<string, unknown>,
): SproutNestPackageMetadata {
    const parsed = SproutNestPackageMetadataSchema.parse(value);
    const dependencies = Object.freeze(
        parsed.dependencies.map((dependency) => Object.freeze({...dependency})),
    );
    const workflows = parsed.workflows === undefined
        ? undefined
        : Object.freeze({...parsed.workflows});
    const agents = parsed.agents === undefined
        ? undefined
        : Object.freeze({...parsed.agents});
    return Object.freeze({
        apiVersion: parsed.apiVersion,
        name: parsed.name,
        version: parsed.version,
        engineRange: parsed.engineRange,
        sdkRange: parsed.sdkRange,
        dependencies,
        ...(workflows === undefined ? {} : {workflows}),
        ...(agents === undefined ? {} : {agents}),
    });
}

function assertSproutPackageProviderClass(
    value: unknown,
): asserts value is SproutPackageProviderClass {
    if (
        typeof value !== 'function'
        || !isRecord(value.prototype)
        || typeof readSproutPackageContributionGetter(value) !== 'function'
    ) {
        throw new TypeError(
            'Sprout package provider must be a class with getSproutPackageContribution().',
        );
    }
}

function assertSproutPackageProviderDecoratorTarget(
    value: unknown,
): asserts value is SproutPackageProviderClass {
    assertSproutPackageProviderClass(value);
    if (
        !(value.prototype instanceof SproutPackageRuntimeService)
        || readSproutPackageContributionGetter(value)
            !== SproutPackageRuntimeService.prototype.getSproutPackageContribution
    ) {
        throw new TypeError(
            'Sprout package provider must extend SproutPackageRuntimeService '
            + 'without overriding getSproutPackageContribution().',
        );
    }
}

function readSproutPackageContributionGetter(
    providerClass: Readonly<{prototype: unknown}>,
): SproutPackageExecutableHandler | undefined {
    let prototype: unknown = providerClass.prototype;
    while (isRecord(prototype)) {
        const descriptor = Object.getOwnPropertyDescriptor(
            prototype,
            'getSproutPackageContribution',
        );
        if (descriptor !== undefined) {
            if (!('value' in descriptor) || typeof descriptor.value !== 'function') {
                return undefined;
            }
            return descriptor.value as SproutPackageExecutableHandler;
        }
        prototype = Object.getPrototypeOf(prototype);
    }
    return undefined;
}

function assertDefinedSproutNestPackage(
    value: unknown,
): asserts value is DefinedSproutNestPackage {
    if (!isRecord(value)) {
        throw new TypeError('Sprout Nest package module metadata was tampered with.');
    }
    assertExactKeys(value, ['metadata', 'contribution'], 'Sprout Nest package definition');
    if (
        !Object.isFrozen(value)
        || !isRecord(value.metadata)
        || !Object.isFrozen(value.metadata)
    ) {
        throw new TypeError('Sprout Nest package module metadata was tampered with.');
    }
    const normalizedMetadata = normalizeSproutNestPackageMetadata(value.metadata);
    if (
        !Array.isArray(value.metadata.dependencies)
        || !Object.isFrozen(value.metadata.dependencies)
        || value.metadata.dependencies.some((dependency) => !Object.isFrozen(dependency))
        || (
            normalizedMetadata.workflows !== undefined
            && (
                !isRecord(value.metadata.workflows)
                || !Object.isFrozen(value.metadata.workflows)
            )
        )
        || (
            normalizedMetadata.agents !== undefined
            && (
                !isRecord(value.metadata.agents)
                || !Object.isFrozen(value.metadata.agents)
            )
        )
    ) {
        throw new TypeError('Sprout Nest package module metadata was tampered with.');
    }
    assertDefinedSproutPackageContribution(value.contribution);
}

function assertDefinedSproutPackageContribution(
    value: unknown,
): asserts value is DefinedSproutPackage {
    if (!isRecord(value) || !Object.isFrozen(value)) {
        throw new TypeError('Sprout Nest package contribution was tampered with.');
    }
    assertExactKeys(
        value,
        [
            'invocation',
            'contracts',
            'entities',
            'relations',
            'validators',
            'integrations',
            'tools',
            'webhooks',
            'triggers',
            'requiredHostCapabilities',
        ],
        'Sprout Nest package contribution',
    );
    defineSproutPackage(value as SproutPackageDefinition);
    for (const field of [
        'contracts',
        'entities',
        'relations',
        'validators',
        'integrations',
        'tools',
        'webhooks',
        'triggers',
        'requiredHostCapabilities',
    ] as const) {
        if (!Array.isArray(value[field]) || !Object.isFrozen(value[field])) {
            throw new TypeError('Sprout Nest package contribution was tampered with.');
        }
    }
    if (
        value.invocation !== undefined
        && (
            !isRecord(value.invocation)
            || !Object.isFrozen(value.invocation)
            || !Object.isFrozen(value.invocation.configSecretFields)
            || !Object.isFrozen(value.invocation.credentialSecretFields)
        )
    ) {
        throw new TypeError('Sprout Nest package contribution was tampered with.');
    }
}

function normalizePackageInvocation(
    invocation: SproutPackageInvocationDefinition | undefined,
): SproutPackageInvocationDefinition | undefined {
    if (invocation === undefined) return undefined;
    if (!isRecord(invocation)) throw new TypeError('invocation must be an object.');
    assertExactKeys(
        invocation,
        ['config', 'credential', 'configSecretFields', 'credentialSecretFields'],
        'invocation',
    );
    if (invocation.config !== undefined) {
        assertSproutSchema(invocation.config, 'invocation.config');
    }
    if (invocation.credential !== undefined) {
        assertSproutSchema(invocation.credential, 'invocation.credential');
    }
    assertSecretFields(invocation.configSecretFields, 'invocation.configSecretFields');
    assertSecretFields(invocation.credentialSecretFields, 'invocation.credentialSecretFields');
    if (invocation.config === undefined && invocation.configSecretFields.length > 0) {
        throw new TypeError('invocation.configSecretFields requires invocation.config.');
    }
    if (invocation.credential === undefined && invocation.credentialSecretFields.length > 0) {
        throw new TypeError('invocation.credentialSecretFields requires invocation.credential.');
    }
    return Object.freeze({
        ...(invocation.config === undefined ? {} : {config: invocation.config}),
        ...(invocation.credential === undefined ? {} : {credential: invocation.credential}),
        configSecretFields: Object.freeze([...invocation.configSecretFields]),
        credentialSecretFields: Object.freeze([...invocation.credentialSecretFields]),
    });
}

function normalizeDescriptors<T>(
    descriptors: readonly T[] | undefined,
    field: string,
    assertDescriptor: (value: unknown, path: string) => asserts value is T,
): readonly T[] {
    if (descriptors !== undefined && !Array.isArray(descriptors)) {
        throw new TypeError(`${field} must be an array.`);
    }
    const normalized = [...(descriptors ?? [])];
    normalized.forEach((descriptor, index) => assertDescriptor(descriptor, `${field}[${index}]`));
    return Object.freeze(normalized);
}

function normalizeIntegrationBoundDescriptors<
    T extends SproutTool,
>(
    descriptors: readonly T[] | undefined,
    field: string,
    assertDescriptor: (value: unknown, path: string) => asserts value is T,
): readonly T[] {
    if (descriptors !== undefined && !Array.isArray(descriptors)) {
        throw new TypeError(`${field} must be an array.`);
    }
    const normalized = (descriptors ?? []).map((descriptor, index) => {
        assertDescriptor(descriptor, `${field}[${index}]`);
        return Object.freeze(normalizeDescriptorIntegrationIds(
            descriptor,
            `${field}[${index}]`,
        ));
    });
    return Object.freeze(normalized);
}

function normalizeDescriptorIntegrationIds<
    T extends Readonly<{integrationIds?: readonly IntegrationProviderId[]}>,
>(
    descriptor: T,
    path: string,
): T {
    const integrationIds = normalizeIntegrationIds(
        descriptor.integrationIds,
        `${path}.integrationIds`,
    );
    return {
        ...descriptor,
        ...(integrationIds === undefined ? {} : {integrationIds}),
    } as T;
}

function normalizeIntegrationIds(
    value: readonly IntegrationProviderId[] | undefined,
    path: string,
): readonly IntegrationProviderId[] | undefined {
    assertIntegrationIds(value, path);
    if (value === undefined) return undefined;
    return Object.freeze([...value].sort());
}

function normalizeHostCapabilities(capabilities: readonly string[] | undefined): readonly string[] {
    if (capabilities !== undefined && !Array.isArray(capabilities)) {
        throw new TypeError('requiredHostCapabilities must be an array.');
    }
    const normalized = [...(capabilities ?? [])];
    const seen = new Set<string>();
    normalized.forEach((capability, index) => {
        DescriptorIdSchema.parse(capability);
        if (seen.has(capability)) {
            throw new TypeError(
                `Duplicate requiredHostCapabilities entry "${capability}" at index ${index}.`,
            );
        }
        seen.add(capability);
    });
    return Object.freeze(normalized);
}

function assertContract(value: unknown, path: string): asserts value is SproutContract {
    assertRecordWithKind(value, 'contract', path);
    assertExactKeys(value, ['kind', 'id', 'schema'], path);
    ContractIdSchema.parse(value.id);
    assertSproutSchema(value.schema, `${path}.schema`);
}

function assertEntity(value: unknown, path: string): asserts value is SproutEntity {
    assertRecordWithKind(value, 'entity', path);
    assertExactKeys(
        value,
        [
            'kind',
            'id',
            'name',
            'description',
            'schema',
            'contractId',
            'searchable',
            'embeddings',
            'identity',
            'preview',
            'claim',
            'memoryGuidance',
            'contextSubject',
            'review',
            'retention',
            'model',
        ],
        path,
    );
    ContractIdSchema.parse(value.id);
    EntityNameSchema.parse(value.name);
    assertRequiredDescription(value.description, `${path}.description`);
    assertSchemaSelection(value, 'schema', 'contractId', path);
    if (value.schema !== undefined) assertEntitySchemaShape(value.schema, `${path}.schema`);

    const searchable = assertEntityPropertyNames(value.searchable, `${path}.searchable`);
    const identity = assertEntityPropertyNames(value.identity, `${path}.identity`);
    const embeddingFields = assertEntityEmbeddings(value.embeddings, `${path}.embeddings`);
    assertEntityPreview(value.preview, `${path}.preview`);
    assertEntityClaim(value.claim, `${path}.claim`);
    if (value.memoryGuidance !== undefined) EntityMemoryGuidanceSchema.parse(value.memoryGuidance);
    if (value.contextSubject !== undefined) EntityContextSubjectSchema.parse(value.contextSubject);
    assertEntityReview(value.review, `${path}.review`);
    assertEntityRetention(value.retention, `${path}.retention`);
    assertModelPolicy(value.model, `${path}.model`);

    for (const field of embeddingFields) {
        if (searchable.includes(field)) {
            throw new TypeError(
                `${path} declares "${field}" as both a searchable and an embedding field.`,
            );
        }
    }
    for (const field of [...searchable, ...identity, ...embeddingFields]) {
        assertUnreservedEntityProperty(field, path);
    }
}

function assertRelation(value: unknown, path: string): asserts value is SproutRelation {
    assertRecordWithKind(value, 'relation', path);
    assertExactKeys(
        value,
        [
            'kind',
            'id',
            'name',
            'description',
            'from',
            'to',
            'cardinality',
            'schema',
            'expansion',
            'model',
        ],
        path,
    );
    ContractIdSchema.parse(value.id);
    RelationNameSchema.parse(value.name);
    assertRequiredDescription(value.description, `${path}.description`);
    assertRelationEndpoints(value.from, `${path}.from`);
    assertRelationEndpoints(value.to, `${path}.to`);
    if (value.cardinality !== undefined) RelationCardinalitySchema.parse(value.cardinality);
    if (value.schema !== undefined) assertEntitySchemaShape(value.schema, `${path}.schema`);
    assertRelationExpansion(value.expansion, `${path}.expansion`);
    assertModelPolicy(value.model, `${path}.model`);
}

function assertEntityPreview(value: unknown, path: string): void {
    if (value === undefined) return;
    if (!isRecord(value)) throw new TypeError(`${path} must be an object when present.`);
    assertExactKeys(value, ['title', 'summaryField'], path);
    if (!isRecord(value.title)) throw new TypeError(`${path}.title must be an object.`);
    if (value.title.kind === 'field') {
        assertExactKeys(value.title, ['kind', 'field'], `${path}.title`);
        EntityPropertyNameSchema.parse(value.title.field);
    } else if (value.title.kind === 'claim') {
        assertExactKeys(value.title, ['kind'], `${path}.title`);
    } else {
        throw new TypeError(`${path}.title.kind must be field or claim.`);
    }
    if (value.summaryField !== undefined) EntityPropertyNameSchema.parse(value.summaryField);
}

function assertEntityClaim(value: unknown, path: string): void {
    if (value === undefined) return;
    if (!isRecord(value)) throw new TypeError(`${path} must be an object when present.`);
    assertExactKeys(value, ['effectiveAtField'], path);
    if (value.effectiveAtField !== undefined) {
        EntityPropertyNameSchema.parse(value.effectiveAtField);
    }
}

function assertEntityReview(value: unknown, path: string): void {
    if (value === undefined) return;
    if (!isRecord(value)) throw new TypeError(`${path} must be an object when present.`);
    assertExactKeys(value, ['automaticFormation', 'selfAuthoredSubject'], path);
    if (value.automaticFormation !== 'confirmation_required') {
        throw new TypeError(`${path}.automaticFormation must be confirmation_required.`);
    }
    if (value.selfAuthoredSubject !== undefined && value.selfAuthoredSubject !== 'active') {
        throw new TypeError(`${path}.selfAuthoredSubject must be active when present.`);
    }
}

function assertEntityRetention(value: unknown, path: string): void {
    if (value === undefined) return;
    if (!isRecord(value)) throw new TypeError(`${path} must be an object when present.`);
    assertExactKeys(value, ['quarantine'], path);
    if (value.quarantine !== 'eligible' && value.quarantine !== 'protected') {
        throw new TypeError(`${path}.quarantine must be eligible or protected.`);
    }
}

function assertRelationExpansion(value: unknown, path: string): void {
    if (value === undefined) return;
    if (!isRecord(value)) throw new TypeError(`${path} must be an object when present.`);
    assertExactKeys(value, ['direction', 'transit', 'priority'], path);
    if (value.direction !== 'out' && value.direction !== 'in' && value.direction !== 'both') {
        throw new TypeError(`${path}.direction must be out, in or both.`);
    }
    if (typeof value.transit !== 'boolean') {
        throw new TypeError(`${path}.transit must be a boolean.`);
    }
    if (!Number.isSafeInteger(value.priority) || (value.priority as number) < 0) {
        throw new TypeError(`${path}.priority must be a non-negative safe integer.`);
    }
}

function assertModelPolicy(value: unknown, path: string): void {
    if (value === undefined) return;
    if (!isRecord(value)) throw new TypeError(`${path} must be an object when present.`);
    assertExactKeys(value, ['visibility', 'write'], path);
    if (value.visibility !== 'visible' && value.visibility !== 'hidden') {
        throw new TypeError(`${path}.visibility must be visible or hidden.`);
    }
    if (value.write !== 'allowed' && value.write !== 'denied') {
        throw new TypeError(`${path}.write must be allowed or denied.`);
    }
}

function assertRequiredDescription(value: unknown, path: string): void {
    if (
        typeof value !== 'string'
        || value.length === 0
        || value.length > 2_000
        || value !== value.trim()
    ) {
        throw new TypeError(`${path} must be a trimmed non-empty string.`);
    }
}

function assertEntitySchemaShape(value: unknown, path: string): void {
    assertSproutSchema(value, path);
    const shape = (value as {shape?: unknown}).shape;
    if (!isRecord(shape)) {
        throw new TypeError(`${path} must be a Zod object schema.`);
    }
    for (const property of Object.keys(shape)) {
        assertUnreservedEntityProperty(property, path);
    }
}

/**
 * Graph-reserved names (`id`, `kind`, `meta`) are not rejected here: contracts
 * reused as entities own those property names and cannot be renamed, so the
 * memory engine aliases them when it materializes the node schema. Only the
 * memory-owned system properties are forbidden outright.
 */
function assertUnreservedEntityProperty(property: string, path: string): void {
    if ((MEMORY_SYSTEM_PROPERTY_NAMES as readonly string[]).includes(property)) {
        throw new TypeError(`${path} cannot declare memory-owned property "${property}".`);
    }
}

function assertEntityPropertyNames(value: unknown, path: string): readonly string[] {
    if (value === undefined) return [];
    if (!Array.isArray(value)) throw new TypeError(`${path} must be an array when present.`);
    const seen = new Set<string>();
    for (const [index, property] of value.entries()) {
        EntityPropertyNameSchema.parse(property);
        if (seen.has(property as string)) {
            throw new TypeError(`${path} contains duplicate "${String(property)}" at index ${index}.`);
        }
        seen.add(property as string);
    }
    return value as readonly string[];
}

function assertEntityEmbeddings(value: unknown, path: string): readonly string[] {
    if (value === undefined) return [];
    if (!Array.isArray(value)) throw new TypeError(`${path} must be an array when present.`);
    const fields = new Set<string>();
    value.forEach((embedding, index) => {
        if (!isRecord(embedding)) throw new TypeError(`${path}[${index}] must be an object.`);
        assertExactKeys(embedding, ['field', 'dimensions'], `${path}[${index}]`);
        EntityPropertyNameSchema.parse(embedding.field);
        z.int()
            .min(ENTITY_EMBEDDING_MIN_DIMENSIONS)
            .max(ENTITY_EMBEDDING_MAX_DIMENSIONS)
            .parse(embedding.dimensions);
        const field = embedding.field as string;
        if (fields.has(field)) {
            throw new TypeError(`${path} contains duplicate field "${field}" at index ${index}.`);
        }
        fields.add(field);
    });
    return [...fields];
}

function assertRelationEndpoints(value: unknown, path: string): void {
    if (!Array.isArray(value)) throw new TypeError(`${path} must be an array.`);
    const seen = new Set<string>();
    value.forEach((entityName, index) => {
        EntityNameSchema.parse(entityName);
        if (seen.has(entityName as string)) {
            throw new TypeError(`${path} contains duplicate "${String(entityName)}" at index ${index}.`);
        }
        seen.add(entityName as string);
    });
}

function assertInputValidator(value: unknown, path: string): asserts value is SproutInputValidator {
    assertRecordWithKind(value, 'validator', path);
    assertExactKeys(value, ['kind', 'id', 'input', 'validate'], path);
    DescriptorIdSchema.parse(value.id);
    assertSproutSchema(value.input, `${path}.input`);
    assertFunction(value.validate, `${path}.validate`);
}

function assertIntegration(value: unknown, path: string): asserts value is SproutIntegration {
    assertRecordWithKind(value, 'integration', path);
    assertExactKeys(
        value,
        [
            'kind',
            'id',
            'label',
            'order',
            'capabilities',
            'config',
            'credential',
            'credentialSchemaVersion',
            'configSecretFields',
            'credentialSecretFields',
            'entities',
            'relations',
            'connector',
        ],
        path,
    );
    ProviderIdSchema.parse(value.id);
    if (typeof value.label !== 'string' || value.label.trim().length === 0) {
        throw new TypeError(`${path}.label must be a non-empty string.`);
    }
    if (value.label !== value.label.trim()) {
        throw new TypeError(`${path}.label cannot contain surrounding whitespace.`);
    }
    if (value.order !== undefined && !Number.isSafeInteger(value.order)) {
        throw new TypeError(`${path}.order must be a safe integer when present.`);
    }
    assertCapabilities(value.capabilities, `${path}.capabilities`);
    assertSproutSchema(value.config, `${path}.config`);
    assertSproutSchema(value.credential, `${path}.credential`);
    normalizeDescriptors(
        value.entities as readonly SproutEntity[] | undefined,
        `${path}.entities`,
        assertEntity,
    );
    normalizeDescriptors(
        value.relations as readonly SproutRelation[] | undefined,
        `${path}.relations`,
        assertRelation,
    );
    if (
        typeof value.credentialSchemaVersion !== 'number'
        ||
        !Number.isSafeInteger(value.credentialSchemaVersion)
        || value.credentialSchemaVersion < 1
    ) {
        throw new TypeError(`${path}.credentialSchemaVersion must be a positive safe integer.`);
    }
    assertSecretFields(value.configSecretFields, `${path}.configSecretFields`);
    assertSecretFields(value.credentialSecretFields, `${path}.credentialSecretFields`);
    assertConnector(value.connector, value.capabilities, `${path}.connector`);
}

function assertSecretFields(value: unknown, path: string): void {
    if (!Array.isArray(value)) throw new TypeError(`${path} must be an array.`);
    const secretFields = new Set<string>();
    value.forEach((field, index) => {
        SecretFieldSchema.parse(field);
        if (secretFields.has(field)) {
            throw new TypeError(`${path} contains duplicate "${field}" at index ${index}.`);
        }
        secretFields.add(field);
    });
}

function assertIntegrationIds(
    value: unknown,
    path: string,
): asserts value is readonly IntegrationProviderId[] | undefined {
    if (value === undefined) return;
    if (!Array.isArray(value)) {
        throw new TypeError(`${path} must be an array when present.`);
    }
    const ids = new Set<string>();
    value.forEach((id, index) => {
        ProviderIdSchema.parse(id);
        if (ids.has(id)) {
            throw new TypeError(`${path} contains duplicate "${id}" at index ${index}.`);
        }
        ids.add(id);
    });
}

function assertSchemaSelection(
    value: Readonly<Record<string, unknown>>,
    schemaField: string,
    contractField: string,
    path: string,
): void {
    const hasSchema = value[schemaField] !== undefined;
    const hasContract = value[contractField] !== undefined;
    if (hasSchema === hasContract) {
        throw new TypeError(
            `${path} must declare exactly one of ${schemaField} or ${contractField}.`,
        );
    }
    if (hasSchema) {
        assertSproutSchema(value[schemaField], `${path}.${schemaField}`);
        return;
    }
    ContractIdSchema.parse(value[contractField]);
}

function assertDescription(value: unknown, path: string): void {
    if (value === undefined) return;
    if (
        typeof value !== 'string'
        || value.length === 0
        || value.length > 2_000
        || value !== value.trim()
    ) {
        throw new TypeError(`${path} must be a trimmed non-empty string when present.`);
    }
}

function assertRedaction(value: unknown, path: string): void {
    if (value === undefined) return;
    if (!isRecord(value)) throw new TypeError(`${path} must be an object.`);
    assertExactKeys(value, ['input', 'output'], path);
    for (const field of ['input', 'output'] as const) {
        if (value[field] === undefined) continue;
        const paths = value[field];
        if (!Array.isArray(paths)) {
            throw new TypeError(`${path}.${field} must be an array.`);
        }
        for (const redactionPath of paths) {
            DescriptorRedactionPathSchema.parse(redactionPath);
        }
    }
}

function assertToolVisibility(value: unknown, path: string): void {
    if (value === undefined) return;
    const parsed = McpToolVisibilitySchema.safeParse(value);
    if (!parsed.success) {
        throw new TypeError(`${path} must be valid tool visibility metadata.`);
    }
}

function assertToolAnnotations(value: unknown, path: string): void {
    if (value === undefined) return;
    const parsed = McpToolAnnotationsSchema.safeParse(value);
    if (!parsed.success) {
        throw new TypeError(`${path} must be valid tool annotations metadata.`);
    }
}

function assertCapabilities(value: unknown, path: string): void {
    if (value === undefined) return;
    if (!isRecord(value)) throw new TypeError(`${path} must be an object.`);
    assertExactKeys(value, ['oauth', 'pat', 'usernamePassword', 'repositoryAuth'], path);
    for (const key of ['oauth', 'pat', 'usernamePassword', 'repositoryAuth'] as const) {
        if (value[key] !== undefined && typeof value[key] !== 'boolean') {
            throw new TypeError(`${path}.${key} must be a boolean when present.`);
        }
    }
}

function assertConnector(
    value: unknown,
    capabilities: unknown,
    path: string,
): asserts value is SproutIntegrationConnector {
    if (!isRecord(value)) throw new TypeError(`${path} must be an object.`);
    assertExactKeys(
        value,
        [
            'getSetupBootstrapConfigPaths',
            'prepareSetup',
            'getOAuthConfig',
            'isPatAvailable',
            'getPatHints',
            'validatePat',
            'isUsernamePasswordAvailable',
            'getUsernamePasswordHints',
            'validateUsernamePassword',
            'resolveRepositoryAuth',
        ],
        path,
    );
    for (const name of [
        'getSetupBootstrapConfigPaths',
        'prepareSetup',
        'getOAuthConfig',
        'isPatAvailable',
        'getPatHints',
        'validatePat',
        'isUsernamePasswordAvailable',
        'getUsernamePasswordHints',
        'validateUsernamePassword',
        'resolveRepositoryAuth',
    ] as const) {
        if (value[name] !== undefined) assertFunction(value[name], `${path}.${name}`);
    }
    const parsedCapabilities = isRecord(capabilities) ? capabilities : {};
    const oauthEnabled = parsedCapabilities.oauth === true;
    const patEnabled = parsedCapabilities.pat === true;
    if (oauthEnabled !== (value.getOAuthConfig !== undefined)) {
        throw new TypeError(
            `${path}.getOAuthConfig must be present exactly when oauth capability is enabled.`,
        );
    }
    const patHandlersPresent = value.isPatAvailable !== undefined
        && value.getPatHints !== undefined
        && value.validatePat !== undefined;
    if (patEnabled !== patHandlersPresent) {
        throw new TypeError(
            `${path} PAT handlers must all be present exactly when pat capability is enabled.`,
        );
    }
    const usernamePasswordEnabled = parsedCapabilities.usernamePassword === true;
    const usernamePasswordHandlersPresent = value.isUsernamePasswordAvailable !== undefined
        && value.getUsernamePasswordHints !== undefined
        && value.validateUsernamePassword !== undefined;
    if (usernamePasswordEnabled !== usernamePasswordHandlersPresent) {
        throw new TypeError(
            `${path} username/password handlers must all be present exactly when `
            + 'usernamePassword capability is enabled.',
        );
    }
    const repositoryAuthEnabled = parsedCapabilities.repositoryAuth === true;
    if (repositoryAuthEnabled !== (value.resolveRepositoryAuth !== undefined)) {
        throw new TypeError(
            `${path}.resolveRepositoryAuth must be present exactly when repositoryAuth `
            + 'capability is enabled.',
        );
    }
}

function assertTool(value: unknown, path: string): asserts value is SproutTool {
    assertRecordWithKind(value, 'tool', path);
    assertExactKeys(
        value,
        [
            'kind',
            'id',
            'description',
            'redaction',
            'visibility',
            'annotations',
            'integrationIds',
            'effect',
            'idempotent',
            'surfaces',
            'input',
            'inputContractId',
            'output',
            'outputContractId',
            'handler',
            'approvalFloor',
            'resolveApproval',
        ],
        path,
    );
    DescriptorIdSchema.parse(value.id);
    assertDescription(value.description, `${path}.description`);
    assertRedaction(value.redaction, `${path}.redaction`);
    assertToolVisibility(value.visibility, `${path}.visibility`);
    assertToolAnnotations(value.annotations, `${path}.annotations`);
    assertIntegrationIds(value.integrationIds, `${path}.integrationIds`);
    if (value.effect !== 'read' && value.effect !== 'mutation') {
        throw new TypeError(`${path}.effect must be "read" or "mutation".`);
    }
    if (
        isRecord(value.annotations)
        && value.annotations.readOnlyHint !== undefined
        && value.annotations.readOnlyHint !== (value.effect === 'read')
    ) {
        throw new TypeError(`${path}.annotations.readOnlyHint must match effect.`);
    }
    if (typeof value.idempotent !== 'boolean') {
        throw new TypeError(`${path}.idempotent must be a boolean.`);
    }
    if (!Array.isArray(value.surfaces) || value.surfaces.length === 0) {
        throw new TypeError(`${path}.surfaces must be a non-empty array.`);
    }
    if (value.surfaces.some((surface) => surface !== 'agent' && surface !== 'workflow')) {
        throw new TypeError(`${path}.surfaces contains an unsupported surface.`);
    }
    if (new Set(value.surfaces).size !== value.surfaces.length) {
        throw new TypeError(`${path}.surfaces must not contain duplicates.`);
    }
    assertSchemaSelection(value, 'input', 'inputContractId', path);
    assertSchemaSelection(value, 'output', 'outputContractId', path);
    assertFunction(value.handler, `${path}.handler`);
    if (
        value.effect === 'mutation'
        && value.approvalFloor !== 'none'
        && value.approvalFloor !== 'normal'
        && value.approvalFloor !== 'critical'
    ) {
        throw new TypeError(`${path}.approvalFloor must be "none", "normal" or "critical".`);
    }
    if (value.effect === 'read' && value.approvalFloor !== undefined) {
        throw new TypeError(`${path} cannot declare approvalFloor when effect is read.`);
    }
    if (value.resolveApproval !== undefined) {
        if (value.effect === 'read') {
            throw new TypeError(`${path} cannot declare resolveApproval when effect is read.`);
        }
        assertFunction(value.resolveApproval, `${path}.resolveApproval`);
    }
}

function assertWebhook(value: unknown, path: string): asserts value is SproutWebhook {
    assertRecordWithKind(value, 'webhook', path);
    assertExactKeys(value, ['kind', 'id', 'provider', 'event', 'verifyAndNormalize'], path);
    DescriptorIdSchema.parse(value.id);
    ProviderIdSchema.parse(value.provider);
    assertSproutSchema(value.event, `${path}.event`);
    assertFunction(value.verifyAndNormalize, `${path}.verifyAndNormalize`);
}

function assertTrigger(value: unknown, path: string): asserts value is SproutTrigger {
    assertRecordWithKind(value, 'trigger', path);
    assertExactKeys(value, ['kind', 'id', 'provider', 'event', 'idempotencyKey'], path);
    DescriptorIdSchema.parse(value.id);
    ProviderIdSchema.parse(value.provider);
    assertSproutSchema(value.event, `${path}.event`);
    assertFunction(value.idempotencyKey, `${path}.idempotencyKey`);
}

function assertRecordWithKind<TKind extends string>(
    value: unknown,
    kind: TKind,
    path: string,
): asserts value is Record<string, unknown> & {kind: TKind} {
    if (!isRecord(value) || value.kind !== kind) {
        throw new TypeError(`${path} must be a ${kind} descriptor.`);
    }
}

function assertSproutSchema(value: unknown, path: string): asserts value is SproutSchema {
    if (
        !isRecord(value)
        || !isRecord(value._zod)
        || typeof value.safeParse !== 'function'
    ) {
        throw new TypeError(`${path} must be a Zod schema.`);
    }
}

function assertFunction(
    value: unknown,
    path: string,
): asserts value is (...args: readonly unknown[]) => unknown {
    if (typeof value !== 'function') throw new TypeError(`${path} must be a function.`);
}

function assertExactKeys(
    value: object,
    allowed: readonly string[],
    path: string,
): void {
    const allowedKeys = new Set(allowed);
    for (const key of Reflect.ownKeys(value)) {
        if (typeof key !== 'string' || !allowedKeys.has(key)) {
            throw new TypeError(`${path} contains unsupported field "${String(key)}".`);
        }
    }
}

function assertUniquePackageDescriptorIds(definition: DefinedSproutPackage): void {
    const seen = new Map<string, string>();
    const registries = [
        ['contracts', definition.contracts],
        ['entities', definition.entities],
        ['relations', definition.relations],
        ['validators', definition.validators],
        ['integrations', definition.integrations],
        ['tools', definition.tools],
        ['webhooks', definition.webhooks],
        ['triggers', definition.triggers],
    ] as const;
    for (const [registry, descriptors] of registries) {
        for (const descriptor of descriptors) {
            const previous = seen.get(descriptor.id);
            if (previous !== undefined) {
                throw new TypeError(
                    `Duplicate package descriptor id "${descriptor.id}" in ${previous} and ${registry}.`,
                );
            }
            seen.set(descriptor.id, registry);
        }
    }
}

function assertUniquePackageGraphNames(definition: DefinedSproutPackage): void {
    const entityNames = new Set<string>();
    for (const entity of definition.entities) {
        if (entityNames.has(entity.name)) {
            throw new TypeError(`Duplicate package entity name "${entity.name}".`);
        }
        entityNames.add(entity.name);
    }
    const relationNames = new Set<string>();
    for (const relation of definition.relations) {
        if (relationNames.has(relation.name)) {
            throw new TypeError(`Duplicate package relation name "${relation.name}".`);
        }
        relationNames.add(relation.name);
    }
}

function assertDescriptorIntegrationBindings(definition: DefinedSproutPackage): void {
    const integrationIds = new Set(definition.integrations.map((integration) => integration.id));
    const descriptors = definition.tools;
    for (const descriptor of descriptors) {
        if (descriptor.integrationIds === undefined) continue;
        for (const integrationId of descriptor.integrationIds) {
            if (integrationIds.has(integrationId)) continue;
            throw new TypeError(
                `${descriptor.kind} "${descriptor.id}" references missing package integration `
                + `"${integrationId}".`,
            );
        }
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export {
    EntityMemoryGuidanceSchema,
    EntityContextSubjectSchema,
    ENTITY_EMBEDDING_MAX_DIMENSIONS,
    ENTITY_EMBEDDING_MIN_DIMENSIONS,
    EntityNameSchema,
    EntityPropertyNameSchema,
    MEMORY_DIMENSION_PROPERTY_NAMES,
    MEMORY_EMBEDDING_DIMENSIONS,
    MEMORY_EMBEDDING_FIELD,
    MEMORY_ENTRY_SYSTEM_PROPERTY_NAMES,
    MEMORY_RESERVED_PROPERTY_NAMES,
    MEMORY_SHARED_SYSTEM_PROPERTY_NAMES,
    MEMORY_SYSTEM_PROPERTY_NAMES,
    RELATION_CARDINALITIES,
    RelationCardinalitySchema,
    RelationNameSchema,
} from './entities';
export type {
    MemoryDimensionProperty,
    RelationCardinality,
    SproutEntitiesContribution,
    SproutEntity,
    SproutEntityClaim,
    SproutEntityMemoryGuidance,
    SproutEntityContextSubject,
    SproutEntityDefinition,
    SproutEntityEmbedding,
    SproutEntityPreview,
    SproutEntityReview,
    SproutEntityRetention,
    SproutModelPolicy,
    SproutRelation,
    SproutRelationDefinition,
    SproutRelationExpansion,
} from './entities';

export {z};
