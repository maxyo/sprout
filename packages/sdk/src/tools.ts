import {z, type ZodType} from 'zod';
import {IntegrationProviderIdSchema, type IntegrationProviderId} from './integrations';
import type {SproutToolApprovalResolver} from './package';

export const ChannelKindSchema = z.enum(['slack', 'telegram']);
export const ToolApprovalLevelSchema = z.enum(['normal', 'critical']);
export const ToolApprovalFloorSchema = z.enum(['none', 'normal', 'critical']);
export const ToolEffectSchema = z.enum(['read', 'mutation']);
export const ToolSurfaceSchema = z.enum(['agent', 'workflow']);
export const ToolArgPrimitiveSchema = z.union([z.string(), z.number(), z.boolean()]);
export const CredentialAliasSchema = z.string().min(1).max(80).regex(/^[a-z][a-z0-9._:-]*$/);
export const CredentialScopeSchema = z.string().min(1).max(120).regex(/^[a-z][a-z0-9._:/*-]*$/);

export const ToolRedactionSchema = z
    .object({
        input: z.array(z.string().min(1)).optional(),
        output: z.array(z.string().min(1)).optional(),
    })
    .strict();

export const McpToolAnnotationsSchema = z
    .object({
        readOnlyHint: z.boolean().optional(),
    })
    .strict();

export const McpChatContextSchema = z
    .object({
        channel: ChannelKindSchema,
        channelId: z.string().min(1),
        threadId: z.string().nullable().optional(),
        externalUserId: z.string().nullable().optional(),
        tenantId: z.string().nullable().optional(),
        isDirectMessage: z.boolean().optional(),
    })
    .strict();

export const WorkflowCredentialSelectorSchema = z
    .object({
        source: z.enum(['user', 'team']).optional(),
        alias: CredentialAliasSchema.optional(),
        scope: CredentialScopeSchema.optional(),
        fallback: z.enum(['none', 'user']).optional(),
    })
    .strict()
    .superRefine((value, ctx) => {
        if (value.source === 'user' && (value.alias || value.scope)) {
            ctx.addIssue({
                code: 'custom',
                path: ['source'],
                message: 'user credential selection cannot include team alias or scope',
            });
        }
        if ((value.alias || value.scope) && value.source === undefined) value.source = 'team';
        if (value.source === 'team' && !value.alias && !value.scope) {
            ctx.addIssue({
                code: 'custom',
                path: ['alias'],
                message: 'team credential selection requires alias or scope',
            });
        }
    });

export const WorkflowCredentialSelectionSchema = z.record(IntegrationProviderIdSchema, WorkflowCredentialSelectorSchema);

export const WorkflowExecutionGrantSchema = z.object({
    grantId: z.string().min(1).max(128),
    subjectDigest: z.string().length(64),
    rootWorkflowRunId: z.string().min(1).max(128),
    executableDigest: z.string().length(64),
    inputDigest: z.string().length(64),
    capabilityDigest: z.string().length(64),
    policyDigest: z.string().length(64),
    approvalLevel: ToolApprovalLevelSchema,
}).strict();

export const PackageInvocationConfigSnapshotSchema = z.object({
    packageName: z.string()
        .min(1)
        .max(214)
        .regex(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u),
    packageVersion: z.string().min(1).max(128),
    artifactDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    schemaRevision: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    configRevision: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    config: z.json(),
}).strict();

export const McpWorkflowRunContextSchema = z
    .object({
        id: z.string().min(1),
        workflowName: z.string().min(1),
        nodeId: z.string().optional(),
        rootWorkflowRunId: z.string().min(1).optional(),
        stepPath: z.array(z.string().min(1).max(256)).max(64).readonly().optional(),
        executionEpoch: z.number().int().min(0).optional(),
        leaseToken: z.string().min(1).max(256).optional(),
        catalogSnapshotId: z.string().min(1).max(512).optional(),
        stepAttemptId: z.number().int().positive().optional(),
        workflowDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/u).optional(),
        capabilityDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/u).optional(),
        policyDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/u).optional(),
        approvalAdmission: z.unknown().optional(),
        executableDigest: z.string().min(1).max(128).optional(),
        inputDigest: z.string().min(1).max(128).optional(),
        launchGrant: WorkflowExecutionGrantSchema.optional(),
        rootWorkflowName: z.string().min(1).optional(),
        rootWorkflowSource: z.string().min(1).optional(),
        executingWorkflowName: z.string().min(1).optional(),
        communication: z.object({
            rooms: z.array(z.string().min(1).max(256)).min(1).max(32).readonly(),
        }).strict().optional(),
        packageInvocationConfigs: z.array(PackageInvocationConfigSnapshotSchema)
            .max(256)
            .readonly()
            .optional(),
        executionPhase: z.enum(['source', 'recovery_supervisor', 'recovery_replay', 'recovery_continuation', 'recovery_verification']).optional(),
    })
    .strict();

export const McpWorkflowCatalogSchema = z
    .object({
        visible: z.array(z.string().min(1)).readonly(),
    })
    .strict();

export const McpToolOriginSchema = z.discriminatedUnion('kind', [
    z.object({
        kind: z.literal('agent'),
        agentName: z.string().min(1),
    }).strict(),
    z.object({
        kind: z.literal('workflow'),
        workflowName: z.string().min(1),
        runId: z.string().min(1),
        stepId: z.string().min(1),
    }).strict(),
]);

export const McpToolContextSchema = z
    .object({
        origin: McpToolOriginSchema.optional(),
        agentName: z.string().min(1).optional(),
        signal: z.custom<AbortSignal>((value) => (
            typeof value === 'object'
            && value !== null
            && typeof Reflect.get(value, 'aborted') === 'boolean'
            && typeof Reflect.get(value, 'addEventListener') === 'function'
        )).optional(),
        scopeId: z.string().optional(),
        scopeSource: z.string().optional(),
        userId: z.string().optional(),
        chat: McpChatContextSchema.optional(),
        channelId: z.string().optional(),
        threadTs: z.string().optional(),
        teamId: z.string().optional(),
        parentRunId: z.number().int().nullable().optional(),
        workflowRun: McpWorkflowRunContextSchema.optional(),
        workflowName: z.string().optional(),
        actionInstanceId: z.string().min(1).max(128).optional(),
        approvalId: z.string().min(1).max(128).optional(),
        idempotencyKey: z.string().optional(),
        credentials: WorkflowCredentialSelectionSchema.optional(),
        workflowCatalog: McpWorkflowCatalogSchema.optional(),
    })
    .strict();

export const McpToolGrantSchema = z
    .object({
        name: z.string().min(1),
        approval: z.literal('none'),
        lockedArgs: z.record(z.string(), ToolArgPrimitiveSchema),
        forbiddenArgs: z.record(z.string(), ToolArgPrimitiveSchema).optional(),
    })
    .strict();

/**
 * A single argument constraint. The key it is registered under may be a dotted
 * path (`filter.userId`) to reach a nested argument.
 *
 * String values may contain `${...}` placeholders resolved from the invocation
 * context, which is what makes an identity-relative rule expressible: a literal
 * `const` can only ever pin one user, while `${userId}` pins each caller to
 * their own. An unresolvable placeholder fails the rule closed.
 *
 * `const` and `regex` require the argument to be present. `notRegex` alone is
 * satisfied by an absent argument, so pair it with `required` when the argument
 * must be supplied. `forbidden: true` requires the argument to be absent and is
 * mutually exclusive with value constraints and `required: true`.
 */
export const McpToolArgRuleSchema = z
    .object({
        const: ToolArgPrimitiveSchema.optional(),
        regex: z.string().min(1).optional(),
        notRegex: z.string().min(1).optional(),
        required: z.boolean().optional(),
        forbidden: z.literal(true).optional(),
    })
    .strict()
    .superRefine((rule, context) => {
        if (
            rule.forbidden === true
            && (
                rule.const !== undefined
                || rule.regex !== undefined
                || rule.notRegex !== undefined
                || rule.required === true
            )
        ) {
            context.addIssue({
                code: 'custom',
                path: ['forbidden'],
                message: 'forbidden cannot be combined with value constraints or required: true',
            });
        }
    });

export const McpToolPolicySchema = z
    .object({
        name: z.string().min(1),
        args: z.record(z.string(), McpToolArgRuleSchema),
    })
    .strict();

export const McpToolVisibilitySchema = z
    .object({
        channels: z.array(ChannelKindSchema).readonly().optional(),
        requiresChatContext: z.boolean().optional(),
        requiresUserContext: z.boolean().optional(),
        requiresAdmin: z.literal(true).optional(),
        allowedAgents: z.array(z.string().min(1)).readonly().optional(),
        allowedUsers: z.array(z.string().min(1)).readonly().optional(),
        allowedWorkflows: z.array(z.string().min(1)).min(1).readonly().optional(),
    })
    .strict();

export const REDACTED_VALUE = '[REDACTED]';
export const TOOL_METADATA_KEY = Symbol.for('@sprout/sdk.tool');

export type ChannelKind = z.infer<typeof ChannelKindSchema>;
export type ToolApprovalLevel = z.infer<typeof ToolApprovalLevelSchema>;
export type ToolApprovalFloor = z.infer<typeof ToolApprovalFloorSchema>;
export type ApprovalLevel = ToolApprovalLevel;
export type ToolEffect = z.infer<typeof ToolEffectSchema>;
export type ToolSurface = z.infer<typeof ToolSurfaceSchema>;
export type ToolArgPrimitive = z.infer<typeof ToolArgPrimitiveSchema>;
export type CredentialAlias = z.infer<typeof CredentialAliasSchema>;
export type CredentialScope = z.infer<typeof CredentialScopeSchema>;
export type ToolRedaction = z.infer<typeof ToolRedactionSchema>;
export type McpToolAnnotations = z.infer<typeof McpToolAnnotationsSchema>;
export type McpChatContext = z.infer<typeof McpChatContextSchema>;
export type WorkflowCredentialSelector = z.infer<typeof WorkflowCredentialSelectorSchema>;
export type WorkflowCredentialSelection = z.infer<typeof WorkflowCredentialSelectionSchema>;
export type WorkflowExecutionGrant = z.infer<typeof WorkflowExecutionGrantSchema>;
export type PackageInvocationConfigSnapshot = z.infer<
    typeof PackageInvocationConfigSnapshotSchema
>;
export type McpWorkflowRunContext = z.infer<typeof McpWorkflowRunContextSchema>;
export type McpWorkflowCatalog = z.infer<typeof McpWorkflowCatalogSchema>;
export type McpToolOrigin = z.infer<typeof McpToolOriginSchema>;
export type McpToolContext = z.infer<typeof McpToolContextSchema>;
export type McpToolGrant = z.infer<typeof McpToolGrantSchema>;
export type McpToolArgRule = z.infer<typeof McpToolArgRuleSchema>;
export type McpToolPolicy = z.infer<typeof McpToolPolicySchema>;
export type McpToolVisibility = z.infer<typeof McpToolVisibilitySchema>;

export type ToolApprovalResolver = (
    input: unknown,
    context: McpToolContext,
) => ApprovalLevel | undefined | Promise<ApprovalLevel | undefined>;

export type ToolApproval = ApprovalLevel | ToolApprovalResolver;

export type ToolMetadata<TIn = unknown, TOut = unknown> = {
    name: string;
    description: string;
    input?: ZodType<TIn>;
    inputContractId?: string;
    output?: ZodType<TOut>;
    outputContractId?: string;
    requiredIntegration?: IntegrationProviderId;
    integrationIds?: readonly IntegrationProviderId[];
    effect?: ToolEffect;
    idempotent?: boolean;
    approvalFloor?: ToolApprovalFloor;
    resolveApproval?: SproutToolApprovalResolver<TIn>;
    surfaces?: readonly ToolSurface[];
    approval?: ToolApproval | 'none';
    visibility?: McpToolVisibility;
    redaction?: ToolRedaction;
    annotations?: McpToolAnnotations;
};

export type ToolMethod<TIn = unknown, TOut = unknown> = (
    input: TIn,
    ctx: McpToolContext,
) => Promise<TOut>;

export type McpToolDefinition = {
    name: string;
    description: string;
    parameters: ZodType;
    inputContractId?: string;
    jsonSchema?: Record<string, unknown>;
    output?: ZodType;
    outputContractId?: string;
    requiredIntegration?: IntegrationProviderId;
    requiredIntegrations?: readonly IntegrationProviderId[];
    effect?: ToolEffect;
    idempotent?: boolean;
    surfaces?: readonly ToolSurface[];
    approvalFloor?: ToolApprovalFloor;
    approval?: ToolApproval;
    visibility?: McpToolVisibility;
    redaction?: ToolRedaction;
    annotations?: McpToolAnnotations;
    handler: (input: unknown, context: McpToolContext) => Promise<unknown>;
};

export type McpAgentConfig = {
    tools: McpToolDefinition[];
    mode: 'direct' | 'agent';
    requiredIntegrations?: readonly IntegrationProviderId[];
    toolGrants?: readonly McpToolGrant[];
    toolPolicies?: readonly McpToolPolicy[];
    workflowCatalog?: McpWorkflowCatalog;
};

export function canonicalToolIntegrationIds(input: Readonly<{
    requiredIntegration?: IntegrationProviderId;
    integrationIds?: readonly IntegrationProviderId[];
    requiredIntegrations?: readonly IntegrationProviderId[];
}>): readonly IntegrationProviderId[] | undefined {
    if (input.integrationIds !== undefined && input.requiredIntegrations !== undefined) {
        throw new TypeError(
            'Tool metadata cannot declare both integrationIds and requiredIntegrations.',
        );
    }
    const plural = input.integrationIds ?? input.requiredIntegrations;
    const singular = input.requiredIntegration === undefined
        ? undefined
        : IntegrationProviderIdSchema.parse(input.requiredIntegration);
    if (plural === undefined) {
        return singular === undefined ? undefined : Object.freeze([singular]);
    }
    const normalized = plural.map((provider) =>
        IntegrationProviderIdSchema.parse(provider)
    ).sort();
    if (new Set(normalized).size !== normalized.length) {
        throw new TypeError('Tool integration IDs must not contain duplicates.');
    }
    if (
        singular !== undefined
        && (normalized.length !== 1 || normalized[0] !== singular)
    ) {
        throw new TypeError(
            'Tool requiredIntegration must exactly match its plural integration IDs.',
        );
    }
    return Object.freeze(normalized);
}

export function Tool<TIn, TOut = unknown>(meta: ToolMetadata<TIn, TOut>): MethodDecorator {
    return (target, propertyKey) => {
        const defineMetadata = (Reflect as typeof Reflect & {
            defineMetadata?: (metadataKey: unknown, metadataValue: unknown, target: object, propertyKey: string | symbol) => void;
        }).defineMetadata;
        if (!defineMetadata) {
            throw new Error('Tool decorator requires reflect-metadata to be loaded before decorators run.');
        }
        defineMetadata(TOOL_METADATA_KEY, meta, target, propertyKey);
    };
}

export function redactToolPayload(value: unknown, paths: readonly string[] = []): unknown {
    let redacted = redactByKey(value);
    for (const path of paths) {
        const parts = path.split('.').map((part) => part.trim()).filter(Boolean);
        if (parts.length > 0) {
            redacted = redactPath(redacted, parts);
        }
    }
    return redacted;
}

function redactByKey(value: unknown): unknown {
    if (Array.isArray(value)) return value.map((item) => redactByKey(item));
    if (!isRecord(value)) return value;
    const out: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
        out[key] = isSensitiveToolPayloadKey(key) ? REDACTED_VALUE : redactByKey(nested);
    }
    return out;
}

function redactPath(value: unknown, parts: readonly string[]): unknown {
    if (parts.length === 0) return REDACTED_VALUE;
    if (Array.isArray(value)) return value.map((item) => redactPath(item, parts));
    if (!isRecord(value)) return value;
    const [head, ...tail] = parts;
    const out: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
        if (head === '*' || key === head) {
            out[key] = tail.length === 0 ? REDACTED_VALUE : redactPath(nested, tail);
        } else {
            out[key] = nested;
        }
    }
    return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isSensitiveToolPayloadKey(key: string): boolean {
    const normalized = key.replace(/[_-]/g, '').toLowerCase();
    if (SENSITIVE_KEYS.has(normalized)) return true;
    return normalized.endsWith('token') || normalized.endsWith('secret') || normalized.endsWith('password');
}

const SENSITIVE_KEYS = new Set([
    'authorization',
    'password',
    'secret',
    'securejsondata',
    'accesstoken',
    'refreshtoken',
]);
