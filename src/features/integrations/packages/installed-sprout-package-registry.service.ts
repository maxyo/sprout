import {readFileSync, realpathSync} from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';
import {
    Inject,
    Injectable,
    type OnModuleInit,
    type Type,
} from '@nestjs/common';
import {ModulesContainer} from '@nestjs/core';
import {STATIC_CONTEXT} from '@nestjs/core/injector/constants';
import type {Module as NestModule} from '@nestjs/core/injector/module';
import {
    collectSproutPackageModuleArtifactContribution,
    collectSproutPackageModuleContribution,
    type DefinedSproutPackage,
    readSproutNestPackage,
    readSproutPackageModuleDescriptorProviders,
    type SproutNestModuleClass,
} from '@sprout/sdk/package';
import {z} from 'zod';
import {
    parsePackageStaticMetadataFromTransport,
} from '../../workflows/catalog/package-manifest';

export type InstalledSproutNestModuleType = Type<unknown> & SproutNestModuleClass;

export type InstalledSproutPackageMetadata = Readonly<{
    name: string;
    version: string;
    engineRange: string;
    sdkRange: string;
    dependencies: readonly Readonly<{
        name: string;
        range: string;
    }>[];
    workflows?: Readonly<{
        directory: string;
    }>;
    agents?: Readonly<{
        directory: string;
    }>;
}>;

export type InstalledSproutPackage = Readonly<{
    identity: string;
    packageSpecifier: string;
    packageRoot: string;
    packageJsonPath: string;
    mainPath: string;
    metadata: InstalledSproutPackageMetadata;
    contribution: DefinedSproutPackage;
    moduleType: InstalledSproutNestModuleType;
}>;

export type InstalledSproutPackageImport = Readonly<{
    packageSpecifier: string;
    packageRoot: string;
    packageJsonPath: string;
    mainPath: string;
    metadata: InstalledSproutPackageMetadata;
    moduleType: InstalledSproutNestModuleType;
}>;

export const INSTALLED_SPROUT_PACKAGE_IMPORTS = Symbol(
    'INSTALLED_SPROUT_PACKAGE_IMPORTS',
);

const PackageJsonIdentitySchema = z.looseObject({
    name: z.string().min(1),
    version: z.string().min(1),
});

const resolveFromHost = createRequire(__filename);

export function resolveInstalledSproutPackageImport(
    packageSpecifier: string,
    moduleType: unknown,
): InstalledSproutPackageImport {
    if (typeof moduleType !== 'function' || !isRecord(moduleType.prototype)) {
        throw new Error(
            `Installed package "${packageSpecifier}" does not export a Nest module class.`,
        );
    }
    const installedModuleType = moduleType as InstalledSproutNestModuleType;

    const packageJsonPath = realpathSync(
        resolveFromHost.resolve(`${packageSpecifier}/package.json`),
    );
    const packageRoot = path.dirname(packageJsonPath);
    const mainPath = realpathSync(resolveFromHost.resolve(packageSpecifier));
    const relativeMainPath = path.relative(packageRoot, mainPath);
    if (
        relativeMainPath === ''
        || relativeMainPath === '..'
        || relativeMainPath.startsWith(`..${path.sep}`)
        || path.isAbsolute(relativeMainPath)
    ) {
        throw new Error(
            `Installed package "${packageSpecifier}" resolves outside its package root.`,
        );
    }

    const packageJsonValue = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as unknown;
    const packageJson = PackageJsonIdentitySchema.parse(packageJsonValue);
    const packageDefinition = readSproutNestPackage(installedModuleType);
    if (packageDefinition === undefined) {
        throw new Error(
            `Installed package "${packageSpecifier}" does not export a Sprout Nest package module.`,
        );
    }
    const artifact = collectSproutPackageModuleArtifactContribution(installedModuleType);
    const metadata = toInstalledPackageMetadata(
        packageJsonValue,
        packageDefinition.metadata.engineRange,
        artifact.workflows?.directory,
        artifact.agents?.directory,
    );
    if (
        packageJson.name !== packageSpecifier
        || metadata.name !== packageSpecifier
    ) {
        throw new Error(
            `Installed package specifier "${packageSpecifier}" does not match package.json `
            + `"${packageJson.name}" and resolved package metadata "${metadata.name}".`,
        );
    }
    if (packageJson.version !== metadata.version) {
        throw new Error(
            `Installed package "${packageSpecifier}" version mismatch: package.json has `
            + `"${packageJson.version}", resolved package metadata has "${metadata.version}".`,
        );
    }
    if (
        packageDefinition.metadata.name !== metadata.name
        || packageDefinition.metadata.version !== metadata.version
    ) {
        throw new Error(
            `Installed package "${packageSpecifier}" transport identity `
            + `"${metadata.name}@${metadata.version}" does not match @SproutPackage `
            + `metadata "${packageDefinition.metadata.name}@`
            + `${packageDefinition.metadata.version}".`,
        );
    }

    const packageExports = resolveFromHost(packageSpecifier) as unknown;
    if (
        !isRecord(packageExports)
        || packageExports.SproutPackageModule !== installedModuleType
    ) {
        throw new Error(
            `Installed package "${packageSpecifier}" must export its imported module as `
            + '"SproutPackageModule".',
        );
    }

    return Object.freeze({
        packageSpecifier,
        packageRoot,
        packageJsonPath,
        mainPath,
        metadata,
        moduleType: installedModuleType,
    });
}

@Injectable()
export class InstalledSproutPackageRegistry implements OnModuleInit {
    private snapshot: readonly InstalledSproutPackage[] | undefined;
    private packagesByName: ReadonlyMap<string, InstalledSproutPackage> | undefined;

    public constructor(
        private readonly modules: ModulesContainer,
        @Inject(INSTALLED_SPROUT_PACKAGE_IMPORTS)
        private readonly packageImports: readonly InstalledSproutPackageImport[],
    ) {}

    public onModuleInit(): void {
        this.ensureDiscovered();
    }

    public getSnapshot(): readonly InstalledSproutPackage[] {
        this.ensureDiscovered();
        if (this.snapshot === undefined) {
            throw new Error('Installed Sprout package discovery did not produce a snapshot.');
        }
        return this.snapshot;
    }

    public getByName(packageName: string): InstalledSproutPackage | undefined {
        this.ensureDiscovered();
        return this.packagesByName?.get(packageName);
    }

    public require(packageName: string, packageVersion: string): InstalledSproutPackage {
        const installed = this.getByName(packageName);
        if (installed === undefined) {
            throw new Error(
                `Sprout package "${packageName}@${packageVersion}" is not imported into the Nest graph.`,
            );
        }
        if (installed.metadata.version !== packageVersion) {
            throw new Error(
                `Sprout package "${packageName}" is imported at version `
                + `"${installed.metadata.version}", not "${packageVersion}".`,
            );
        }
        return installed;
    }

    private ensureDiscovered(): void {
        if (this.snapshot !== undefined) return;

        const discovered: InstalledSproutPackage[] = [];
        const byName = new Map<string, InstalledSproutPackage>();
        const moduleTypes = new Set<Type<unknown>>();
        const importsByModule = new Map(
            this.packageImports.map((installedImport) => [
                installedImport.moduleType,
                installedImport,
            ]),
        );

        for (const moduleRef of this.modules.values()) {
            const moduleType = moduleRef.metatype;
            if (typeof moduleType !== 'function' || moduleTypes.has(moduleType)) continue;
            moduleTypes.add(moduleType);

            const installedImport = importsByModule.get(moduleType);
            if (installedImport === undefined) {
                continue;
            }
            importsByModule.delete(moduleType);

            const identity = `${installedImport.metadata.name}@${installedImport.metadata.version}`;
            const existing = byName.get(installedImport.metadata.name);
            if (existing !== undefined) {
                throw new Error(
                    `Duplicate imported Sprout package "${installedImport.metadata.name}": `
                    + `"${existing.identity}" from "${existing.moduleType.name}" and `
                    + `"${identity}" from "${moduleType.name}".`,
                );
            }

            const contribution = this.resolveContribution(
                moduleRef,
                moduleType,
                identity,
            );
            const installed = Object.freeze({
                identity,
                packageSpecifier: installedImport.packageSpecifier,
                packageRoot: installedImport.packageRoot,
                packageJsonPath: installedImport.packageJsonPath,
                mainPath: installedImport.mainPath,
                metadata: installedImport.metadata,
                contribution,
                moduleType: moduleType as InstalledSproutNestModuleType,
            });
            byName.set(installedImport.metadata.name, installed);
            discovered.push(installed);
        }

        if (importsByModule.size > 0) {
            const missing = [...importsByModule.values()]
                .map((installedImport) => installedImport.packageSpecifier)
                .sort();
            throw new Error(
                `Installed Sprout package modules are not imported into the Nest graph: `
                + missing.join(', '),
            );
        }

        discovered.sort((left, right) => left.identity.localeCompare(right.identity));
        this.snapshot = Object.freeze(discovered);
        this.packagesByName = byName;
    }

    private resolveContribution(
        moduleRef: NestModule,
        moduleType: Type<unknown>,
        identity: string,
    ): DefinedSproutPackage {
        const descriptorProviders = readSproutPackageModuleDescriptorProviders(
            moduleType as InstalledSproutNestModuleType,
        );
        const providerInstances = descriptorProviders.map((providerClass) =>
            this.resolveDescriptorProviderInstance(
                moduleRef,
                providerClass as unknown as Type<unknown>,
                identity,
            )
        );

        try {
            return collectSproutPackageModuleContribution(
                moduleType as InstalledSproutNestModuleType,
                providerInstances,
            ).contribution;
        } catch (error) {
            throw new Error(
                `Sprout package "${identity}" failed to build its live contribution: `
                + errorMessage(error),
            );
        }
    }

    private resolveDescriptorProviderInstance(
        moduleRef: NestModule,
        providerClass: Type<unknown>,
        identity: string,
    ): object {
        const owners = this.reachableModules(moduleRef).filter((candidate) => {
            const wrapper = candidate.providers.get(providerClass);
            return wrapper !== undefined
                && wrapper.host === candidate
                && wrapper.token === providerClass
                && wrapper.metatype === providerClass;
        });
        if (owners.length !== 1) {
            throw new Error(
                `Sprout package "${identity}" descriptor provider `
                + `"${providerClass.name}" must have exactly one owning Nest feature module.`,
            );
        }
        const [owner] = owners;
        const wrapper = owner.providers.get(providerClass);
        if (
            wrapper === undefined
            || wrapper.host !== owner
            || wrapper.token !== providerClass
            || wrapper.metatype !== providerClass
            || wrapper.isAlias
            || wrapper.isTransient
        ) {
            throw new Error(
                `Sprout package "${identity}" descriptor provider `
                + `"${providerClass.name}" must be an exact direct singleton class provider in `
                + 'its owning Nest feature module providers map.',
            );
        }
        const staticInstance = wrapper.getInstanceByContextId(STATIC_CONTEXT);
        const instance = staticInstance.instance;
        if (
            staticInstance.isResolved !== true
            || !isRecord(instance)
            || !(instance instanceof providerClass)
        ) {
            throw new Error(
                `Sprout package "${identity}" descriptor provider `
                + `"${providerClass.name}" has no initialized direct provider instance.`,
            );
        }
        return instance;
    }

    private reachableModules(root: NestModule): readonly NestModule[] {
        const visited = new Set<NestModule>();
        const modules: NestModule[] = [];
        const visit = (candidate: NestModule): void => {
            if (visited.has(candidate)) return;
            visited.add(candidate);
            modules.push(candidate);
            for (const imported of candidate.imports) visit(imported);
        };
        visit(root);
        return modules;
    }
}

function toInstalledPackageMetadata(
    packageJsonValue: unknown,
    engineRange: string,
    workflowsDirectory?: string,
    agentsDirectory?: string,
): InstalledSproutPackageMetadata {
    const resolved = parsePackageStaticMetadataFromTransport(packageJsonValue);
    return Object.freeze({
        name: resolved.name,
        version: resolved.version,
        engineRange,
        sdkRange: resolved.sdkRange,
        dependencies: Object.freeze(
            resolved.dependencies.map((dependency) => Object.freeze({...dependency})),
        ),
        ...(workflowsDirectory === undefined
            ? {}
            : {
                workflows: Object.freeze({
                    directory: workflowsDirectory,
                }),
            }),
        ...(agentsDirectory === undefined
            ? {}
            : {
                agents: Object.freeze({
                    directory: agentsDirectory,
                }),
            }),
    });
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
