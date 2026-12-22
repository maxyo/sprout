import {
    readFileSync,
    readdirSync,
    realpathSync,
    statSync,
    type Dirent,
    type Stats,
} from 'node:fs';
import path from 'node:path';
import {satisfiesVersionRange} from '@sprout/sdk';
import {loadBuiltInAgents, loadPackageAgents} from '../agent-configs/built-in';
import {buildMemoryGraphDefinitions} from '../memory/memory-graph-definitions';
import {
    buildWorkflowCatalog,
    type BuiltWorkflowCatalog,
    type BuiltWorkflowCatalogPackage,
    type WorkflowScriptEnvironmentObservation,
} from './catalog/workflow-catalog-builder';
import {
    loadWorkflowPackage,
    type DiscoveredWorkflowPackage,
} from './catalog/workflow-package-discovery';
import {
    PACKAGE_JSON_FILE,
} from './catalog/package-manifest';
import {
    materializePackageModules,
    resolvePackageToolCompilationDescriptor,
    resolvePackageAgentToolIntegrationIds,
    type PackageModuleRegistries,
} from './catalog/package-module-loader';
import {WORKFLOW_ENGINE_VERSION} from './engine/common';

export {PACKAGE_JSON_FILE} from './catalog/package-manifest';

const MAX_CATALOG_DIRECTORIES = 10_000;
const MAX_CATALOG_PACKAGES = 1_000;
const IGNORED_CATALOG_DIRECTORIES = new Set(['.git', 'node_modules']);
const COLOCATED_NON_WORKFLOW_PACKAGE_NAMES = new Set(['@sprout/sdk']);
const LEGACY_PACKAGE_MANIFEST_FILE = 'manifest.json';

export type WorkflowPackageCatalogMode = 'package' | 'catalog';

export type WorkflowPackageCatalogValidationOptions = {
    readonly builtInAgentsPath?: string;
    readonly resolveAgentConfig?: (agentName: string) => unknown;
    readonly onWorkflowScriptEnvironment?: (
        observation: WorkflowScriptEnvironmentObservation,
    ) => void;
};

export type DiscoveredWorkflowPackageCatalog = {
    readonly rootDir: string;
    readonly mode: WorkflowPackageCatalogMode;
    readonly packageRoots: readonly string[];
    readonly packageTransportPaths: readonly string[];
    readonly discoveredPackages: readonly DiscoveredWorkflowPackage[];
};

export type ValidatedWorkflowPackageCatalog = DiscoveredWorkflowPackageCatalog & {
    readonly packageRegistries: PackageModuleRegistries;
    readonly catalog: BuiltWorkflowCatalog;
};

export class WorkflowPackageCatalogValidationError extends Error {
    public constructor(message: string, public readonly cause?: unknown) {
        super(message);
        this.name = 'WorkflowPackageCatalogValidationError';
    }
}

export function discoverWorkflowPackageCatalog(
    rootDir: string,
): DiscoveredWorkflowPackageCatalog {
    const root = resolveCatalogRoot(rootDir);
    const discoveredRoots = discoverPackageRoots(root);
    const packageRoots = Object.freeze([...discoveredRoots.packageRoots]);
    const discoveredPackages = Object.freeze(packageRoots.map((packageRoot) =>
        freezeDiscoveryPaths(loadWorkflowPackage(packageRoot))
    ));

    return Object.freeze({
        rootDir: root,
        mode: discoveredRoots.mode,
        packageRoots,
        packageTransportPaths: Object.freeze(packageRoots.map((packageRoot) =>
            path.join(packageRoot, PACKAGE_JSON_FILE)
        )),
        discoveredPackages,
    });
}

export function validateWorkflowPackageCatalog(
    rootDir: string,
    options: WorkflowPackageCatalogValidationOptions = {},
): ValidatedWorkflowPackageCatalog {
    const discovery = discoverWorkflowPackageCatalog(rootDir);
    const materialization = materializePackageModules(discovery.discoveredPackages);
    const resolveAgentConfig = options.resolveAgentConfig
        ?? catalogAgentResolver(
            options.builtInAgentsPath ?? path.resolve('agents'),
            discovery.discoveredPackages,
        );
    const catalog = buildWorkflowCatalog(materialization.packages, {
        resolveAgentConfig,
        resolveToolDescriptor: (request) =>
            resolvePackageToolCompilationDescriptor(materialization, request),
        resolveAgentToolIntegrationIds: (input) =>
            resolvePackageAgentToolIntegrationIds(materialization, input),
        zodContracts: materialization.registries.zodContracts,
        contractSynthesisFailures: materialization.synthesisFailures,
        ...(options.onWorkflowScriptEnvironment === undefined
            ? {}
            : {onWorkflowScriptEnvironment: options.onWorkflowScriptEnvironment}),
    });
    assertEngineCompatibility(catalog.packages);
    assertMemoryGraphDefinitions(materialization.registries);
    return {
        ...discovery,
        discoveredPackages: materialization.packages,
        packageRegistries: materialization.registries,
        catalog,
    };
}

/**
 * Memory entity declarations are fail-closed at build time: the runtime graph
 * degrades instead of blocking startup, so a broken declaration must be caught
 * here.
 */
function assertMemoryGraphDefinitions(registries: PackageModuleRegistries): void {
    try {
        buildMemoryGraphDefinitions(registries);
    } catch (error) {
        throw new WorkflowPackageCatalogValidationError(
            `Memory entity declarations are invalid: ${
                error instanceof Error ? error.message : String(error)
            }`,
        );
    }
}

function assertEngineCompatibility(
    packages: readonly BuiltWorkflowCatalogPackage[],
): void {
    for (const packageDefinition of packages) {
        if (
            satisfiesVersionRange(
                WORKFLOW_ENGINE_VERSION,
                packageDefinition.engineRange,
            )
        ) {
            continue;
        }
        throw new WorkflowPackageCatalogValidationError(
            `Workflow package "${packageDefinition.name}" requires engine `
            + `"${packageDefinition.engineRange}", current engine is `
            + `${WORKFLOW_ENGINE_VERSION}.`,
        );
    }
}

function freezeDiscoveryPaths(
    discoveredPackage: DiscoveredWorkflowPackage,
): DiscoveredWorkflowPackage {
    for (const workflow of discoveredPackage.workflows) Object.freeze(workflow);
    for (const inventoryFile of discoveredPackage.inventory) Object.freeze(inventoryFile);
    Object.freeze(discoveredPackage.workflows);
    Object.freeze(discoveredPackage.inventory);
    return Object.freeze(discoveredPackage);
}

function catalogAgentResolver(
    builtInAgentsPath: string,
    packages: readonly DiscoveredWorkflowPackage[],
): (agentName: string) => unknown {
    const agents = [
        ...loadBuiltInAgents(path.resolve(builtInAgentsPath)),
        ...packages.flatMap((packageDefinition) => {
            const directory = packageDefinition.moduleArtifact?.agentsDirectory;
            return directory === undefined
                ? []
                : loadPackageAgents(
                    packageDefinition.packageRoot,
                    directory,
                    packageDefinition.manifest.name,
                );
        }),
    ];
    const agentsByName = new Map<string, unknown>();
    for (const agent of agents) {
        if (agentsByName.has(agent.name)) {
            throw new WorkflowPackageCatalogValidationError(
                `Duplicate global agent "${agent.name}".`,
            );
        }
        agentsByName.set(agent.name, agent);
    }
    return (agentName) => agentsByName.get(agentName);
}

function resolveCatalogRoot(rootDir: string): string {
    const resolved = path.resolve(rootDir);
    let realRoot: string;
    try {
        realRoot = realpathSync(resolved);
    } catch (error) {
        throw new WorkflowPackageCatalogValidationError(
            `Workflow package/catalog root does not exist: ${resolved}`,
            error,
        );
    }

    let stats: Stats;
    try {
        stats = statSync(realRoot);
    } catch (error) {
        throw new WorkflowPackageCatalogValidationError(
            `Cannot inspect workflow package/catalog root: ${realRoot}`,
            error,
        );
    }
    if (!stats.isDirectory()) {
        throw new WorkflowPackageCatalogValidationError(
            `Workflow package/catalog root is not a directory: ${realRoot}`,
        );
    }
    return realRoot;
}

function discoverPackageRoots(root: string): {
    mode: WorkflowPackageCatalogMode;
    packageRoots: string[];
} {
    if (isCatalogMarkerFile(path.join(root, PACKAGE_JSON_FILE), 'package transport')) {
        return {mode: 'package', packageRoots: [root]};
    }
    assertNoLegacyManifest(root);

    const packageRoots: string[] = [];
    const visitedDirectories = new Set<string>();
    let visitedDirectoryCount = 0;

    const visit = (directory: string): void => {
        const realDirectory = realpathWithinRoot(root, directory);
        if (visitedDirectories.has(realDirectory)) {
            throw new WorkflowPackageCatalogValidationError(
                `Workflow catalog directory is reachable more than once: `
                + relativeDisplayPath(root, realDirectory),
            );
        }
        visitedDirectories.add(realDirectory);
        visitedDirectoryCount += 1;
        if (visitedDirectoryCount > MAX_CATALOG_DIRECTORIES) {
            throw new WorkflowPackageCatalogValidationError(
                `Workflow catalog exceeds ${MAX_CATALOG_DIRECTORIES} directories.`,
            );
        }

        const packageJsonPath = path.join(realDirectory, PACKAGE_JSON_FILE);
        if (isCatalogMarkerFile(
            packageJsonPath,
            'package transport',
        )) {
            if (isColocatedNonWorkflowPackage(packageJsonPath)) return;
            packageRoots.push(realDirectory);
            if (packageRoots.length > MAX_CATALOG_PACKAGES) {
                throw new WorkflowPackageCatalogValidationError(
                    `Workflow catalog exceeds ${MAX_CATALOG_PACKAGES} packages.`,
                );
            }
            return;
        }
        assertNoLegacyManifest(realDirectory);

        let entries: Dirent[];
        try {
            entries = readdirSync(realDirectory, {withFileTypes: true})
                .sort((left, right) => compareStrings(left.name, right.name));
        } catch (error) {
            throw new WorkflowPackageCatalogValidationError(
                `Cannot read workflow catalog directory: ${realDirectory}`,
                error,
            );
        }
        for (const entry of entries) {
            if (IGNORED_CATALOG_DIRECTORIES.has(entry.name)) continue;
            const entryPath = path.join(realDirectory, entry.name);
            if (entry.isDirectory()) {
                visit(entryPath);
                continue;
            }
            if (!entry.isSymbolicLink()) continue;
            const realEntry = realpathWithinRoot(root, entryPath);
            if (!statSync(realEntry).isDirectory()) continue;
            throw new WorkflowPackageCatalogValidationError(
                `Workflow catalog directory links are not allowed: `
                + relativeDisplayPath(root, entryPath),
            );
        }
    };

    visit(root);
    packageRoots.sort(compareStrings);
    if (packageRoots.length === 0) {
        throw new WorkflowPackageCatalogValidationError(
            `No ${PACKAGE_JSON_FILE} package transports found under workflow `
            + `package/catalog root: ${root}`,
        );
    }
    return {mode: 'catalog', packageRoots};
}

function isColocatedNonWorkflowPackage(packageJsonPath: string): boolean {
    let packageJson: unknown;
    try {
        packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as unknown;
    } catch (error) {
        throw new WorkflowPackageCatalogValidationError(
            `Cannot read workflow package transport: ${packageJsonPath}`,
            error,
        );
    }
    if (
        packageJson === null
        || typeof packageJson !== 'object'
        || Array.isArray(packageJson)
    ) {
        return false;
    }
    const name = (packageJson as {readonly name?: unknown}).name;
    return typeof name === 'string'
        && COLOCATED_NON_WORKFLOW_PACKAGE_NAMES.has(name);
}

function isCatalogMarkerFile(filePath: string, kind: string): boolean {
    try {
        const stats = statSync(filePath);
        if (stats.isFile()) return true;
        throw new WorkflowPackageCatalogValidationError(
            `Workflow package ${kind} is not a file: ${filePath}`,
        );
    } catch (error) {
        if (error instanceof WorkflowPackageCatalogValidationError) throw error;
        if (isMissingPathError(error)) return false;
        throw new WorkflowPackageCatalogValidationError(
            `Cannot inspect workflow package ${kind}: ${filePath}`,
            error,
        );
    }
}

function assertNoLegacyManifest(directory: string): void {
    const legacyManifestPath = path.join(directory, LEGACY_PACKAGE_MANIFEST_FILE);
    if (!isCatalogMarkerFile(legacyManifestPath, 'legacy manifest')) return;
    throw new WorkflowPackageCatalogValidationError(
        `Active workflow catalogs do not accept ${LEGACY_PACKAGE_MANIFEST_FILE}: `
        + `${legacyManifestPath}. Export SproutPackageModule metadata from the `
        + `${PACKAGE_JSON_FILE} main entrypoint instead.`,
    );
}

function isMissingPathError(error: unknown): boolean {
    return error instanceof Error
        && 'code' in error
        && (error as Error & {code?: unknown}).code === 'ENOENT';
}

function realpathWithinRoot(root: string, candidate: string): string {
    let realCandidate: string;
    try {
        realCandidate = realpathSync(candidate);
    } catch (error) {
        throw new WorkflowPackageCatalogValidationError(
            `Cannot resolve workflow catalog path: ${candidate}`,
            error,
        );
    }
    const relative = path.relative(root, realCandidate);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new WorkflowPackageCatalogValidationError(
            `Workflow catalog path escapes its root: ${candidate}`,
        );
    }
    return realCandidate;
}

function relativeDisplayPath(root: string, candidate: string): string {
    const relative = path.relative(root, candidate);
    return relative === '' ? '.' : relative.split(path.sep).join('/');
}

function compareStrings(left: string, right: string): number {
    if (left < right) return -1;
    if (left > right) return 1;
    return 0;
}
