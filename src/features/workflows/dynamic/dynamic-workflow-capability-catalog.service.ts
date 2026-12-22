import {Injectable} from '@nestjs/common';
import {z} from 'zod';
import type {
    SproutIntegration,
    SproutTool,
} from '@sprout/sdk';
import {AgentConfigService} from '../../agent-configs/agent-config.service';
import {agentToolNames} from '../../agent-configs/schemas/agent-config.schema';
import {
    WorkflowCatalogAgentConfigSchema,
    type WorkflowCatalogAgentConfig,
} from '../engine/agent-llm-resolution';
import {stableSha256} from '../engine/common';
import {WorkflowToolIdSchema} from '../engine/dsl';
import {TeamModulePolicyService, type ModuleKind} from '../../modules';
import {
    WorkflowCatalogRegistryService,
    type ActiveWorkflowDefinition,
    type WorkflowCatalogItem,
    type WorkflowCatalogSnapshot,
} from '../catalog/workflow-catalog-registry.service';
import {
    PackageRuntimeRegistryService,
} from '../catalog/package-runtime-registry.service';
import type {
    LoadedPackageDescriptor,
    PackageModuleRegistries,
    PackageRuntimeBinding,
} from '../catalog/package-module-loader';
import {packageDescriptorIntegrationIds} from '../catalog/package-module-loader';
import {
    DynamicWorkflowCapabilityKindSchema,
    type DynamicWorkflowCapabilityKind,
} from './dynamic-workflow.contracts';
import {isDynamicWorkflowAuthorableAgent} from './dynamic-workflow-agent-policy';
import {
    WORKFLOW_ENGINE_TOOLS,
    resolveWorkflowEngineTool,
} from '../catalog/workflow-engine-tool-catalog';

export const DYNAMIC_WORKFLOW_CAPABILITY_SEARCH_LIMIT = 50;
const DYNAMIC_WORKFLOW_CAPABILITY_SCHEMA_SUMMARY_FIELDS = 32;
const DYNAMIC_WORKFLOW_CAPABILITY_FACET_VALUES = 50;
const DYNAMIC_WORKFLOW_CAPABILITY_PROJECTION_MAX_BYTES = 128 * 1024;
const DYNAMIC_WORKFLOW_CAPABILITY_PROJECTION_MAX_NODES = 4_096;

export const DynamicWorkflowCapabilityOriginSchema = z.enum([
    'package',
    'catalog',
    'agent',
    'engine',
]);

export const DynamicWorkflowCapabilitySectionSchema = z.enum([
    'capabilities',
    'assistantGuide',
    'inputSchema',
    'outputSchema',
    'steps',
    'limits',
    'runtimePolicy',
    'inputs',
    'outputs',
    'runtime',
    'requiredIntegrations',
    'tools',
    'uses',
]);

const DynamicWorkflowCapabilitySearchAreaSchema = z.enum([
    'identity',
    'inputSchema',
    'outputSchema',
    'uses',
]);

const DynamicWorkflowCapabilityDescriptorModeSchema = z.enum([
    'compact',
    'none',
]);

const DynamicWorkflowCapabilityApprovalFloorSchema = z.enum([
    'none',
    'normal',
    'critical',
]);

function nullFirstOptionalInput<T extends z.ZodType>(schema: T) {
    return z.union([z.null(), schema]).optional();
}

export const SearchDynamicWorkflowCapabilitiesInputSchema = z.object({
    query: nullFirstOptionalInput(z.string().trim().max(200)).describe(
        'Optional discovery text. Use null or omit for exact IDs; whitespace-separated tokens are ANDed across the selected searchIn areas.',
    ),
    searchIn: nullFirstOptionalInput(
        z.array(DynamicWorkflowCapabilitySearchAreaSchema)
            .min(1)
            .max(DynamicWorkflowCapabilitySearchAreaSchema.options.length),
    )
        .describe(
            'Areas searched by query only. "uses" finds catalog workflows by authorized direct recipe IDs and safe runtime features such as storage checkout or LSP. These are not get sections or RFC 6901 paths; use null or omit when query is absent.',
        ),
    kinds: nullFirstOptionalInput(
        z.array(DynamicWorkflowCapabilityKindSchema)
            .min(1)
            .max(DynamicWorkflowCapabilityKindSchema.options.length),
    )
        .describe(
            'Exact capability kinds. With ids, use null or omit unless user-supplied or descriptor-confirmed; every supplied filter is combined with AND.',
        ),
    origins: nullFirstOptionalInput(
        z.array(DynamicWorkflowCapabilityOriginSchema).min(1).max(4),
    )
        .describe(
            'Exact capability origins. With ids, use null or omit unless user-supplied or descriptor-confirmed.',
        ),
    ids: nullFirstOptionalInput(
        z.array(z.string().trim().min(1).max(256)).min(1).max(50),
    )
        .describe(
            'Exact literal capability IDs. For known IDs, start with ids alone and add only user-supplied or descriptor-confirmed filters; use null or omit when unused.',
        ),
    packageNames: nullFirstOptionalInput(
        z.array(z.string().trim().min(1).max(214)).min(1).max(20),
    )
        .describe(
            'Exact package names from capability metadata. Never infer a package name from an integration ID; use null or omit unless confirmed.',
        ),
    integrationIds: nullFirstOptionalInput(
        z.array(z.string().trim().min(1).max(128)).min(1).max(20),
    )
        .describe(
            'Exact integration IDs declared by a capability. They are not package names; use null or omit unless user-supplied or descriptor-confirmed.',
        ),
    integrationMatch: nullFirstOptionalInput(z.enum(['any', 'all'])).describe(
        'Whether any or all integrationIds must match. It has no filtering effect when integrationIds is omitted; use null or omit for the default any behavior.',
    ),
    inputFields: nullFirstOptionalInput(
        z.array(z.string().trim().min(1).max(256)).min(1).max(20),
    )
        .describe(
            'Top-level input field names that must all exist. Do not copy RFC 6901 get paths; use null or omit unless the names are confirmed.',
        ),
    outputFields: nullFirstOptionalInput(
        z.array(z.string().trim().min(1).max(256)).min(1).max(20),
    )
        .describe(
            'Top-level output field names that must all exist. Do not copy RFC 6901 get paths; use null or omit unless the names are confirmed.',
        ),
    effects: nullFirstOptionalInput(z.array(z.enum(['read', 'mutation'])).min(1).max(2)).describe(
        'Exact Tool effects. Use null or omit when irrelevant or not descriptor-confirmed.',
    ),
    surfaces: nullFirstOptionalInput(
        z.array(z.enum(['agent', 'workflow'])).min(1).max(2),
    ).describe('Required Tool invocation surfaces. Every supplied surface must be declared.'),
    idempotent: nullFirstOptionalInput(z.boolean()).describe(
        'Exact idempotency trait filter. Use null or omit when irrelevant or not descriptor-confirmed; false is an active filter.',
    ),
    requiresConnection: nullFirstOptionalInput(z.boolean()).describe(
        'Exact connection-requirement trait filter. Use null or omit when irrelevant or not descriptor-confirmed; false is an active filter.',
    ),
    approvalFloors: nullFirstOptionalInput(
        z.array(DynamicWorkflowCapabilityApprovalFloorSchema)
            .min(1)
            .max(3),
    )
        .describe(
            'Exact approval-floor trait values. Use null or omit when irrelevant or not descriptor-confirmed; never infer them from an ID.',
        ),
    cursorToken: nullFirstOptionalInput(z.string().trim().min(1).max(2_048)).describe(
        'Exact opaque page.nextCursorToken returned by a preceding page; use null or omit on the first page and never invent it.',
    ),
    includeMatches: nullFirstOptionalInput(z.boolean()).describe(
        'Whether matched items include search evidence excerpts. Use null or omit for the default true behavior; false keeps the same hits and pagination while returning empty matches arrays.',
    ),
    includeFacets: nullFirstOptionalInput(z.boolean()).describe(
        'Whether the response includes computed facet counts. Use null or omit for the default true behavior; false keeps the same hits and pagination while returning empty facet buckets.',
    ),
    limit: nullFirstOptionalInput(
        z.number().int().min(1).max(DYNAMIC_WORKFLOW_CAPABILITY_SEARCH_LIMIT),
    )
        .describe(
            'Maximum items returned for this page. It changes pagination only, not which capabilities match; use null or omit for the default page size.',
        ),
}).strict();

export type SearchDynamicWorkflowCapabilitiesInput = z.input<
    typeof SearchDynamicWorkflowCapabilitiesInputSchema
>;

export const GetDynamicWorkflowCapabilityInputSchema = z.object({
    ref: z.string().trim().min(1).max(160),
    sections: nullFirstOptionalInput(
        z.array(DynamicWorkflowCapabilitySectionSchema).min(1)
            .max(DynamicWorkflowCapabilitySectionSchema.options.length),
    ).describe(
        'Whole descriptor sections to include. Use null or omit when selecting only paths.',
    ),
    paths: nullFirstOptionalInput(
        z.array(z.string().min(1).max(1_024)).min(1).max(32),
    ).describe(
        'Exact RFC 6901 descriptor paths to project. Use null or omit when selecting only sections.',
    ),
    descriptorMode: nullFirstOptionalInput(DynamicWorkflowCapabilityDescriptorModeSchema).describe(
        'Descriptor payload mode. Use null or omit for the default compact descriptor; "none" returns an empty descriptor object and leaves only explicit sections or paths.',
    ),
    includePathRefHints: nullFirstOptionalInput(z.boolean()).describe(
        'Whether projected pathValues include local JSON Pointer $ref hints. Use null or omit for the default true behavior; false keeps the same projected values while returning empty hint lists.',
    ),
}).strict().superRefine((value, context) => {
    if (value.sections != null && new Set(value.sections).size !== value.sections.length) {
        context.addIssue({
            code: 'custom',
            message: 'sections must be unique',
            path: ['sections'],
        });
    }
    if (value.paths != null && new Set(value.paths).size !== value.paths.length) {
        context.addIssue({
            code: 'custom',
            message: 'paths must be unique',
            path: ['paths'],
        });
    }
});

export type GetDynamicWorkflowCapabilityInput = z.infer<
    typeof GetDynamicWorkflowCapabilityInputSchema
>;

export type DynamicWorkflowCapabilityPrincipal = Readonly<{
    userId: string;
    teamId: string | null;
}>;

export type DynamicWorkflowCapabilityOrigin = z.infer<
    typeof DynamicWorkflowCapabilityOriginSchema
>;

export type DynamicWorkflowCapabilityApprovalFloor = z.infer<
    typeof DynamicWorkflowCapabilityApprovalFloorSchema
>;

export type DynamicWorkflowCapabilitySchemaSummary = Readonly<{
    digest: string;
    schemaId: string | null;
    type: string;
    fieldCount: number;
    requiredCount: number;
    fields: readonly Readonly<{
        name: string;
        type: string;
        required: boolean;
        description?: string;
    }>[];
    fieldsTruncated: boolean;
}>;

type DynamicWorkflowCapabilitySchemaSearchIndex = Readonly<{
    schemaId: string | null;
    fields: readonly Readonly<{
        name: string;
        type: string;
        description?: string;
    }>[];
}>;

type DynamicWorkflowCapabilitySearchSchemas = Readonly<{
    input?: DynamicWorkflowCapabilitySchemaSearchIndex;
    output?: DynamicWorkflowCapabilitySchemaSearchIndex;
    uses?: readonly Readonly<{
        path: string;
        text: string;
        excerpt: string;
    }>[];
}>;

export type DynamicWorkflowCapabilityTraits = Readonly<{
    effect: 'read' | 'mutation' | null;
    idempotent: boolean | null;
    surfaces: readonly ('agent' | 'workflow')[];
    requiresConnection: boolean | null;
    integrationIds: readonly string[];
    approvalFloor: DynamicWorkflowCapabilityApprovalFloor | null;
}>;

export type DynamicWorkflowCapabilitySearchMatch = Readonly<{
    area: z.infer<typeof DynamicWorkflowCapabilitySearchAreaSchema>;
    path?: string;
    excerpt: string;
}>;

type DynamicWorkflowCapabilityFacet<T extends string | boolean> = Readonly<{
    values: readonly Readonly<{value: T; count: number}>[];
    totalValues: number;
    truncated: boolean;
}>;

export type DynamicWorkflowCapabilityFacets = Readonly<{
    kinds: DynamicWorkflowCapabilityFacet<DynamicWorkflowCapabilityKind>;
    origins: DynamicWorkflowCapabilityFacet<DynamicWorkflowCapabilityOrigin>;
    packageNames: DynamicWorkflowCapabilityFacet<string>;
    integrationIds: DynamicWorkflowCapabilityFacet<string>;
    effects: DynamicWorkflowCapabilityFacet<'read' | 'mutation'>;
    surfaces: DynamicWorkflowCapabilityFacet<'agent' | 'workflow'>;
    idempotent: DynamicWorkflowCapabilityFacet<boolean>;
    requiresConnection: DynamicWorkflowCapabilityFacet<boolean>;
    approvalFloors: DynamicWorkflowCapabilityFacet<DynamicWorkflowCapabilityApprovalFloor>;
}>;

export type DynamicWorkflowCapabilitySummary = Readonly<{
    ref: string;
    kind: DynamicWorkflowCapabilityKind;
    id: string;
    label: string;
    summary: string | null;
    descriptorDigest: string;
    packageName: string | null;
    packageVersion: string | null;
    origin: DynamicWorkflowCapabilityOrigin;
    traits: DynamicWorkflowCapabilityTraits;
    schemas: Readonly<{
        input?: DynamicWorkflowCapabilitySchemaSummary;
        output?: DynamicWorkflowCapabilitySchemaSummary;
    }>;
}>;

export type DynamicWorkflowCapabilityCatalogSnapshot = Readonly<{
    catalogSnapshotId: string;
    catalogSnapshotHash: string;
    packageActivationDigest: string;
    capabilityDigest: string;
    items: readonly DynamicWorkflowCapabilitySummary[];
    schemaSearchByRef: Readonly<Record<string, DynamicWorkflowCapabilitySearchSchemas>>;
}>;

export type DynamicWorkflowCapabilityDetail = DynamicWorkflowCapabilitySummary & Readonly<{
    descriptor: Readonly<Record<string, unknown>>;
    availableSections: readonly z.infer<typeof DynamicWorkflowCapabilitySectionSchema>[];
    pathValues: readonly Readonly<{
        path: string;
        value: unknown;
        valueDigest: string;
        localRefHints: readonly string[];
        localRefHintsTruncated: boolean;
    }>[];
    projection: Readonly<{
        sections: readonly z.infer<typeof DynamicWorkflowCapabilitySectionSchema>[];
        paths: readonly string[];
        resultBytes: number;
    }>;
}>;

export class DynamicWorkflowCapabilityCatalogError extends Error {
    public constructor(
        public readonly code:
            | 'catalog_unavailable'
            | 'capability_not_found'
            | 'stale_cursor'
            | 'cursor_query_mismatch'
            | 'invalid_cursor'
            | 'invalid_projection'
            | 'path_not_found'
            | 'projection_too_large',
        message: string,
    ) {
        super(message);
        this.name = 'DynamicWorkflowCapabilityCatalogError';
    }
}

@Injectable()
export class DynamicWorkflowCapabilityCatalogService {
    public constructor(
        private readonly catalog: WorkflowCatalogRegistryService,
        private readonly packages: PackageRuntimeRegistryService,
        private readonly agents: AgentConfigService,
        private readonly modules: TeamModulePolicyService,
    ) {}

    async snapshot(
        principal: DynamicWorkflowCapabilityPrincipal,
    ): Promise<DynamicWorkflowCapabilityCatalogSnapshot> {
        const activeCatalog = await this.requireActiveCatalog();
        const packageSnapshot = this.requirePackageSnapshot();
        const agents = this.authorableAgents();
        const workflows = await this.catalog.listActiveWorkflows();
        const items = this.collectItems(
            principal,
            activeCatalog,
            packageSnapshot,
            workflows,
            agents,
        );
        const workflowUsesByRef = await this.workflowUsesByRef(
            items,
            activeCatalog,
            workflows,
        );
        const schemaSearchByRef = capabilitySchemaSearchByRef(
            items,
            packageSnapshot,
            workflows,
            workflowUsesByRef,
        );
        await this.assertCatalogStable(
            activeCatalog,
            packageSnapshot.activationDigest,
            stableSha256(agents),
        );
        return Object.freeze({
            catalogSnapshotId: activeCatalog.id,
            catalogSnapshotHash: activeCatalog.catalogSnapshotHash,
            packageActivationDigest: packageSnapshot.activationDigest,
            capabilityDigest: capabilityDigest(items),
            items: Object.freeze(items),
            schemaSearchByRef,
        });
    }

    async search(
        input: SearchDynamicWorkflowCapabilitiesInput,
        principal: DynamicWorkflowCapabilityPrincipal,
    ): Promise<Readonly<{
        capabilityDigest: string;
        items: readonly (DynamicWorkflowCapabilitySummary & Readonly<{
            matches: readonly DynamicWorkflowCapabilitySearchMatch[];
        }>)[];
        facets: DynamicWorkflowCapabilityFacets;
        page: Readonly<{
            limit: number;
            offset: number;
            returned: number;
            total: number;
            hasMore: boolean;
            nextCursorToken: string | null;
        }>;
        total: number;
    }>> {
        const parsed = normalizeSearchInput(
            SearchDynamicWorkflowCapabilitiesInputSchema.parse(input),
        );
        const snapshot = await this.snapshot(principal);
        const filterDigest = searchFilterDigest(parsed);
        const principalDigest = stableSha256(principal);
        const offset = resolveSearchOffset(
            parsed.cursorToken,
            snapshot.capabilityDigest,
            filterDigest,
            principalDigest,
        );
        const queryTokens = (parsed.query?.toLocaleLowerCase().match(/\S+/gu) ?? []);
        const kinds = parsed.kinds === undefined
            ? null
            : new Set(parsed.kinds);
        const origins = parsed.origins === undefined ? null : new Set(parsed.origins);
        const ids = parsed.ids === undefined ? null : new Set(parsed.ids);
        const packageNames = parsed.packageNames === undefined
            ? null
            : new Set(parsed.packageNames);
        const integrationIds = parsed.integrationIds ?? [];
        const approvalFloors = parsed.approvalFloors === undefined
            ? null
            : new Set(parsed.approvalFloors);
        const matches = snapshot.items.flatMap((item) => {
            const schemaSearch = snapshot.schemaSearchByRef[item.ref] ?? {};
            if (kinds !== null && !kinds.has(item.kind)) return [];
            if (origins !== null && !origins.has(item.origin)) return [];
            if (ids !== null && !ids.has(item.id)) return [];
            if (packageNames !== null && !packageNames.has(item.packageName ?? '')) return [];
            if (
                parsed.effects !== undefined
                && (
                    item.traits.effect === null
                    || !parsed.effects.includes(item.traits.effect)
                )
            ) return [];
            if (
                parsed.surfaces !== undefined
                && !parsed.surfaces.every((surface) => item.traits.surfaces.includes(surface))
            ) return [];
            if (
                parsed.idempotent !== undefined
                && item.traits.idempotent !== parsed.idempotent
            ) return [];
            if (
                parsed.requiresConnection !== undefined
                && item.traits.requiresConnection !== parsed.requiresConnection
            ) return [];
            if (
                approvalFloors !== null
                && (
                    item.traits.approvalFloor === null
                    || !approvalFloors.has(item.traits.approvalFloor)
                )
            ) return [];
            if (integrationIds.length > 0) {
                const declared = new Set(item.traits.integrationIds);
                const integrationMatches = parsed.integrationMatch === 'all'
                    ? integrationIds.every((id) => declared.has(id))
                    : integrationIds.some((id) => declared.has(id));
                if (!integrationMatches) return [];
            }
            if (!schemaContainsFields(schemaSearch.input, parsed.inputFields)) return [];
            if (!schemaContainsFields(schemaSearch.output, parsed.outputFields)) return [];
            const queryMatches = capabilityQueryMatches(
                item,
                schemaSearch,
                queryTokens,
                parsed.searchIn,
            );
            if (queryTokens.length > 0 && queryMatches.length === 0) return [];
            return [{
                ...item,
                matches: Object.freeze(parsed.includeMatches ? queryMatches : []),
            }];
        });
        const items = matches.slice(offset, offset + parsed.limit);
        const nextOffset = offset + items.length;
        const hasMore = nextOffset < matches.length;
        const nextCursorToken = hasMore
            ? encodeSearchCursor({
                offset: nextOffset,
                capabilityDigest: snapshot.capabilityDigest,
                filterDigest,
                principalDigest,
            })
            : null;
        return Object.freeze({
            capabilityDigest: snapshot.capabilityDigest,
            items: Object.freeze(items),
            facets: parsed.includeFacets
                ? capabilityFacets(matches)
                : capabilityFacets([]),
            page: Object.freeze({
                limit: parsed.limit,
                offset,
                returned: items.length,
                total: matches.length,
                hasMore,
                nextCursorToken,
            }),
            total: matches.length,
        });
    }

    async get(
        input: GetDynamicWorkflowCapabilityInput,
        principal: DynamicWorkflowCapabilityPrincipal,
    ): Promise<DynamicWorkflowCapabilityDetail> {
        const parsed = GetDynamicWorkflowCapabilityInputSchema.parse(input);
        const {ref} = parsed;
        const activeCatalog = await this.requireActiveCatalog();
        const packageSnapshot = this.requirePackageSnapshot();
        const agents = this.authorableAgents();
        const workflows = await this.catalog.listActiveWorkflows();
        const items = this.collectItems(
            principal,
            activeCatalog,
            packageSnapshot,
            workflows,
            agents,
        );
        const item = items.find((candidate) => candidate.ref === ref);
        if (item === undefined) {
            throw new DynamicWorkflowCapabilityCatalogError(
                'capability_not_found',
                'Workflow capability was not found in the current authorized catalog.',
            );
        }
        const fullDescriptor = await this.readDescriptor(
            item,
            packageSnapshot,
            workflows,
            agents,
            items,
        );
        const availableSections = capabilitySections(item.kind, fullDescriptor);
        const selectedSections = [...(parsed.sections ?? [])].sort();
        for (const section of selectedSections) {
            if (availableSections.includes(section)) continue;
            throw new DynamicWorkflowCapabilityCatalogError(
                'invalid_projection',
                `Section "${section}" is unavailable for ${item.kind} capability "${item.id}".`,
            );
        }
        const descriptor: Record<string, unknown> = parsed.descriptorMode === 'none'
            ? {}
            : compactDescriptor(item, fullDescriptor);
        for (const section of selectedSections) {
            descriptor[section] = fullDescriptor[section];
        }
        const paths = [...(parsed.paths ?? [])].sort();
        const pathValues = paths.map((path) => projectDescriptorPath(
            fullDescriptor,
            availableSections,
            path,
            parsed.includePathRefHints ?? true,
        ));
        const projectionValue = {descriptor, pathValues};
        assertProjectionBounds(projectionValue);
        const resultBytes = Buffer.byteLength(JSON.stringify(projectionValue), 'utf8');
        const detail = Object.freeze({
            ...item,
            descriptor: Object.freeze(descriptor),
            availableSections: Object.freeze(availableSections),
            pathValues: Object.freeze(pathValues),
            projection: Object.freeze({
                sections: Object.freeze(selectedSections),
                paths: Object.freeze(paths),
                resultBytes,
            }),
        });
        await this.assertCatalogStable(
            activeCatalog,
            packageSnapshot.activationDigest,
            stableSha256(agents),
        );
        return detail;
    }

    isWorkflowAuthorized(
        principal: DynamicWorkflowCapabilityPrincipal,
        workflow: Readonly<{packageName: string; name: string}>,
    ): boolean {
        return this.isAllowed(
            principal,
            workflow.packageName,
            'workflow',
            workflow.name,
        );
    }

    private collectItems(
        principal: DynamicWorkflowCapabilityPrincipal,
        catalog: WorkflowCatalogSnapshot,
        packages: PackageModuleRegistries,
        workflows: readonly WorkflowCatalogItem[],
        agents: readonly WorkflowCatalogAgentConfig[],
    ): DynamicWorkflowCapabilitySummary[] {
        const items: DynamicWorkflowCapabilitySummary[] = [];
        for (const loaded of packages.integrations.values()) {
            if (!this.isAllowed(principal, loaded.packageName, 'integration', loaded.descriptor.id)) {
                continue;
            }
            items.push(summaryForPackageDescriptor(
                'integration',
                loaded,
                loaded.descriptor.label,
                `Integration ${loaded.descriptor.label}`,
                catalog,
                packages,
            ));
        }
        for (const loaded of packages.tools.values()) {
            assertCanonicalToolId(loaded.descriptor.id);
            if (!this.isAllowed(principal, loaded.packageName, 'tool', loaded.descriptor.id)) {
                continue;
            }
            items.push(summaryForPackageDescriptor(
                'tool',
                loaded,
                loaded.descriptor.id,
                loaded.descriptor.description ?? null,
                catalog,
                packages,
            ));
        }
        for (const runtime of WORKFLOW_ENGINE_TOOLS) {
            const descriptor = runtime.descriptor;
            items.push(Object.freeze({
                ref: capabilityRef(
                    'tool',
                    descriptor.id,
                    descriptor.descriptorDigest,
                    catalog.catalogSnapshotHash,
                    packages.activationDigest,
                ),
                kind: 'tool' as const,
                id: descriptor.id,
                label: descriptor.id,
                summary: descriptor.description,
                descriptorDigest: descriptor.descriptorDigest,
                packageName: null,
                packageVersion: null,
                origin: 'engine' as const,
                traits: Object.freeze({
                    effect: descriptor.effect,
                    idempotent: descriptor.idempotent,
                    surfaces: descriptor.surfaces,
                    requiresConnection: false,
                    integrationIds: Object.freeze([]),
                    approvalFloor: descriptor.approvalFloor,
                }),
                schemas: Object.freeze({
                    input: schemaSummary(runtime.input.jsonSchema),
                    output: schemaSummary(runtime.output.jsonSchema),
                }),
            }));
        }
        for (const workflow of workflows) {
            if (
                !workflow.entrypoint
                || workflow.catalogSnapshotId !== catalog.id
                || workflow.catalogSnapshotHash !== catalog.catalogSnapshotHash
            ) continue;
            if (!this.isAllowed(principal, workflow.packageName, 'workflow', workflow.name)) {
                continue;
            }
            items.push(summaryForCatalogWorkflow(
                workflow,
                catalog,
                packages.activationDigest,
            ));
        }
        for (const agent of agents) {
            const descriptorDigest = stableSha256(agent);
            const id = agent.name;
            items.push(Object.freeze({
                ref: capabilityRef(
                    'agent',
                    id,
                    descriptorDigest,
                    catalog.catalogSnapshotHash,
                    packages.activationDigest,
                ),
                kind: 'agent' as const,
                id,
                label: id,
                summary: agent.identity.description,
                descriptorDigest,
                packageName: null,
                packageVersion: null,
                origin: 'agent' as const,
                traits: agentCapabilityTraits(agent, packages),
                schemas: Object.freeze({}),
            }));
        }
        const sorted = items.sort(compareCapabilities);
        for (let index = 1; index < sorted.length; index += 1) {
            const previous = sorted[index - 1];
            const current = sorted[index];
            if (previous.kind !== current.kind || previous.id !== current.id) continue;
            throw new DynamicWorkflowCapabilityCatalogError(
                'catalog_unavailable',
                `Workflow capability "${current.kind}:${current.id}" has multiple authorities.`,
            );
        }
        return sorted;
    }

    private async readDescriptor(
        item: DynamicWorkflowCapabilitySummary,
        packages: PackageModuleRegistries,
        workflows: readonly WorkflowCatalogItem[],
        agents: readonly WorkflowCatalogAgentConfig[],
        authorizedItems: readonly DynamicWorkflowCapabilitySummary[],
    ): Promise<Readonly<Record<string, unknown>>> {
        switch (item.kind) {
            case 'integration': {
                const loaded = packages.integrations.get(item.id);
                if (loaded === undefined) break;
                return Object.freeze({
                    id: loaded.descriptor.id,
                    label: loaded.descriptor.label,
                    capabilities: loaded.descriptor.capabilities ?? {},
                    requiresConnection: true,
                });
            }
            case 'tool': {
                if (item.origin === 'engine') {
                    return engineToolDescriptor(item.id);
                }
                const loaded = packages.tools.get(item.id);
                if (loaded === undefined) break;
                return Object.freeze({
                    id: loaded.descriptor.id,
                    description: loaded.descriptor.description ?? null,
                    effect: loaded.descriptor.effect,
                    idempotent: loaded.descriptor.idempotent,
                    surfaces: Object.freeze([...loaded.descriptor.surfaces].sort()),
                    ...(loaded.descriptor.effect === 'read'
                        ? {}
                        : {approvalFloor: loaded.descriptor.approvalFloor}),
                    redaction: loaded.descriptor.redaction ?? null,
                    visibility: loaded.descriptor.visibility ?? null,
                    annotations: loaded.descriptor.annotations ?? null,
                    integrationIds: packageDescriptorIntegrationIds(
                        requiredOwningModule(packages, loaded.binding),
                        loaded.descriptor,
                    ),
                    inputSchema: requiredDescriptorSchema(loaded, 'input'),
                    outputSchema: requiredDescriptorSchema(loaded, 'output'),
                });
            }
            case 'workflow': {
                const selected = workflows.find((candidate) =>
                    candidate.entrypoint
                    && candidate.name === item.id
                    && candidate.graphDigest === item.descriptorDigest
                    && candidate.packageName === item.packageName
                    && candidate.packageVersion === item.packageVersion
                );
                if (selected === undefined) break;
                const workflow = await this.catalog.getWorkflowFromSnapshot(
                    selected.catalogSnapshotId,
                    selected.name,
                );
                if (
                    workflow === null
                    || !workflow.entrypoint
                    || workflow.graphDigest !== selected.graphDigest
                    || workflow.catalogSnapshotHash !== selected.catalogSnapshotHash
                ) break;
                return Object.freeze({
                    name: workflow.name,
                    description: workflow.description,
                    goal: workflow.goal,
                    assistantGuide: workflow.assistantGuide,
                    inputSchema: workflow.inputSchema,
                    outputSchema: workflow.outputSchema,
                    limits: workflow.compiledGraph.limits,
                    runtimePolicy: workflow.compiledGraph.runtimePolicy,
                    uses: workflowCapabilityUses(workflow, authorizedItems),
                    steps: workflow.compiledGraph.nodes.map((node) => Object.freeze({
                        id: node.id,
                        kind: node.kind,
                        dependencies: node.dependencies,
                        childWorkflowNames: node.childWorkflowNames,
                    })),
                    graphDigest: workflow.graphDigest,
                    catalogSnapshotId: workflow.catalogSnapshotId,
                    catalogSnapshotHash: workflow.catalogSnapshotHash,
                });
            }
            case 'agent': {
                const agent = agents.find((candidate) =>
                    candidate.name === item.id
                    && stableSha256(candidate) === item.descriptorDigest
                );
                if (agent === undefined) break;
                return Object.freeze({
                    name: agent.name,
                    description: agent.identity.description,
                    inputs: agent.inputs,
                    outputs: agent.outputs,
                    runtime: {
                        mode: agent.runtime.mode,
                        ...(agent.runtime.limits === undefined
                            ? {}
                            : {limits: agent.runtime.limits}),
                    },
                    requiredIntegrations: agent.requiredIntegrations,
                    tools: agentToolNames(agent.tools).sort().map((toolId) => {
                        const loaded = packages.tools.get(toolId);
                        if (loaded === undefined) {
                            return Object.freeze({
                                id: toolId,
                                effect: null,
                                idempotent: null,
                                surfaces: Object.freeze([]),
                                integrationIds: Object.freeze([]),
                                approvalFloor: null,
                            });
                        }
                        const integrationIds = packageDescriptorIntegrationIds(
                            requiredOwningModule(packages, loaded.binding),
                            loaded.descriptor,
                        );
                        return Object.freeze({
                            id: toolId,
                            effect: loaded.descriptor.effect,
                            idempotent: loaded.descriptor.idempotent,
                            surfaces: Object.freeze([...loaded.descriptor.surfaces].sort()),
                            integrationIds: Object.freeze([...integrationIds].sort()),
                            approvalFloor: (loaded.descriptor.effect === 'read')
                                ? null
                                : loaded.descriptor.approvalFloor,
                        });
                    }),
                    descriptorDigest: stableSha256(agent),
                });
            }
        }
        throw new DynamicWorkflowCapabilityCatalogError(
            'capability_not_found',
            'Workflow capability changed during inspection; search the catalog again.',
        );
    }

    private isAllowed(
        principal: DynamicWorkflowCapabilityPrincipal,
        moduleId: string,
        kind: ModuleKind,
        capability: string,
    ): boolean {
        return this.modules.checkAccess({
            moduleId,
            kind,
            capability,
            ...(principal.teamId === null ? {} : {teamId: principal.teamId}),
        }).ok;
    }

    private async workflowUsesByRef(
        items: readonly DynamicWorkflowCapabilitySummary[],
        catalog: WorkflowCatalogSnapshot,
        workflows: readonly WorkflowCatalogItem[],
    ): Promise<Readonly<Record<string, Readonly<Record<string, unknown>>>>> {
        const result: Record<string, Readonly<Record<string, unknown>>> = {};
        await Promise.all(items.filter(({kind}) => kind === 'workflow').map(async (item) => {
            const workflow = workflows.find((candidate) =>
                candidate.name === item.id
                && candidate.graphDigest === item.descriptorDigest
                && candidate.packageName === item.packageName
                && candidate.packageVersion === item.packageVersion
            );
            if (workflow === undefined) return;
            const definition = await this.catalog.getWorkflowFromSnapshot(
                catalog.id,
                workflow.name,
            );
            if (
                definition === null
                || definition.catalogSnapshotId !== catalog.id
                || definition.catalogSnapshotHash !== catalog.catalogSnapshotHash
                || definition.graphDigest !== item.descriptorDigest
            ) return;
            result[item.ref] = workflowCapabilityUses(definition, items);
        }));
        return Object.freeze(result);
    }

    private async requireActiveCatalog(): Promise<WorkflowCatalogSnapshot> {
        const snapshot = await this.catalog.getActiveSnapshot();
        if (snapshot !== null) return snapshot;
        throw new DynamicWorkflowCapabilityCatalogError(
            'catalog_unavailable',
            'The workflow catalog has no active snapshot.',
        );
    }

    private requirePackageSnapshot(): PackageModuleRegistries {
        const snapshot = this.packages.activeSnapshot();
        if (snapshot !== null) return snapshot;
        throw new DynamicWorkflowCapabilityCatalogError(
            'catalog_unavailable',
            'The package capability catalog has no active snapshot.',
        );
    }

    private authorableAgents(): WorkflowCatalogAgentConfig[] {
        return this.agents.listAll()
            .map((agent) => WorkflowCatalogAgentConfigSchema.parse(agent))
            .filter(isDynamicWorkflowAuthorableAgent)
            .sort((left, right) => left.name.localeCompare(right.name));
    }

    private async assertCatalogStable(
        catalog: WorkflowCatalogSnapshot,
        packageActivationDigest: string,
        agentCatalogDigest: string,
    ): Promise<void> {
        const current = await this.catalog.getActiveSnapshot();
        if (
            current?.id === catalog.id
            && current.catalogSnapshotHash === catalog.catalogSnapshotHash
            && this.packages.activationDigest() === packageActivationDigest
            && stableSha256(this.authorableAgents()) === agentCatalogDigest
        ) return;
        throw new DynamicWorkflowCapabilityCatalogError(
            'catalog_unavailable',
            'The authorized workflow capability catalog changed during inspection; retry.',
        );
    }
}

function summaryForPackageDescriptor(
    kind: 'integration' | 'tool',
    loaded: LoadedPackageDescriptor<
        SproutIntegration | SproutTool
    >,
    label: string,
    summary: string | null,
    catalog: WorkflowCatalogSnapshot,
    packages: PackageModuleRegistries,
): DynamicWorkflowCapabilitySummary {
    const packageActivationDigest = packages.activationDigest;
    const integrationIds = loaded.descriptor.kind === 'integration'
        ? [loaded.descriptor.id]
        : packageDescriptorIntegrationIds(
            requiredOwningModule(packages, loaded.binding),
            loaded.descriptor,
        );
    const inputSchema = loaded.descriptor.kind === 'integration'
        ? undefined
        : requiredDescriptorSchema(loaded, 'input');
    const outputSchema = loaded.descriptor.kind === 'integration'
        ? undefined
        : requiredDescriptorSchema(loaded, 'output');
    const effect = loaded.descriptor.kind === 'tool' ? loaded.descriptor.effect : null;
    const idempotent = loaded.descriptor.kind === 'tool'
        ? loaded.descriptor.idempotent
        : null;
    const approvalFloor = loaded.descriptor.kind === 'tool' && loaded.descriptor.effect === 'mutation'
            ? loaded.descriptor.approvalFloor
            : null;
    return Object.freeze({
        ref: capabilityRef(
            kind,
            loaded.descriptor.id,
            loaded.descriptorDigest,
            catalog.catalogSnapshotHash,
            packageActivationDigest,
        ),
        kind,
        id: loaded.descriptor.id,
        label,
        summary,
        descriptorDigest: loaded.descriptorDigest,
        packageName: loaded.packageName,
        packageVersion: loaded.packageVersion,
        origin: 'package' as const,
        traits: Object.freeze({
            effect,
            idempotent,
            surfaces: Object.freeze(loaded.descriptor.kind === 'tool'
                ? [...loaded.descriptor.surfaces].sort()
                : []),
            requiresConnection: loaded.descriptor.kind === 'integration'
                ? true
                : integrationIds.length > 0,
            integrationIds: Object.freeze([...integrationIds].sort()),
            approvalFloor,
        }),
        schemas: Object.freeze({
            ...(inputSchema === undefined ? {} : {input: schemaSummary(inputSchema)}),
            ...(outputSchema === undefined ? {} : {output: schemaSummary(outputSchema)}),
        }),
    });
}

function summaryForCatalogWorkflow(
    workflow: WorkflowCatalogItem,
    catalog: WorkflowCatalogSnapshot,
    packageActivationDigest: string,
): DynamicWorkflowCapabilitySummary {
    return Object.freeze({
        ref: capabilityRef(
            'workflow',
            workflow.name,
            workflow.graphDigest,
            catalog.catalogSnapshotHash,
            packageActivationDigest,
        ),
        kind: 'workflow' as const,
        id: workflow.name,
        label: workflow.name,
        summary: workflow.description ?? workflow.goal,
        descriptorDigest: workflow.graphDigest,
        packageName: workflow.packageName,
        packageVersion: workflow.packageVersion,
        origin: 'catalog' as const,
        traits: Object.freeze({
            effect: null,
            idempotent: null,
            surfaces: Object.freeze([]),
            requiresConnection: null,
            integrationIds: Object.freeze([]),
            approvalFloor: null,
        }),
        schemas: Object.freeze({
            input: schemaSummary(workflow.inputSchema),
            output: schemaSummary(workflow.outputSchema),
        }),
    });
}

function capabilitySchemaSearchByRef(
    items: readonly DynamicWorkflowCapabilitySummary[],
    packages: PackageModuleRegistries,
    workflows: readonly WorkflowCatalogItem[],
    workflowUsesByRef: Readonly<Partial<Record<string, Readonly<Record<string, unknown>>>>>,
): Readonly<Record<string, DynamicWorkflowCapabilitySearchSchemas>> {
    const result: Record<string, DynamicWorkflowCapabilitySearchSchemas> = {};
    for (const item of items) {
        const schemas = fullCapabilitySchemas(item, packages, workflows);
        const uses = workflowUsesByRef[item.ref];
        result[item.ref] = Object.freeze({
            ...(schemas.input === undefined
                ? {}
                : {input: schemaSearchIndex(schemas.input)}),
            ...(schemas.output === undefined
                ? {}
                : {output: schemaSearchIndex(schemas.output)}),
            ...(uses === undefined
                ? {}
                : {uses: workflowUsesSearchIndex(uses)}),
        });
    }
    return Object.freeze(result);
}

function workflowCapabilityUses(
    workflow: ActiveWorkflowDefinition,
    authorizedItems: readonly DynamicWorkflowCapabilitySummary[],
): Readonly<Record<string, unknown>> {
    const authorized = new Set(authorizedItems.map(({kind, id}) => `${kind}\0${id}`));
    const tools = new Set<string>();
    const childWorkflows = new Set<string>();
    const agentNames = new Set<string>();
    let complete = true;
    const addTool = (id: string): void => {
        if (authorized.has(`tool\0${id}`)) {
            tools.add(id);
        } else {
            complete = false;
        }
    };
    for (const node of workflow.compiledGraph.nodes) {
        if (node.kind === 'tool') {
            if (node.toolDescriptor === undefined) complete = false;
            else addTool(node.toolDescriptor.toolId);
        }
        if ('agent' in node.definition) agentNames.add(node.definition.agent);
        node.childWorkflowNames.forEach((name) => {
            if (authorized.has(`workflow\0${name}`)) {
                childWorkflows.add(name);
            } else {
                complete = false;
            }
        });
    }
    const agents = workflow.agents.filter(({name}) => agentNames.has(name))
        .sort((left, right) => left.name.localeCompare(right.name))
        .map((agent) => {
            const tools = agentToolNames(agent.tools).filter((id) => {
                const allowed = authorized.has(`tool\0${id}`);
                if (!allowed) complete = false;
                return allowed;
            }).sort();
            const requiredIntegrations = agent.requiredIntegrations.filter((id) => {
                const allowed = authorized.has(`integration\0${id}`);
                if (!allowed) complete = false;
                return allowed;
            }).sort();
            return Object.freeze({
                name: agent.name,
                tools: Object.freeze(tools),
                requiredIntegrations: Object.freeze(requiredIntegrations),
                runtime: Object.freeze({
                    mode: agent.runtime.mode,
                    mcplsEnabled: agent.runtime.mode === 'agent'
                        ? agent.runtime.mcplsEnabled
                        : false,
                    cwd: agent.runtime.mode === 'agent' ? agent.runtime.cwd : null,
                    mounts: Object.freeze((agent.runtime.mode === 'agent'
                        ? agent.runtime.mounts
                        : []).map((mount) => Object.freeze({
                        name: mount.name,
                        target: mount.target,
                        access: mount.access,
                    })).sort((left, right) =>
                        left.target.localeCompare(right.target)
                        || left.name.localeCompare(right.name)
                    )),
                }),
            });
        });
    if (agents.length !== agentNames.size) complete = false;
    const features = new Set<string>();
    if (tools.has('storage_checkout')) features.add('storage-checkout');
    for (const agent of agents) {
        if (agent.runtime.mode === 'agent') features.add('managed-runtime');
        if (agent.runtime.mcplsEnabled) features.add('mcpls');
        if (agent.runtime.mounts.length > 0) features.add('storage-mount');
    }
    return Object.freeze({
        complete,
        tools: Object.freeze([...tools].sort()),
        childWorkflows: Object.freeze([...childWorkflows].sort()),
        agents: Object.freeze(agents),
        features: Object.freeze([...features].sort()),
    });
}

function workflowUsesSearchIndex(
    uses: Readonly<Record<string, unknown>>,
): readonly Readonly<{path: string; text: string; excerpt: string}>[] {
    const entries: Array<Readonly<{path: string; text: string; excerpt: string}>> = [];
    const visit = (value: unknown, path: string): void => {
        if (typeof value === 'string') {
            entries.push(Object.freeze({
                path,
                text: value.toLocaleLowerCase(),
                excerpt: boundedExcerpt(value),
            }));
            return;
        }
        if (typeof value === 'boolean') {
            const text = value && path.endsWith('/mcplsEnabled')
                ? 'mcpls lsp language server semantic navigation'
                : String(value);
            entries.push(Object.freeze({
                path,
                text,
                excerpt: boundedExcerpt(text),
            }));
            return;
        }
        if (Array.isArray(value)) {
            for (const [index, item] of value.entries()) visit(item, `${path}/${index}`);
            return;
        }
        if (!isRecord(value)) return;
        for (const [key, item] of Object.entries(value)
            .sort(([left], [right]) => left.localeCompare(right))) {
            visit(item, `${path}/${escapeJsonPointerToken(key)}`);
        }
    };
    visit(uses, '/uses');
    return Object.freeze(entries);
}

function fullCapabilitySchemas(
    item: DynamicWorkflowCapabilitySummary,
    packages: PackageModuleRegistries,
    workflows: readonly WorkflowCatalogItem[],
): Readonly<{
    input?: Readonly<Record<string, unknown>>;
    output?: Readonly<Record<string, unknown>>;
}> {
    if (item.kind === 'tool') {
        if (item.origin === 'engine') return engineToolSchemas(item.id);
        const loaded = packages.tools.get(item.id);
        return loaded === undefined
            ? {}
            : {
                input: requiredDescriptorSchema(loaded, 'input'),
                output: requiredDescriptorSchema(loaded, 'output'),
            };
    }
    if (item.kind === 'workflow') {
        const workflow = workflows.find((candidate) =>
            candidate.entrypoint
            && candidate.name === item.id
            && candidate.graphDigest === item.descriptorDigest
            && candidate.packageName === item.packageName
            && candidate.packageVersion === item.packageVersion
        );
        return workflow === undefined
            ? {}
            : {input: workflow.inputSchema, output: workflow.outputSchema};
    }
    return {};
}

function schemaSearchIndex(
    schema: Readonly<Record<string, unknown>>,
): DynamicWorkflowCapabilitySchemaSearchIndex {
    const properties = isRecord(schema.properties) ? schema.properties : {};
    return Object.freeze({
        schemaId: typeof schema.$id === 'string' ? schema.$id : null,
        fields: Object.freeze(Object.entries(properties)
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([name, property]) => {
                const propertySchema = isRecord(property) ? property : {};
                const description = typeof propertySchema.description === 'string'
                    ? propertySchema.description
                    : undefined;
                return Object.freeze({
                    name,
                    type: jsonSchemaType(propertySchema),
                    ...(description === undefined ? {} : {description}),
                });
            })),
    });
}

function capabilityRef(
    kind: DynamicWorkflowCapabilityKind,
    id: string,
    descriptorDigest: string,
    catalogSnapshotHash: string,
    packageActivationDigest: string,
): string {
    const digest = stableSha256({
        kind,
        id,
        descriptorDigest,
        catalogSnapshotHash,
        packageActivationDigest,
    });
    return `workflow-capability:v2:${kind}:${digest.slice('sha256:'.length)}`;
}

function requiredDescriptorSchema(
    loaded: LoadedPackageDescriptor,
    slot: 'input' | 'output',
): Readonly<Record<string, unknown>> {
    const schema = loaded.schemas[slot];
    return schema.jsonSchema;
}

function requiredOwningModule(
    packages: PackageModuleRegistries,
    binding: PackageRuntimeBinding,
) {
    const module = packages.modules.find((candidate) =>
        candidate.packageName === binding.packageName
        && candidate.packageVersion === binding.packageVersion
        && candidate.artifactDigest === binding.artifactDigest
    );
    if (module !== undefined) return module;
    throw new DynamicWorkflowCapabilityCatalogError(
        'catalog_unavailable',
        `Package module for capability "${binding.id}" is unavailable.`,
    );
}

function requiredEngineTool(id: string) {
    const runtime = resolveWorkflowEngineTool(id);
    if (runtime !== null) return runtime;
    throw new DynamicWorkflowCapabilityCatalogError(
        'capability_not_found',
        `Engine workflow Tool "${id}" is unavailable.`,
    );
}

function engineToolDescriptor(id: string): Readonly<Record<string, unknown>> {
    const runtime = requiredEngineTool(id);
    return Object.freeze({
        id: runtime.descriptor.id,
        description: runtime.descriptor.description,
        effect: runtime.descriptor.effect,
        idempotent: runtime.descriptor.idempotent,
        surfaces: runtime.descriptor.surfaces,
        ...(runtime.descriptor.approvalFloor === null
            ? {}
            : {approvalFloor: runtime.descriptor.approvalFloor}),
        integrationIds: Object.freeze([]),
        visibility: null,
        redaction: null,
        audit: null,
        annotations: null,
        inputSchema: runtime.input.jsonSchema,
        outputSchema: runtime.output.jsonSchema,
        descriptorDigest: runtime.descriptor.descriptorDigest,
    });
}

function engineToolSchemas(id: string): Readonly<{
    input: Readonly<Record<string, unknown>>;
    output: Readonly<Record<string, unknown>>;
}> {
    const runtime = requiredEngineTool(id);
    return {input: runtime.input.jsonSchema, output: runtime.output.jsonSchema};
}

function assertCanonicalToolId(id: string): void {
    if (WorkflowToolIdSchema.safeParse(id).success) return;
    throw new DynamicWorkflowCapabilityCatalogError(
        'catalog_unavailable',
        `Workflow Tool id "${id}" must use lowercase snake_case.`,
    );
}

function compareCapabilities(
    left: DynamicWorkflowCapabilitySummary,
    right: DynamicWorkflowCapabilitySummary,
): number {
    return left.kind.localeCompare(right.kind)
        || left.id.localeCompare(right.id)
        || (left.packageName ?? '').localeCompare(right.packageName ?? '');
}

type ParsedCapabilitySearchInput = z.output<
    typeof SearchDynamicWorkflowCapabilitiesInputSchema
>;

type NormalizedCapabilitySearchInput = Readonly<{
    query: string | undefined;
    searchIn: readonly z.infer<typeof DynamicWorkflowCapabilitySearchAreaSchema>[];
    kinds: readonly z.infer<typeof DynamicWorkflowCapabilityKindSchema>[] | undefined;
    origins: readonly z.infer<typeof DynamicWorkflowCapabilityOriginSchema>[] | undefined;
    ids: readonly string[] | undefined;
    packageNames: readonly string[] | undefined;
    integrationIds: readonly string[] | undefined;
    integrationMatch: 'any' | 'all';
    inputFields: readonly string[] | undefined;
    outputFields: readonly string[] | undefined;
    effects: readonly ('read' | 'mutation')[] | undefined;
    surfaces: readonly ('agent' | 'workflow')[] | undefined;
    idempotent: boolean | undefined;
    requiresConnection: boolean | undefined;
    approvalFloors:
        | readonly z.infer<typeof DynamicWorkflowCapabilityApprovalFloorSchema>[]
        | undefined;
    cursorToken: string | undefined;
    includeMatches: boolean;
    includeFacets: boolean;
    limit: number;
}>;

const DynamicWorkflowCapabilitySearchCursorSchema = z.object({
    version: z.literal(2),
    offset: z.number().int().nonnegative(),
    capabilityDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    filterDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    principalDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
}).strict();

type DynamicWorkflowCapabilitySearchCursor = z.infer<
    typeof DynamicWorkflowCapabilitySearchCursorSchema
>;

function capabilityDigest(items: readonly DynamicWorkflowCapabilitySummary[]): string {
    return stableSha256(items.map((item) => ({
        ref: item.ref,
        kind: item.kind,
        id: item.id,
        descriptorDigest: item.descriptorDigest,
        packageName: item.packageName,
        packageVersion: item.packageVersion,
        origin: item.origin,
    })));
}

function searchFilterDigest(input: NormalizedCapabilitySearchInput): string {
    return stableSha256({
        query: input.query?.toLocaleLowerCase().match(/\S+/gu)?.join(' ') ?? null,
        searchIn: canonicalStrings(input.searchIn),
        kinds: canonicalStrings(input.kinds ?? []),
        origins: canonicalStrings(input.origins ?? []),
        ids: canonicalStrings(input.ids ?? []),
        packageNames: canonicalStrings(input.packageNames ?? []),
        integrationIds: canonicalStrings(input.integrationIds ?? []),
        integrationMatch: input.integrationMatch,
        inputFields: canonicalStrings(input.inputFields ?? []),
        outputFields: canonicalStrings(input.outputFields ?? []),
        effects: canonicalStrings(input.effects ?? []),
        surfaces: canonicalStrings(input.surfaces ?? []),
        idempotent: input.idempotent ?? null,
        requiresConnection: input.requiresConnection ?? null,
        approvalFloors: canonicalStrings(input.approvalFloors ?? []),
    });
}

function normalizeSearchInput(
    input: ParsedCapabilitySearchInput,
): NormalizedCapabilitySearchInput {
    return Object.freeze({
        query: input.query ?? undefined,
        searchIn: input.searchIn ?? [...DynamicWorkflowCapabilitySearchAreaSchema.options],
        kinds: input.kinds ?? undefined,
        origins: input.origins ?? undefined,
        ids: input.ids ?? undefined,
        packageNames: input.packageNames ?? undefined,
        integrationIds: input.integrationIds ?? undefined,
        integrationMatch: input.integrationMatch ?? 'any',
        inputFields: input.inputFields ?? undefined,
        outputFields: input.outputFields ?? undefined,
        effects: input.effects ?? undefined,
        surfaces: input.surfaces ?? undefined,
        idempotent: input.idempotent ?? undefined,
        requiresConnection: input.requiresConnection ?? undefined,
        approvalFloors: input.approvalFloors ?? undefined,
        cursorToken: input.cursorToken ?? undefined,
        includeMatches: input.includeMatches ?? true,
        includeFacets: input.includeFacets ?? true,
        limit: input.limit ?? 20,
    });
}

function canonicalStrings(values: readonly string[]): string[] {
    return [...new Set(values)].sort((left, right) => left.localeCompare(right));
}

function encodeSearchCursor(
    input: Omit<DynamicWorkflowCapabilitySearchCursor, 'version'>,
): string {
    return Buffer.from(JSON.stringify({version: 2, ...input}), 'utf8').toString('base64url');
}

function decodeSearchCursor(
    encoded: string,
    capabilityDigestValue: string,
    filterDigest: string,
    principalDigest: string,
): number {
    let cursor: DynamicWorkflowCapabilitySearchCursor;
    try {
        const decoded: unknown = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
        if (isRecord(decoded) && decoded.version === 1) {
            throw new DynamicWorkflowCapabilityCatalogError(
                'stale_cursor',
                'Workflow capability cursor uses the retired capability model; restart the search.',
            );
        }
        cursor = DynamicWorkflowCapabilitySearchCursorSchema.parse(decoded);
    } catch (error) {
        if (error instanceof DynamicWorkflowCapabilityCatalogError) throw error;
        throw new DynamicWorkflowCapabilityCatalogError(
            'invalid_cursor',
            'Workflow capability search cursor is malformed.',
        );
    }
    if (cursor.capabilityDigest !== capabilityDigestValue) {
        throw new DynamicWorkflowCapabilityCatalogError(
            'stale_cursor',
            'Workflow capability catalog changed; restart the search without a cursor.',
        );
    }
    if (
        cursor.filterDigest !== filterDigest
        || cursor.principalDigest !== principalDigest
    ) {
        throw new DynamicWorkflowCapabilityCatalogError(
            'cursor_query_mismatch',
            'Workflow capability search cursor belongs to another query or principal.',
        );
    }
    return cursor.offset;
}

function resolveSearchOffset(
    cursorToken: string | undefined,
    capabilityDigestValue: string,
    filterDigest: string,
    principalDigest: string,
): number {
    if (cursorToken === undefined) return 0;
    return decodeSearchCursor(
        cursorToken,
        capabilityDigestValue,
        filterDigest,
        principalDigest,
    );
}

function schemaContainsFields(
    schema: DynamicWorkflowCapabilitySchemaSearchIndex | undefined,
    fields: readonly string[] | undefined,
): boolean {
    if (fields === undefined) return true;
    if (schema === undefined) return false;
    const available = new Set(schema.fields.map((field) => field.name));
    return fields.every((field) => available.has(field));
}

function capabilityQueryMatches(
    item: DynamicWorkflowCapabilitySummary,
    schemas: DynamicWorkflowCapabilitySearchSchemas,
    queryTokens: readonly string[],
    searchIn: readonly z.infer<typeof DynamicWorkflowCapabilitySearchAreaSchema>[],
): DynamicWorkflowCapabilitySearchMatch[] {
    if (queryTokens.length === 0) return [];
    const areas = new Set(searchIn);
    const entries: Array<Readonly<{
        area: z.infer<typeof DynamicWorkflowCapabilitySearchAreaSchema>;
        path?: string;
        text: string;
        excerpt: string;
    }>> = [];
    if (areas.has('identity')) {
        const identity = [
            item.id,
            item.label,
            item.summary ?? '',
            item.kind,
            item.origin,
            item.packageName ?? '',
            ...item.traits.integrationIds,
        ].join(' ');
        entries.push({
            area: 'identity',
            text: identity.toLocaleLowerCase(),
            excerpt: boundedExcerpt(identity),
        });
    }
    for (const area of ['inputSchema', 'outputSchema'] as const) {
        if (!areas.has(area)) continue;
        const schema = area === 'inputSchema' ? schemas.input : schemas.output;
        if (schema === undefined) continue;
        if (schema.schemaId !== null) {
            entries.push({
                area,
                path: '/$id',
                text: schema.schemaId.toLocaleLowerCase(),
                excerpt: boundedExcerpt(schema.schemaId),
            });
        }
        for (const field of schema.fields) {
            const text = [field.name, field.type, field.description ?? ''].join(' ');
            entries.push({
                area,
                path: `/properties/${escapeJsonPointerToken(field.name)}`,
                text: text.toLocaleLowerCase(),
                excerpt: boundedExcerpt(text),
            });
        }
    }
    if (areas.has('uses')) {
        for (const use of schemas.uses ?? []) {
            entries.push({
                area: 'uses',
                path: use.path,
                text: use.text,
                excerpt: use.excerpt,
            });
        }
    }
    const selected: DynamicWorkflowCapabilitySearchMatch[] = [];
    for (const token of queryTokens) {
        const entry = entries.find((candidate) => candidate.text.includes(token));
        if (entry === undefined) return [];
        if (selected.some((match) =>
            match.area === entry.area && match.path === entry.path
        )) continue;
        if (selected.length < 16) {
            selected.push(Object.freeze({
                area: entry.area,
                ...(entry.path === undefined ? {} : {path: entry.path}),
                excerpt: entry.excerpt,
            }));
        }
    }
    return selected;
}

function boundedExcerpt(value: string): string {
    const normalized = value.trim().replace(/\s+/gu, ' ');
    return normalized.length <= 200 ? normalized : `${normalized.slice(0, 197)}...`;
}

function capabilityFacets(
    items: readonly DynamicWorkflowCapabilitySummary[],
): DynamicWorkflowCapabilityFacets {
    return Object.freeze({
        kinds: capabilityFacet(items.map((item) => item.kind)),
        origins: capabilityFacet(items.map((item) => item.origin)),
        packageNames: capabilityFacet(items.flatMap((item) =>
            item.packageName === null ? [] : [item.packageName]
        )),
        integrationIds: capabilityFacet(items.flatMap((item) =>
            [...new Set(item.traits.integrationIds)]
        )),
        effects: capabilityFacet(items.flatMap((item) =>
            item.traits.effect === null ? [] : [item.traits.effect]
        )),
        surfaces: capabilityFacet(items.flatMap((item) =>
            item.traits.surfaces
        )),
        idempotent: capabilityFacet(items.flatMap((item) =>
            item.traits.idempotent === null ? [] : [item.traits.idempotent]
        )),
        requiresConnection: capabilityFacet(items.flatMap((item) =>
            item.traits.requiresConnection === null ? [] : [item.traits.requiresConnection]
        )),
        approvalFloors: capabilityFacet(items.flatMap((item) =>
            item.traits.approvalFloor === null ? [] : [item.traits.approvalFloor]
        )),
    });
}

function capabilityFacet<T extends string | boolean>(
    values: readonly T[],
): DynamicWorkflowCapabilityFacet<T> {
    const counts = new Map<T, number>();
    for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
    const all = [...counts.entries()]
        .sort((left, right) =>
            right[1] - left[1]
            || String(left[0]).localeCompare(String(right[0]))
        );
    const selected = all.slice(0, DYNAMIC_WORKFLOW_CAPABILITY_FACET_VALUES);
    return Object.freeze({
        values: Object.freeze(selected.map(([value, count]) => Object.freeze({value, count}))),
        totalValues: all.length,
        truncated: selected.length < all.length,
    });
}

function schemaSummary(
    schema: Readonly<Record<string, unknown>>,
): DynamicWorkflowCapabilitySchemaSummary {
    const properties = isRecord(schema.properties) ? schema.properties : {};
    const required = new Set(
        Array.isArray(schema.required)
            ? schema.required.filter((value): value is string => typeof value === 'string')
            : [],
    );
    const allFields = Object.entries(properties)
        .sort(([left], [right]) => left.localeCompare(right));
    const selected = allFields.slice(0, DYNAMIC_WORKFLOW_CAPABILITY_SCHEMA_SUMMARY_FIELDS);
    return Object.freeze({
        digest: stableSha256(schema),
        schemaId: typeof schema.$id === 'string' ? schema.$id : null,
        type: jsonSchemaType(schema),
        fieldCount: allFields.length,
        requiredCount: allFields.filter(([name]) => required.has(name)).length,
        fields: Object.freeze(selected.map(([name, property]) => {
            const propertySchema = isRecord(property) ? property : {};
            const description = typeof propertySchema.description === 'string'
                ? boundedExcerpt(propertySchema.description)
                : undefined;
            return Object.freeze({
                name,
                type: jsonSchemaType(propertySchema),
                required: required.has(name),
                ...(description === undefined || description.length === 0
                    ? {}
                    : {description}),
            });
        })),
        fieldsTruncated: selected.length < allFields.length,
    });
}

function jsonSchemaType(schema: Readonly<Record<string, unknown>>): string {
    if (typeof schema.type === 'string') return schema.type;
    if (Array.isArray(schema.type) && schema.type.every((value) => typeof value === 'string')) {
        return schema.type.join('|');
    }
    if (typeof schema.$ref === 'string') return '$ref';
    if (Array.isArray(schema.enum)) return 'enum';
    if (schema.const !== undefined) return 'const';
    return 'unknown';
}

function agentCapabilityTraits(
    agent: WorkflowCatalogAgentConfig,
    packages: PackageModuleRegistries,
): DynamicWorkflowCapabilityTraits {
    const integrationIds = new Set(agent.requiredIntegrations);
    const approvalFloors: DynamicWorkflowCapabilityApprovalFloor[] = [];
    for (const toolId of agentToolNames(agent.tools)) {
        const loaded = packages.tools.get(toolId);
        if (loaded === undefined || !loaded.descriptor.surfaces.includes('agent')) continue;
        for (const integrationId of packageDescriptorIntegrationIds(
            requiredOwningModule(packages, loaded.binding),
            loaded.descriptor,
        )) integrationIds.add(integrationId);
        if (!(loaded.descriptor.effect === 'read')) {
            approvalFloors.push(
                agent.approvalOverrides[toolId] ?? loaded.descriptor.approvalFloor,
            );
        }
    }
    return Object.freeze({
        effect: null,
        idempotent: null,
        surfaces: Object.freeze([]),
        requiresConnection: integrationIds.size > 0,
        integrationIds: Object.freeze([...integrationIds].sort()),
        approvalFloor: strongestApprovalFloor(approvalFloors),
    });
}

function strongestApprovalFloor(
    floors: readonly DynamicWorkflowCapabilityApprovalFloor[],
): DynamicWorkflowCapabilityApprovalFloor | null {
    if (floors.includes('critical')) return 'critical';
    if (floors.includes('normal')) return 'normal';
    if (floors.includes('none')) return 'none';
    return null;
}

function capabilitySections(
    kind: DynamicWorkflowCapabilityKind,
    descriptor: Readonly<Record<string, unknown>>,
): z.infer<typeof DynamicWorkflowCapabilitySectionSchema>[] {
    const byKind: Readonly<Record<DynamicWorkflowCapabilityKind, readonly string[]>> = {
        integration: ['capabilities'],
        tool: ['inputSchema', 'outputSchema'],
        workflow: [
            'assistantGuide',
            'inputSchema',
            'outputSchema',
            'steps',
            'uses',
            'limits',
            'runtimePolicy',
        ],
        agent: ['inputs', 'outputs', 'runtime', 'requiredIntegrations', 'tools'],
    };
    return byKind[kind]
        .filter((section) =>
            Object.prototype.hasOwnProperty.call(descriptor, section)
            && descriptor[section] !== undefined
        )
        .map((section) => DynamicWorkflowCapabilitySectionSchema.parse(section))
        .sort((left, right) => left.localeCompare(right));
}

function compactDescriptor(
    item: DynamicWorkflowCapabilitySummary,
    descriptor: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
    const compact: Record<string, unknown> = {
        id: item.id,
        origin: item.origin,
        traits: item.traits,
        schemas: item.schemas,
    };
    const compactKeys = [
        'name',
        'label',
        'description',
        'goal',
        'descriptorVersion',
        'effect',
        'idempotent',
        'surfaces',
        'requiresConnection',
        'integrationIds',
        'approvalFloor',
        'redaction',
        'visibility',
        'audit',
        'annotations',
        'graphDigest',
        'descriptorDigest',
    ] as const;
    for (const key of compactKeys) {
        if (Object.prototype.hasOwnProperty.call(descriptor, key)) compact[key] = descriptor[key];
    }
    return compact;
}

function projectDescriptorPath(
    descriptor: Readonly<Record<string, unknown>>,
    availableSections: readonly z.infer<typeof DynamicWorkflowCapabilitySectionSchema>[],
    path: string,
    includeLocalRefHints: boolean,
): Readonly<{
    path: string;
    value: unknown;
    valueDigest: string;
    localRefHints: readonly string[];
    localRefHintsTruncated: boolean;
}> {
    if (!path.startsWith('/')) {
        throw new DynamicWorkflowCapabilityCatalogError(
            'invalid_projection',
            `Projection path "${path}" must be an RFC 6901 JSON Pointer.`,
        );
    }
    const tokens = path.slice(1).split('/').map((token) => decodeJsonPointerToken(path, token));
    if (tokens.length > 32) {
        throw new DynamicWorkflowCapabilityCatalogError(
            'invalid_projection',
            `Projection path "${path}" exceeds the maximum depth of 32.`,
        );
    }
    const firstSection = DynamicWorkflowCapabilitySectionSchema.safeParse(tokens[0]);
    if (!firstSection.success || !availableSections.includes(firstSection.data)) {
        throw new DynamicWorkflowCapabilityCatalogError(
            'invalid_projection',
            `Projection path "${path}" must start with an available descriptor section.`,
        );
    }
    let current: unknown = descriptor;
    for (const token of tokens) {
        if (Array.isArray(current)) {
            if (!/^(?:0|[1-9][0-9]*)$/u.test(token)) {
                throw pathNotFound(path);
            }
            const index = Number(token);
            if (index >= current.length) throw pathNotFound(path);
            current = current[index];
            continue;
        }
        if (!isRecord(current) || !Object.prototype.hasOwnProperty.call(current, token)) {
            throw pathNotFound(path);
        }
        current = current[token];
    }
    const hints = includeLocalRefHints
        ? collectLocalRefHints(current)
        : {values: [] as string[], truncated: false};
    return Object.freeze({
        path,
        value: current,
        valueDigest: stableSha256(current),
        localRefHints: Object.freeze(hints.values),
        localRefHintsTruncated: hints.truncated,
    });
}

function pathNotFound(path: string): DynamicWorkflowCapabilityCatalogError {
    return new DynamicWorkflowCapabilityCatalogError(
        'path_not_found',
        `Projection path "${path}" does not exist in the capability descriptor.`,
    );
}

function decodeJsonPointerToken(path: string, token: string): string {
    if (/~(?:[^01]|$)/u.test(token)) {
        throw new DynamicWorkflowCapabilityCatalogError(
            'invalid_projection',
            `Projection path "${path}" contains an invalid JSON Pointer escape.`,
        );
    }
    return token.replace(/~1/gu, '/').replace(/~0/gu, '~');
}

function escapeJsonPointerToken(token: string): string {
    return token.replace(/~/gu, '~0').replace(/\//gu, '~1');
}

function collectLocalRefHints(value: unknown): Readonly<{
    values: string[];
    truncated: boolean;
}> {
    const refs = new Set<string>();
    const pending: unknown[] = [value];
    let visited = 0;
    let truncated = false;
    while (pending.length > 0) {
        const current = pending.pop();
        visited += 1;
        if (visited > DYNAMIC_WORKFLOW_CAPABILITY_PROJECTION_MAX_NODES) {
            truncated = true;
            break;
        }
        if (Array.isArray(current)) {
            pending.push(...(current as unknown[]));
            continue;
        }
        if (!isRecord(current)) continue;
        if (typeof current.$ref === 'string' && current.$ref.startsWith('#/')) {
            if (refs.size < 16) refs.add(current.$ref);
            else truncated = true;
        }
        pending.push(...Object.values(current));
    }
    return {values: [...refs].sort(), truncated};
}

function assertProjectionBounds(value: unknown): void {
    const serialized = JSON.stringify(value);
    if (
        Buffer.byteLength(serialized, 'utf8') > DYNAMIC_WORKFLOW_CAPABILITY_PROJECTION_MAX_BYTES
        || countJsonNodes(value) > DYNAMIC_WORKFLOW_CAPABILITY_PROJECTION_MAX_NODES
    ) {
        throw new DynamicWorkflowCapabilityCatalogError(
            'projection_too_large',
            'Requested capability projection exceeds the public response bounds.',
        );
    }
}

function countJsonNodes(value: unknown): number {
    let count = 0;
    const pending: unknown[] = [value];
    while (pending.length > 0) {
        const current = pending.pop();
        count += 1;
        if (count > DYNAMIC_WORKFLOW_CAPABILITY_PROJECTION_MAX_NODES) return count;
        if (Array.isArray(current)) pending.push(...(current as unknown[]));
        else if (isRecord(current)) pending.push(...Object.values(current));
    }
    return count;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
