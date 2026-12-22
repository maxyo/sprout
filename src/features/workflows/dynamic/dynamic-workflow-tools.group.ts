import {Injectable} from '@nestjs/common';
import {z} from 'zod';
import type {McpToolContext} from '@sprout/sdk';
import {
    AgentConversationSessionService,
    WORKFLOW_MASTER_AGENT_NAME,
    workflowMasterConversationKey,
} from '../../agents/llm/sessions/agent-conversation-session.service';
import {Tool, ToolGroup} from '../../mcp/tools/tool-group';
import {Sha256DigestSchema} from '../engine/common';
import {
    DYNAMIC_WORKFLOW_CAPABILITY_SEARCH_LIMIT,
    DynamicWorkflowCapabilityCatalogService,
    DynamicWorkflowCapabilityOriginSchema,
    DynamicWorkflowCapabilitySectionSchema,
    GetDynamicWorkflowCapabilityInputSchema,
    SearchDynamicWorkflowCapabilitiesInputSchema,
    type GetDynamicWorkflowCapabilityInput,
    type SearchDynamicWorkflowCapabilitiesInput,
} from './dynamic-workflow-capability-catalog.service';
import {DynamicWorkflowValidationError} from './dynamic-workflow-compiler.service';
import {DynamicWorkflowDefinitionService} from './dynamic-workflow-definition.service';
import {
    DynamicWorkflowCapabilityKindSchema,
    DynamicWorkflowDefinitionIdSchema,
    DynamicWorkflowSourceSchema,
    type CreateDynamicWorkflowInput,
    type DynamicWorkflowDefinition,
    type ValidatedDynamicWorkflow,
} from './dynamic-workflow.contracts';

const DynamicWorkflowToolInputSchema = z.object({
    workflow: DynamicWorkflowSourceSchema.describe(
        'Complete bounded JSON DSL v3 definition. steps must be a non-empty object keyed by '
        + 'step id, and step bodies must not contain an id field.',
    ),
}).strict();

const DynamicWorkflowCapabilitySummarySchema = z.object({
    ref: z.string().trim().min(1).max(160),
    kind: DynamicWorkflowCapabilityKindSchema,
    id: z.string().trim().min(1).max(256),
    label: z.string().trim().min(1),
    summary: z.string().nullable(),
    descriptorDigest: Sha256DigestSchema,
    packageName: z.string().trim().min(1).max(214).nullable(),
    packageVersion: z.string().trim().min(1).max(128).nullable(),
    origin: DynamicWorkflowCapabilityOriginSchema,
    traits: z.object({
        effect: z.enum(['read', 'mutation']).nullable(),
        idempotent: z.boolean().nullable(),
        surfaces: z.array(z.enum(['agent', 'workflow'])).max(2),
        requiresConnection: z.boolean().nullable(),
        integrationIds: z.array(z.string().trim().min(1).max(128)).max(64),
        approvalFloor: z.enum(['none', 'normal', 'critical']).nullable(),
    }).strict(),
    schemas: z.object({
        input: z.lazy(() => DynamicWorkflowCapabilitySchemaSummarySchema).optional(),
        output: z.lazy(() => DynamicWorkflowCapabilitySchemaSummarySchema).optional(),
    }).strict(),
}).strict();

const DynamicWorkflowCapabilitySchemaSummarySchema = z.object({
    digest: Sha256DigestSchema,
    schemaId: z.string().nullable(),
    type: z.string().min(1).max(128),
    fieldCount: z.number().int().nonnegative(),
    requiredCount: z.number().int().nonnegative(),
    fields: z.array(z.object({
        name: z.string().min(1).max(256),
        type: z.string().min(1).max(128),
        required: z.boolean(),
        description: z.string().max(200).optional(),
    }).strict()).max(32),
    fieldsTruncated: z.boolean(),
}).strict();

const DynamicWorkflowCapabilitySearchMatchSchema = z.object({
    area: z.enum(['identity', 'inputSchema', 'outputSchema', 'uses']),
    path: z.string().max(1_024).optional(),
    excerpt: z.string().max(200),
}).strict();

function dynamicWorkflowCapabilityFacetSchema<T extends z.ZodType>(value: T) {
    return z.object({
        values: z.array(z.object({
            value,
            count: z.number().int().positive(),
        }).strict()).max(50),
        totalValues: z.number().int().nonnegative(),
        truncated: z.boolean(),
    }).strict();
}

const DynamicWorkflowCapabilityFacetsSchema = z.object({
    kinds: dynamicWorkflowCapabilityFacetSchema(DynamicWorkflowCapabilityKindSchema),
    origins: dynamicWorkflowCapabilityFacetSchema(DynamicWorkflowCapabilityOriginSchema),
    packageNames: dynamicWorkflowCapabilityFacetSchema(z.string().min(1).max(214)),
    integrationIds: dynamicWorkflowCapabilityFacetSchema(z.string().min(1).max(128)),
    effects: dynamicWorkflowCapabilityFacetSchema(z.enum(['read', 'mutation'])),
    surfaces: dynamicWorkflowCapabilityFacetSchema(z.enum(['agent', 'workflow'])),
    idempotent: dynamicWorkflowCapabilityFacetSchema(z.boolean()),
    requiresConnection: dynamicWorkflowCapabilityFacetSchema(z.boolean()),
    approvalFloors: dynamicWorkflowCapabilityFacetSchema(
        z.enum(['none', 'normal', 'critical']),
    ),
}).strict();

const SearchDynamicWorkflowCapabilitiesOutputSchema = z.object({
    capabilityDigest: Sha256DigestSchema,
    items: z.array(DynamicWorkflowCapabilitySummarySchema.extend({
        matches: z.array(DynamicWorkflowCapabilitySearchMatchSchema).max(16),
    }).strict())
        .max(DYNAMIC_WORKFLOW_CAPABILITY_SEARCH_LIMIT),
    facets: DynamicWorkflowCapabilityFacetsSchema,
    page: z.object({
        limit: z.number().int().positive().max(DYNAMIC_WORKFLOW_CAPABILITY_SEARCH_LIMIT),
        offset: z.number().int().nonnegative(),
        returned: z.number().int().nonnegative(),
        total: z.number().int().nonnegative(),
        hasMore: z.boolean(),
        nextCursorToken: z.string().nullable(),
    }).strict(),
    total: z.number().int().nonnegative(),
}).strict();

const GetDynamicWorkflowCapabilityOutputSchema = DynamicWorkflowCapabilitySummarySchema.extend({
    descriptor: z.record(z.string(), z.unknown()),
    availableSections: z.array(DynamicWorkflowCapabilitySectionSchema)
        .max(DynamicWorkflowCapabilitySectionSchema.options.length),
    pathValues: z.array(z.object({
        path: z.string().min(1).max(1_024),
        value: z.unknown(),
        valueDigest: Sha256DigestSchema,
        localRefHints: z.array(z.string().min(1).max(1_024)).max(16),
        localRefHintsTruncated: z.boolean(),
    }).strict()).max(32),
    projection: z.object({
        sections: z.array(DynamicWorkflowCapabilitySectionSchema)
            .max(DynamicWorkflowCapabilitySectionSchema.options.length),
        paths: z.array(z.string().min(1).max(1_024)).max(32),
        resultBytes: z.number().int().nonnegative(),
    }).strict(),
}).strict();

const DynamicWorkflowValidationIssueSchema = z.object({
    code: z.string().min(1),
    message: z.string().min(1),
    path: z.array(z.union([z.string(), z.number().int().nonnegative()])),
}).strict();

const DynamicWorkflowPublicDefinitionSchema = z.object({
    workflowName: z.string().min(1),
    description: z.string().nullable(),
    sourceDigest: Sha256DigestSchema,
    definitionDigest: Sha256DigestSchema,
    graphDigest: Sha256DigestSchema,
    capabilityDigest: Sha256DigestSchema,
    inputSchema: z.record(z.string(), z.unknown()),
    outputSchema: z.record(z.string(), z.unknown()),
}).strict();

const ValidateDynamicWorkflowOutputSchema = z.discriminatedUnion('valid', [
    DynamicWorkflowPublicDefinitionSchema.extend({
        valid: z.literal(true),
    }).strict(),
    z.object({
        valid: z.literal(false),
        errors: z.array(DynamicWorkflowValidationIssueSchema).min(1),
    }).strict(),
]);

const CreateDynamicWorkflowOutputSchema = z.discriminatedUnion('created', [
    DynamicWorkflowPublicDefinitionSchema.extend({
        created: z.literal(true),
        ref: z.object({
            type: z.literal('dynamic'),
            id: DynamicWorkflowDefinitionIdSchema,
        }).strict(),
    }).strict(),
    z.object({
        created: z.literal(false),
        errors: z.array(DynamicWorkflowValidationIssueSchema).min(1),
    }).strict(),
]);

const DYNAMIC_WORKFLOW_TOOL_VISIBILITY = {
    requiresUserContext: true,
    allowedAgents: [WORKFLOW_MASTER_AGENT_NAME],
} as const;

type DynamicWorkflowToolInput = z.infer<typeof DynamicWorkflowToolInputSchema>;
type ValidateDynamicWorkflowOutput = z.infer<typeof ValidateDynamicWorkflowOutputSchema>;
type CreateDynamicWorkflowOutput = z.infer<typeof CreateDynamicWorkflowOutputSchema>;
type DynamicWorkflowAuthor = Omit<CreateDynamicWorkflowInput, 'source'>;

@ToolGroup()
@Injectable()
export class DynamicWorkflowToolGroup {
    public constructor(
        private readonly capabilities: DynamicWorkflowCapabilityCatalogService,
        private readonly definitions: DynamicWorkflowDefinitionService,
        private readonly conversations: AgentConversationSessionService,
    ) {}

    @Tool({
        name: 'search_workflow_capabilities',
        description: 'Search the current authorized workflow capability catalog and return bounded secret-safe summaries with exact opaque refs.',
        input: SearchDynamicWorkflowCapabilitiesInputSchema,
        output: SearchDynamicWorkflowCapabilitiesOutputSchema,
        effect: 'read',
        idempotent: true,
        surfaces: ['agent'],
        annotations: {readOnlyHint: true},
        visibility: DYNAMIC_WORKFLOW_TOOL_VISIBILITY,
    })
    async searchWorkflowCapabilities(
        input: SearchDynamicWorkflowCapabilitiesInput,
        ctx: McpToolContext,
    ): Promise<z.infer<typeof SearchDynamicWorkflowCapabilitiesOutputSchema>> {
        const principal = principalFromAuthor(await this.resolveAuthor(ctx));
        return SearchDynamicWorkflowCapabilitiesOutputSchema.parse(
            await this.capabilities.search(input, principal),
        );
    }

    @Tool({
        name: 'get_workflow_capability',
        description: 'Inspect one exact capability ref from the current authorized catalog and return only its public secret-safe descriptor.',
        input: GetDynamicWorkflowCapabilityInputSchema,
        output: GetDynamicWorkflowCapabilityOutputSchema,
        effect: 'read',
        idempotent: true,
        surfaces: ['agent'],
        annotations: {readOnlyHint: true},
        visibility: DYNAMIC_WORKFLOW_TOOL_VISIBILITY,
    })
    async getWorkflowCapability(
        input: GetDynamicWorkflowCapabilityInput,
        ctx: McpToolContext,
    ): Promise<z.infer<typeof GetDynamicWorkflowCapabilityOutputSchema>> {
        const principal = principalFromAuthor(await this.resolveAuthor(ctx));
        return GetDynamicWorkflowCapabilityOutputSchema.parse(
            await this.capabilities.get(input, principal),
        );
    }

    @Tool({
        name: 'validate_dynamic_workflow',
        description: 'Validate one bounded JSON DSL v3 workflow against the current authorized catalog without persisting or executing it.',
        input: DynamicWorkflowToolInputSchema,
        output: ValidateDynamicWorkflowOutputSchema,
        effect: 'read',
        idempotent: true,
        surfaces: ['agent'],
        annotations: {readOnlyHint: true},
        visibility: DYNAMIC_WORKFLOW_TOOL_VISIBILITY,
    })
    async validateDynamicWorkflow(
        input: DynamicWorkflowToolInput,
        ctx: McpToolContext,
    ): Promise<ValidateDynamicWorkflowOutput> {
        const author = await this.resolveAuthor(ctx);
        try {
            const definition = await this.definitions.validate({
                ...author,
                source: input.workflow,
            });
            return ValidateDynamicWorkflowOutputSchema.parse({
                valid: true,
                ...publicDefinition(definition),
            });
        } catch (error) {
            if (!(error instanceof DynamicWorkflowValidationError)) throw error;
            return ValidateDynamicWorkflowOutputSchema.parse({
                valid: false,
                errors: [validationIssue(error)],
            });
        }
    }

    @Tool({
        name: 'create_dynamic_workflow',
        description: 'Revalidate and persist one immutable dynamic workflow definition for the active Workflow Master conversation without launching it.',
        input: DynamicWorkflowToolInputSchema,
        output: CreateDynamicWorkflowOutputSchema,
        effect: 'mutation',
        idempotent: true,
        approvalFloor: 'none',
        surfaces: ['agent'],
        annotations: {readOnlyHint: false},
        visibility: DYNAMIC_WORKFLOW_TOOL_VISIBILITY,
    })
    async createDynamicWorkflow(
        input: DynamicWorkflowToolInput,
        ctx: McpToolContext,
    ): Promise<CreateDynamicWorkflowOutput> {
        const author = await this.resolveAuthor(ctx);
        try {
            const definition = await this.definitions.create({
                ...author,
                source: input.workflow,
            });
            return CreateDynamicWorkflowOutputSchema.parse({
                created: true,
                ref: {type: 'dynamic', id: definition.id},
                ...publicDefinition(definition),
            });
        } catch (error) {
            if (!(error instanceof DynamicWorkflowValidationError)) throw error;
            return CreateDynamicWorkflowOutputSchema.parse({
                created: false,
                errors: [validationIssue(error)],
            });
        }
    }

    private async resolveAuthor(ctx: McpToolContext): Promise<DynamicWorkflowAuthor> {
        const principal = requireWorkflowMasterPrincipal(ctx);
        const binding = await this.conversations.assertBoundInvocation(
            workflowMasterConversationKey(principal.userId, principal.teamId),
            ctx.scopeId,
        );
        return {
            ownerUserId: principal.userId,
            ownerTeamId: principal.teamId,
            conversationBindingId: binding.id,
            conversationBindingRevision: binding.revision,
            authorAgentName: WORKFLOW_MASTER_AGENT_NAME,
        };
    }
}

function principalFromAuthor(author: DynamicWorkflowAuthor): Readonly<{
    userId: string;
    teamId: string | null;
}> {
    return {
        userId: author.ownerUserId,
        teamId: author.ownerTeamId,
    };
}

function requireWorkflowMasterPrincipal(ctx: McpToolContext): Readonly<{
    userId: string;
    teamId: string | null;
}> {
    if (ctx.agentName !== WORKFLOW_MASTER_AGENT_NAME) {
        throw new Error('Dynamic workflow authoring tools require Workflow Master context.');
    }
    if (!ctx.userId) {
        throw new Error('Dynamic workflow authoring tools require a user context.');
    }
    return {
        userId: ctx.userId,
        teamId: ctx.teamId ?? null,
    };
}

function publicDefinition(
    definition: ValidatedDynamicWorkflow | DynamicWorkflowDefinition,
): z.infer<typeof DynamicWorkflowPublicDefinitionSchema> {
    return DynamicWorkflowPublicDefinitionSchema.parse({
        workflowName: definition.workflowName,
        description: definition.description,
        sourceDigest: definition.sourceDigest,
        definitionDigest: definition.definitionDigest,
        graphDigest: definition.graphDigest,
        capabilityDigest: definition.capabilityDigest,
        inputSchema: definition.inputSchema,
        outputSchema: definition.outputSchema,
    });
}

function validationIssue(
    error: DynamicWorkflowValidationError,
): z.infer<typeof DynamicWorkflowValidationIssueSchema> {
    return DynamicWorkflowValidationIssueSchema.parse({
        code: error.code,
        message: error.message,
        path: error.path,
    });
}
