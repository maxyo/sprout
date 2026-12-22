import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {z} from 'zod';
import {
    IntegrationProviderMetadataSchema,
    isSproutArtifactOnlyContribution,
    isSproutArtifactOnlyHandler,
    readSproutDescriptorHandlerSource,
    getContractId,
    satisfiesVersionRange,
    SDK_PACKAGE_VERSION,
    SPROUT_CONTRACT_REF_METADATA_KEY,
    SPROUT_REPOSITORY_AUTH_REQUEST_CONTRACT_ID,
    SPROUT_REPOSITORY_AUTH_RESULT_CONTRACT_ID,
    SproutRepositoryAuthRequestSchema,
    SproutRepositoryAuthResultSchema,
    type DefinedSproutPackage,
    type IntegrationConnectionPackageBinding,
    type IntegrationProviderId,
    type SproutContract,
    type SproutEntity,
    type SproutInputValidator,
    type SproutIntegration,
    type SproutRelation,
    type SproutSchema,
    type SproutTool,
    type SproutTrigger,
    type SproutWebhook,
} from '@sprout/sdk';
import {
    Sha256DigestSchema,
    stableJson,
    stableSha256,
} from '../engine/common';
import {assertToolWorkflowVisibility} from '../../mcp/tools/tool-surfaces';
import {
    ZodContractRegistry,
    type ZodContractIdentity,
} from '../engine/zod-contract-registry';
import {
    type JsonSchemaZodSynthesisError,
    trySynthesizeZodFromJsonSchema,
} from '../engine/json-schema-zod-synthesis';
import type {
    WorkflowResolvedToolDescriptor,
} from '../engine/compiler';
import type {
    DiscoveredContractSchema,
    DiscoveredIntegrationProvider,
    DiscoveredWorkflowPackage,
} from './workflow-package-discovery';
import {
    createMaterializedPackageSchemaValidator,
    materializePackageContractSchema,
    materializePackageZodSchema,
    syntheticPackageSchemaId,
    type MaterializedPackageSchema,
    type PackageSchemaIo,
} from './package-schema-materialization';
import {
    executeVerifiedPackageCommonJs,
    PackageModuleEntrypointError,
    readPersistedSproutPackageContribution,
} from './package-module-entrypoint';
import {
    WORKFLOW_ENGINE_CONTRACT_SCHEMAS,
    WORKFLOW_ENGINE_TOOLS,
} from './workflow-engine-tool-catalog';
import {
    WORKFLOW_TOOL_SCHEMA_REF_PREFIX,
} from '../engine/workflow-tool-schema-reference';

type PackageDescriptor =
    | SproutContract
    | SproutEntity
    | SproutRelation
    | SproutInputValidator
    | SproutIntegration
    | SproutTool
    | SproutWebhook
    | SproutTrigger;

export type PackageDescriptorKind = PackageDescriptor['kind'];

type PackageDescriptorHandler = (...args: never[]) => unknown;

type PairedArtifactHandlerSource = Readonly<{
    source: string;
    operationKey: string;
}>;

const pairedArtifactHandlerSources =
    new WeakMap<PackageDescriptorHandler, PairedArtifactHandlerSource>();

export type PackageRuntimeBinding = Readonly<{
    packageName: string;
    packageVersion: string;
    artifactDigest: string;
    kind: PackageDescriptorKind;
    id: string;
    descriptorDigest: string;
    handlerDigest: string;
}>;

export type LoadedPackageDescriptor<TDescriptor extends PackageDescriptor = PackageDescriptor> =
    Readonly<{
        packageName: string;
        packageVersion: string;
        artifactDigest: string;
        descriptorDigest: string;
        handlerDigest: string;
        binding: PackageRuntimeBinding;
        descriptor: TDescriptor;
        schemas: Readonly<Record<string, MaterializedPackageSchema>>;
        connectionPackageBinding?: IntegrationConnectionPackageBinding;
    }>;

export type LoadedPackageInvocation = Readonly<{
    schemas: Readonly<Record<string, MaterializedPackageSchema>>;
    configRevision: string;
}>;

export type PackageHandlerRuntime = 'live_nest' | 'artifact_only';

export type LoadedPackageModule = Readonly<{
    packageName: string;
    packageVersion: string;
    dependencies: readonly string[];
    artifactDigest: string;
    artifactBase64: string;
    descriptorDigest: string;
    handlerDigest: string;
    handlerRuntime: PackageHandlerRuntime;
    definition: DefinedSproutPackage;
    descriptors: readonly LoadedPackageDescriptor[];
    invocation?: LoadedPackageInvocation;
}>;

export type PackageModuleRegistries = Readonly<{
    modules: readonly LoadedPackageModule[];
    contracts: ReadonlyMap<string, LoadedPackageDescriptor<SproutContract>>;
    entities: ReadonlyMap<string, LoadedPackageDescriptor<SproutEntity>>;
    relations: ReadonlyMap<string, LoadedPackageDescriptor<SproutRelation>>;
    validators: ReadonlyMap<string, LoadedPackageDescriptor<SproutInputValidator>>;
    integrations: ReadonlyMap<string, LoadedPackageDescriptor<SproutIntegration>>;
    tools: ReadonlyMap<string, LoadedPackageDescriptor<SproutTool>>;
    webhooks: ReadonlyMap<string, LoadedPackageDescriptor<SproutWebhook>>;
    triggers: ReadonlyMap<string, LoadedPackageDescriptor<SproutTrigger>>;
    zodContracts: ZodContractRegistry;
    activationDigest: string;
}>;

export type ExactZodContractSchema = Readonly<{
    identity: ZodContractIdentity;
    schema: SproutSchema;
}>;

export type PackageModuleMaterialization = Readonly<{
    packages: readonly DiscoveredWorkflowPackage[];
    registries: PackageModuleRegistries;
    /**
     * JSON-Schema-authored contracts that could not be projected onto a live
     * Zod schema, keyed by contract id. Consulted only when such a contract is
     * bound to an expression, so the failure is reported where it matters.
     */
    synthesisFailures: ReadonlyMap<string, JsonSchemaZodSynthesisError>;
}>;

export type PackageModuleDescriptorSnapshot = Readonly<{
    binding: PackageRuntimeBinding;
    schemas: Readonly<Record<string, MaterializedPackageSchema>>;
}>;

export type PackageModuleRuntimeSnapshot = Readonly<{
    dependencies: readonly string[];
    descriptors: readonly PackageModuleDescriptorSnapshot[];
    invocation?: LoadedPackageInvocation;
}>;

export type PackageModuleArtifactSnapshot = Readonly<{
    packageName: string;
    packageVersion: string;
    artifactDigest: string;
    artifactBase64: string;
    descriptorDigest: string;
    handlerDigest: string;
    runtime: PackageModuleRuntimeSnapshot;
}>;

export type PackageToolDescriptorRequest = Readonly<{
    packageName: string;
    workflowName: string;
    toolId: string;
}>;

type LoadedModuleDraft = Readonly<{
    discovered: DiscoveredWorkflowPackage;
    packageName: string;
    packageVersion: string;
    artifactDigest: string;
    artifactBase64: string;
    handlerRuntime: PackageHandlerRuntime;
    definition: DefinedSproutPackage;
    schemaContractIds: ReadonlyMap<object, readonly string[]>;
    explicitContracts: readonly {
        descriptor: SproutContract;
        materialized: MaterializedPackageSchema;
    }[];
}>;

type ContractOwner = Readonly<{
    packageName: string;
    contract: DiscoveredContractSchema;
}>;

type DescriptorSchemaSlot = Readonly<{
    name: string;
    schema?: SproutSchema;
    contractId?: string;
    schemaId?: string;
    io: PackageSchemaIo;
}>;

// Must list every kind a package can declare. A missing one is invisible until
// runtime: the catalog builds and validates, and only the snapshot parse below
// rejects it — during bootstrap, so the process dies before serving anything.
const PackageDescriptorKindSchema = z.enum([
    'contract',
    'entity',
    'relation',
    'validator',
    'integration',
    'tool',
    'webhook',
    'trigger',
]);
const PackageRuntimeBindingSnapshotSchema = z.object({
    packageName: z.string().min(1).max(256),
    packageVersion: z.string().min(1).max(128),
    artifactDigest: Sha256DigestSchema,
    kind: PackageDescriptorKindSchema,
    id: z.string().min(1).max(256),
    descriptorDigest: Sha256DigestSchema,
    handlerDigest: Sha256DigestSchema,
}).strict();
const MaterializedPackageSchemaSnapshotSchema = z.object({
    source: z.enum(['zod', 'contract']),
    contractId: z.string().min(1).max(2048),
    schemaDigest: Sha256DigestSchema,
    effectiveSchemaId: z.string().min(1).max(4096),
    jsonSchema: z.record(z.string(), z.unknown()),
}).strict();
const LoadedPackageInvocationSnapshotSchema = z.object({
    schemas: z.record(z.string(), MaterializedPackageSchemaSnapshotSchema),
    configRevision: Sha256DigestSchema,
}).strict();
const PackageModuleArtifactSnapshotSchema = z.object({
    packageName: z.string().min(1).max(256),
    packageVersion: z.string().min(1).max(128),
    artifactDigest: Sha256DigestSchema,
    artifactBase64: z.string().min(4).regex(
        /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u,
    ),
    descriptorDigest: Sha256DigestSchema,
    handlerDigest: Sha256DigestSchema,
    runtime: z.object({
        dependencies: z.array(z.string().min(1).max(256)),
        descriptors: z.array(z.object({
            binding: PackageRuntimeBindingSnapshotSchema,
            schemas: z.record(z.string(), MaterializedPackageSchemaSnapshotSchema),
        }).strict()),
        invocation: LoadedPackageInvocationSnapshotSchema.optional(),
    }).strict(),
}).strict();

export class PackageModuleLoadError extends Error {
    public constructor(message: string, public readonly cause?: unknown) {
        super(message);
        this.name = 'PackageModuleLoadError';
    }
}

export function materializePackageModules(
    discoveredPackages: readonly DiscoveredWorkflowPackage[],
): PackageModuleMaterialization {
    try {
        return materializePackageModulesUnsafe(discoveredPackages);
    } catch (error) {
        if (error instanceof PackageModuleLoadError) throw error;
        throw new PackageModuleLoadError(
            'Package module materialization failed.',
            error,
        );
    }
}

export function pairInstalledPackageContributionHandlers(
    packageName: string,
    artifactContribution: DefinedSproutPackage,
    liveContribution: DefinedSproutPackage,
): void {
    const artifactOperations = contributionHandlerOperations(
        packageName,
        'artifact',
        artifactContribution,
    );
    const liveOperations = contributionHandlerOperations(
        packageName,
        'live Nest',
        liveContribution,
    );
    const pendingPairs: Array<Readonly<{
        liveHandler: PackageDescriptorHandler;
        source: string;
        operationKey: string;
    }>> = [];
    const pendingByLiveHandler = new Map<
        PackageDescriptorHandler,
        PairedArtifactHandlerSource
    >();

    for (const [operationKey, artifactHandler] of artifactOperations) {
        const liveHandler = liveOperations.get(operationKey);
        if (liveHandler === undefined) {
            throw new PackageModuleLoadError(
                `Imported Nest contribution for package "${packageName}" is missing exact `
                + `handler operation "${printableHandlerOperationKey(operationKey)}".`,
            );
        }
        liveOperations.delete(operationKey);
        const source = materializedHandlerSource(
            artifactHandler,
            printableHandlerOperationKey(operationKey),
        );
        const previous = pairedArtifactHandlerSources.get(liveHandler);
        const pendingPrevious = pendingByLiveHandler.get(liveHandler);
        const conflicting = previous ?? pendingPrevious;
        if (conflicting !== undefined && conflicting.source !== source) {
            throw new PackageModuleLoadError(
                `Imported Nest contribution for package "${packageName}" reuses one live `
                + `handler for conflicting artifact operations `
                + `"${printableHandlerOperationKey(conflicting.operationKey)}" and `
                + `"${printableHandlerOperationKey(operationKey)}".`,
            );
        }
        pendingByLiveHandler.set(
            liveHandler,
            Object.freeze({source, operationKey}),
        );
        pendingPairs.push(Object.freeze({
            liveHandler,
            source,
            operationKey,
        }));
    }

    if (liveOperations.size > 0) {
        const extra = [...liveOperations.keys()]
            .map(printableHandlerOperationKey)
            .sort(compareStrings);
        throw new PackageModuleLoadError(
            `Imported Nest contribution for package "${packageName}" exposes unexpected `
            + `handler operations: ${extra.join(', ')}.`,
        );
    }

    for (const pair of pendingPairs) {
        if (pairedArtifactHandlerSources.has(pair.liveHandler)) continue;
        pairedArtifactHandlerSources.set(
            pair.liveHandler,
            Object.freeze({
                source: pair.source,
                operationKey: pair.operationKey,
            }),
        );
    }
}

function materializePackageModulesUnsafe(
    discoveredPackages: readonly DiscoveredWorkflowPackage[],
): PackageModuleMaterialization {
    assertPackageDependencyRanges(discoveredPackages);
    const drafts = discoveredPackages
        .map(loadPackageModuleDraft)
        .filter((module): module is LoadedModuleDraft => module !== null);
    const contractOwners = collectExistingContractOwners(discoveredPackages);
    const addedContracts = new Map<string, DiscoveredContractSchema[]>();
    const zodContracts = new ZodContractRegistry();

    for (const draft of drafts) {
        for (const explicit of draft.explicitContracts) {
            zodContracts.register(explicit.materialized, explicit.descriptor.schema);
            const contract = moduleContract(
                draft,
                explicit.materialized,
                `contracts/${encodeURIComponent(explicit.descriptor.id)}`,
            );
            addModuleContract(contractOwners, addedContracts, draft.packageName, contract);
        }
    }

    const contractSchemas = new Map<string, MaterializedPackageSchema>();
    for (const [contractId, owner] of contractOwners) {
        contractSchemas.set(
            contractId,
            materializePackageContractSchema(contractId, owner.contract.schema),
        );
    }

    // Must run before descriptor materialization: a descriptor slot declared as
    // `contractRef` to a JSON-Schema-authored contract calls `zodContracts.require`
    // and would not find its target yet. The reverse direction imposes no order —
    // a `$ref` out of a JSON Schema synthesises to a lazy marker resolved later.
    const synthesisFailures = registerSynthesizedZodContracts(zodContracts, contractSchemas);

    const loadedModules: LoadedPackageModule[] = [];
    for (const draft of drafts) {
        const descriptors = materializeModuleDescriptors(
            draft,
            contractOwners,
            contractSchemas,
            addedContracts,
            zodContracts,
        );
        const invocation = materializeModuleInvocation(draft);
        const descriptorDigest = aggregateModuleDescriptorDigest(
            draft.definition,
            descriptors,
            invocation,
        );
        const handlerDigest = aggregateModuleHandlerDigest(descriptors);
        loadedModules.push(Object.freeze({
            packageName: draft.packageName,
            packageVersion: draft.packageVersion,
            dependencies: Object.freeze([...draft.discovered.manifest.dependencies].sort(compareStrings)),
            artifactDigest: draft.artifactDigest,
            artifactBase64: draft.artifactBase64,
            descriptorDigest,
            handlerDigest,
            handlerRuntime: draft.handlerRuntime,
            definition: draft.definition,
            descriptors: Object.freeze(descriptors),
            ...(invocation === undefined ? {} : {invocation}),
        }));
    }

    assertModuleDescriptorCollisions(loadedModules, discoveredPackages);
    validateAllMaterializedSchemas(loadedModules, contractSchemas, contractOwners);
    const packages = enrichPackages(
        discoveredPackages,
        addedContracts,
        loadedModules,
    );
    const registries = createRegistries(loadedModules, zodContracts);
    return Object.freeze({
        packages: Object.freeze(packages),
        registries,
        synthesisFailures,
    });
}

/**
 * Gives every contract that carries no live Zod schema of its own — one authored
 * as JSON Schema inline in a workflow — a schema synthesised from that JSON
 * Schema, registered under the contract's own digest. The registry is keyed by
 * the JSON Schema digest, so the synthesised schema slots in beside
 * module-authored ones without any further plumbing.
 *
 * A contract that cannot be synthesised is recorded rather than thrown on: the
 * catalog builder fails closed the moment such a contract is actually bound to
 * an expression, and reporting the reason there is far more useful than
 * aborting the whole materialization from here.
 */
function registerSynthesizedZodContracts(
    zodContracts: ZodContractRegistry,
    contractSchemas: ReadonlyMap<string, MaterializedPackageSchema>,
): ReadonlyMap<string, JsonSchemaZodSynthesisError> {
    const failures = new Map<string, JsonSchemaZodSynthesisError>();
    for (const contractId of [...contractSchemas.keys()].sort(compareStrings)) {
        const materialized = contractSchemas.get(contractId);
        if (materialized === undefined) continue;
        const identity = {
            contractId: materialized.contractId,
            schemaDigest: materialized.schemaDigest,
        };
        if (zodContracts.get(identity) !== undefined) continue;
        const outcome = trySynthesizeZodFromJsonSchema(contractId, materialized.jsonSchema);
        if (!outcome.ok) {
            failures.set(contractId, outcome.error);
            continue;
        }
        zodContracts.register(identity, outcome.schema);
    }
    return failures;
}

function assertPackageDependencyRanges(
    discoveredPackages: readonly DiscoveredWorkflowPackage[],
): void {
    const versions = new Map<string, string>();
    for (const discovered of discoveredPackages) {
        const previous = versions.get(discovered.manifest.name);
        if (previous !== undefined && previous !== discovered.manifest.version) {
            throw new PackageModuleLoadError(
                `Multiple versions of package "${discovered.manifest.name}" cannot be loaded.`,
            );
        }
        versions.set(discovered.manifest.name, discovered.manifest.version);
    }
    for (const discovered of discoveredPackages) {
        for (const [dependencyName, dependencyRange] of Object.entries(
            discovered.manifest.dependencyRanges ?? {},
        )) {
            const dependencyVersion = versions.get(dependencyName);
            if (dependencyVersion === undefined) {
                throw new PackageModuleLoadError(
                    `Package "${discovered.manifest.name}" requires missing package `
                    + `"${dependencyName}" (${dependencyRange}).`,
                );
            }
            if (satisfiesVersionRange(dependencyVersion, dependencyRange)) continue;
            throw new PackageModuleLoadError(
                `Package "${discovered.manifest.name}" requires "${dependencyName}" `
                + `${dependencyRange}, loaded version is ${dependencyVersion}.`,
            );
        }
    }
}

function validateAllMaterializedSchemas(
    modules: readonly LoadedPackageModule[],
    contracts: ReadonlyMap<string, MaterializedPackageSchema>,
    contractOwners: ReadonlyMap<string, ContractOwner>,
): void {
    const modulesByName = new Map(modules.map((module) => [module.packageName, module]));
    const validationContracts = withToolSchemaSlotContracts(
        withEngineOwnedContracts(contracts),
        modules,
    );
    const validateSchema = createMaterializedPackageSchemaValidator(validationContracts);
    for (const [contractId, schema] of contracts) {
        const owner = contractOwners.get(contractId);
        if (owner !== undefined && owner.contract.sourceKind === 'module') {
            assertMaterializedSchemaDependencies(
                requiredModule(modulesByName, owner.packageName),
                schema,
                contractOwners,
                `contract "${contractId}"`,
            );
        }
        // A Tool schema reference this layer cannot resolve — an unknown Tool, or
        // a pointer into one — is left to the catalog builder, which resolves
        // these addresses against the compile unit and reports what is wrong with
        // the workflow rather than with a bundled schema.
        if (referencesUnresolvableToolSchemaSlot(schema, validationContracts)) continue;
        validateSchema(schema);
    }
    for (const module of modules) {
        for (const loaded of module.descriptors) {
            for (const [slot, schema] of Object.entries(loaded.schemas)) {
                assertMaterializedSchemaDependencies(
                    module,
                    schema,
                    contractOwners,
                    `${loaded.binding.kind} "${loaded.binding.id}" ${slot}`,
                );
                validateSchema(schema);
            }
        }
        for (const [slot, schema] of Object.entries(module.invocation?.schemas ?? {})) {
            assertMaterializedSchemaDependencies(
                module,
                schema,
                contractOwners,
                `package invocation ${slot}`,
            );
            validateSchema(schema);
        }
    }
}

/**
 * The package contract map plus every engine-owned contract. Engine contracts
 * belong to no package and are always present, so a package `$ref` to one — say
 * `sprout://contracts/mutation-report` from a workflow's inline schema — has to
 * resolve here or the bundled closure cannot compile.
 */
function withEngineOwnedContracts(
    contracts: ReadonlyMap<string, MaterializedPackageSchema>,
): ReadonlyMap<string, MaterializedPackageSchema> {
    const merged = new Map(contracts);
    for (const [contractId, schema] of WORKFLOW_ENGINE_CONTRACT_SCHEMAS) {
        if (merged.has(contractId)) continue;
        merged.set(contractId, schema);
    }
    return merged;
}

/**
 * Adds one stand-in contract per `sprout://tools/<id>/<slot>` address, so a
 * workflow's inline schema that references a Tool's own contract still bundles
 * here. This layer knows every loaded Tool but not which workflow may reach it:
 * the compile unit's dependency closure and the Tool's workflow visibility are
 * enforced by the catalog builder, which resolves these addresses for real.
 */
function withToolSchemaSlotContracts(
    contracts: ReadonlyMap<string, MaterializedPackageSchema>,
    modules: readonly LoadedPackageModule[],
): ReadonlyMap<string, MaterializedPackageSchema> {
    const merged = new Map(contracts);
    const slots: {toolId: string; slot: PackageSchemaIo; contractId: string}[] = [];
    for (const module of modules) {
        for (const loaded of module.descriptors) {
            if (loaded.binding.kind !== 'tool') continue;
            for (const [slot, schema] of Object.entries(loaded.schemas)) {
                if (slot !== 'input' && slot !== 'output') continue;
                slots.push({toolId: loaded.binding.id, slot, contractId: schema.contractId});
            }
        }
    }
    for (const tool of WORKFLOW_ENGINE_TOOLS) {
        slots.push({
            toolId: tool.descriptor.id,
            slot: 'input',
            contractId: tool.input.contractId,
        });
        slots.push({
            toolId: tool.descriptor.id,
            slot: 'output',
            contractId: tool.output.contractId,
        });
    }
    for (const {toolId, slot, contractId} of slots) {
        const slotContractId = `${WORKFLOW_TOOL_SCHEMA_REF_PREFIX}${toolId}/${slot}`;
        const target = merged.get(contractId);
        if (merged.has(slotContractId) || target === undefined) continue;
        merged.set(slotContractId, materializePackageContractSchema(slotContractId, {
            ...target.jsonSchema,
            $id: slotContractId,
        }));
    }
    return merged;
}

function referencesUnresolvableToolSchemaSlot(
    schema: MaterializedPackageSchema,
    contracts: ReadonlyMap<string, MaterializedPackageSchema>,
): boolean {
    return externalSchemaReferences(schema.jsonSchema, {keepFragments: true}).some(
        (reference) => {
            if (!reference.startsWith(WORKFLOW_TOOL_SCHEMA_REF_PREFIX)) return false;
            const separator = reference.indexOf('#');
            if (separator >= 0) return true;
            return !contracts.has(reference);
        },
    );
}

function assertMaterializedSchemaDependencies(
    module: LoadedPackageModule,
    schema: MaterializedPackageSchema,
    contractOwners: ReadonlyMap<string, ContractOwner>,
    context: string,
): void {
    for (const contractId of externalSchemaReferences(schema.jsonSchema)) {
        if (WORKFLOW_ENGINE_CONTRACT_SCHEMAS.has(contractId)) continue;
        if (contractId.startsWith(WORKFLOW_TOOL_SCHEMA_REF_PREFIX)) continue;
        const owner = contractOwners.get(contractId);
        if (owner === undefined) {
            throw new PackageModuleLoadError(
                `Package "${module.packageName}" ${context} references unknown contract `
                + `"${contractId}".`,
            );
        }
        if (
            owner.packageName !== module.packageName
            && !module.dependencies.includes(owner.packageName)
        ) {
            throw new PackageModuleLoadError(
                `Package "${module.packageName}" ${context} references contract `
                + `"${contractId}" from "${owner.packageName}" without a direct dependency.`,
            );
        }
    }
}

function externalSchemaReferences(
    schema: Readonly<Record<string, unknown>>,
    options: Readonly<{keepFragments?: boolean}> = {},
): readonly string[] {
    const references = new Set<string>();
    const visit = (value: unknown): void => {
        if (Array.isArray(value)) {
            value.forEach(visit);
            return;
        }
        if (!isRecord(value)) return;
        const reference = value.$ref;
        if (typeof reference === 'string' && !reference.startsWith('#')) {
            references.add(
                options.keepFragments === true ? reference : reference.split('#', 1)[0],
            );
        }
        Object.values(value).forEach(visit);
    };
    visit(schema);
    return [...references].sort(compareStrings);
}

// A descriptor that declares no integrations needs none. Inheriting every
// integration of the owning package would make a provider-neutral Tool in a
// provider-bound package demand credentials it never uses.
export function packageDescriptorIntegrationIds(
    _module: LoadedPackageModule,
    descriptor: SproutTool,
): readonly IntegrationProviderId[] {
    return descriptor.integrationIds ?? Object.freeze([]);
}

function requiredModule(
    modules: ReadonlyMap<string, LoadedPackageModule>,
    packageName: string,
): LoadedPackageModule {
    const module = modules.get(packageName);
    if (module !== undefined) return module;
    throw new PackageModuleLoadError(
        `Package "${packageName}" module is unavailable during schema validation.`,
    );
}

export function materializePackageModuleRegistries(
    discoveredPackages: readonly DiscoveredWorkflowPackage[],
): PackageModuleRegistries {
    return materializePackageModules(discoveredPackages).registries;
}

export function createExactPackageModuleZodContractRegistry(
    modules: readonly LoadedPackageModule[],
    engineSchemas: readonly ExactZodContractSchema[] = [],
    jsonSchemaContracts: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {},
): ZodContractRegistry {
    const registry = new ZodContractRegistry();
    const contractRefs: Array<Readonly<{
        identity: ZodContractIdentity;
        descriptorId: string;
    }>> = [];
    for (const module of modules) {
        for (const loaded of module.descriptors) {
            if (loaded.descriptor.kind !== 'contract') continue;
            collectExactZodDescriptorSchemas(registry, contractRefs, loaded);
        }
    }
    for (const module of modules) {
        for (const loaded of module.descriptors) {
            if (loaded.descriptor.kind === 'contract') continue;
            collectExactZodDescriptorSchemas(registry, contractRefs, loaded);
        }
    }
    for (const {identity, schema} of engineSchemas) {
        registry.register(identity, schema);
    }
    // Best-effort, unlike the build: the synthesiser is engine code rather than
    // pinned artifact bytes, so a tightened subset in a newer engine must not
    // make an existing snapshot unrunnable. Skipping keeps the existing
    // fail-closed behaviour, which fires from `require` only for the value that
    // actually needs the missing schema.
    for (const contractId of Object.keys(jsonSchemaContracts).sort(compareStrings)) {
        const jsonSchema = jsonSchemaContracts[contractId];
        const identity = {contractId, schemaDigest: stableSha256(jsonSchema)};
        if (registry.get(identity) !== undefined) continue;
        const outcome = trySynthesizeZodFromJsonSchema(contractId, jsonSchema);
        if (outcome.ok) registry.register(identity, outcome.schema);
    }
    for (const {identity, descriptorId} of contractRefs) {
        try {
            registry.require(identity);
        } catch (error) {
            throw new PackageModuleLoadError(
                `Descriptor "${descriptorId}" contractRef has no authoritative exact `
                + `live Zod target for contract "${identity.contractId}" `
                + `(${identity.schemaDigest}).`,
                error,
            );
        }
    }
    return registry;
}

function collectExactZodDescriptorSchemas(
    registry: ZodContractRegistry,
    contractRefs: Array<Readonly<{
        identity: ZodContractIdentity;
        descriptorId: string;
    }>>,
    loaded: LoadedPackageDescriptor,
): void {
    for (const slot of descriptorSchemaSlots(loaded.descriptor)) {
        if (slot.schema === undefined) continue;
        const identity = requiredSchema(
            loaded.schemas,
            slot.name,
            loaded.descriptor.id,
        );
        const referencedContractId = packageContractRefId(slot.schema)
            // A non-contract slot that passes a defineContract() schema names the
            // owning contract rather than supplying its own. Registering here would
            // fight the owner's instance: a dependency's schema is bundled into each
            // consumer, so the same identity arrives as a different object.
            ?? (loaded.descriptor.kind === 'contract'
                ? null
                : getContractId(slot.schema) ?? null);
        if (referencedContractId === null) {
            registry.register(identity, slot.schema);
            continue;
        }
        if (referencedContractId !== identity.contractId) {
            throw new PackageModuleLoadError(
                `Descriptor "${loaded.descriptor.id}" contractRef target `
                + `"${referencedContractId}" does not match materialized contract `
                + `"${identity.contractId}".`,
            );
        }
        contractRefs.push(Object.freeze({
            identity,
            descriptorId: loaded.descriptor.id,
        }));
    }
}

export function snapshotPackageModuleArtifact(
    module: LoadedPackageModule,
): PackageModuleArtifactSnapshot {
    return parsePackageModuleArtifactSnapshot({
        packageName: module.packageName,
        packageVersion: module.packageVersion,
        artifactDigest: module.artifactDigest,
        artifactBase64: module.artifactBase64,
        descriptorDigest: module.descriptorDigest,
        handlerDigest: module.handlerDigest,
        runtime: {
            dependencies: module.dependencies,
            descriptors: module.descriptors.map((descriptor) => ({
                binding: descriptor.binding,
                schemas: descriptor.schemas,
            })),
            ...(module.invocation === undefined
                ? {}
                : {invocation: module.invocation}),
        },
    });
}

export function selectExecutablePackageModuleArtifacts(
    artifacts: readonly PackageModuleArtifactSnapshot[],
    bindings: readonly PackageRuntimeBinding[],
    integrationIds: readonly IntegrationProviderId[],
    contractIds: readonly string[] = [],
): readonly PackageModuleArtifactSnapshot[] {
    const requestedBindings = new Map(bindings.map((binding) => [
        packageRuntimeBindingKey(binding),
        binding,
    ]));
    const requestedIntegrationIds = new Set(integrationIds);
    const requestedContractIds = new Set(contractIds);
    const matchedBindings = new Set<string>();
    const matchedIntegrationIds = new Set<IntegrationProviderId>();
    const selectedKeysByArtifact = new Map<
        PackageModuleArtifactSnapshot,
        Set<string>
    >();
    const descriptorsByArtifact = new Map<
        PackageModuleArtifactSnapshot,
        ReadonlyMap<string, PackageModuleDescriptorSnapshot>
    >();

    for (const artifact of artifacts) {
        const descriptorsByKey = new Map(artifact.runtime.descriptors.map((descriptor) => [
            descriptorKey(descriptor.binding.kind, descriptor.binding.id),
            descriptor,
        ]));
        descriptorsByArtifact.set(artifact, descriptorsByKey);
        const selectedKeys = new Set<string>();
        selectedKeysByArtifact.set(artifact, selectedKeys);
        for (const descriptor of artifact.runtime.descriptors) {
            const bindingKey = packageRuntimeBindingKey(descriptor.binding);
            const requested = requestedBindings.get(bindingKey);
            if (requested !== undefined && stableJson(requested) === stableJson(descriptor.binding)) {
                selectedKeys.add(descriptorKey(
                    descriptor.binding.kind,
                    descriptor.binding.id,
                ));
                matchedBindings.add(bindingKey);
            }
            if (
                descriptor.binding.kind === 'integration'
                && requestedIntegrationIds.has(descriptor.binding.id)
            ) {
                selectedKeys.add(descriptorKey('integration', descriptor.binding.id));
                matchedIntegrationIds.add(descriptor.binding.id);
            }
            if (
                descriptor.binding.kind === 'contract'
                && requestedContractIds.has(descriptor.binding.id)
            ) {
                selectedKeys.add(descriptorKey('contract', descriptor.binding.id));
            }
        }
    }

    const pendingContractIds = new Set(requestedContractIds);
    const collectContractDependencies = (
        descriptor: PackageModuleDescriptorSnapshot,
    ): void => {
        for (const schema of Object.values(descriptor.schemas)) {
            if (schema.source === 'contract') pendingContractIds.add(schema.contractId);
            collectJsonSchemaContractRefs(schema.jsonSchema, pendingContractIds);
        }
    };
    for (const artifact of artifacts) {
        const selectedKeys = selectedKeysByArtifact.get(artifact);
        const descriptorsByKey = descriptorsByArtifact.get(artifact);
        if (selectedKeys === undefined || descriptorsByKey === undefined) continue;
        for (const key of selectedKeys) {
            const descriptor = descriptorsByKey.get(key);
            if (descriptor !== undefined) collectContractDependencies(descriptor);
        }
    }
    const resolvedContractIds = new Set<string>();
    while (pendingContractIds.size > 0) {
        const contractId = [...pendingContractIds].sort(compareStrings)[0];
        pendingContractIds.delete(contractId);
        if (resolvedContractIds.has(contractId)) continue;
        resolvedContractIds.add(contractId);
        for (const artifact of artifacts) {
            const selectedKeys = selectedKeysByArtifact.get(artifact);
            const descriptorsByKey = descriptorsByArtifact.get(artifact);
            if (selectedKeys === undefined || descriptorsByKey === undefined) continue;
            const key = descriptorKey('contract', contractId);
            if (selectedKeys.has(key)) continue;
            const descriptor = descriptorsByKey.get(key);
            if (descriptor === undefined) continue;
            selectedKeys.add(key);
            collectContractDependencies(descriptor);
        }
    }

    const artifactsByPackageName = new Map(artifacts.map((artifact) => [
        artifact.packageName,
        artifact,
    ]));
    const retainedArtifacts = new Set<PackageModuleArtifactSnapshot>();
    const pendingArtifacts = artifacts
        .filter((artifact) => (selectedKeysByArtifact.get(artifact)?.size ?? 0) > 0)
        .sort((left, right) => compareStrings(left.packageName, right.packageName));
    while (pendingArtifacts.length > 0) {
        const artifact = pendingArtifacts.shift();
        if (artifact === undefined || retainedArtifacts.has(artifact)) continue;
        retainedArtifacts.add(artifact);
        for (const dependencyName of artifact.runtime.dependencies) {
            const dependency = artifactsByPackageName.get(dependencyName);
            if (dependency === undefined) {
                throw new PackageModuleLoadError(
                    `Executable package artifact closure is missing dependency `
                    + `"${dependencyName}" required by "${artifact.packageName}".`,
                );
            }
            pendingArtifacts.push(dependency);
        }
        pendingArtifacts.sort((left, right) =>
            compareStrings(left.packageName, right.packageName)
        );
    }

    const selected = artifacts.flatMap((artifact) => {
        const selectedKeys = selectedKeysByArtifact.get(artifact);
        if (selectedKeys === undefined || !retainedArtifacts.has(artifact)) return [];
        return [parsePackageModuleArtifactSnapshot({
            ...artifact,
            runtime: {
                ...artifact.runtime,
                descriptors: artifact.runtime.descriptors.filter((descriptor) =>
                    selectedKeys.has(descriptorKey(
                        descriptor.binding.kind,
                        descriptor.binding.id,
                    ))
                ),
            },
        })];
    });

    const missingBindings = [...requestedBindings.keys()]
        .filter((key) => !matchedBindings.has(key));
    if (missingBindings.length > 0) {
        throw new PackageModuleLoadError(
            `Executable package artifact closure is missing exact bindings: `
            + missingBindings.sort(compareStrings).join(', '),
        );
    }
    const missingIntegrations = [...requestedIntegrationIds]
        .filter((id) => !matchedIntegrationIds.has(id));
    if (missingIntegrations.length > 0) {
        throw new PackageModuleLoadError(
            `Executable package artifact closure is missing integrations: `
            + missingIntegrations.sort(compareStrings).join(', '),
        );
    }
    return Object.freeze(selected);
}

export function parsePackageModuleArtifactSnapshot(
    value: unknown,
): PackageModuleArtifactSnapshot {
    return freezePackageModuleArtifactSnapshot(
        PackageModuleArtifactSnapshotSchema.parse(value),
    );
}

export function restorePackageModuleArtifact(
    value: unknown,
): LoadedPackageModule {
    try {
        return restorePackageModuleArtifactUnsafe(
            parsePackageModuleArtifactSnapshot(value),
        );
    } catch (error) {
        if (error instanceof PackageModuleLoadError) throw error;
        throw new PackageModuleLoadError(
            'Persisted package module restoration failed.',
            error,
        );
    }
}

export function resolvePackageToolDescriptor(
    materialization: PackageModuleMaterialization,
    request: PackageToolDescriptorRequest,
): LoadedPackageDescriptor<SproutTool> | undefined {
    const loaded = materialization.registries.tools.get(request.toolId);
    if (loaded === undefined) return undefined;
    assertDescriptorAccessible(
        materialization,
        request.packageName,
        loaded,
        'Tool',
    );
    if (!loaded.descriptor.surfaces.includes('workflow')) {
        throw new PackageModuleLoadError(
            `Tool "${request.toolId}" is not available to workflows.`,
        );
    }
    assertToolWorkflowVisibility(
        loaded.descriptor.visibility,
        request.workflowName,
        request.toolId,
        (message) => new PackageModuleLoadError(message),
    );
    return loaded;
}

export function resolvePackageToolCompilationDescriptor(
    materialization: PackageModuleMaterialization,
    request: PackageToolDescriptorRequest,
): WorkflowResolvedToolDescriptor | undefined {
    const loaded = resolvePackageToolDescriptor(materialization, request);
    if (loaded === undefined) return undefined;
    const toIdentity = (schema: MaterializedPackageSchema) => ({
        contractId: schema.contractId,
        schemaDigest: schema.schemaDigest,
        effectiveSchemaId: schema.effectiveSchemaId,
    });
    const input = toIdentity(requiredSchema(loaded.schemas, 'input', loaded.descriptor.id));
    const module = materialization.registries.modules.find((candidate) =>
        candidate.packageName === loaded.binding.packageName
        && candidate.packageVersion === loaded.binding.packageVersion
        && candidate.artifactDigest === loaded.binding.artifactDigest
    );
    if (module === undefined) {
        throw new PackageModuleLoadError(
            `Tool "${request.toolId}" has no exact package module for integration binding.`,
        );
    }
    return {
        effect: loaded.descriptor.effect,
        idempotent: loaded.descriptor.idempotent,
        surfaces: [...loaded.descriptor.surfaces],
        integrationIds: [...packageDescriptorIntegrationIds(module, loaded.descriptor)],
        descriptorDigest: loaded.binding.descriptorDigest,
        requiredApproval: loaded.descriptor.effect === 'mutation'
            ? loaded.descriptor.approvalFloor
            : null,
        packageRuntimeBinding: {
            packageName: loaded.binding.packageName,
            packageVersion: loaded.binding.packageVersion,
            artifactDigest: loaded.binding.artifactDigest,
            kind: 'tool',
            id: loaded.descriptor.id,
            descriptorDigest: loaded.binding.descriptorDigest,
            handlerDigest: loaded.binding.handlerDigest,
        },
        input,
        inspection: input,
        output: toIdentity(requiredSchema(loaded.schemas, 'output', loaded.descriptor.id)),
    };
}

export function resolvePackageAgentToolIntegrationIds(
    materialization: PackageModuleMaterialization,
    input: Readonly<{
        packageName: string;
        agentName: string;
        toolId: string;
    }>,
): readonly IntegrationProviderId[] | undefined {
    const loaded = materialization.registries.tools.get(input.toolId);
    if (loaded === undefined) return undefined;
    assertDescriptorAccessible(
        materialization,
        input.packageName,
        loaded,
        'Tool',
    );
    if (!loaded.descriptor.surfaces.includes('agent')) {
        throw new PackageModuleLoadError(
            `Agent "${input.agentName}" Tool "${input.toolId}" does not expose the agent surface.`,
        );
    }
    const allowedAgents = loaded.descriptor.visibility?.allowedAgents;
    if (allowedAgents !== undefined && !allowedAgents.includes(input.agentName)) {
        throw new PackageModuleLoadError(
            `Agent "${input.agentName}" is outside Tool "${input.toolId}" visibility.`,
        );
    }
    const module = materialization.registries.modules.find((candidate) =>
        candidate.packageName === loaded.binding.packageName
        && candidate.packageVersion === loaded.binding.packageVersion
        && candidate.artifactDigest === loaded.binding.artifactDigest
    );
    if (module === undefined) {
        throw new PackageModuleLoadError(
            `Agent Tool "${input.toolId}" has no exact package module for integration binding.`,
        );
    }
    return packageDescriptorIntegrationIds(module, loaded.descriptor);
}

function assertDescriptorAccessible(
    materialization: PackageModuleMaterialization,
    callerPackageName: string,
    loaded: LoadedPackageDescriptor,
    descriptorLabel: string,
): void {
    const callerPackage = materialization.packages.find((candidate) =>
        candidate.manifest.name === callerPackageName
    );
    if (callerPackage === undefined) {
        throw new PackageModuleLoadError(
            `${descriptorLabel} "${loaded.descriptor.id}" caller package `
            + `"${callerPackageName}" is unknown.`,
        );
    }
    if (
        loaded.packageName !== callerPackageName
        && !callerPackage.manifest.dependencies.includes(loaded.packageName)
    ) {
        throw new PackageModuleLoadError(
            `Package "${callerPackageName}" cannot call ${descriptorLabel.toLowerCase()} `
            + `"${loaded.descriptor.id}" from "${loaded.packageName}" without a direct `
            + 'dependency.',
        );
    }
}

function loadPackageModuleDraft(
    discovered: DiscoveredWorkflowPackage,
): LoadedModuleDraft | null {
    const declaration = discovered.manifest.module;
    if (declaration === undefined) return null;
    if (!satisfiesVersionRange(SDK_PACKAGE_VERSION, declaration.sdkRange)) {
        throw new PackageModuleLoadError(
            `Package "${discovered.manifest.name}" requires SDK ${declaration.sdkRange}, `
            + `host provides ${SDK_PACKAGE_VERSION}.`,
        );
    }
    const activeArtifact = discovered.moduleArtifact;
    if (activeArtifact !== undefined) {
        if (
            activeArtifact.workflowsDirectory !== discovered.manifest.workflows
        ) {
            throw new PackageModuleLoadError(
                `Package "${discovered.manifest.name}" module metadata changed after discovery.`,
            );
        }
        const definition = activeArtifact.contribution;
        freezePackageDefinition(definition);
        const schemaContractIds = collectSchemaContractIds(definition.contracts);
        const explicitContracts = definition.contracts.map((descriptor) => ({
            descriptor,
            materialized: materializePackageZodSchema(
                descriptor.schema,
                descriptor.id,
                'input',
            ),
        }));
        return Object.freeze({
            discovered,
            packageName: discovered.manifest.name,
            packageVersion: discovered.manifest.version,
            artifactDigest: activeArtifact.artifactDigest,
            artifactBase64: activeArtifact.artifactBase64,
            handlerRuntime: handlerRuntimeForContribution(definition),
            definition,
            schemaContractIds,
            explicitContracts: Object.freeze(explicitContracts),
        });
    }
    const relativeEntrypoint = declaration.entrypoint.replace(/^(?:\.\/)+/u, '');
    const inventoryEntry = discovered.inventory.find((file) =>
        file.relativePath === relativeEntrypoint
    );
    if (inventoryEntry === undefined) {
        throw new PackageModuleLoadError(
            `Package "${discovered.manifest.name}" module entrypoint is absent from inventory.`,
        );
    }
    const entrypoint = path.join(discovered.packageRoot, relativeEntrypoint);
    let bytes: Buffer;
    try {
        bytes = readFileSync(entrypoint);
    } catch (error) {
        throw new PackageModuleLoadError(
            `Cannot read prebuilt module for package "${discovered.manifest.name}".`,
            error,
        );
    }
    const actualSha256 = createHash('sha256').update(bytes).digest('hex');
    if (actualSha256 !== inventoryEntry.sha256) {
        throw new PackageModuleLoadError(
            `Package "${discovered.manifest.name}" module changed after inventory discovery.`,
        );
    }
    const definition = loadPackageContributionFromBytes(
        bytes,
        entrypoint,
        discovered.manifest.name,
    );
    freezePackageDefinition(definition);
    const schemaContractIds = collectSchemaContractIds(definition.contracts);
    const explicitContracts = definition.contracts.map((descriptor) => ({
        descriptor,
        materialized: materializePackageZodSchema(
            descriptor.schema,
            descriptor.id,
            'input',
        ),
    }));
    return Object.freeze({
        discovered,
        packageName: discovered.manifest.name,
        packageVersion: discovered.manifest.version,
        artifactDigest: `sha256:${actualSha256}`,
        artifactBase64: bytes.toString('base64'),
        handlerRuntime: 'artifact_only',
        definition,
        schemaContractIds,
        explicitContracts: Object.freeze(explicitContracts),
    });
}

function handlerRuntimeForContribution(
    definition: DefinedSproutPackage,
): PackageHandlerRuntime {
    if (isSproutArtifactOnlyContribution(definition)) return 'artifact_only';
    for (const [, descriptors] of descriptorRegistries(definition)) {
        for (const descriptor of descriptors) {
            if (descriptorHandlers(descriptor).some(([, handler]) => (
                isSproutArtifactOnlyHandler(handler)
            ))) {
                return 'artifact_only';
            }
        }
    }
    return 'live_nest';
}

function loadPackageContributionFromBytes(
    bytes: Buffer,
    filename: string,
    packageName: string,
): DefinedSproutPackage {
    try {
        return readPersistedSproutPackageContribution(
            executeVerifiedPackageCommonJs(bytes, filename, packageName),
            packageName,
        );
    } catch (error) {
        if (error instanceof PackageModuleEntrypointError) {
            throw new PackageModuleLoadError(error.message, error.cause);
        }
        throw error;
    }
}

function restorePackageModuleArtifactUnsafe(
    snapshot: PackageModuleArtifactSnapshot,
): LoadedPackageModule {
    assertCanonicalStringList(
        snapshot.runtime.dependencies,
        `Persisted package "${snapshot.packageName}" dependencies`,
    );
    const bytes = Buffer.from(snapshot.artifactBase64, 'base64');
    if (bytes.toString('base64') !== snapshot.artifactBase64) {
        throw new PackageModuleLoadError(
            `Persisted package "${snapshot.packageName}" artifact is not canonical base64.`,
        );
    }
    const artifactDigest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    if (artifactDigest !== snapshot.artifactDigest) {
        throw new PackageModuleLoadError(
            `Persisted package "${snapshot.packageName}" artifact digest mismatch.`,
        );
    }
    const filename = path.join(
        process.cwd(),
        '.sprout-persisted-package-modules',
        `${artifactDigest.slice('sha256:'.length)}.cjs`,
    );
    const definition = loadPackageContributionFromBytes(
        bytes,
        filename,
        snapshot.packageName,
    );
    freezePackageDefinition(definition);
    const expectedDescriptors = new Map<string, PackageModuleDescriptorSnapshot>();
    for (const expected of snapshot.runtime.descriptors) {
        assertBindingMatchesModuleSnapshot(snapshot, expected.binding);
        const key = descriptorKey(expected.binding.kind, expected.binding.id);
        if (expectedDescriptors.has(key)) {
            throw new PackageModuleLoadError(
                `Persisted package "${snapshot.packageName}" has duplicate descriptor `
                + `"${expected.binding.id}" (${expected.binding.kind}).`,
            );
        }
        expectedDescriptors.set(key, expected);
    }
    assertCanonicalDescriptorSnapshots(snapshot.runtime.descriptors, snapshot.packageName);

    const schemaContractIds = collectSchemaContractIds(definition.contracts);
    const descriptors: LoadedPackageDescriptor[] = [];
    let completeDescriptorSet = true;
    for (const [, liveDescriptors] of descriptorRegistries(definition)) {
        for (const descriptor of liveDescriptors) {
            const key = descriptorKey(descriptor.kind, descriptor.id);
            const expected = expectedDescriptors.get(key);
            if (expected === undefined) {
                completeDescriptorSet = false;
                continue;
            }
            expectedDescriptors.delete(key);
            const schemas = restoreDescriptorSchemas(
                snapshot,
                descriptor,
                expected,
                schemaContractIds,
            );
            const descriptorDigest = stableSha256(
                descriptorDigestProjection(descriptor, schemas),
            );
            const handlerDigest = descriptorHandlerDigest(descriptor);
            if (
                descriptorDigest !== expected.binding.descriptorDigest
                || handlerDigest !== expected.binding.handlerDigest
            ) {
                throw new PackageModuleLoadError(
                    `Persisted ${descriptor.kind} descriptor "${descriptor.id}" in package `
                    + `"${snapshot.packageName}" does not match its exact descriptor/handler `
                    + 'digests.',
                );
            }
            const binding: PackageRuntimeBinding = Object.freeze({
                ...expected.binding,
            });
            const connectionPackageBinding = descriptor.kind === 'integration'
                ? Object.freeze({
                    packageName: snapshot.packageName,
                    packageVersion: snapshot.packageVersion,
                    credentialSchemaVersion: descriptor.credentialSchemaVersion,
                    configRevision: requiredSchema(schemas, 'config', descriptor.id).schemaDigest,
                } satisfies IntegrationConnectionPackageBinding)
                : undefined;
            descriptors.push(Object.freeze({
                packageName: snapshot.packageName,
                packageVersion: snapshot.packageVersion,
                artifactDigest,
                descriptorDigest,
                handlerDigest,
                binding,
                descriptor,
                schemas,
                ...(connectionPackageBinding === undefined
                    ? {}
                    : {connectionPackageBinding}),
            }));
        }
    }
    if (expectedDescriptors.size > 0) {
        const missing = [...expectedDescriptors.keys()].sort(compareStrings).join(', ');
        throw new PackageModuleLoadError(
            `Persisted package "${snapshot.packageName}" artifact is missing exact handlers: `
            + missing,
        );
    }
    descriptors.sort(compareLoadedDescriptors);
    const invocation = restoreModuleInvocation(snapshot, definition);
    if (completeDescriptorSet) {
        const descriptorDigest = aggregateModuleDescriptorDigest(
            definition,
            descriptors,
            invocation,
        );
        const handlerDigest = aggregateModuleHandlerDigest(descriptors);
        if (
            descriptorDigest !== snapshot.descriptorDigest
            || handlerDigest !== snapshot.handlerDigest
        ) {
            throw new PackageModuleLoadError(
                `Persisted package "${snapshot.packageName}" aggregate descriptor/handler digest `
                + 'mismatch.',
            );
        }
    }
    return Object.freeze({
        packageName: snapshot.packageName,
        packageVersion: snapshot.packageVersion,
        dependencies: snapshot.runtime.dependencies,
        artifactDigest,
        artifactBase64: snapshot.artifactBase64,
        descriptorDigest: snapshot.descriptorDigest,
        handlerDigest: snapshot.handlerDigest,
        handlerRuntime: 'artifact_only',
        definition,
        descriptors: Object.freeze(descriptors),
        ...(invocation === undefined ? {} : {invocation}),
    });
}

function restoreDescriptorSchemas(
    moduleSnapshot: PackageModuleArtifactSnapshot,
    descriptor: PackageDescriptor,
    expected: PackageModuleDescriptorSnapshot,
    schemaContractIds: ReadonlyMap<object, readonly string[]>,
): Readonly<Record<string, MaterializedPackageSchema>> {
    const schemas: Record<string, MaterializedPackageSchema> = {};
    const slots = descriptorSchemaSlots(descriptor);
    assertExactObjectKeys(
        expected.schemas,
        slots.map(({name}) => name),
        `Persisted ${descriptor.kind} descriptor "${descriptor.id}" schemas`,
    );
    for (const slot of slots) {
        const persisted = requiredSchema(expected.schemas, slot.name, descriptor.id);
        assertPersistedMaterializedSchema(persisted, descriptor.id, slot.name);
        const boundContractId = slot.contractId
            ?? (slot.schema === undefined ? undefined : getContractId(slot.schema));
        if (boundContractId !== undefined) {
            if (
                boundContractId !== persisted.contractId
                || persisted.source !== 'contract'
            ) {
                throw new PackageModuleLoadError(
                    `Persisted ${descriptor.kind} descriptor "${descriptor.id}" contract `
                    + `binding for ${slot.name} does not match the artifact.`,
                );
            }
        } else {
            if (slot.schema === undefined) {
                throw new PackageModuleLoadError(
                    `${descriptor.kind} descriptor "${descriptor.id}" has no schema for `
                    + `${slot.name}.`,
                );
            }
            const reusedIds = schemaContractIds.get(slot.schema) ?? [];
            const expectedContractId = reusedIds.length === 1
                ? reusedIds[0]
                : slot.schemaId ?? syntheticPackageSchemaId(
                    moduleSnapshot.packageName,
                    descriptor.kind,
                    descriptor.id,
                    slot.name,
                );
            const expectedSource = reusedIds.length === 1 ? 'contract' : 'zod';
            if (
                persisted.contractId !== expectedContractId
                || persisted.source !== expectedSource
            ) {
                throw new PackageModuleLoadError(
                    `Persisted ${descriptor.kind} descriptor "${descriptor.id}" schema `
                    + `identity for ${slot.name} does not match the artifact.`,
                );
            }
            const generated = materializePackageZodSchema(
                slot.schema,
                expectedContractId,
                slot.io,
            );
            assertMaterializedSchemasEqual(
                persisted,
                generated,
                `${descriptor.kind} "${descriptor.id}" ${slot.name}`,
            );
        }
        schemas[slot.name] = persisted;
    }
    return Object.freeze(schemas);
}

function restoreModuleInvocation(
    snapshot: PackageModuleArtifactSnapshot,
    definition: DefinedSproutPackage,
): LoadedPackageInvocation | undefined {
    const persisted = snapshot.runtime.invocation;
    const invocation = definition.invocation;
    if (invocation === undefined) {
        if (persisted !== undefined) {
            throw new PackageModuleLoadError(
                `Persisted package "${snapshot.packageName}" has invocation schemas but `
                + 'the exact artifact does not.',
            );
        }
        return undefined;
    }
    if (persisted === undefined) {
        throw new PackageModuleLoadError(
            `Persisted package "${snapshot.packageName}" is missing invocation schemas.`,
        );
    }
    const liveSchemas: Array<readonly ['config' | 'credential', SproutSchema]> = [];
    if (invocation.config !== undefined) {
        liveSchemas.push(['config', invocation.config]);
    }
    if (invocation.credential !== undefined) {
        liveSchemas.push(['credential', invocation.credential]);
    }
    assertExactObjectKeys(
        persisted.schemas,
        liveSchemas.map(([name]) => name),
        `Persisted package "${snapshot.packageName}" invocation schemas`,
    );
    const schemas: Record<string, MaterializedPackageSchema> = {};
    for (const [name, schema] of liveSchemas) {
        const contractId = syntheticPackageSchemaId(
            snapshot.packageName,
            'package',
            snapshot.packageName,
            name,
        );
        const expected = requiredSchema(persisted.schemas, name, snapshot.packageName);
        assertPersistedMaterializedSchema(expected, snapshot.packageName, name);
        if (expected.source !== 'zod' || expected.contractId !== contractId) {
            throw new PackageModuleLoadError(
                `Persisted package "${snapshot.packageName}" invocation schema "${name}" `
                + 'identity does not match the artifact.',
            );
        }
        const generated = materializePackageZodSchema(schema, contractId, 'input');
        assertMaterializedSchemasEqual(
            expected,
            generated,
            `package "${snapshot.packageName}" invocation ${name}`,
        );
        schemas[name] = expected;
    }
    const configRevision = Object.prototype.hasOwnProperty.call(schemas, 'config')
        ? schemas.config.schemaDigest
        : stableSha256(null);
    if (persisted.configRevision !== configRevision) {
        throw new PackageModuleLoadError(
            `Persisted package "${snapshot.packageName}" config revision does not match `
            + 'the exact invocation schema.',
        );
    }
    return Object.freeze({
        schemas: Object.freeze(schemas),
        configRevision,
    });
}

function freezePackageDefinition(definition: DefinedSproutPackage): void {
    for (const [, descriptors] of descriptorRegistries(definition)) {
        for (const descriptor of descriptors) {
            if (descriptor.kind === 'integration') {
                Object.freeze(descriptor.configSecretFields);
                Object.freeze(descriptor.credentialSecretFields);
                Object.freeze(descriptor.connector);
            }
            if (descriptor.kind === 'tool') {
                freezeRedaction(descriptor.redaction);
                Object.freeze(descriptor.surfaces);
                if (descriptor.integrationIds !== undefined) {
                    Object.freeze(descriptor.integrationIds);
                }
                freezeToolVisibility(descriptor.visibility);
            }
            Object.freeze(descriptor);
        }
    }
    if (definition.invocation !== undefined) {
        Object.freeze(definition.invocation.configSecretFields);
        Object.freeze(definition.invocation.credentialSecretFields);
        Object.freeze(definition.invocation);
    }
}

function freezeToolVisibility(visibility: SproutTool['visibility']): void {
    if (visibility === undefined) return;
    if (visibility.channels !== undefined) Object.freeze(visibility.channels);
    if (visibility.allowedAgents !== undefined) Object.freeze(visibility.allowedAgents);
    if (visibility.allowedUsers !== undefined) Object.freeze(visibility.allowedUsers);
    if (visibility.allowedWorkflows !== undefined) Object.freeze(visibility.allowedWorkflows);
    Object.freeze(visibility);
}

function freezeRedaction(
    redaction: SproutTool['redaction'],
): void {
    if (redaction === undefined) return;
    if (redaction.input !== undefined) Object.freeze(redaction.input);
    if (redaction.output !== undefined) Object.freeze(redaction.output);
    Object.freeze(redaction);
}

function collectSchemaContractIds(
    contracts: readonly SproutContract[],
): ReadonlyMap<object, readonly string[]> {
    const mutable = new Map<object, string[]>();
    for (const contract of contracts) {
        const existing = mutable.get(contract.schema) ?? [];
        existing.push(contract.id);
        mutable.set(contract.schema, existing);
    }
    return new ImmutableMap(
        [...mutable].map(([schema, ids]) => [
            schema,
            Object.freeze(ids.sort(compareStrings)),
        ]),
    );
}

function collectExistingContractOwners(
    packages: readonly DiscoveredWorkflowPackage[],
): Map<string, ContractOwner> {
    const owners = new Map<string, ContractOwner>();
    for (const discovered of packages) {
        for (const contract of discovered.contracts) {
            const previous = owners.get(contract.contractId);
            if (previous !== undefined) {
                throw duplicateContractError(
                    contract.contractId,
                    previous.packageName,
                    discovered.manifest.name,
                );
            }
            owners.set(contract.contractId, {
                packageName: discovered.manifest.name,
                contract,
            });
        }
    }
    return owners;
}

function addModuleContract(
    owners: Map<string, ContractOwner>,
    addedContracts: Map<string, DiscoveredContractSchema[]>,
    packageName: string,
    contract: DiscoveredContractSchema,
): void {
    const previous = owners.get(contract.contractId);
    if (previous !== undefined) {
        throw duplicateContractError(
            contract.contractId,
            previous.packageName,
            packageName,
        );
    }
    owners.set(contract.contractId, {packageName, contract});
    const packageContracts = addedContracts.get(packageName) ?? [];
    packageContracts.push(contract);
    addedContracts.set(packageName, packageContracts);
}

function duplicateContractError(
    contractId: string,
    firstPackage: string,
    secondPackage: string,
): PackageModuleLoadError {
    return new PackageModuleLoadError(
        `Duplicate contract "${contractId}" is declared by ${firstPackage} and ${secondPackage} `
        + 'across YAML/module package surfaces.',
    );
}

function materializeModuleDescriptors(
    draft: LoadedModuleDraft,
    contractOwners: Map<string, ContractOwner>,
    contractSchemas: Map<string, MaterializedPackageSchema>,
    addedContracts: Map<string, DiscoveredContractSchema[]>,
    zodContracts: ZodContractRegistry,
): LoadedPackageDescriptor[] {
    const loaded: LoadedPackageDescriptor[] = [];
    for (const [, descriptors] of descriptorRegistries(draft.definition)) {
        for (const descriptor of descriptors) {
            const schemas: Record<string, MaterializedPackageSchema> = {};
            for (const slot of descriptorSchemaSlots(descriptor)) {
                const schema = resolveDescriptorSchema(
                    draft,
                    descriptor,
                    slot,
                    contractOwners,
                    contractSchemas,
                );
                if (slot.schema !== undefined) {
                    const owner = contractOwners.get(schema.contractId);
                    const foreign = owner !== undefined
                        && owner.packageName !== draft.packageName;
                    if (packageContractRefId(slot.schema) === null && !foreign) {
                        zodContracts.register(schema, slot.schema);
                    } else {
                        try {
                            zodContracts.require(schema);
                        } catch (error) {
                            throw new PackageModuleLoadError(
                                `Descriptor "${descriptor.id}" ${slot.name} has no `
                                + `authoritative exact live Zod target for contract `
                                + `"${schema.contractId}" (${schema.schemaDigest}).`,
                                error,
                            );
                        }
                    }
                }
                schemas[slot.name] = schema;
                if (!contractOwners.has(schema.contractId)) {
                    const contract = moduleContract(
                        draft,
                        schema,
                        `${descriptor.kind}s/${encodeURIComponent(descriptor.id)}/${slot.name}`,
                    );
                    addModuleContract(
                        contractOwners,
                        addedContracts,
                        draft.packageName,
                        contract,
                    );
                    contractSchemas.set(schema.contractId, schema);
                }
            }
            const handlerDigest = descriptorHandlerDigest(descriptor);
            const descriptorDigest = stableSha256(
                descriptorDigestProjection(descriptor, schemas),
            );
            const binding: PackageRuntimeBinding = Object.freeze({
                packageName: draft.packageName,
                packageVersion: draft.packageVersion,
                artifactDigest: draft.artifactDigest,
                kind: descriptor.kind,
                id: descriptor.id,
                descriptorDigest,
                handlerDigest,
            });
            const connectionPackageBinding = descriptor.kind === 'integration'
                ? Object.freeze({
                    packageName: draft.packageName,
                    packageVersion: draft.packageVersion,
                    credentialSchemaVersion: descriptor.credentialSchemaVersion,
                    configRevision: requiredSchema(schemas, 'config', descriptor.id).schemaDigest,
                } satisfies IntegrationConnectionPackageBinding)
                : undefined;
            loaded.push(Object.freeze({
                packageName: draft.packageName,
                packageVersion: draft.packageVersion,
                artifactDigest: draft.artifactDigest,
                descriptorDigest,
                handlerDigest,
                binding,
                descriptor,
                schemas: Object.freeze(schemas),
                ...(connectionPackageBinding === undefined
                    ? {}
                    : {connectionPackageBinding}),
            }));
        }
    }
    return loaded.sort(compareLoadedDescriptors);
}

function resolveDescriptorSchema(
    draft: LoadedModuleDraft,
    descriptor: PackageDescriptor,
    slot: DescriptorSchemaSlot,
    contractOwners: ReadonlyMap<string, ContractOwner>,
    contractSchemas: ReadonlyMap<string, MaterializedPackageSchema>,
): MaterializedPackageSchema {
    const declaredContractId = slot.schema === undefined
        ? undefined
        : getContractId(slot.schema);
    const referencedContractId = slot.contractId
        ?? (slot.schema === undefined ? undefined : packageContractRefId(slot.schema))
        ?? declaredContractId
        ?? undefined;
    if (referencedContractId !== undefined) {
        const owner = contractOwners.get(referencedContractId);
        if (owner === undefined) {
            throw new PackageModuleLoadError(
                referencedContractId === declaredContractId
                    ? `${descriptor.kind} "${descriptor.id}" ${slot.name} uses a schema declared `
                        + `as contract "${referencedContractId}", but no package registers that `
                        + 'contract. Export the schema from the package contracts barrel so '
                        + 'getSchemas() collects it.'
                    : `${descriptor.kind} "${descriptor.id}" references unknown contract `
                        + `"${referencedContractId}" in ${slot.name}.`,
            );
        }
        assertContractDependency(
            draft.discovered,
            owner.packageName,
            referencedContractId,
        );
        if (owner.contract.sourceKind === 'inline') {
            throw new PackageModuleLoadError(
                `${descriptor.kind} "${descriptor.id}" cannot reference workflow-inline `
                + `contract "${referencedContractId}".`,
            );
        }
        const materialized = contractSchemas.get(referencedContractId);
        if (materialized === undefined) {
            throw new PackageModuleLoadError(
                `Contract "${referencedContractId}" was not materialized atomically.`,
            );
        }
        return materialized;
    }
    if (slot.schema === undefined) {
        throw new PackageModuleLoadError(
            `${descriptor.kind} "${descriptor.id}" has no schema for ${slot.name}.`,
        );
    }
    const reusedIds = draft.schemaContractIds.get(slot.schema) ?? [];
    const contractId = reusedIds.length === 1
        ? reusedIds[0]
        : slot.schemaId ?? syntheticPackageSchemaId(
            draft.packageName,
            descriptor.kind,
            descriptor.id,
            slot.name,
        );
    if (reusedIds.length === 1) {
        const materialized = contractSchemas.get(contractId);
        if (materialized === undefined) {
            throw new PackageModuleLoadError(
                `Reused package contract "${contractId}" was not materialized atomically.`,
            );
        }
        return materialized;
    }
    try {
        return materializePackageZodSchema(slot.schema, contractId, slot.io);
    } catch (error) {
        throw new PackageModuleLoadError(
            `${descriptor.kind} "${descriptor.id}" has an invalid ${slot.name} schema: `
            + (error instanceof Error ? error.message : String(error)),
            error,
        );
    }
}

function assertContractDependency(
    discovered: DiscoveredWorkflowPackage,
    ownerPackageName: string,
    contractId: string,
): void {
    if (ownerPackageName === discovered.manifest.name) return;
    if (discovered.manifest.dependencies.includes(ownerPackageName)) return;
    throw new PackageModuleLoadError(
        `Package "${discovered.manifest.name}" references contract "${contractId}" from `
        + `"${ownerPackageName}" without a direct package dependency.`,
    );
}

function materializeModuleInvocation(
    draft: LoadedModuleDraft,
): LoadedPackageInvocation | undefined {
    const invocation = draft.definition.invocation;
    if (invocation === undefined) return undefined;
    const schemas: Record<string, MaterializedPackageSchema> = {};
    if (invocation.config !== undefined) {
        schemas.config = materializePackageZodSchema(
            invocation.config,
            syntheticPackageSchemaId(
                draft.packageName,
                'package',
                draft.packageName,
                'config',
            ),
            'input',
        );
    }
    if (invocation.credential !== undefined) {
        schemas.credential = materializePackageZodSchema(
            invocation.credential,
            syntheticPackageSchemaId(
                draft.packageName,
                'package',
                draft.packageName,
                'credential',
            ),
            'input',
        );
    }
    const configRevision = Object.prototype.hasOwnProperty.call(schemas, 'config')
        ? schemas.config.schemaDigest
        : stableSha256(null);
    return Object.freeze({
        schemas: Object.freeze(schemas),
        configRevision,
    });
}

function descriptorSchemaSlots(descriptor: PackageDescriptor): readonly DescriptorSchemaSlot[] {
    const record = descriptor as unknown as Readonly<Record<string, unknown>>;
    switch (descriptor.kind) {
        case 'contract':
            return [{
                name: 'schema',
                schema: descriptor.schema,
                schemaId: descriptor.id,
                io: 'input',
            }];
        case 'entity':
        case 'relation':
            return descriptor.schema === undefined
                ? []
                : [{name: 'schema', schema: descriptor.schema, io: 'input'}];
        case 'validator':
            return [{name: 'input', schema: descriptor.input, io: 'input'}];
        case 'integration':
            return [
                {name: 'config', schema: descriptor.config, io: 'input'},
                {name: 'credential', schema: descriptor.credential, io: 'input'},
                ...(descriptor.capabilities?.repositoryAuth === true
                    ? [
                        {
                            name: 'repositoryAuthRequest',
                            schema: SproutRepositoryAuthRequestSchema,
                            schemaId: SPROUT_REPOSITORY_AUTH_REQUEST_CONTRACT_ID,
                            io: 'input' as const,
                        },
                        {
                            name: 'repositoryAuthResult',
                            schema: SproutRepositoryAuthResultSchema,
                            schemaId: SPROUT_REPOSITORY_AUTH_RESULT_CONTRACT_ID,
                            io: 'output' as const,
                        },
                    ]
                    : []),
            ];
        case 'tool':
            return [
                schemaSlot(record, 'input', 'inputContractId', 'input'),
                schemaSlot(record, 'output', 'outputContractId', 'output'),
            ];
        case 'webhook':
        case 'trigger':
            return [{name: 'event', schema: descriptor.event, io: 'output'}];
    }
}

function schemaSlot(
    descriptor: Readonly<Record<string, unknown>>,
    schemaField: string,
    contractField: string,
    io: PackageSchemaIo,
): DescriptorSchemaSlot {
    const schema = descriptor[schemaField];
    const contractId = descriptor[contractField];
    return {
        name: schemaField,
        ...(schema === undefined ? {} : {schema: schema as SproutSchema}),
        ...(contractId === undefined ? {} : {contractId: contractId as string}),
        io,
    };
}

function packageContractRefId(schema: SproutSchema): string | null {
    const metadata = z.globalRegistry.get(schema);
    const contractId: unknown = metadata?.[SPROUT_CONTRACT_REF_METADATA_KEY];
    return typeof contractId === 'string' ? contractId : null;
}

function aggregateModuleDescriptorDigest(
    definition: DefinedSproutPackage,
    descriptors: readonly LoadedPackageDescriptor[],
    invocation: LoadedPackageInvocation | undefined,
): string {
    const invocationSchemas = invocation === undefined
        ? null
        : Object.entries(invocation.schemas)
            .sort(([left], [right]) => left.localeCompare(right))
            .reduce<Record<string, string>>((acc, [name, schema]) => {
                acc[name] = schema.schemaDigest;
                return acc;
            }, {});
    return stableSha256({
        requiredHostCapabilities: [...definition.requiredHostCapabilities].sort(compareStrings),
        invocation: invocationSchemas,
        descriptors: descriptors.map(({binding}) => ({
            kind: binding.kind,
            id: binding.id,
            descriptorDigest: binding.descriptorDigest,
        })),
    });
}

function aggregateModuleHandlerDigest(
    descriptors: readonly LoadedPackageDescriptor[],
): string {
    return stableSha256(descriptors.map(({binding}) => ({
        kind: binding.kind,
        id: binding.id,
        handlerDigest: binding.handlerDigest,
    })));
}

function descriptorDigestProjection(
    descriptor: PackageDescriptor,
    schemas: Readonly<Record<string, MaterializedPackageSchema>>,
): unknown {
    const schemaDigests = Object.fromEntries(
        Object.entries(schemas)
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([name, schema]) => [name, {
                contractId: schema.contractId,
                schemaDigest: schema.schemaDigest,
            }]),
    );
    switch (descriptor.kind) {
        case 'contract':
            return {kind: descriptor.kind, id: descriptor.id, schemas: schemaDigests};
        case 'entity':
            return {
                kind: descriptor.kind,
                id: descriptor.id,
                name: descriptor.name,
                description: descriptor.description,
                contractId: descriptor.contractId ?? null,
                searchable: [...(descriptor.searchable ?? [])],
                identity: [...(descriptor.identity ?? [])],
                embeddings: [...(descriptor.embeddings ?? [])]
                    .map((slot) => ({field: slot.field, dimensions: slot.dimensions}))
                    .sort((left, right) => compareStrings(left.field, right.field)),
                schemas: schemaDigests,
            };
        case 'relation':
            return {
                kind: descriptor.kind,
                id: descriptor.id,
                name: descriptor.name,
                description: descriptor.description,
                from: [...descriptor.from].sort(compareStrings),
                to: [...descriptor.to].sort(compareStrings),
                cardinality: descriptor.cardinality ?? null,
                schemas: schemaDigests,
            };
        case 'validator':
            return {kind: descriptor.kind, id: descriptor.id, schemas: schemaDigests};
        case 'integration':
            return {
                kind: descriptor.kind,
                id: descriptor.id,
                label: descriptor.label,
                order: descriptor.order ?? null,
                capabilities: descriptor.capabilities ?? null,
                credentialSchemaVersion: descriptor.credentialSchemaVersion,
                configSecretFields: [...descriptor.configSecretFields].sort(compareStrings),
                credentialSecretFields: [...descriptor.credentialSecretFields].sort(compareStrings),
                schemas: schemaDigests,
            };
        case 'tool':
            return {
                kind: descriptor.kind,
                id: descriptor.id,
                description: descriptor.description ?? null,
                redaction: normalizedRedaction(descriptor.redaction),
                integrationIds: normalizedIntegrationIds(descriptor.integrationIds),
                effect: descriptor.effect,
                idempotent: descriptor.idempotent,
                approvalFloor: descriptor.effect === 'mutation'
                    ? descriptor.approvalFloor
                    : null,
                ...(descriptor.resolveApproval === undefined ? {} : {resolveApproval: true}),
                surfaces: [...descriptor.surfaces].sort(compareStrings),
                visibility: descriptor.visibility === undefined
                    ? null
                    : {
                        ...descriptor.visibility,
                        ...(descriptor.visibility.channels === undefined
                            ? {}
                            : {channels: [...descriptor.visibility.channels].sort(compareStrings)}),
                        ...(descriptor.visibility.allowedAgents === undefined
                            ? {}
                            : {
                                allowedAgents: [...descriptor.visibility.allowedAgents]
                                    .sort(compareStrings),
                            }),
                        ...(descriptor.visibility.allowedUsers === undefined
                            ? {}
                            : {
                                allowedUsers: [...descriptor.visibility.allowedUsers]
                                    .sort(compareStrings),
                            }),
                        ...(descriptor.visibility.allowedWorkflows === undefined
                            ? {}
                            : {
                                allowedWorkflows: [...descriptor.visibility.allowedWorkflows]
                                    .sort(compareStrings),
                            }),
                    },
                schemas: schemaDigests,
            };
        case 'webhook':
        case 'trigger':
            return {
                kind: descriptor.kind,
                id: descriptor.id,
                provider: descriptor.provider,
                schemas: schemaDigests,
            };
        default: {
            const exhaustive: never = descriptor;
            throw new PackageModuleLoadError(
                `Descriptor kind "${(exhaustive as PackageDescriptor).kind}" has no digest projection.`,
            );
        }
    }
}

function normalizedIntegrationIds(
    integrationIds: readonly string[] | undefined,
): readonly string[] | null {
    return integrationIds === undefined
        ? null
        : [...integrationIds].sort(compareStrings);
}

function assertBindingMatchesModuleSnapshot(
    snapshot: PackageModuleArtifactSnapshot,
    binding: PackageRuntimeBinding,
): void {
    if (
        binding.packageName !== snapshot.packageName
        || binding.packageVersion !== snapshot.packageVersion
        || binding.artifactDigest !== snapshot.artifactDigest
    ) {
        throw new PackageModuleLoadError(
            `Persisted descriptor "${binding.id}" binding does not match package `
            + `"${snapshot.packageName}" ${snapshot.packageVersion} artifact identity.`,
        );
    }
}

function assertCanonicalDescriptorSnapshots(
    descriptors: readonly PackageModuleDescriptorSnapshot[],
    packageName: string,
): void {
    assertCanonicalStringList(
        descriptors.map(({binding}) => descriptorKey(binding.kind, binding.id)),
        `Persisted package "${packageName}" descriptors`,
    );
}

function descriptorKey(kind: PackageDescriptorKind, id: string): string {
    return `${kind}\u0000${id}`;
}

function packageRuntimeBindingKey(binding: PackageRuntimeBinding): string {
    return [
        binding.packageName,
        binding.packageVersion,
        binding.artifactDigest,
        binding.kind,
        binding.id,
        binding.descriptorDigest,
        binding.handlerDigest,
    ].join('\u0000');
}

function collectJsonSchemaContractRefs(
    value: unknown,
    contractIds: Set<string>,
): void {
    if (Array.isArray(value)) {
        for (const item of value) collectJsonSchemaContractRefs(item, contractIds);
        return;
    }
    if (!isRecord(value)) return;
    const reference = value.$ref;
    if (typeof reference === 'string' && !reference.startsWith('#')) {
        contractIds.add(reference);
    }
    for (const nested of Object.values(value)) {
        collectJsonSchemaContractRefs(nested, contractIds);
    }
}

function assertCanonicalStringList(
    values: readonly string[],
    context: string,
): void {
    const canonical = [...new Set(values)].sort(compareStrings);
    if (
        canonical.length !== values.length
        || canonical.some((value, index) => value !== values[index])
    ) {
        throw new PackageModuleLoadError(`${context} must be unique and canonically sorted.`);
    }
}

function assertExactObjectKeys(
    value: Readonly<Record<string, unknown>>,
    expectedKeys: readonly string[],
    context: string,
): void {
    const actual = Object.keys(value).sort(compareStrings);
    const expected = [...new Set(expectedKeys)].sort(compareStrings);
    if (
        actual.length !== expected.length
        || actual.some((key, index) => key !== expected[index])
    ) {
        throw new PackageModuleLoadError(`${context} do not match the exact artifact slots.`);
    }
}

function assertPersistedMaterializedSchema(
    schema: MaterializedPackageSchema,
    descriptorId: string,
    slot: string,
): void {
    const normalized = materializePackageContractSchema(
        schema.contractId,
        schema.jsonSchema,
    );
    if (
        normalized.schemaDigest !== schema.schemaDigest
        || normalized.effectiveSchemaId !== schema.effectiveSchemaId
    ) {
        throw new PackageModuleLoadError(
            `Persisted schema "${descriptorId}" ${slot} identity/digest mismatch.`,
        );
    }
}

function assertMaterializedSchemasEqual(
    persisted: MaterializedPackageSchema,
    generated: MaterializedPackageSchema,
    context: string,
): void {
    if (
        persisted.contractId !== generated.contractId
        || persisted.schemaDigest !== generated.schemaDigest
        || persisted.effectiveSchemaId !== generated.effectiveSchemaId
        || stableJson(persisted.jsonSchema) !== stableJson(generated.jsonSchema)
    ) {
        throw new PackageModuleLoadError(
            `Persisted ${context} schema does not match the exact artifact.`,
        );
    }
}

function freezePackageModuleArtifactSnapshot(
    snapshot: z.infer<typeof PackageModuleArtifactSnapshotSchema>,
): PackageModuleArtifactSnapshot {
    return deepFreeze(snapshot) as PackageModuleArtifactSnapshot;
}

function deepFreeze<TValue>(value: TValue): TValue {
    if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value;
    if (Array.isArray(value)) {
        for (const item of value) deepFreeze(item);
    } else {
        for (const item of Object.values(value)) deepFreeze(item);
    }
    return Object.freeze(value);
}

function normalizedRedaction(
    redaction: SproutTool['redaction'],
): unknown {
    if (redaction === undefined) return null;
    return {
        input: redaction.input === undefined
            ? null
            : [...redaction.input].sort(compareStrings),
        output: redaction.output === undefined
            ? null
            : [...redaction.output].sort(compareStrings),
    };
}

function descriptorHandlerDigest(descriptor: PackageDescriptor): string {
    const handlers = descriptorHandlers(descriptor)
        .map(([name, handler]) => {
            const paired = pairedArtifactHandlerSources.get(handler);
            const source = paired?.source ?? materializedHandlerSource(
                handler,
                `${descriptor.kind} "${descriptor.id}" handler "${name}"`,
            );
            return {name, source};
        })
        .sort((left, right) => compareStrings(left.name, right.name));
    return stableSha256(handlers);
}

function descriptorHandlers(
    descriptor: PackageDescriptor,
): readonly [string, PackageDescriptorHandler][] {
    switch (descriptor.kind) {
        case 'contract':
        case 'entity':
        case 'relation':
            return [];
        case 'validator':
            return [['validate', descriptor.validate]];
        case 'integration':
            return Object.entries(descriptor.connector)
                .flatMap(([name, handler]) =>
                    typeof handler === 'function'
                        ? [[name, handler as PackageDescriptorHandler] as const]
                        : []
                );
        case 'tool':
            return descriptor.resolveApproval === undefined
                ? [['handler', descriptor.handler]]
                : [['handler', descriptor.handler], ['resolveApproval', descriptor.resolveApproval]];
        case 'webhook':
            return [['verifyAndNormalize', descriptor.verifyAndNormalize]];
        case 'trigger':
            return [['idempotencyKey', descriptor.idempotencyKey]];
    }
}

function contributionHandlerOperations(
    packageName: string,
    contributionKind: string,
    contribution: DefinedSproutPackage,
): Map<string, PackageDescriptorHandler> {
    const operations = new Map<string, PackageDescriptorHandler>();
    for (const [, descriptors] of descriptorRegistries(contribution)) {
        for (const descriptor of descriptors) {
            for (const [operation, handler] of descriptorHandlers(descriptor)) {
                const operationKey = handlerOperationKey(
                    descriptor.kind,
                    descriptor.id,
                    operation,
                );
                if (operations.has(operationKey)) {
                    throw new PackageModuleLoadError(
                        `Package "${packageName}" ${contributionKind} contribution has `
                        + `duplicate handler operation `
                        + `"${printableHandlerOperationKey(operationKey)}".`,
                    );
                }
                operations.set(operationKey, handler);
            }
        }
    }
    return operations;
}

function handlerOperationKey(
    kind: PackageDescriptorKind,
    id: string,
    operation: string,
): string {
    return `${kind}\u0000${id}\u0000${operation}`;
}

function printableHandlerOperationKey(operationKey: string): string {
    return operationKey.split('\u0000').join('/');
}

function materializedHandlerSource(
    handler: PackageDescriptorHandler,
    context: string,
): string {
    const source = readSproutDescriptorHandlerSource(handler)
        ?? Function.prototype.toString.call(handler);
    if (source.includes('[native code]')) {
        throw new PackageModuleLoadError(
            `${context} is not a materialized JavaScript function.`,
        );
    }
    return source;
}

function moduleContract(
    draft: LoadedModuleDraft,
    schema: MaterializedPackageSchema,
    fragment: string,
): DiscoveredContractSchema {
    const entrypoint = draft.discovered.manifest.module?.entrypoint
        .replace(/^(?:\.\/)+/u, '');
    if (entrypoint === undefined) {
        throw new PackageModuleLoadError(
            `Package "${draft.packageName}" has no module entrypoint for contract materialization.`,
        );
    }
    const inventoryEntry = draft.discovered.inventory.find((entry) =>
        entry.relativePath === entrypoint
    );
    if (inventoryEntry === undefined) {
        throw new PackageModuleLoadError(
            `Package "${draft.packageName}" module entrypoint is missing from inventory.`,
        );
    }
    return Object.freeze({
        contractId: schema.contractId,
        relativePath: `${entrypoint}#${fragment}`,
        sourcePath: inventoryEntry.sourcePath,
        realPath: inventoryEntry.realPath,
        schema: schema.jsonSchema,
        schemaYaml: stableJson(schema.jsonSchema),
        schemaSha256: schema.schemaDigest.slice('sha256:'.length),
        sourceKind: 'module',
        workflowName: null,
        usage: null,
        stepId: null,
    });
}

function enrichPackages(
    packages: readonly DiscoveredWorkflowPackage[],
    addedContracts: ReadonlyMap<string, readonly DiscoveredContractSchema[]>,
    modules: readonly LoadedPackageModule[],
): DiscoveredWorkflowPackage[] {
    const modulesByPackage = new Map(modules.map((module) => [
        module.packageName,
        module,
    ]));
    return packages.map((discovered) => {
        const additions = addedContracts.get(discovered.manifest.name) ?? [];
        const module = modulesByPackage.get(discovered.manifest.name);
        const integrationAdditions = module === undefined
            ? []
            : module.descriptors.flatMap((loaded) =>
                loaded.descriptor.kind === 'integration'
                    ? [moduleIntegration(discovered, loaded.descriptor)]
                    : []
            );
        if (additions.length === 0 && integrationAdditions.length === 0) {
            return discovered;
        }
        const contracts = [...discovered.contracts, ...additions]
            .sort((left, right) =>
                compareStrings(left.contractId, right.contractId)
                || compareStrings(left.relativePath, right.relativePath)
            );
        const integrations = [...discovered.integrations, ...integrationAdditions]
            .sort((left, right) =>
                compareStrings(left.id, right.id)
                || compareStrings(left.relativePath, right.relativePath)
            );
        return Object.freeze({
            ...discovered,
            contracts: Object.freeze(contracts),
            integrations: Object.freeze(integrations),
        });
    });
}

function moduleIntegration(
    discovered: DiscoveredWorkflowPackage,
    descriptor: SproutIntegration,
): DiscoveredIntegrationProvider {
    const entrypoint = discovered.manifest.module?.entrypoint
        .replace(/^(?:\.\/)+/u, '');
    if (entrypoint === undefined) {
        throw new PackageModuleLoadError(
            `Package "${discovered.manifest.name}" has no module entrypoint for `
            + `integration "${descriptor.id}".`,
        );
    }
    const inventoryEntry = discovered.inventory.find((entry) =>
        entry.relativePath === entrypoint
    );
    if (inventoryEntry === undefined) {
        throw new PackageModuleLoadError(
            `Package "${discovered.manifest.name}" module entrypoint is missing from inventory.`,
        );
    }
    const metadata = IntegrationProviderMetadataSchema.parse({
        id: descriptor.id,
        label: descriptor.label,
        ...(descriptor.order === undefined ? {} : {order: descriptor.order}),
        ...(descriptor.capabilities === undefined
            ? {}
            : {capabilities: descriptor.capabilities}),
    });
    const yaml = stableJson(metadata);
    const metadataDigest = stableSha256(metadata);
    return Object.freeze({
        id: descriptor.id,
        relativePath: `${entrypoint}#integrations/${encodeURIComponent(descriptor.id)}`,
        sourcePath: inventoryEntry.sourcePath,
        realPath: inventoryEntry.realPath,
        yaml,
        yamlSha256: stableSha256(yaml).slice('sha256:'.length),
        metadata,
        metadataDigest,
    });
}

function assertModuleDescriptorCollisions(
    modules: readonly LoadedPackageModule[],
    packages: readonly DiscoveredWorkflowPackage[],
): void {
    const owners = new Map<string, string>();
    const integrationOwners = new Map(
        packages.flatMap((discovered) =>
            discovered.integrations.map((integration) => [
                integration.id,
                `${discovered.manifest.name} YAML integration`,
            ] as const)
        ),
    );
    for (const module of modules) {
        for (const loaded of module.descriptors) {
            const {descriptor} = loaded;
            if (descriptor.id.startsWith('storage.')) {
                throw new PackageModuleLoadError(
                    `Package "${module.packageName}" cannot shadow engine namespace `
                    + `"${descriptor.id}".`,
                );
            }
            const key = `${descriptor.kind}:${descriptor.id}`;
            const previous = owners.get(key);
            if (previous !== undefined) {
                throw new PackageModuleLoadError(
                    `Duplicate package descriptor "${descriptor.id}" (${descriptor.kind}) in `
                    + `${previous} and ${module.packageName}.`,
                );
            }
            owners.set(key, module.packageName);
            if (descriptor.kind === 'integration') {
                const yamlOwner = integrationOwners.get(descriptor.id);
                if (yamlOwner !== undefined) {
                    throw new PackageModuleLoadError(
                        `Duplicate integration "${descriptor.id}" in ${yamlOwner} and `
                        + `${module.packageName} module.`,
                    );
                }
            }
        }
    }
}

function createRegistries(
    loadedModules: readonly LoadedPackageModule[],
    zodContracts: ZodContractRegistry,
): PackageModuleRegistries {
    const modules = Object.freeze([...loadedModules].sort((left, right) =>
        compareStrings(left.packageName, right.packageName)
    ));
    const registries = {
        contracts: new Map<string, LoadedPackageDescriptor<SproutContract>>(),
        entities: new Map<string, LoadedPackageDescriptor<SproutEntity>>(),
        relations: new Map<string, LoadedPackageDescriptor<SproutRelation>>(),
        validators: new Map<string, LoadedPackageDescriptor<SproutInputValidator>>(),
        integrations: new Map<string, LoadedPackageDescriptor<SproutIntegration>>(),
        tools: new Map<string, LoadedPackageDescriptor<SproutTool>>(),
        webhooks: new Map<string, LoadedPackageDescriptor<SproutWebhook>>(),
        triggers: new Map<string, LoadedPackageDescriptor<SproutTrigger>>(),
    };
    for (const module of modules) {
        for (const loaded of module.descriptors) {
            setRegistryDescriptor(registries, loaded);
        }
    }
    return Object.freeze({
        modules,
        contracts: new ImmutableMap(registries.contracts),
        entities: new ImmutableMap(registries.entities),
        relations: new ImmutableMap(registries.relations),
        validators: new ImmutableMap(registries.validators),
        integrations: new ImmutableMap(registries.integrations),
        tools: new ImmutableMap(registries.tools),
        webhooks: new ImmutableMap(registries.webhooks),
        triggers: new ImmutableMap(registries.triggers),
        zodContracts,
        activationDigest: stableSha256(modules.map((module) => ({
            packageName: module.packageName,
            packageVersion: module.packageVersion,
            artifactDigest: module.artifactDigest,
            descriptorDigest: module.descriptorDigest,
            handlerDigest: module.handlerDigest,
        }))),
    });
}

function setRegistryDescriptor(
    registries: {
        contracts: Map<string, LoadedPackageDescriptor<SproutContract>>;
        entities: Map<string, LoadedPackageDescriptor<SproutEntity>>;
        relations: Map<string, LoadedPackageDescriptor<SproutRelation>>;
        validators: Map<string, LoadedPackageDescriptor<SproutInputValidator>>;
        integrations: Map<string, LoadedPackageDescriptor<SproutIntegration>>;
        tools: Map<string, LoadedPackageDescriptor<SproutTool>>;
        webhooks: Map<string, LoadedPackageDescriptor<SproutWebhook>>;
        triggers: Map<string, LoadedPackageDescriptor<SproutTrigger>>;
    },
    loaded: LoadedPackageDescriptor,
): void {
    switch (loaded.descriptor.kind) {
        case 'contract':
            registries.contracts.set(
                loaded.descriptor.id,
                loaded as LoadedPackageDescriptor<SproutContract>,
            );
            return;
        case 'entity':
            registries.entities.set(
                loaded.descriptor.id,
                loaded as LoadedPackageDescriptor<SproutEntity>,
            );
            return;
        case 'relation':
            registries.relations.set(
                loaded.descriptor.id,
                loaded as LoadedPackageDescriptor<SproutRelation>,
            );
            return;
        case 'validator':
            registries.validators.set(
                loaded.descriptor.id,
                loaded as LoadedPackageDescriptor<SproutInputValidator>,
            );
            return;
        case 'integration':
            registries.integrations.set(
                loaded.descriptor.id,
                loaded as LoadedPackageDescriptor<SproutIntegration>,
            );
            return;
        case 'tool':
            registries.tools.set(
                loaded.descriptor.id,
                loaded as LoadedPackageDescriptor<SproutTool>,
            );
            return;
        case 'webhook':
            registries.webhooks.set(
                loaded.descriptor.id,
                loaded as LoadedPackageDescriptor<SproutWebhook>,
            );
            return;
        case 'trigger':
            registries.triggers.set(
                loaded.descriptor.id,
                loaded as LoadedPackageDescriptor<SproutTrigger>,
            );
    }
}

function descriptorRegistries(
    definition: DefinedSproutPackage,
): readonly [string, readonly PackageDescriptor[]][] {
    return [
        ['contracts', definition.contracts],
        ['entities', definition.entities],
        ['relations', definition.relations],
        ['validators', definition.validators],
        ['integrations', definition.integrations],
        ['tools', definition.tools],
        ['webhooks', definition.webhooks],
        ['triggers', definition.triggers],
    ];
}

function requiredSchema(
    schemas: Readonly<Record<string, MaterializedPackageSchema>>,
    name: string,
    descriptorId: string,
): MaterializedPackageSchema {
    if (Object.prototype.hasOwnProperty.call(schemas, name)) {
        return schemas[name];
    }
    throw new PackageModuleLoadError(
        `Descriptor "${descriptorId}" is missing materialized schema "${name}".`,
    );
}

function compareLoadedDescriptors(
    left: LoadedPackageDescriptor,
    right: LoadedPackageDescriptor,
): number {
    return compareStrings(left.binding.kind, right.binding.kind)
        || compareStrings(left.binding.id, right.binding.id);
}

function compareStrings(left: string, right: string): number {
    return left.localeCompare(right);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

class ImmutableMap<TKey, TValue> implements ReadonlyMap<TKey, TValue> {
    private readonly backing: Map<TKey, TValue>;

    public constructor(entries?: Iterable<readonly [TKey, TValue]>) {
        this.backing = new Map(entries);
    }

    public get size(): number {
        return this.backing.size;
    }

    public get(key: TKey): TValue | undefined {
        return this.backing.get(key);
    }

    public has(key: TKey): boolean {
        return this.backing.has(key);
    }

    public entries(): MapIterator<[TKey, TValue]> {
        return this.backing.entries();
    }

    public keys(): MapIterator<TKey> {
        return this.backing.keys();
    }

    public values(): MapIterator<TValue> {
        return this.backing.values();
    }

    public forEach(
        callbackfn: (value: TValue, key: TKey, map: ReadonlyMap<TKey, TValue>) => void,
        thisArg?: unknown,
    ): void {
        for (const [key, value] of this.backing) {
            callbackfn.call(thisArg, value, key, this);
        }
    }

    public [Symbol.iterator](): MapIterator<[TKey, TValue]> {
        return this.entries();
    }
}
