import {createHash} from 'node:crypto';
import {
    lstatSync,
    readFileSync,
    readdirSync,
    realpathSync,
    statSync,
    type Stats,
} from 'node:fs';
import path from 'node:path';
import {TextDecoder} from 'node:util';
import {
    IntegrationProviderMetadataSchema,
    type IntegrationProviderMetadata,
} from '@sprout/sdk';
import {JSON_SCHEMA, load as loadYaml} from 'js-yaml';
import type {z} from 'zod';
import {
    PACKAGE_JSON_FILE,
    parsePackageManifest,
    parsePackageStaticMetadataFromTransport,
    parsePackageTransport,
    type PackageManifest,
} from './package-manifest';
import {
    executeVerifiedPackageCommonJs,
    readSproutNestPackageEntrypoint,
} from './package-module-entrypoint';
import type {
    DefinedSproutNestPackage,
    DefinedSproutPackage,
    SproutNestModuleClass,
} from '@sprout/sdk/package';
import {
    materializeWorkflowLocalAgentDefinition,
    type WorkflowCatalogAgentConfig,
} from '../engine/agent-llm-resolution';
import type {WorkflowLocalAgentDefaults} from '../engine/workflow-agent-step-config';
import {
    materializeWorkflowSchemaReferences,
    WORKFLOW_INLINE_CONTRACT_ID_PREFIX,
    WorkflowLocalAgentSourcesSchema,
    type MaterializedWorkflowInlineContract,
    type WorkflowInlineContractUsage,
} from '../engine/dsl';
import {
    stableSha256,
} from '../engine/common';
import type {WorkflowLlmSelection} from '../engine/llm-selection';

const LEGACY_PACKAGE_MANIFEST_FILE = 'manifest.json';
const PACKAGE_SOURCE_DIRECTORY = 'src';
const DEFAULT_MAX_FILES = 10_000;
const DEFAULT_MAX_FILE_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_PACKAGE_BYTES = 128 * 1024 * 1024;
const TRANSIENT_BUILD_DIRECTORY_PREFIXES = [
    'dist-build-',
] as const;
const EXECUTABLE_SOURCE_EXTENSIONS = new Set([
    '.bat',
    '.c',
    '.cc',
    '.class',
    '.cmd',
    '.com',
    '.cpp',
    '.cs',
    '.cjs',
    '.cts',
    '.dll',
    '.dylib',
    '.exe',
    '.fs',
    '.fsx',
    '.go',
    '.h',
    '.hpp',
    '.jar',
    '.java',
    '.js',
    '.jsx',
    '.kt',
    '.kts',
    '.lua',
    '.mjs',
    '.mts',
    '.node',
    '.php',
    '.pl',
    '.ps1',
    '.py',
    '.pyc',
    '.r',
    '.rb',
    '.rs',
    '.scala',
    '.sh',
    '.so',
    '.swift',
    '.ts',
    '.tsx',
    '.war',
    '.wasm',
]);
const utf8Decoder = new TextDecoder('utf-8', {fatal: true});

export type WorkflowPackageDiscoveryLimits = {
    maxFiles: number;
    maxFileBytes: number;
    maxPackageBytes: number;
};

export type WorkflowPackageInventoryFile = {
    relativePath: string;
    sourcePath: string;
    realPath: string;
    sizeBytes: number;
    sha256: string;
};

export type DiscoveredWorkflowDefinition = {
    name: string;
    relativePath: string;
    sourcePath: string;
    realPath: string;
    yaml: string;
    yamlSha256: string;
    definitionSha256: string;
    definition: Readonly<Record<string, unknown>>;
    inlineContracts: readonly DiscoveredContractSchema[];
    agents: readonly DiscoveredWorkflowAgent[];
    agentsDigest: string;
    internal?: Readonly<{
        parentWorkflowName: string;
        ownerStepPath: string;
        /**
         * Set when this workflow is the pass-through child a `forEach`/`repeat`
         * over one Tool or agent lowers to. The caller's `with` is then checked
         * the way a plain step of that kind checks it.
         */
        loopCallee?: 'tool' | 'agent';
    }>;
};

export type DiscoveredWorkflowAgent = {
    name: string;
    sourceKind: 'inline' | 'file';
    sourcePath: string;
    sourceDigest: string;
    config: WorkflowCatalogAgentConfig;
    configDigest: string;
    llmSelection?: WorkflowLlmSelection;
    defaults?: WorkflowLocalAgentDefaults;
};

export type DiscoveredContractSchema = {
    contractId: string;
    relativePath: string;
    sourcePath: string;
    realPath: string;
    schema: Readonly<Record<string, unknown>>;
    schemaYaml: string;
    schemaSha256: string;
    sourceKind: 'file' | 'inline' | 'module';
    workflowName: string | null;
    usage: WorkflowInlineContractUsage | null;
    stepId: string | null;
};

export type DiscoveredIntegrationProvider = {
    id: string;
    relativePath: string;
    sourcePath: string;
    realPath: string;
    yaml: string;
    yamlSha256: string;
    metadata: IntegrationProviderMetadata;
    metadataDigest: string;
};

export type DiscoveredWorkflowPackage = {
    packageRoot: string;
    manifest: PackageManifest;
    manifestSha256: string;
    moduleArtifact?: DiscoveredPackageModuleArtifact;
    workflows: readonly DiscoveredWorkflowDefinition[];
    contracts: readonly DiscoveredContractSchema[];
    integrations: readonly DiscoveredIntegrationProvider[];
    inventory: readonly WorkflowPackageInventoryFile[];
    inventorySha256: string;
    normalizedInventorySha256: string;
    snapshotSha256: string;
};

export type DiscoveredPackageModuleArtifact = Readonly<{
    entrypoint: string;
    sourcePath: string;
    realPath: string;
    artifactDigest: string;
    artifactBase64: string;
    moduleType: SproutNestModuleClass;
    definition: DefinedSproutNestPackage;
    workflowsDirectory?: string;
    agentsDirectory?: string;
    contribution: DefinedSproutPackage;
}>;

export type DiscoverWorkflowPackageOptions = {
    workflowSourceOverrides?: ReadonlyMap<string, string>;
    limits?: Partial<WorkflowPackageDiscoveryLimits>;
    moduleEntrypoint?: string;
    allowPackageTypeScriptSources?: boolean;
    allowedCompiledArtifacts?: readonly string[];
};

export class WorkflowPackageDiscoveryError extends Error {
    public constructor(message: string, public readonly cause?: unknown) {
        super(message);
        this.name = 'WorkflowPackageDiscoveryError';
    }
}

export function discoverWorkflowPackage(
    packageRoot: string,
    manifestValue: unknown,
    options: DiscoverWorkflowPackageOptions = {},
): DiscoveredWorkflowPackage {
    const root = resolvePackageRoot(packageRoot);
    let parsedManifest: PackageManifest;
    try {
        parsedManifest = parsePackageManifest(manifestValue);
    } catch (error) {
        throw discoveryError('Package manifest is invalid', error);
    }
    const manifest = canonicalManifest(parsedManifest);
    return discoverWorkflowPackageFromManifest(root, manifest, options);
}

function discoverWorkflowPackageFromManifest(
    root: string,
    manifest: PackageManifest,
    options: DiscoverWorkflowPackageOptions,
    prepared?: Readonly<{
        inventory: readonly WorkflowPackageInventoryFile[];
        moduleArtifact: DiscoveredPackageModuleArtifact;
    }>,
): DiscoveredWorkflowPackage {
    const limits = resolveLimits(options.limits);
    const workflows = discoverWorkflowDefinitions(root, manifest.workflows, {limits, workflowSourceOverrides: options.workflowSourceOverrides});
    const fileContracts = discoverContractSchemas(root, manifest.contracts, {limits});
    const contracts = collectPackageContracts(workflows, fileContracts);
    const integrations = discoverIntegrationProviders(root, manifest.integrations, {limits});
    const moduleEntrypoint = manifest.module?.entrypoint.replace(/^(?:\.\/)+/u, '');
    const sourceInventory = prepared?.inventory ?? inventoryWorkflowPackage(root, {
        limits,
        moduleEntrypoint,
        allowPackageTypeScriptSources: options.allowPackageTypeScriptSources,
    });
    const inventory = sourceInventory.map((file) => {
        const replacement = options.workflowSourceOverrides?.get(file.relativePath);
        if (replacement === undefined) return file;
        if (!workflows.some((workflow) => workflow.relativePath === file.relativePath)) {
            throw new WorkflowPackageDiscoveryError('Source override must target an existing workflow YAML file.');
        }
        const bytes = Buffer.from(replacement, 'utf8');
        if (bytes.length > limits.maxFileBytes) throw new WorkflowPackageDiscoveryError('Workflow source override exceeds the file size limit.');
        return {...file, sizeBytes: bytes.length, sha256: sha256(bytes)};
    });
    if (
        moduleEntrypoint !== undefined
        && !inventory.some((file) => file.relativePath === moduleEntrypoint)
    ) {
        throw new WorkflowPackageDiscoveryError(
            `Package module entrypoint is missing from inventory: ${moduleEntrypoint}`,
        );
    }
    assertSelectedContentMatchesInventory(workflows, contracts, integrations, inventory);
    const manifestSha256 = sha256(stableJson(manifest));
    const inventorySha256 = sha256(stableJson(
        inventory.map(({relativePath, sha256: fileSha256, sizeBytes}) => ({
            relativePath,
            sha256: fileSha256,
            sizeBytes,
        })),
    ));
    const normalizedWorkflowDigests = new Map(workflows.map((workflow) => [
        workflow.relativePath,
        workflow.definitionSha256,
    ]));
    const normalizedInventorySha256 = sha256(stableJson(
        inventory.map(({relativePath, sha256: fileSha256, sizeBytes}) => {
            return {
                relativePath,
                sha256: normalizedWorkflowDigests.get(relativePath)
                    ?? fileSha256,
                sizeBytes: normalizedWorkflowDigests.has(relativePath)
                    ? null
                    : sizeBytes,
            };
        }),
    ));
    const snapshotSha256 = sha256(stableJson({
        manifest,
        normalizedInventorySha256,
        workflows: workflows.map(({
            name,
            relativePath,
            definitionSha256,
            agentsDigest,
        }) => ({
            name,
            relativePath,
            definitionSha256,
            agentsDigest,
        })),
        contracts: contracts.map(({contractId, relativePath, schemaSha256}) => ({
            contractId,
            relativePath,
            schemaSha256,
        })),
        integrations: integrations.map(({
            id,
            relativePath,
            yamlSha256,
            metadataDigest,
        }) => ({
            id,
            relativePath,
            yamlSha256,
            metadataDigest,
        })),
    }));

    return {
        packageRoot: root,
        manifest,
        manifestSha256,
        workflows,
        contracts,
        integrations,
        inventory,
        inventorySha256,
        normalizedInventorySha256,
        snapshotSha256,
        ...(prepared === undefined ? {} : {moduleArtifact: prepared.moduleArtifact}),
    };
}

export function loadWorkflowPackage(
    packageRoot: string,
    manifestPath = PACKAGE_JSON_FILE,
    options: DiscoverWorkflowPackageOptions = {},
): DiscoveredWorkflowPackage {
    const root = resolvePackageRoot(packageRoot);
    if (manifestPath !== PACKAGE_JSON_FILE) {
        throw new WorkflowPackageDiscoveryError(
            `Package transport must be ${PACKAGE_JSON_FILE} at the package root; `
            + 'SproutPackageModule metadata is authoritative.',
        );
    }
    return loadModuleFirstWorkflowPackage(root, options);
}

function loadModuleFirstWorkflowPackage(
    root: string,
    options: DiscoverWorkflowPackageOptions,
): DiscoveredWorkflowPackage {
    assertLegacyManifestAbsent(root);
    const limits = resolveLimits(options.limits);
    const resolvedPackageJson = resolveContainedExistingPath(
        root,
        PACKAGE_JSON_FILE,
        'package transport',
    );
    if (!statSync(resolvedPackageJson.realPath).isFile()) {
        throw new WorkflowPackageDiscoveryError(
            `Package transport is not a file: ${resolvedPackageJson.relativePath}`,
        );
    }
    const packageJsonStats = statSync(resolvedPackageJson.realPath);
    const packageJsonBytes = readVerifiedFile(
        resolvedPackageJson.realPath,
        resolvedPackageJson.relativePath,
        packageJsonStats,
        limits,
    );
    let packageJsonValue: unknown;
    try {
        packageJsonValue = JSON.parse(
            decodeUtf8(packageJsonBytes, resolvedPackageJson.relativePath),
        ) as unknown;
    } catch (error) {
        throw discoveryError(
            `Package transport "${PACKAGE_JSON_FILE}" is not valid JSON`,
            error,
        );
    }
    let transport: ReturnType<typeof parsePackageTransport>;
    let transportMetadata: ReturnType<typeof parsePackageStaticMetadataFromTransport>;
    try {
        transport = parsePackageTransport(packageJsonValue);
        transportMetadata = parsePackageStaticMetadataFromTransport(packageJsonValue);
    } catch (error) {
        throw discoveryError(`Package transport "${PACKAGE_JSON_FILE}" is invalid`, error);
    }
    const moduleEntrypoint = transport.main.replace(/^(?:\.\/)+/u, '');
    const allowedCompiledArtifacts = collectPackageCompiledArtifacts(transport);
    const inventory = inventoryWorkflowPackage(root, {
        limits,
        moduleEntrypoint,
        allowPackageTypeScriptSources: true,
        allowedCompiledArtifacts,
    });
    const inventoriedPackageJson = inventory.find(
        (file) => file.relativePath === PACKAGE_JSON_FILE,
    );
    if (
        inventoriedPackageJson?.sha256 !== sha256(packageJsonBytes)
        || inventoriedPackageJson.sizeBytes !== packageJsonBytes.byteLength
    ) {
        throw new WorkflowPackageDiscoveryError(
            `Workflow package changed while being read: ${PACKAGE_JSON_FILE}`,
        );
    }
    const inventoryEntrypoint = inventory.find(
        (file) => file.relativePath === moduleEntrypoint,
    );
    if (inventoryEntrypoint === undefined) {
        throw new WorkflowPackageDiscoveryError(
            `Package main is missing from inventory: ${moduleEntrypoint}`,
        );
    }
    const moduleBytes = readFileSync(inventoryEntrypoint.realPath);
    if (
        moduleBytes.byteLength !== inventoryEntrypoint.sizeBytes
        || sha256(moduleBytes) !== inventoryEntrypoint.sha256
    ) {
        throw new WorkflowPackageDiscoveryError(
            `Workflow package changed while being read: ${moduleEntrypoint}`,
        );
    }
    let loaded: ReturnType<typeof readSproutNestPackageEntrypoint>;
    try {
        const exported = executeVerifiedPackageCommonJs(
            moduleBytes,
            inventoryEntrypoint.realPath,
            transport.name,
        );
        loaded = readSproutNestPackageEntrypoint(exported, transport.name);
    } catch (error) {
        throw discoveryError(
            `Package "${transport.name}" main is not a valid Sprout Nest package module`,
            error,
        );
    }
    const metadata = loaded.metadata;
    if (metadata.name !== transport.name || metadata.version !== transport.version) {
        throw new WorkflowPackageDiscoveryError(
            `Package transport identity "${transport.name}@${transport.version}" does not `
            + `match SproutPackageModule metadata "${metadata.name}@${metadata.version}".`,
        );
    }
    const dependencyRanges = Object.fromEntries(
        transportMetadata.dependencies.map(({name, range}) => [name, range]),
    );
    const manifest = canonicalManifest(parsePackageManifest({
        name: transportMetadata.name,
        version: transportMetadata.version,
        engineRange: metadata.engineRange,
        ...(loaded.workflowsDirectory === undefined
            ? {}
            : {workflows: loaded.workflowsDirectory}),
        module: {
            entrypoint: transport.main,
            format: 'commonjs',
            sdkRange: transportMetadata.sdkRange,
        },
        dependencies: transportMetadata.dependencies.map(({name}) => name),
        ...(transportMetadata.dependencies.length === 0
            ? {}
            : {dependencyRanges}),
    }));
    const moduleArtifact: DiscoveredPackageModuleArtifact = Object.freeze({
        entrypoint: moduleEntrypoint,
        sourcePath: inventoryEntrypoint.sourcePath,
        realPath: inventoryEntrypoint.realPath,
        artifactDigest: `sha256:${inventoryEntrypoint.sha256}`,
        artifactBase64: moduleBytes.toString('base64'),
        moduleType: loaded.moduleType,
        definition: loaded.definition,
        ...(loaded.workflowsDirectory === undefined
            ? {}
            : {workflowsDirectory: loaded.workflowsDirectory}),
        ...(loaded.agentsDirectory === undefined
            ? {}
            : {agentsDirectory: loaded.agentsDirectory}),
        contribution: loaded.contribution,
    });
    return discoverWorkflowPackageFromManifest(root, manifest, options, {
        inventory,
        moduleArtifact,
    });
}

function collectPackageCompiledArtifacts(
    transport: ReturnType<typeof parsePackageTransport>,
): readonly string[] {
    const candidates = new Set<string>([transport.main]);
    if (typeof transport.types === 'string') candidates.add(transport.types);
    const visit = (value: unknown): void => {
        if (typeof value === 'string') {
            candidates.add(value);
            return;
        }
        if (Array.isArray(value)) {
            value.forEach(visit);
            return;
        }
        if (!isRecord(value)) return;
        Object.values(value).forEach(visit);
    };
    visit(transport.exports);
    const compiled: string[] = [];
    for (const candidate of candidates) {
        if (!candidate.endsWith('.cjs') && !candidate.endsWith('.d.ts')) continue;
        const normalized = normalizeManifestPath(candidate, 'compiled package artifact');
        if (!normalized.startsWith('dist/')) {
            throw new WorkflowPackageDiscoveryError(
                `Compiled package artifact must be under dist/: ${candidate}`,
            );
        }
        compiled.push(normalized);
    }
    return [...new Set(compiled)].sort(compareStrings);
}

function assertLegacyManifestAbsent(root: string): void {
    const legacyPath = path.join(root, LEGACY_PACKAGE_MANIFEST_FILE);
    try {
        lstatSync(legacyPath);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw discoveryError(`Cannot inspect legacy package manifest "${legacyPath}"`, error);
    }
    throw new WorkflowPackageDiscoveryError(
        `Active package "${root}" must not contain legacy ${LEGACY_PACKAGE_MANIFEST_FILE}; `
        + `SproutPackageModule metadata is authoritative.`,
    );
}

export function inventoryWorkflowPackage(
    packageRoot: string,
    options: DiscoverWorkflowPackageOptions = {},
): readonly WorkflowPackageInventoryFile[] {
    const root = resolvePackageRoot(packageRoot);
    const limits = resolveLimits(options.limits);
    const files: WorkflowPackageInventoryFile[] = [];
    const visitedDirectories = new Set<string>();
    let packageBytes = 0;
    let visitedEntryCount = 0;

    const visit = (sourceDirectory: string, relativeDirectory: string): void => {
        const realDirectory = resolveRealPathWithinRoot(root, sourceDirectory, relativeDirectory || '.');
        if (visitedDirectories.has(realDirectory)) return;
        visitedDirectories.add(realDirectory);

        const entries = readdirSync(sourceDirectory, {withFileTypes: true})
            .sort((left, right) => compareStrings(left.name, right.name));
        for (const entry of entries) {
            visitedEntryCount += 1;
            if (visitedEntryCount > limits.maxFiles * 16) {
                throw new WorkflowPackageDiscoveryError(
                    'Workflow package exceeds bounded directory inventory',
                );
            }
            const relativePath = joinRelativePath(relativeDirectory, entry.name);
            if (shouldIgnorePackageInventoryPath(relativePath)) continue;
            const sourcePath = path.join(sourceDirectory, entry.name);
            const realPath = resolveRealPathWithinRoot(root, sourcePath, relativePath);
            assertNotGitMetadataPath(root, realPath, relativePath);
            const stats = statSync(realPath);
            if (stats.isDirectory()) {
                visit(sourcePath, relativePath);
                continue;
            }
            if (!stats.isFile()) {
                throw new WorkflowPackageDiscoveryError(
                    `Unsupported package entry type: ${relativePath}`,
                );
            }
            assertDataOnlyFile(
                relativePath,
                realPath,
                stats,
                options.moduleEntrypoint,
                options.allowPackageTypeScriptSources === true,
                new Set(options.allowedCompiledArtifacts ?? []),
            );
            assertFileWithinLimits(relativePath, stats, limits);
            packageBytes += stats.size;
            if (packageBytes > limits.maxPackageBytes) {
                throw new WorkflowPackageDiscoveryError(
                    `Workflow package exceeds maxPackageBytes (${limits.maxPackageBytes})`,
                );
            }
            if (files.length >= limits.maxFiles) {
                throw new WorkflowPackageDiscoveryError(
                    `Workflow package exceeds maxFiles (${limits.maxFiles})`,
                );
            }
            const bytes = readVerifiedFile(realPath, relativePath, stats, limits);
            files.push({
                relativePath,
                sourcePath,
                realPath,
                sizeBytes: bytes.byteLength,
                sha256: sha256(bytes),
            });
        }
    };

    visit(root, '');
    return files.sort((left, right) => compareStrings(left.relativePath, right.relativePath));
}

function shouldIgnorePackageInventoryPath(relativePath: string): boolean {
    if (relativePath === '.git' || relativePath.startsWith('.git/')) return true;
    if (relativePath === 'node_modules' || relativePath.startsWith('node_modules/')) return true;
    if (relativePath === 'test' || relativePath.startsWith('test/')) return true;
    const [firstSegment] = relativePath.split('/', 1);
    return TRANSIENT_BUILD_DIRECTORY_PREFIXES.some((prefix) =>
        firstSegment.startsWith(prefix),
    );
}

export function discoverWorkflowDefinitions(
    packageRoot: string,
    directory: string | undefined,
    options: DiscoverWorkflowPackageOptions = {},
): readonly DiscoveredWorkflowDefinition[] {
    const root = resolvePackageRoot(packageRoot);
    const limits = resolveLimits(options.limits);
    if (directory === undefined) return [];
    const candidates = discoverSelectedFiles(root, [directory], {
        kind: 'workflow',
        directoryFileName: (fileName) => fileName === 'workflow.yaml',
        directoryOnly: true,
        limits,
    });
    const workflows = candidates.map((candidate): DiscoveredWorkflowDefinition => {
        const replacement = options.workflowSourceOverrides?.get(candidate.relativePath);
        const bytes = replacement === undefined ? readBoundedFile(candidate, limits) : Buffer.from(replacement, 'utf8');
        if (bytes.length > limits.maxFileBytes) throw new WorkflowPackageDiscoveryError('Workflow source override exceeds the file size limit.');
        const yaml = decodeUtf8(bytes, candidate.relativePath);
        let document: unknown;
        try {
            document = loadYaml(yaml, {schema: JSON_SCHEMA});
        } catch (error) {
            throw discoveryError(
                `Workflow "${candidate.relativePath}" is not valid YAML`,
                error,
            );
        }
        if (!isRecord(document)) {
            throw new WorkflowPackageDiscoveryError(
                `Workflow "${candidate.relativePath}" must contain a YAML object`,
            );
        }
        assertAcyclicYamlValue(document, `Workflow "${candidate.relativePath}"`);
        assertCurrentWorkflowDslVersion(document, candidate.relativePath);
        rejectWorkflowVisibilityFields(document, candidate.relativePath);
        const name = document.name;
        if (typeof name !== 'string' || name.trim() === '') {
            throw new WorkflowPackageDiscoveryError(
                `Workflow "${candidate.relativePath}" must contain a non-empty literal name`,
            );
        }
        if (name !== name.trim()) {
            throw new WorkflowPackageDiscoveryError(
                `Workflow "${candidate.relativePath}" name must not have surrounding whitespace`,
            );
        }
        let agentSources: z.output<typeof WorkflowLocalAgentSourcesSchema>;
        try {
            agentSources = WorkflowLocalAgentSourcesSchema.parse(document.agents);
        } catch (error) {
            throw discoveryError(
                `Workflow "${candidate.relativePath}" has invalid agents`,
                error,
            );
        }
        const agents = discoverWorkflowAgents(
            root,
            candidate,
            agentSources,
            limits,
        );
        let materialized: ReturnType<typeof materializeWorkflowSchemaReferences>;
        try {
            materialized = materializeWorkflowSchemaReferences(
                document,
                {localAgents: agents},
            );
        } catch (error) {
            throw discoveryError(
                `Workflow "${candidate.relativePath}" is invalid`,
                error,
            );
        }
        const materializedDefinition = materialized.document;
        rejectWorkflowSecretAndConnectionFields(materializedDefinition, candidate.relativePath);
        const definition = {
            ...materializedDefinition,
            agents: agentSources,
        };
        const agentsDigest = stableSha256(agents.map((agent) => ({
            name: agent.name,
            sourceKind: agent.sourceKind,
            sourcePath: agent.sourcePath,
            sourceDigest: agent.sourceDigest,
            configDigest: agent.configDigest,
            ...(agent.llmSelection === undefined
                ? {}
                : {llmSelection: agent.llmSelection}),
            ...(agent.defaults === undefined
                ? {}
                : {defaults: agent.defaults}),
        })));
        const inlineContracts = materialized.inlineContracts.map((contract) =>
            toDiscoveredInlineContract(candidate, name, contract)
        );
        return {
            name,
            relativePath: candidate.relativePath,
            sourcePath: candidate.sourcePath,
            realPath: candidate.realPath,
            yaml,
            yamlSha256: sha256(bytes),
            definitionSha256: sha256(stableJson({
                definition,
                inlineContracts: inlineContracts.map((contract) => ({
                    contractId: contract.contractId,
                    usage: contract.usage,
                    stepId: contract.stepId,
                    schema: contract.schema,
                })),
                agentsDigest,
            })),
            definition,
            inlineContracts,
            agents,
            agentsDigest,
        };
    });
    const names = new Map<string, string>();
    for (const workflow of workflows) {
        const previous = names.get(workflow.name);
        if (previous !== undefined) {
            throw new WorkflowPackageDiscoveryError(
                `Duplicate workflow name "${workflow.name}": ${previous}, ${workflow.relativePath}`,
            );
        }
        names.set(workflow.name, workflow.relativePath);
    }
    return workflows;
}

function discoverWorkflowAgents(
    root: string,
    workflowFile: SelectedFile,
    sources: z.output<typeof WorkflowLocalAgentSourcesSchema>,
    limits: WorkflowPackageDiscoveryLimits,
): readonly DiscoveredWorkflowAgent[] {
    const inlineSources = sources.definitions;
    const pathSources = sources.include;
    const workflowDirectory = path.posix.dirname(workflowFile.relativePath);
    const selectedFiles = discoverSelectedFiles(
        root,
        pathSources.map((source) => {
            const withoutPrefix = source.replace(/^(?:\.\/)+/u, '');
            return workflowDirectory === '.'
                ? withoutPrefix || '.'
                : path.posix.join(workflowDirectory, withoutPrefix || '.');
        }),
        {
            kind: 'agent',
            directoryFileName: (fileName) => /\.ya?ml$/u.test(fileName),
            explicitFileName: (fileName) => /\.ya?ml$/u.test(fileName),
            expectedExplicitDescription: 'a .yaml or .yml file',
            limits,
        },
    );
    const agents: DiscoveredWorkflowAgent[] = [];

    for (const source of inlineSources) {
        agents.push(toDiscoveredWorkflowAgent(
            source,
            'inline',
            `${workflowFile.relativePath}#agents/${source.name}`,
            stableSha256(source),
        ));
    }
    for (const selectedFile of selectedFiles) {
        const bytes = readBoundedFile(selectedFile, limits);
        const yaml = decodeUtf8(bytes, selectedFile.relativePath);
        let document: unknown;
        try {
            document = loadYaml(yaml, {schema: JSON_SCHEMA});
        } catch (error) {
            throw discoveryError(
                `Workflow agent "${selectedFile.relativePath}" is not valid YAML`,
                error,
            );
        }
        if (!isRecord(document)) {
            throw new WorkflowPackageDiscoveryError(
                `Workflow agent "${selectedFile.relativePath}" must contain a YAML object`,
            );
        }
        rejectWorkflowSecretAndConnectionFields(document, selectedFile.relativePath);
        agents.push(toDiscoveredWorkflowAgent(
            document,
            'file',
            selectedFile.relativePath,
            `sha256:${sha256(bytes)}`,
        ));
    }

    agents.sort((left, right) =>
        compareStrings(left.name, right.name)
        || compareStrings(left.sourcePath, right.sourcePath)
    );
    const names = new Map<string, string>();
    for (const agent of agents) {
        const previous = names.get(agent.name);
        if (previous !== undefined) {
            throw new WorkflowPackageDiscoveryError(
                `Duplicate workflow agent name "${agent.name}" for workflow `
                + `"${workflowFile.relativePath}": ${previous}, ${agent.sourcePath}`,
            );
        }
        names.set(agent.name, agent.sourcePath);
    }
    return agents;
}

function toDiscoveredWorkflowAgent(
    source: unknown,
    sourceKind: DiscoveredWorkflowAgent['sourceKind'],
    sourcePath: string,
    sourceDigest: string,
): DiscoveredWorkflowAgent {
    try {
        const materialized = materializeWorkflowLocalAgentDefinition(source);
        return {
            name: materialized.config.name,
            sourceKind,
            sourcePath,
            sourceDigest,
            config: materialized.config,
            configDigest: stableSha256(materialized.config),
            ...(materialized.llmSelection === undefined
                ? {}
                : {llmSelection: materialized.llmSelection}),
            ...(materialized.defaults === undefined
                ? {}
                : {defaults: materialized.defaults}),
        };
    } catch (error) {
        throw discoveryError(
            `Workflow agent "${sourcePath}" is invalid`,
            error,
        );
    }
}

export function discoverContractSchemas(
    packageRoot: string,
    directory: string | undefined,
    options: DiscoverWorkflowPackageOptions = {},
): readonly DiscoveredContractSchema[] {
    const root = resolvePackageRoot(packageRoot);
    const limits = resolveLimits(options.limits);
    if (directory === undefined) return [];
    const candidates = discoverSelectedFiles(root, [directory], {
        kind: 'contract',
        directoryFileName: (fileName) => /\.schema\.ya?ml$/u.test(fileName),
        directoryOnly: true,
        limits,
    });
    const contracts = candidates.map((candidate): DiscoveredContractSchema => {
        const bytes = readBoundedFile(candidate, limits);
        const schemaYaml = decodeUtf8(bytes, candidate.relativePath);
        let schema: unknown;
        try {
            schema = loadYaml(schemaYaml, {schema: JSON_SCHEMA});
        } catch (error) {
            throw discoveryError(
                `Contract "${candidate.relativePath}" is not valid YAML`,
                error,
            );
        }
        if (!isRecord(schema)) {
            throw new WorkflowPackageDiscoveryError(
                `Contract "${candidate.relativePath}" must contain a YAML object`,
            );
        }
        assertAcyclicYamlValue(schema, `Contract "${candidate.relativePath}"`);
        assertNoEngineOwnedInlineContractReferences(schema, candidate.relativePath);
        const contractId = schema.$id;
        if (typeof contractId !== 'string' || contractId.trim() === '') {
            throw new WorkflowPackageDiscoveryError(
                `Contract "${candidate.relativePath}" must contain a non-empty $id`,
            );
        }
        if (contractId !== contractId.trim()) {
            throw new WorkflowPackageDiscoveryError(
                `Contract "${candidate.relativePath}" $id must not have surrounding whitespace`,
            );
        }
        if (contractId.startsWith(WORKFLOW_INLINE_CONTRACT_ID_PREFIX)) {
            throw new WorkflowPackageDiscoveryError(
                `Contract "${candidate.relativePath}" cannot use engine-owned inline contract `
                + `namespace "${WORKFLOW_INLINE_CONTRACT_ID_PREFIX}"`,
            );
        }
        return {
            contractId,
            relativePath: candidate.relativePath,
            sourcePath: candidate.sourcePath,
            realPath: candidate.realPath,
            schema,
            schemaYaml,
            schemaSha256: sha256(bytes),
            sourceKind: 'file',
            workflowName: null,
            usage: null,
            stepId: null,
        };
    });
    const ids = new Map<string, string>();
    for (const contract of contracts) {
        const previous = ids.get(contract.contractId);
        if (previous !== undefined) {
            throw new WorkflowPackageDiscoveryError(
                `Duplicate contract $id "${contract.contractId}": ${previous}, ${contract.relativePath}`,
            );
        }
        ids.set(contract.contractId, contract.relativePath);
    }
    return contracts;
}

function toDiscoveredInlineContract(
    workflowFile: SelectedFile,
    workflowName: string,
    contract: MaterializedWorkflowInlineContract,
): DiscoveredContractSchema {
    const relativePath = `${workflowFile.relativePath}#${inlineContractSourceFragment(contract)}`;
    return {
        contractId: contract.contractId,
        relativePath,
        sourcePath: workflowFile.sourcePath,
        realPath: workflowFile.realPath,
        schema: contract.schema,
        schemaYaml: stableJson(contract.schema),
        schemaSha256: stableSha256(contract.schema).slice('sha256:'.length),
        sourceKind: 'inline',
        workflowName,
        usage: contract.usage,
        stepId: contract.stepId,
    };
}

function inlineContractSourceFragment(
    contract: MaterializedWorkflowInlineContract,
): string {
    if (contract.usage === 'workflow_input') return 'inputSchema';
    if (contract.usage === 'workflow_output') return 'outputSchema';
    return `steps/${contract.stepId ?? 'unknown'}/outputSchema`;
}

function collectPackageContracts(
    workflows: readonly DiscoveredWorkflowDefinition[],
    fileContracts: readonly DiscoveredContractSchema[],
): readonly DiscoveredContractSchema[] {
    const contracts = [
        ...fileContracts,
        ...workflows.flatMap((workflow) => workflow.inlineContracts),
    ].sort((left, right) =>
        compareStrings(left.contractId, right.contractId)
        || compareStrings(left.relativePath, right.relativePath)
    );
    const ids = new Map<string, string>();
    for (const contract of contracts) {
        const previous = ids.get(contract.contractId);
        if (previous !== undefined) {
            throw new WorkflowPackageDiscoveryError(
                `Duplicate contract $id "${contract.contractId}": `
                + `${previous}, ${contract.relativePath}`,
            );
        }
        ids.set(contract.contractId, contract.relativePath);
    }
    return contracts;
}

export function discoverIntegrationProviders(
    packageRoot: string,
    directory: string | undefined,
    options: DiscoverWorkflowPackageOptions = {},
): readonly DiscoveredIntegrationProvider[] {
    const root = resolvePackageRoot(packageRoot);
    const limits = resolveLimits(options.limits);
    if (directory === undefined) return [];
    const candidates = discoverSelectedFiles(root, [directory], {
        kind: 'integration',
        directoryFileName: (fileName) => fileName === 'integration.yaml',
        directoryOnly: true,
        limits,
    });
    const integrations = candidates.map((candidate): DiscoveredIntegrationProvider => {
        const bytes = readBoundedFile(candidate, limits);
        const yaml = decodeUtf8(bytes, candidate.relativePath);
        let document: unknown;
        try {
            document = loadYaml(yaml, {schema: JSON_SCHEMA});
        } catch (error) {
            throw discoveryError(
                `Integration "${candidate.relativePath}" is not valid YAML`,
                error,
            );
        }
        assertAcyclicYamlValue(document, `Integration "${candidate.relativePath}"`);
        let metadata: IntegrationProviderMetadata;
        try {
            metadata = IntegrationProviderMetadataSchema.parse(document);
        } catch (error) {
            throw discoveryError(
                `Integration "${candidate.relativePath}" is invalid`,
                error,
            );
        }
        return {
            id: metadata.id,
            relativePath: candidate.relativePath,
            sourcePath: candidate.sourcePath,
            realPath: candidate.realPath,
            yaml,
            yamlSha256: sha256(bytes),
            metadata,
            metadataDigest: stableSha256(metadata),
        };
    });
    const ids = new Map<string, string>();
    for (const integration of integrations) {
        const previous = ids.get(integration.id);
        if (previous !== undefined) {
            throw new WorkflowPackageDiscoveryError(
                `Duplicate integration id "${integration.id}": `
                + `${previous}, ${integration.relativePath}`,
            );
        }
        ids.set(integration.id, integration.relativePath);
    }
    return integrations;
}

type SelectedFile = {
    relativePath: string;
    sourcePath: string;
    realPath: string;
    stats: Stats;
    physicalId: string;
};

type SelectedFileKind = 'agent' | 'contract' | 'integration' | 'workflow';

type SelectedFileDiscoveryOptions = {
    kind: SelectedFileKind;
    directoryFileName: (fileName: string) => boolean;
    directoryOnly?: boolean;
    explicitFileName?: (fileName: string) => boolean;
    expectedExplicitDescription?: string;
    limits: WorkflowPackageDiscoveryLimits;
};

function discoverSelectedFiles(
    root: string,
    rawEntries: readonly string[],
    options: SelectedFileDiscoveryOptions,
): SelectedFile[] {
    const entries = [...rawEntries].sort(compareStrings);
    const selected: SelectedFile[] = [];
    let visitedEntryCount = 0;

    const visitDirectory = (
        sourceDirectory: string,
        relativeDirectory: string,
        ancestors: ReadonlySet<string>,
    ): void => {
        const realDirectory = resolveRealPathWithinRoot(root, sourceDirectory, relativeDirectory);
        const directoryStats = statSync(realDirectory);
        const directoryId = physicalId(realDirectory, directoryStats);
        if (ancestors.has(directoryId)) {
            throw new WorkflowPackageDiscoveryError(
                `Symbolic-link directory cycle in ${options.kind} path: ${relativeDirectory}`,
            );
        }
        const nextAncestors = new Set(ancestors);
        nextAncestors.add(directoryId);
        const directoryEntries = readdirSync(sourceDirectory, {withFileTypes: true})
            .sort((left, right) => compareStrings(left.name, right.name));
        for (const entry of directoryEntries) {
            const relativePath = joinRelativePath(relativeDirectory, entry.name);
            if (relativePath === '.git' || relativePath.startsWith('.git/')) continue;
            visitedEntryCount += 1;
            if (visitedEntryCount > options.limits.maxFiles * 4) {
                throw new WorkflowPackageDiscoveryError(
                    `${capitalize(options.kind)} discovery exceeds bounded directory inventory`,
                );
            }
            const sourcePath = path.join(sourceDirectory, entry.name);
            const realPath = resolveRealPathWithinRoot(root, sourcePath, relativePath);
            const stats = statSync(realPath);
            if (stats.isDirectory()) {
                visitDirectory(sourcePath, relativePath, nextAncestors);
                continue;
            }
            if (!stats.isFile()) continue;
            if (!options.directoryFileName(entry.name)) continue;
            selected.push(toSelectedFile(relativePath, sourcePath, realPath, stats));
        }
    };

    for (const rawEntry of entries) {
        const resolved = resolveContainedExistingPath(root, rawEntry, options.kind);
        const stats = statSync(resolved.realPath);
        const beforeCount = selected.length;
        if (stats.isDirectory()) {
            visitDirectory(resolved.sourcePath, resolved.relativePath, new Set());
            if (selected.length === beforeCount) {
                throw new WorkflowPackageDiscoveryError(
                    `${capitalize(options.kind)} directory contains no matching files: ${resolved.relativePath}`,
                );
            }
            continue;
        }
        if (!stats.isFile()) {
            throw new WorkflowPackageDiscoveryError(
                `${capitalize(options.kind)} path is neither a directory nor a file: ${resolved.relativePath}`,
            );
        }
        if (options.directoryOnly) {
            throw new WorkflowPackageDiscoveryError(
                `${capitalize(options.kind)} path must be a directory: ${resolved.relativePath}`,
            );
        }
        if (
            options.explicitFileName === undefined
            || !options.explicitFileName(path.basename(resolved.relativePath))
        ) {
            throw new WorkflowPackageDiscoveryError(
                `Explicit ${options.kind} path must be `
                + `${options.expectedExplicitDescription ?? 'a supported file'}: `
                + resolved.relativePath,
            );
        }
        selected.push(toSelectedFile(
            resolved.relativePath,
            resolved.sourcePath,
            resolved.realPath,
            stats,
        ));
    }

    selected.sort((left, right) => compareStrings(left.relativePath, right.relativePath));
    const physicalFiles = new Map<string, string>();
    for (const file of selected) {
        const previous = physicalFiles.get(file.physicalId);
        if (previous !== undefined) {
            throw new WorkflowPackageDiscoveryError(
                `Duplicate physical ${options.kind} file: ${previous}, ${file.relativePath}`,
            );
        }
        physicalFiles.set(file.physicalId, file.relativePath);
    }
    if (selected.length > options.limits.maxFiles) {
        throw new WorkflowPackageDiscoveryError(
            `${capitalize(options.kind)} discovery exceeds maxFiles (${options.limits.maxFiles})`,
        );
    }
    return selected;
}

function resolvePackageRoot(packageRoot: string): string {
    let root: string;
    try {
        root = realpathSync(packageRoot);
    } catch (error) {
        throw discoveryError(`Workflow package root does not exist: ${packageRoot}`, error);
    }
    if (!statSync(root).isDirectory()) {
        throw new WorkflowPackageDiscoveryError(
            `Workflow package root is not a directory: ${packageRoot}`,
        );
    }
    return root;
}

function resolveContainedExistingPath(
    root: string,
    rawRelativePath: string,
    kind: string,
): {relativePath: string; sourcePath: string; realPath: string} {
    const relativePath = normalizeManifestPath(rawRelativePath, kind);
    const sourcePath = relativePath === '.' ? root : path.resolve(root, relativePath);
    assertPathWithinRoot(root, sourcePath, relativePath);
    try {
        lstatSync(sourcePath);
    } catch (error) {
        throw discoveryError(
            `${capitalize(kind)} path does not exist: ${relativePath}`,
            error,
        );
    }
    const realPath = resolveRealPathWithinRoot(root, sourcePath, relativePath);
    return {relativePath, sourcePath, realPath};
}

function normalizeManifestPath(rawPath: string, kind: string): string {
    if (typeof rawPath !== 'string') {
        throw new WorkflowPackageDiscoveryError(
            `${capitalize(kind)} path must be a non-empty relative directory string`,
        );
    }
    if (rawPath.trim() === '') {
        throw new WorkflowPackageDiscoveryError(
            `${capitalize(kind)} path must be a non-empty relative path`,
        );
    }
    if (rawPath.includes('\0') || rawPath.includes('\\')) {
        throw new WorkflowPackageDiscoveryError(
            `${capitalize(kind)} path is not a portable relative path: ${rawPath}`,
        );
    }
    if (path.posix.isAbsolute(rawPath) || path.win32.isAbsolute(rawPath)) {
        throw new WorkflowPackageDiscoveryError(
            `${capitalize(kind)} path must be relative to the package root: ${rawPath}`,
        );
    }
    const withoutPrefix = rawPath.replace(/^(?:\.\/)+/u, '');
    const normalized = path.posix.normalize(withoutPrefix || '.');
    if (normalized === '..' || normalized.startsWith('../')) {
        throw new WorkflowPackageDiscoveryError(
            `${capitalize(kind)} path escapes the package root: ${rawPath}`,
        );
    }
    return normalized;
}

function resolveRealPathWithinRoot(root: string, sourcePath: string, displayPath: string): string {
    let realPath: string;
    try {
        realPath = realpathSync(sourcePath);
    } catch (error) {
        throw discoveryError(`Cannot resolve package path "${displayPath}"`, error);
    }
    assertPathWithinRoot(root, realPath, displayPath);
    return realPath;
}

function assertPathWithinRoot(root: string, candidate: string, displayPath: string): void {
    const relative = path.relative(root, candidate);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new WorkflowPackageDiscoveryError(
            `Package path escapes the package root: ${displayPath}`,
        );
    }
}

function toSelectedFile(
    relativePath: string,
    sourcePath: string,
    realPath: string,
    stats: Stats,
): SelectedFile {
    return {
        relativePath,
        sourcePath,
        realPath,
        stats,
        physicalId: physicalId(realPath, stats),
    };
}

function physicalId(realPath: string, stats: Stats): string {
    return stats.ino === 0
        ? `real:${realPath}`
        : `inode:${stats.dev}:${stats.ino}`;
}

function readBoundedFile(
    file: SelectedFile,
    limits: WorkflowPackageDiscoveryLimits,
): Buffer {
    return readVerifiedFile(file.realPath, file.relativePath, file.stats, limits);
}

function readVerifiedFile(
    realPath: string,
    relativePath: string,
    stats: Stats,
    limits: WorkflowPackageDiscoveryLimits,
): Buffer {
    assertFileWithinLimits(relativePath, stats, limits);
    const bytes = readFileSync(realPath);
    if (bytes.byteLength !== stats.size) {
        throw new WorkflowPackageDiscoveryError(
            `Workflow package changed while being read: ${relativePath}`,
        );
    }
    if (bytes.byteLength > limits.maxFileBytes) {
        throw new WorkflowPackageDiscoveryError(
            `Package file "${relativePath}" exceeds maxFileBytes (${limits.maxFileBytes})`,
        );
    }
    return bytes;
}

function assertFileWithinLimits(
    relativePath: string,
    stats: Stats,
    limits: WorkflowPackageDiscoveryLimits,
): void {
    if (stats.size > limits.maxFileBytes) {
        throw new WorkflowPackageDiscoveryError(
            `Package file "${relativePath}" exceeds maxFileBytes (${limits.maxFileBytes})`,
        );
    }
}

function assertDataOnlyFile(
    relativePath: string,
    realPath: string,
    stats: Stats,
    moduleEntrypoint: string | undefined,
    allowPackageTypeScriptSources: boolean,
    allowedCompiledArtifacts: ReadonlySet<string>,
): void {
    const extensions = [
        path.posix.extname(relativePath.toLowerCase()),
        path.extname(realPath.toLowerCase()),
    ];
    const packageTypeScriptSource = allowPackageTypeScriptSources
        && moduleEntrypoint !== undefined
        && isPackageProductionTypeScriptSource(relativePath);
    const packageTypeDeclaration = allowPackageTypeScriptSources
        && relativePath.startsWith('dist/')
        && relativePath.endsWith('.d.ts');
    const packageCompiledArtifact = allowPackageTypeScriptSources
        && allowedCompiledArtifacts.has(relativePath)
        && relativePath.endsWith('.cjs');
    if (
        relativePath !== moduleEntrypoint
        && !packageTypeScriptSource
        && !packageTypeDeclaration
        && !packageCompiledArtifact
        && extensions.some((extension) => EXECUTABLE_SOURCE_EXTENSIONS.has(extension))
    ) {
        throw new WorkflowPackageDiscoveryError(
            `Executable code is forbidden in workflow packages: ${relativePath}`,
        );
    }
    if ((stats.mode & 0o111) !== 0) {
        throw new WorkflowPackageDiscoveryError(
            `Executable file permissions are forbidden in workflow packages: ${relativePath}`,
        );
    }
}

function isPackageProductionTypeScriptSource(relativePath: string): boolean {
    if (
        !relativePath.startsWith(`${PACKAGE_SOURCE_DIRECTORY}/`)
        || !relativePath.endsWith('.ts')
        || relativePath.endsWith('.d.ts')
    ) {
        return false;
    }
    const sourceSegments = relativePath
        .slice(PACKAGE_SOURCE_DIRECTORY.length + 1)
        .split('/');
    const fileName = sourceSegments.at(-1) ?? '';
    if (
        sourceSegments.some((segment) =>
            segment === 'test'
            || segment === 'tests'
            || segment === '__tests__'
        )
        || /\.(?:spec|test)\.ts$/u.test(fileName)
    ) {
        return false;
    }
    return sourceSegments.every((segment) =>
        segment !== ''
        && segment !== '.'
        && segment !== '..'
        && !segment.startsWith('.')
    );
}

function assertNotGitMetadataPath(
    root: string,
    realPath: string,
    displayPath: string,
): void {
    const relativeRealPath = path.relative(root, realPath);
    if (relativeRealPath.split(path.sep).includes('.git')) {
        throw new WorkflowPackageDiscoveryError(
            `Package path resolves into Git metadata: ${displayPath}`,
        );
    }
}

function assertSelectedContentMatchesInventory(
    workflows: readonly DiscoveredWorkflowDefinition[],
    contracts: readonly DiscoveredContractSchema[],
    integrations: readonly DiscoveredIntegrationProvider[],
    inventory: readonly WorkflowPackageInventoryFile[],
): void {
    const inventoryByPath = new Map(inventory.map((file) => [file.relativePath, file]));
    for (const workflow of workflows) {
        const inventoryFile = inventoryByPath.get(workflow.relativePath);
        if (inventoryFile?.sha256 !== workflow.yamlSha256) {
            throw new WorkflowPackageDiscoveryError(
                `Workflow package changed while being read: ${workflow.relativePath}`,
            );
        }
        for (const agent of workflow.agents) {
            if (agent.sourceKind !== 'file') continue;
            const agentInventoryFile = inventoryByPath.get(agent.sourcePath);
            if (`sha256:${agentInventoryFile?.sha256 ?? ''}` !== agent.sourceDigest) {
                throw new WorkflowPackageDiscoveryError(
                    `Workflow package changed while being read: ${agent.sourcePath}`,
                );
            }
        }
    }
    for (const contract of contracts) {
        if (contract.sourceKind === 'inline') continue;
        const inventoryFile = inventoryByPath.get(contract.relativePath);
        if (inventoryFile?.sha256 !== contract.schemaSha256) {
            throw new WorkflowPackageDiscoveryError(
                `Workflow package changed while being read: ${contract.relativePath}`,
            );
        }
    }
    for (const integration of integrations) {
        const inventoryFile = inventoryByPath.get(integration.relativePath);
        if (inventoryFile?.sha256 !== integration.yamlSha256) {
            throw new WorkflowPackageDiscoveryError(
                `Workflow package changed while being read: ${integration.relativePath}`,
            );
        }
    }
}

function assertCurrentWorkflowDslVersion(
    document: Readonly<Record<string, unknown>>,
    relativePath: string,
): void {
    if (document.dslVersion !== 3) {
        throw new WorkflowPackageDiscoveryError(
            `Workflow "${relativePath}" must declare dslVersion: 3; other source DSL versions `
            + 'are recovery-only.',
        );
    }
}

function rejectWorkflowVisibilityFields(
    document: Readonly<Record<string, unknown>>,
    relativePath: string,
): void {
    for (const field of ['internal', 'public', 'visibility']) {
        if (Object.prototype.hasOwnProperty.call(document, field)) {
            throw new WorkflowPackageDiscoveryError(
                `Workflow "${relativePath}" contains forbidden field "${field}"`,
            );
        }
    }
}

const FORBIDDEN_WORKFLOW_SECRET_KEYS = new Set([
    'auth',
    'authentication',
    'authorization',
    'connection',
    'connectionbinding',
    'connectionbindings',
    'credentialbinding',
    'credentialbindings',
    'credential',
    'credentials',
    'secret',
    'secrets',
    'token',
]);

const FORBIDDEN_WORKFLOW_SECRET_SUFFIXES = [
    'accesstoken',
    'apikey',
    'apitoken',
    'authorizationheader',
    'authtoken',
    'bearertoken',
    'clientcertificate',
    'clientid',
    'clientsecret',
    'passphrase',
    'password',
    'privatekey',
    'refreshtoken',
    'secretkey',
    'secretref',
    'secretvalue',
    'signingkey',
] as const;

const FORBIDDEN_WORKFLOW_SELECTOR_SUFFIXES = [
    'connectionid',
    'connectionname',
    'connectionref',
    'credentialid',
    'credentialname',
    'credentialref',
    'subscriptionid',
    'subscriptionref',
] as const;

function rejectWorkflowSecretAndConnectionFields(
    document: Readonly<Record<string, unknown>>,
    relativePath: string,
): void {
    const active = new WeakSet();
    const visit = (value: unknown, valuePath: string): void => {
        if (value === null || typeof value !== 'object') return;
        if (active.has(value)) {
            throw new WorkflowPackageDiscoveryError(
                `Workflow "${relativePath}" contains a recursive YAML alias at ${valuePath}`,
            );
        }
        active.add(value);
        if (Array.isArray(value)) {
            value.forEach((item, index) => {
                visit(item, `${valuePath}[${index}]`);
            });
        } else {
            for (const [key, nested] of Object.entries(value)) {
                const normalizedKey = key.replace(/[-_]/gu, '').toLowerCase();
                if (
                    FORBIDDEN_WORKFLOW_SECRET_KEYS.has(normalizedKey)
                    || FORBIDDEN_WORKFLOW_SECRET_SUFFIXES.some(
                        (suffix) => normalizedKey.endsWith(suffix),
                    )
                    || FORBIDDEN_WORKFLOW_SELECTOR_SUFFIXES.some(
                        (suffix) => normalizedKey.endsWith(suffix),
                    )
                ) {
                    throw new WorkflowPackageDiscoveryError(
                        `Workflow "${relativePath}" contains forbidden secret or connection `
                        + `selector field "${key}" at ${valuePath}.${key}`,
                    );
                }
                visit(nested, `${valuePath}.${key}`);
            }
        }
        active.delete(value);
    };

    visit(document, '$');
}

function canonicalManifest(manifest: PackageManifest): PackageManifest {
    const dependencyRanges = manifest.dependencyRanges === undefined
        ? undefined
        : Object.fromEntries(
            Object.entries(manifest.dependencyRanges)
                .sort(([left], [right]) => compareStrings(left, right)),
        );
    return {
        name: manifest.name,
        version: manifest.version,
        engineRange: manifest.engineRange,
        ...(manifest.workflows === undefined ? {} : {workflows: manifest.workflows}),
        ...(manifest.contracts === undefined ? {} : {contracts: manifest.contracts}),
        ...(manifest.integrations === undefined ? {} : {integrations: manifest.integrations}),
        ...(manifest.module === undefined ? {} : {module: manifest.module}),
        dependencies: [...manifest.dependencies].sort(compareStrings),
        ...(dependencyRanges === undefined ? {} : {dependencyRanges}),
    };
}

function assertAcyclicYamlValue(value: unknown, description: string): void {
    const active = new WeakSet();
    const visited = new WeakSet();
    const visit = (candidate: unknown): void => {
        if (candidate === null || typeof candidate !== 'object') return;
        if (active.has(candidate)) {
            throw new WorkflowPackageDiscoveryError(
                `${description} contains a recursive YAML alias`,
            );
        }
        if (visited.has(candidate)) return;
        active.add(candidate);
        if (Array.isArray(candidate)) {
            for (const entry of candidate) visit(entry);
        } else {
            for (const entry of Object.values(candidate)) visit(entry);
        }
        active.delete(candidate);
        visited.add(candidate);
    };
    visit(value);
}

function assertNoEngineOwnedInlineContractReferences(
    schema: Readonly<Record<string, unknown>>,
    relativePath: string,
): void {
    const visit = (value: unknown, valuePath: string): void => {
        if (value === null || typeof value !== 'object') return;
        if (Array.isArray(value)) {
            value.forEach((nested, index) => {
                visit(nested, `${valuePath}[${index}]`);
            });
            return;
        }
        for (const [key, nested] of Object.entries(value)) {
            const nestedPath = `${valuePath}.${key}`;
            if (
                key === '$ref'
                && typeof nested === 'string'
                && nested.startsWith(WORKFLOW_INLINE_CONTRACT_ID_PREFIX)
            ) {
                throw new WorkflowPackageDiscoveryError(
                    `Contract "${relativePath}" references engine-owned inline contract `
                    + `identifier at ${nestedPath}`,
                );
            }
            visit(nested, nestedPath);
        }
    };
    visit(schema, '$');
}

function resolveLimits(
    limits: Partial<WorkflowPackageDiscoveryLimits> | undefined,
): WorkflowPackageDiscoveryLimits {
    return {
        maxFiles: positiveInteger(limits?.maxFiles, DEFAULT_MAX_FILES, 'maxFiles'),
        maxFileBytes: positiveInteger(
            limits?.maxFileBytes,
            DEFAULT_MAX_FILE_BYTES,
            'maxFileBytes',
        ),
        maxPackageBytes: positiveInteger(
            limits?.maxPackageBytes,
            DEFAULT_MAX_PACKAGE_BYTES,
            'maxPackageBytes',
        ),
    };
}

function positiveInteger(value: number | undefined, fallback: number, field: string): number {
    if (value === undefined) return fallback;
    if (!Number.isSafeInteger(value) || value <= 0) {
        throw new WorkflowPackageDiscoveryError(`${field} must be a positive safe integer`);
    }
    return value;
}

function decodeUtf8(bytes: Uint8Array, source: string): string {
    try {
        return utf8Decoder.decode(bytes);
    } catch (error) {
        throw discoveryError(`Package file "${source}" is not valid UTF-8`, error);
    }
}

function sha256(value: string | Uint8Array): string {
    return createHash('sha256').update(value).digest('hex');
}

function stableJson(value: unknown): string {
    if (value === undefined) {
        throw new WorkflowPackageDiscoveryError(
            'Cannot canonicalize an undefined package value',
        );
    }
    if (value === null || typeof value !== 'object') {
        return JSON.stringify(value);
    }
    if (Array.isArray(value)) return `[${value.map((entry) => stableJson(entry)).join(',')}]`;
    const record = value as Readonly<Record<string, unknown>>;
    return `{${Object.keys(record)
        .sort(compareStrings)
        .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
        .join(',')}}`;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function joinRelativePath(directory: string, name: string): string {
    return directory === '' || directory === '.'
        ? name
        : `${directory}/${name}`;
}

function compareStrings(left: string, right: string): number {
    if (left < right) return -1;
    if (left > right) return 1;
    return 0;
}

function capitalize(value: string): string {
    return `${value.slice(0, 1).toUpperCase()}${value.slice(1)}`;
}

function discoveryError(message: string, cause: unknown): WorkflowPackageDiscoveryError {
    const details: string[] = [];
    let current: unknown = cause;
    for (let depth = 0; depth < 8 && current !== undefined; depth += 1) {
        const detail = current instanceof Error
            ? current.message
            : typeof current === 'string'
                ? current
                : 'Unknown package discovery failure';
        if (details.at(-1) !== detail) details.push(detail);
        current = current instanceof Error && 'cause' in current
            ? (current as Error & {readonly cause?: unknown}).cause
            : undefined;
    }
    return new WorkflowPackageDiscoveryError(
        `${message}: ${details.join(': ')}`,
        cause,
    );
}
