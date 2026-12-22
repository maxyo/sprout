import {Injectable} from '@nestjs/common';
import type {
    SproutContract,
    SproutEntity,
    SproutInputValidator,
    SproutIntegration,
    SproutRelation,
    SproutTool,
    SproutTrigger,
    SproutWebhook,
} from '@sprout/sdk';
import type {
    LoadedPackageDescriptor,
    LoadedPackageModule,
    PackageModuleArtifactSnapshot,
    PackageModuleRegistries,
    PackageRuntimeBinding,
} from './package-module-loader';
import {restorePackageModuleArtifact} from './package-module-loader';

export type PreparedPackageRuntimeActivation = Readonly<{
    activationDigest: string;
    registries: PackageModuleRegistries;
    retainedModules: ReadonlyMap<string, LoadedPackageModule>;
    unavailableModules: ReadonlyMap<string, PackageRuntimeResolutionError>;
}>;

export type PackageRuntimeRestoreFailure = Readonly<{
    packageName: string;
    packageVersion: string;
    artifactDigest: string;
    message: string;
}>;

export type PackageRuntimeModuleIdentity = Readonly<
    Pick<
        PackageRuntimeBinding,
        'packageName' | 'packageVersion' | 'artifactDigest'
    >
>;

export class PackageRuntimeResolutionError extends Error {
    public constructor(message: string) {
        super(message);
        this.name = 'PackageRuntimeResolutionError';
    }
}

export class PackageLiveNestRuntimeUnavailableError extends PackageRuntimeResolutionError {
    readonly code = 'missing_exact_live_nest_di_runtime' as const;

    public constructor(binding: PackageRuntimeModuleIdentity) {
        super(
            `Exact package artifact "${binding.packageName}" ${binding.packageVersion} `
            + `(${binding.artifactDigest}) has no exact live Nest DI runtime; recovery is `
            + 'required and active-handler fallback is forbidden.',
        );
        this.name = 'PackageLiveNestRuntimeUnavailableError';
    }
}

@Injectable()
export class PackageRuntimeRegistryService {
    private active: PackageModuleRegistries | null = null;
    private retainedModules = new Map<string, LoadedPackageModule>();
    private unavailableModules = new Map<string, PackageRuntimeResolutionError>();
    private publishing = false;
    private activeEpoch = 0;

    prepare(registries: PackageModuleRegistries): PreparedPackageRuntimeActivation {
        if (this.publishing) {
            throw new PackageRuntimeResolutionError(
                'Cannot prepare package runtime activation during catalog publication.',
            );
        }
        const retainedModules = new Map(this.retainedModules);
        const unavailableModules = new Map(this.unavailableModules);
        for (const module of [
            ...(this.active?.modules ?? []),
            ...registries.modules,
        ]) {
            const key = moduleKey(
                module.packageName,
                module.packageVersion,
                module.artifactDigest,
            );
            retainExactModule(retainedModules, module);
            unavailableModules.delete(key);
        }
        return Object.freeze({
            activationDigest: registries.activationDigest,
            registries,
            retainedModules,
            unavailableModules,
        });
    }

    restorePersisted(
        snapshots: readonly PackageModuleArtifactSnapshot[],
    ): readonly PackageRuntimeRestoreFailure[] {
        if (this.publishing) {
            throw new PackageRuntimeResolutionError(
                'Cannot restore persisted package artifacts during catalog publication.',
            );
        }
        const retainedModules = new Map(this.retainedModules);
        const failures: PackageRuntimeRestoreFailure[] = [];
        for (const snapshot of snapshots) {
            const key = moduleKey(
                snapshot.packageName,
                snapshot.packageVersion,
                snapshot.artifactDigest,
            );
            try {
                retainExactModule(
                    retainedModules,
                    restorePackageModuleArtifact(snapshot),
                );
                this.unavailableModules.delete(key);
            } catch (error) {
                const resolutionError = new PackageRuntimeResolutionError(
                    `Persisted package artifact "${snapshot.packageName}" `
                    + `${snapshot.packageVersion} (${snapshot.artifactDigest}) failed exact `
                    + `restoration: ${error instanceof Error ? error.message : String(error)}`,
                );
                this.unavailableModules.set(key, resolutionError);
                failures.push(Object.freeze({
                    packageName: snapshot.packageName,
                    packageVersion: snapshot.packageVersion,
                    artifactDigest: snapshot.artifactDigest,
                    message: resolutionError.message,
                }));
            }
        }
        this.retainedModules = retainedModules;
        return Object.freeze(failures);
    }

    activatePrepared(prepared: PreparedPackageRuntimeActivation): void {
        if (this.publishing) {
            throw new PackageRuntimeResolutionError(
                'Package runtime activation is already being published.',
            );
        }
        this.active = prepared.registries;
        this.retainedModules = new Map(prepared.retainedModules);
        this.unavailableModules = new Map(prepared.unavailableModules);
        this.activeEpoch += 1;
    }

    activate(registries: PackageModuleRegistries): void {
        this.activatePrepared(this.prepare(registries));
    }

    async publishPrepared<TResult>(
        prepared: PreparedPackageRuntimeActivation,
        publishCatalog: () => Promise<TResult>,
        commitActiveSnapshot?: (registries: PackageModuleRegistries) => void,
    ): Promise<TResult> {
        if (this.publishing) {
            throw new PackageRuntimeResolutionError(
                'A package runtime/catalog publication is already in progress.',
            );
        }
        this.publishing = true;
        let published = false;
        try {
            const result = await publishCatalog();
            this.active = prepared.registries;
            this.retainedModules = new Map(prepared.retainedModules);
            this.unavailableModules = new Map(prepared.unavailableModules);
            this.activeEpoch += 1;
            published = true;
            this.publishing = false;
            commitActiveSnapshot?.(prepared.registries);
            return result;
        } finally {
            if (!published || this.publishing) this.publishing = false;
        }
    }

    activeSnapshot(): PackageModuleRegistries | null {
        this.assertStablePublication();
        return this.active;
    }

    activationDigest(): string | null {
        this.assertStablePublication();
        return this.active?.activationDigest ?? null;
    }

    activationEpoch(): number {
        this.assertStablePublication();
        return this.activeEpoch;
    }

    contract(id: string): LoadedPackageDescriptor<SproutContract> | undefined {
        this.assertStablePublication();
        return this.active?.contracts.get(id);
    }

    entity(id: string): LoadedPackageDescriptor<SproutEntity> | undefined {
        this.assertStablePublication();
        return this.active?.entities.get(id);
    }

    entities(): readonly LoadedPackageDescriptor<SproutEntity>[] {
        this.assertStablePublication();
        return Object.freeze([...(this.active?.entities.values() ?? [])]);
    }

    relations(): readonly LoadedPackageDescriptor<SproutRelation>[] {
        this.assertStablePublication();
        return Object.freeze([...(this.active?.relations.values() ?? [])]);
    }

    validator(id: string): LoadedPackageDescriptor<SproutInputValidator> | undefined {
        this.assertStablePublication();
        return this.active?.validators.get(id);
    }

    integration(id: string): LoadedPackageDescriptor<SproutIntegration> | undefined {
        this.assertStablePublication();
        return this.active?.integrations.get(id);
    }

    retainedIntegrationCandidates(
        packageName: string,
        packageVersion: string,
        integrationId: string,
    ): readonly LoadedPackageDescriptor<SproutIntegration>[] {
        const candidates = [...this.retainedModules.values()]
            .filter((module) =>
                module.packageName === packageName
                && module.packageVersion === packageVersion
                && module.handlerRuntime === 'live_nest'
            )
            .flatMap((module) =>
                module.descriptors.filter(
                    (
                        descriptor,
                    ): descriptor is LoadedPackageDescriptor<SproutIntegration> =>
                        descriptor.descriptor.kind === 'integration'
                        && descriptor.descriptor.id === integrationId,
                )
            )
            .sort((left, right) =>
                left.artifactDigest.localeCompare(right.artifactDigest)
                || left.descriptorDigest.localeCompare(right.descriptorDigest)
                || left.handlerDigest.localeCompare(right.handlerDigest)
            );
        return Object.freeze(candidates);
    }

    tool(id: string): LoadedPackageDescriptor<SproutTool> | undefined {
        this.assertStablePublication();
        return this.active?.tools.get(id);
    }

    webhook(id: string): LoadedPackageDescriptor<SproutWebhook> | undefined {
        this.assertStablePublication();
        return this.active?.webhooks.get(id);
    }

    trigger(id: string): LoadedPackageDescriptor<SproutTrigger> | undefined {
        this.assertStablePublication();
        return this.active?.triggers.get(id);
    }

    resolveExact(binding: PackageRuntimeBinding): LoadedPackageDescriptor {
        const module = this.resolveExactModule(binding);
        if (module.handlerRuntime !== 'live_nest') {
            throw new PackageLiveNestRuntimeUnavailableError(binding);
        }
        const loaded = module.descriptors.find((candidate) =>
            candidate.binding.kind === binding.kind
            && candidate.binding.id === binding.id
        );
        if (loaded === undefined) {
            throw new PackageRuntimeResolutionError(
                `Exact ${binding.kind} handler "${binding.id}" is unavailable in package artifact `
                + `"${binding.packageName}" ${binding.packageVersion} `
                + `(${binding.artifactDigest}); active-handler fallback is forbidden.`,
            );
        }
        if (
            loaded.binding.descriptorDigest !== binding.descriptorDigest
            || loaded.binding.handlerDigest !== binding.handlerDigest
        ) {
            throw new PackageRuntimeResolutionError(
                `Exact ${binding.kind} handler "${binding.id}" digest mismatch in package artifact `
                + `"${binding.packageName}" ${binding.packageVersion} `
                + `(${binding.artifactDigest}); active-handler fallback is forbidden.`,
            );
        }
        return loaded;
    }

    resolveExactModule(binding: PackageRuntimeModuleIdentity): LoadedPackageModule {
        const key = moduleKey(
            binding.packageName,
            binding.packageVersion,
            binding.artifactDigest,
        );
        const module = this.retainedModules.get(key);
        if (module === undefined) {
            const unavailable = this.unavailableModules.get(key);
            if (unavailable !== undefined) throw unavailable;
            throw new PackageRuntimeResolutionError(
                `Exact package artifact "${binding.packageName}" ${binding.packageVersion} `
                + `(${binding.artifactDigest}) is unavailable; active-handler fallback is forbidden.`,
            );
        }
        return module;
    }

    private assertStablePublication(): void {
        if (!this.publishing) return;
        throw new PackageRuntimeResolutionError(
            'Package runtime/catalog publication is in progress; active lookup is '
            + 'temporarily unavailable and exact-handler fallback is required.',
        );
    }
}

function retainExactModule(
    modules: Map<string, LoadedPackageModule>,
    module: LoadedPackageModule,
): void {
    const key = moduleKey(
        module.packageName,
        module.packageVersion,
        module.artifactDigest,
    );
    const previous = modules.get(key);
    if (
        previous !== undefined
        && (
            previous.descriptorDigest !== module.descriptorDigest
            || previous.handlerDigest !== module.handlerDigest
            || previous.artifactBase64 !== module.artifactBase64
        )
    ) {
        throw new PackageRuntimeResolutionError(
            `Package artifact identity collision for "${module.packageName}" `
            + `${module.packageVersion} (${module.artifactDigest}).`,
        );
    }
    if (
        previous?.handlerRuntime === 'live_nest'
        && module.handlerRuntime === 'artifact_only'
    ) {
        return;
    }
    if (
        previous?.handlerRuntime === 'artifact_only'
        && module.handlerRuntime === 'artifact_only'
    ) {
        modules.set(key, mergeArtifactOnlyModules(previous, module));
        return;
    }
    modules.set(key, module);
}

function mergeArtifactOnlyModules(
    left: LoadedPackageModule,
    right: LoadedPackageModule,
): LoadedPackageModule {
    const descriptors = new Map(left.descriptors.map((descriptor) => [
        `${descriptor.binding.kind}\u0000${descriptor.binding.id}`,
        descriptor,
    ]));
    for (const descriptor of right.descriptors) {
        const key = `${descriptor.binding.kind}\u0000${descriptor.binding.id}`;
        const previous = descriptors.get(key);
        if (
            previous !== undefined
            && (
                previous.binding.descriptorDigest !== descriptor.binding.descriptorDigest
                || previous.binding.handlerDigest !== descriptor.binding.handlerDigest
            )
        ) {
            throw new PackageRuntimeResolutionError(
                `Package artifact descriptor collision for "${descriptor.binding.id}" `
                + `in "${left.packageName}" ${left.packageVersion} (${left.artifactDigest}).`,
            );
        }
        descriptors.set(key, previous ?? descriptor);
    }
    return Object.freeze({
        ...left,
        descriptors: Object.freeze([...descriptors.values()].sort((a, b) =>
            a.binding.kind.localeCompare(b.binding.kind)
            || a.binding.id.localeCompare(b.binding.id)
        )),
    });
}

function moduleKey(
    packageName: string,
    packageVersion: string,
    artifactDigest: string,
): string {
    return `${packageName}\u0000${packageVersion}\u0000${artifactDigest}`;
}
