import {createRequire} from 'node:module';
import path from 'node:path';
import {runInThisContext} from 'node:vm';
import {
    collectSproutPackageModuleArtifactContribution,
    defineSproutPackage,
    readSproutNestPackage,
    type DefinedSproutNestPackage,
    type DefinedSproutPackage,
    type SproutCollectedPackageModule,
    type SproutNestPackageMetadata,
    type SproutNestModuleClass,
    type SproutPackageDefinition,
} from '@sprout/sdk/package';

export type LoadedSproutNestPackageEntrypoint = Readonly<{
    moduleType: SproutNestModuleClass;
    metadata: SproutNestPackageMetadata;
    definition: DefinedSproutNestPackage;
    contribution: DefinedSproutPackage;
    workflowsDirectory?: string;
    agentsDirectory?: string;
}>;

export class PackageModuleEntrypointError extends Error {
    public constructor(message: string, public readonly cause?: unknown) {
        super(message);
        this.name = 'PackageModuleEntrypointError';
    }
}

export function executeVerifiedPackageCommonJs(
    bytes: Buffer,
    filename: string,
    packageName: string,
): unknown {
    let source: string;
    try {
        source = new TextDecoder('utf-8', {fatal: true}).decode(bytes);
    } catch (error) {
        throw new PackageModuleEntrypointError(
            `Package "${packageName}" module is not valid UTF-8 JavaScript.`,
            error,
        );
    }
    const hostRequire = createRequire(__filename);
    const moduleRecord: {exports: unknown} = {exports: {}};
    const wrapped = [
        '(function (exports, require, module, __filename, __dirname) {',
        '"use strict";',
        source,
        '\n})',
    ].join('\n');
    try {
        const execute = runInThisContext(wrapped, {
            filename,
            displayErrors: true,
        }) as (
            exports: unknown,
            require: NodeJS.Require,
            module: {exports: unknown},
            filename: string,
            dirname: string,
        ) => void;
        execute(
            moduleRecord.exports,
            hostRequire,
            moduleRecord,
            filename,
            path.dirname(filename),
        );
        return moduleRecord.exports;
    } catch (error) {
        if (error instanceof PackageModuleEntrypointError) throw error;
        throw new PackageModuleEntrypointError(
            `Cannot execute prebuilt module for package "${packageName}".`,
            error,
        );
    }
}

export function readSproutNestPackageEntrypoint(
    exported: unknown,
    packageName: string,
): LoadedSproutNestPackageEntrypoint {
    if (!isRecord(exported)) {
        throw new PackageModuleEntrypointError(
            `Package "${packageName}" main must export named SproutPackageModule.`,
        );
    }
    assertAllowedExportKeys(
        exported,
        new Set(['SproutPackageModule', '__esModule']),
        packageName,
    );
    if (!Object.prototype.hasOwnProperty.call(exported, 'SproutPackageModule')) {
        throw new PackageModuleEntrypointError(
            `Package "${packageName}" main must export named SproutPackageModule.`,
        );
    }
    const moduleType = exported.SproutPackageModule;
    if (typeof moduleType !== 'function') {
        throw new PackageModuleEntrypointError(
            `Package "${packageName}" SproutPackageModule export must be a module class.`,
        );
    }
    const typedModule = moduleType as SproutNestModuleClass;
    const definition = readSproutNestPackage(typedModule);
    if (definition === undefined) {
        throw new PackageModuleEntrypointError(
            `Package "${packageName}" SproutPackageModule has no SDK package metadata.`,
        );
    }
    const collected = resolvePackageContribution(typedModule, packageName);
    const collectedDefinition = Object.freeze({
        metadata: definition.metadata,
        contribution: collected.contribution,
    });
    return Object.freeze({
        moduleType: typedModule,
        metadata: definition.metadata,
        definition: collectedDefinition,
        contribution: collected.contribution,
        ...(collected.workflows === undefined
            ? {}
            : {workflowsDirectory: collected.workflows.directory}),
        ...(collected.agents === undefined
            ? {}
            : {agentsDirectory: collected.agents.directory}),
    });
}

export function readPersistedSproutPackageContribution(
    exported: unknown,
    packageName: string,
): DefinedSproutPackage {
    if (
        isRecord(exported)
        && Object.prototype.hasOwnProperty.call(exported, 'SproutPackageModule')
    ) {
        return readSproutNestPackageEntrypoint(exported, packageName).contribution;
    }
    let candidate: unknown = exported;
    if (isRecord(exported) && 'default' in exported) {
        assertAllowedExportKeys(exported, new Set(['default', '__esModule']), packageName);
        candidate = exported.default;
    }
    if (!isRecord(candidate)) {
        throw new PackageModuleEntrypointError(
            `Persisted package "${packageName}" has no recoverable package contribution.`,
        );
    }
    try {
        return defineSproutPackage(candidate as SproutPackageDefinition);
    } catch (error) {
        throw new PackageModuleEntrypointError(
            `Persisted package "${packageName}" violates the SDK package contract.`,
            error,
        );
    }
}

function resolvePackageContribution(
    moduleType: SproutNestModuleClass,
    packageName: string,
): SproutCollectedPackageModule {
    try {
        return collectSproutPackageModuleArtifactContribution(moduleType);
    } catch (error) {
        throw new PackageModuleEntrypointError(
            `Package "${packageName}" SproutPackageModule violates the SDK package-module contract.`,
            error,
        );
    }
}

function assertAllowedExportKeys(
    exported: Readonly<Record<string, unknown>>,
    allowed: ReadonlySet<string>,
    packageName: string,
): void {
    for (const key of Reflect.ownKeys(exported)) {
        if (typeof key === 'string' && allowed.has(key)) continue;
        throw new PackageModuleEntrypointError(
            `Package "${packageName}" module has unsupported export "${String(key)}".`,
        );
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
