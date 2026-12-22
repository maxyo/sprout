import {z} from 'zod';
import {
    EntityNameSchema,
    IntegrationProviderIdSchema,
    McpToolArgRuleSchema,
} from '@sprout/sdk';
import {AgentLlmSelectionSchema} from './agent-llm.schema';
import {
    ManagedRuntimeNetworkSchema,
} from '../../agents/llm/executors/runtime/egress/egress-policy.schema';
import {
    StorageExactReferenceSchema,
    StorageReferenceSchema,
    type StorageOwner,
} from '../../storages/contracts/storage.contracts';
export type {AgentLlmCandidate, AgentLlmSelection, LlmAccessProvider} from './agent-llm.schema';

const KEBAB_CASE = /^[a-z][a-z0-9-]{0,62}[a-z0-9]$/;
const PACKAGE_AGENT_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*|[a-z0-9][a-z0-9._-]*)\/[a-z][a-z0-9-]{0,62}[a-z0-9]$/;

export const HostAgentNameSchema = z.string().regex(
    KEBAB_CASE,
    'must be kebab-case, 2-64 chars, [a-z0-9-]',
);

export const PackageAgentNameSchema = z.string().regex(
    PACKAGE_AGENT_NAME,
    'must be a package-qualified agent name such as @sprout/jira/jira-master',
);

export const AgentNameSchema = z.union([HostAgentNameSchema, PackageAgentNameSchema]);

const FieldTypeSchema = z.enum(['string', 'number', 'boolean', 'json', 'array', 'enum']);

const FieldDeclSchema = z.object({
    type: FieldTypeSchema,
    description: z.string().optional(),
    values: z.array(z.string()).optional(),
    items: FieldTypeSchema.optional(),
}).strict();

const AbsoluteRuntimePathSchema = z.string()
    .trim()
    .min(1)
    .max(4096)
    .regex(
        /^\/(?:[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)$/,
        'must be a normalized absolute POSIX path',
    )
    .refine(
        (value) => value.split('/').every((segment) => segment !== '.' && segment !== '..'),
        'must not contain "." or ".." path segments',
    );

export const AgentRuntimePathSchema = AbsoluteRuntimePathSchema;

const PROTECTED_RUNTIME_MOUNT_PATHS = [
    '/bin',
    '/dev',
    '/etc',
    '/lib',
    '/lib64',
    '/proc',
    '/root',
    '/run',
    '/sbin',
    '/sys',
    '/usr',
    '/var',
    '/home/node',
    '/tmp/sprout-mcp-bridge',
    '/tmp/sprout-secret-env',
    '/tmp/sprout-egress',
] as const;

export const AgentRuntimeMountTargetSchema = AbsoluteRuntimePathSchema.refine(
    (value) => !PROTECTED_RUNTIME_MOUNT_PATHS.some((protectedPath) =>
        value === protectedPath
        || value.startsWith(`${protectedPath}/`)
        || protectedPath.startsWith(`${value}/`)),
    'overlaps a protected agent runtime path',
);

export const AgentRuntimeMountSchema = StorageReferenceSchema.extend({
    target: AgentRuntimeMountTargetSchema,
    access: z.enum(['readOnly', 'readWrite']),
}).strict();

export const WorkflowAgentRuntimeMountSchema = StorageExactReferenceSchema.extend({
    target: AgentRuntimeMountTargetSchema,
    access: z.enum(['readOnly', 'readWrite']),
}).strict();

export const WorkflowAgentRuntimeMountsSchema = z.array(WorkflowAgentRuntimeMountSchema)
    .max(32)
    .superRefine((mounts, context) => {
        const targets = new Set<string>();
        for (const [index, mount] of mounts.entries()) {
            if (targets.has(mount.target)) {
                context.addIssue({
                    code: 'custom',
                    path: [index, 'target'],
                    message: 'mount target must be unique within a workflow agent step',
                });
            }
            targets.add(mount.target);
        }
    });

export type WorkflowAgentRuntimeMount = z.infer<typeof WorkflowAgentRuntimeMountSchema>;

export const AgentRuntimeLimitsSchema = z.object({
    maxAttempts: z.number().int().min(1).optional(),
    maxMcpToolCalls: z.number().int().min(1).optional(),
    maxToolIterations: z.number().int().min(1).max(64).optional(),
    maxInputBytes: z.number().int().min(1).optional(),
    maxStructuredOutputBytes: z.number().int().min(1).optional(),
    maxWallClockMs: z.number().int().min(1).optional(),
}).strict();

const DirectRuntimeSchema = z.object({
    mode: z.literal('direct'),
    limits: AgentRuntimeLimitsSchema.optional(),
}).strict();

export const AgentRuntimeSchema = z.object({
    mode: z.literal('agent'),
    limits: AgentRuntimeLimitsSchema.optional(),
    cwd: AgentRuntimePathSchema.default('/workspace'),
    mcplsEnabled: z.boolean().default(false),
    mounts: z.array(AgentRuntimeMountSchema).max(32).default([]),
    // Optional with no default on purpose: an agent that declares nothing must parse to the
    // exact same object as before, so `agentsDigest` stays stable and no catalog recompiles.
    // The host policy is the ceiling; this can only narrow it.
    network: ManagedRuntimeNetworkSchema.optional(),
}).strict().superRefine((runtime, ctx) => {
    if (runtime.limits?.maxToolIterations !== undefined) {
        ctx.addIssue({
            code: 'custom',
            path: ['limits', 'maxToolIterations'],
            message: 'maxToolIterations is supported only by the direct API runtime',
        });
    }
    const targets = new Set<string>();
    for (const [index, mount] of runtime.mounts.entries()) {
        if (targets.has(mount.target)) {
            ctx.addIssue({
                code: 'custom',
                path: ['mounts', index, 'target'],
                message: 'mount target must be unique within an agent runtime',
            });
        }
        targets.add(mount.target);
    }
});

const RuntimeSchema = z.discriminatedUnion('mode', [DirectRuntimeSchema, AgentRuntimeSchema]);

const IdentitySchema = z.object({
    description: z.string().min(1).max(500),
    task: z.string().min(1),
}).strict();

const ApprovalLevelSchema = z.enum(['normal', 'critical']);

const DelegationSchema = z.object({
    delegable: z.boolean().default(true),
    approval: ApprovalLevelSchema.optional(),
    dedupePerParentRun: z.boolean().default(false).describe(
        'Share one in-flight or successful delegate result for identical arguments within a parent agent run.',
    ),
}).strict();

const RegexPatternSchema = z.string().refine((pattern) => {
    if (pattern.includes('${')) return true;
    try {
        new RegExp(pattern);
        return true;
    } catch {
        return false;
    }
}, 'must be a valid regular expression');

const ToolArgRuleSchema = McpToolArgRuleSchema.safeExtend({
    regex: RegexPatternSchema.optional(),
    notRegex: RegexPatternSchema.optional(),
}).superRefine((rule, context) => {
    if (
        rule.const === undefined
        && rule.regex === undefined
        && rule.notRegex === undefined
        && rule.required !== true
        && rule.forbidden !== true
    ) {
        context.addIssue({
            code: 'custom',
            message: 'tool arg rule must define const, regex, notRegex, required or forbidden',
        });
    }
});

/** Policy keys may address a nested argument through a dotted path. */
const UNSAFE_TOOL_ARG_PATH_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);

function hasOnlySafeToolArgPathSegments(path: string): boolean {
    return path.split('.').every((segment) => !UNSAFE_TOOL_ARG_PATH_SEGMENTS.has(segment));
}

const ToolArgPathSchema = z.string()
    .min(1)
    .max(256)
    .regex(
        /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/,
        'must be an argument name or a dotted path of argument names',
    )
    .refine(
        hasOnlySafeToolArgPathSegments,
        'must not contain __proto__, prototype or constructor path segments',
    );

const ToolArgsConfigSchema = z.unknown()
    .superRefine((value, context) => {
        if (typeof value !== 'object' || value === null || Array.isArray(value)) return;
        for (const path of Object.keys(value)) {
            if (hasOnlySafeToolArgPathSegments(path)) continue;
            context.addIssue({
                code: 'custom',
                path: [path],
                message: 'must not contain __proto__, prototype or constructor path segments',
            });
        }
    })
    .pipe(z.record(ToolArgPathSchema, ToolArgRuleSchema));

const ToolConfigSchema = z.object({
    args: ToolArgsConfigSchema.default({}),
}).strict();

const ToolConfigEntrySchema = z.record(z.string().min(1), ToolConfigSchema)
    .refine((entry) => Object.keys(entry).length === 1, 'tool config entries must configure exactly one tool');

const ToolEntrySchema = z.union([z.string().min(1), ToolConfigEntrySchema]);
const WorkflowCatalogNameSchema = z.string().regex(
    /^[a-z][a-z0-9-]{0,38}[a-z0-9]$/,
    'must be a workflow kebab-case name, 2-40 chars, [a-z0-9-]',
);
const WorkflowCatalogSchema = z.object({
    visible: z.array(WorkflowCatalogNameSchema).default([]),
}).strict();

const AgentMemoryPreparationQuerySchema = z.discriminatedUnion('source', [
    z.object({
        source: z.literal('currentMessage'),
    }).strict(),
    z.object({
        source: z.literal('static'),
        value: z.string().trim().min(1).max(1_000),
    }).strict(),
]);

const AgentMemoryPreparationLaneShape = {
    detail: z.enum(['title', 'summary']),
    entities: z.array(EntityNameSchema).min(1).max(50).optional(),
    limit: z.number().int().min(1).max(200).default(25),
} as const;

function validatePreparationLaneEntities(
    lane: Readonly<{entities?: readonly string[]}>,
    context: z.RefinementCtx,
): void {
    if (
        lane.entities !== undefined
        && new Set(lane.entities).size !== lane.entities.length
    ) {
        context.addIssue({
            code: 'custom',
            message: 'must not repeat an entity kind',
            path: ['entities'],
        });
    }
}

const AgentMemoryStandingPreparationSchema = z.object({
    ...AgentMemoryPreparationLaneShape,
    maxBytes: z.number().int().min(512).max(65_536).default(2_048),
}).strict().superRefine(validatePreparationLaneEntities);

const AgentMemoryTopicalPreparationSchema = z.object({
    ...AgentMemoryPreparationLaneShape,
    fallback: z.literal('user').optional(),
    maxBytes: z.number().int().min(512).max(65_536).default(4_096),
}).strict().superRefine(validatePreparationLaneEntities);

const AgentMemoryProjectionPreparationSchema = z.object({
    ...AgentMemoryPreparationLaneShape,
    maxBytes: z.number().int().min(512).max(65_536).default(1_024),
}).strict().superRefine(validatePreparationLaneEntities);

const AgentMemoryPreparationSchema = z.object({
    query: AgentMemoryPreparationQuerySchema,
    standing: AgentMemoryStandingPreparationSchema,
    topical: AgentMemoryTopicalPreparationSchema,
    projection: AgentMemoryProjectionPreparationSchema.optional(),
}).strict();

/**
 * Per-agent access to the current team's long-term memory. A missing block
 * denies every memory capability; an agent without memory tools is unaffected.
 */
const AgentMemorySchema = z.object({
    read: z.boolean(),
    write: z.boolean().default(false),
    forget: z.boolean().optional(),
    /**
     * Upper bound applied to importance requested by this agent. The write is
     * clamped rather than rejected so the policy remains deterministic even
     * when model output overshoots the agent's authority.
     */
    maxImportance: z.number().min(0).max(1).default(1),
    /**
     * Entity kinds this agent may touch at all. Omitted means every declared
     * entity. Memory serves several parts of the system, and this is what keeps
     * them isolated: a kind outside the list is invisible, not merely read-only.
     */
    entities: z.array(EntityNameSchema).min(1).optional(),
    /**
     * Whether this agent's completed turns feed automatic memory formation.
     *
     * Opt-in, and separate from `write`: writing memory when asked and having
     * memory written about you unasked are different powers. It replaces the
     * hardcoded "assistant only" rule that used to live in the run-completion
     * predicate, so a second conversational agent is a config change.
     */
    formation: z.boolean().optional(),
    /**
     * Query-driven memory preview rendered into each conversational turn.
     * Omitted preserves the legacy standing-memory block.
     */
    preparation: AgentMemoryPreparationSchema.optional(),
}).strict().superRefine((policy, context) => {
    if (policy.formation === true && !policy.write) {
        context.addIssue({
            code: 'custom',
            message: 'memory.formation requires memory.write=true',
            path: ['formation'],
        });
    }
    if (policy.entities !== undefined && new Set(policy.entities).size !== policy.entities.length) {
        context.addIssue({
            code: 'custom',
            message: 'must not repeat an entity kind',
            path: ['entities'],
        });
    }
    if (policy.entities !== undefined && policy.preparation !== undefined) {
        const allowed = new Set(policy.entities);
        for (const lane of ['standing', 'topical', 'projection'] as const) {
            for (const [index, entity] of (policy.preparation[lane]?.entities ?? []).entries()) {
                if (allowed.has(entity)) continue;
                context.addIssue({
                    code: 'custom',
                    message: `memory.preparation.${lane} entity "${entity}" must also appear in memory.entities`,
                    path: ['preparation', lane, 'entities', index],
                });
            }
        }
    }
    if (policy.write && !policy.read) {
        context.addIssue({
            code: 'custom',
            message: 'memory.write=true requires memory.read=true',
            path: ['write'],
        });
    }
    if (policy.forget === true && !policy.write) {
        context.addIssue({
            code: 'custom',
            message: 'memory.forget=true requires memory.write=true',
            path: ['forget'],
        });
    }
});

export const AGENT_CONFIG_SCHEMA_VERSION = 2;

export const AgentConfigSchema = z.object({
    schemaVersion: z.literal(AGENT_CONFIG_SCHEMA_VERSION),
    name: AgentNameSchema,
    identity: IdentitySchema,
    inputs: z.record(z.string(), FieldDeclSchema).default({}),
    outputs: z.record(z.string(), FieldDeclSchema).default({}),
    llm: AgentLlmSelectionSchema.optional(),
    runtime: RuntimeSchema,
    tools: z.array(ToolEntrySchema).default([]),
    requiredIntegrations: z.array(IntegrationProviderIdSchema).default([]),
    approvalOverrides: z.record(z.string(), ApprovalLevelSchema).default({}),
    delegation: DelegationSchema.optional(),
    memory: AgentMemorySchema.optional(),
    workflowCatalog: WorkflowCatalogSchema.optional(),
    sharedFields: z.array(z.string()).default([]),
}).strict();

export const AgentConfigArraySchema = z.array(AgentConfigSchema);

export type AgentConfig = z.infer<typeof AgentConfigSchema>;
export type AgentRuntime = AgentConfig['runtime'];
export type AgentFieldDecl = z.infer<typeof FieldDeclSchema>;
export type AgentDelegation = z.infer<typeof DelegationSchema>;
export type AgentRuntimeMount = z.infer<typeof AgentRuntimeMountSchema>;
export type StorageOwnerSelector = StorageOwner;
export type AgentToolEntry = z.infer<typeof ToolEntrySchema>;
export type AgentToolArgRule = z.infer<typeof ToolArgRuleSchema>;
export type AgentWorkflowCatalog = z.infer<typeof WorkflowCatalogSchema>;
export type AgentMemoryPolicy = z.infer<typeof AgentMemorySchema>;
export type AgentToolPolicy = {name: string; args: Record<string, AgentToolArgRule>};

export function parseAgentConfigs(value: unknown): AgentConfig[] {
    return AgentConfigArraySchema.parse(value);
}

export function agentToolNames(tools: readonly AgentToolEntry[]): string[] {
    return tools.map((tool) => typeof tool === 'string' ? tool : configuredToolName(tool));
}

export function agentToolPolicies(tools: readonly AgentToolEntry[]): AgentToolPolicy[] {
    const policies: AgentToolPolicy[] = [];
    for (const tool of tools) {
        if (typeof tool === 'string') continue;
        const name = configuredToolName(tool);
        const config = tool[name];
        if (Object.keys(config.args).length === 0) continue;
        policies.push({name, args: config.args});
    }
    return policies;
}

function configuredToolName(entry: Record<string, z.infer<typeof ToolConfigSchema>>): string {
    const name = Object.keys(entry)[0];
    if (!name) throw new Error('tool config entry must configure exactly one tool');
    return name;
}
