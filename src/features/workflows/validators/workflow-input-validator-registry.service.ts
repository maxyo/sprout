import 'reflect-metadata';
import {Injectable, Logger, type OnModuleInit} from '@nestjs/common';
import {DiscoveryService, MetadataScanner} from '@nestjs/core';
import {isSproutWorkflowFailureError} from '@sprout/sdk/package';
import {WorkflowValueSchema, type WorkflowValue} from '../engine/common';
import {
    type WorkflowInputValidatorFailureCode,
    WorkflowInputValidatorFailureCodeSchema,
    WorkflowInputValidatorFailureError,
    WORKFLOW_INPUT_VALIDATOR_METADATA_KEY,
    WorkflowInputValidatorMetadataSchema,
    WorkflowInputValidatorUnavailableError,
    type WorkflowInputValidatorHandler,
} from './workflow-input-validator.decorator';
import type {PackageRuntimeBinding} from '../catalog/package-module-loader';

export type PackageWorkflowInputValidatorDelegate = {
    validatorNames(): readonly string[];
    activeValidatorBinding(name: string): PackageRuntimeBinding | undefined;
    validateInput(binding: PackageRuntimeBinding, input: unknown): Promise<unknown>;
};

type WorkflowInputValidatorRegistration = {
    readonly name: string;
    readonly handler: WorkflowInputValidatorHandler;
};

@Injectable()
export class WorkflowInputValidatorRegistryService implements OnModuleInit {
    private readonly logger = new Logger(WorkflowInputValidatorRegistryService.name);
    private readonly validators = new Map<string, WorkflowInputValidatorRegistration>();
    private packageDelegate: PackageWorkflowInputValidatorDelegate | null = null;
    private loaded = false;

    constructor(
        private readonly discovery: DiscoveryService,
        private readonly metadataScanner: MetadataScanner,
    ) {}

    onModuleInit(): void {
        this.reload();
    }

    reload(): void {
        const nextValidators = new Map<string, WorkflowInputValidatorRegistration>();
        let providerCount = 0;
        for (const wrapper of this.discovery.getProviders()) {
            const instance = wrapper.instance as Record<string, unknown> | null;
            if (instance === null || typeof instance !== 'object') continue;
            if (this.collectProviderValidators(instance, nextValidators) > 0) {
                providerCount++;
            }
        }
        this.validators.clear();
        for (const [name, registration] of nextValidators) {
            this.validators.set(name, registration);
        }
        this.loaded = true;
        this.logger.log(
            `WorkflowInputValidatorRegistry: ${this.validators.size} validators `
            + `from ${providerCount} providers`,
        );
        this.assertNoPackageCollisions();
    }

    setPackageDelegate(delegate: PackageWorkflowInputValidatorDelegate): void {
        if (this.packageDelegate !== null && this.packageDelegate !== delegate) {
            throw new Error('Package workflow input validator delegate is already registered.');
        }
        this.packageDelegate = delegate;
        this.assertNoPackageCollisions();
    }

    assertPackageNamesAvailable(names: readonly string[]): void {
        this.ensureLoaded();
        const duplicate = names.find((name) => this.validators.has(name));
        if (duplicate !== undefined) {
            throw new Error(
                `Duplicate workflow input validator name "${duplicate}" across host and package runtime.`,
            );
        }
    }

    listNames(): readonly string[] {
        this.ensureLoaded();
        return [...new Set([
            ...this.validators.keys(),
            ...(this.packageDelegate?.validatorNames() ?? []),
        ])].sort();
    }

    has(name: string): boolean {
        this.ensureLoaded();
        return this.validators.has(name)
            || this.packageDelegate?.activeValidatorBinding(name) !== undefined;
    }

    packageBinding(name: string): PackageRuntimeBinding | undefined {
        this.ensureLoaded();
        return this.packageDelegate?.activeValidatorBinding(name);
    }

    async validate(
        name: string,
        rawInput: WorkflowValue,
        packageBinding?: PackageRuntimeBinding,
    ): Promise<WorkflowValue> {
        this.ensureLoaded();
        const registration = this.validators.get(name);
        const exactPackageBinding = packageBinding
            ?? (registration === undefined
                ? this.packageDelegate?.activeValidatorBinding(name)
                : undefined);
        if (registration === undefined && exactPackageBinding === undefined) {
            throw new WorkflowInputValidatorUnavailableError(name);
        }
        const input = WorkflowValueSchema.parse(rawInput);
        if (exactPackageBinding !== undefined) {
            if (
                exactPackageBinding.kind !== 'validator'
                || exactPackageBinding.id !== name
                || this.packageDelegate === null
            ) {
                throw new WorkflowInputValidatorUnavailableError(name);
            }
            const output = await this.runValidator(() =>
                this.packageDelegate?.validateInput(
                    exactPackageBinding,
                    input,
                ),
            );
            return WorkflowValueSchema.parse(output === undefined ? input : output);
        }
        if (registration === undefined) {
            throw new WorkflowInputValidatorUnavailableError(name);
        }
        const output = await this.runValidator(() =>
            registration.handler(input),
        );
        return WorkflowValueSchema.parse(output === undefined ? input : output);
    }

    private collectProviderValidators(
        instance: Record<string, unknown>,
        target: Map<string, WorkflowInputValidatorRegistration>,
    ): number {
        const prototype = Object.getPrototypeOf(instance) as object | null;
        if (prototype === null) return 0;
        let added = 0;
        for (const methodName of this.metadataScanner.getAllMethodNames(prototype)) {
            const rawMetadata = Reflect.getMetadata(
                WORKFLOW_INPUT_VALIDATOR_METADATA_KEY,
                prototype,
                methodName,
            ) as unknown;
            if (rawMetadata === undefined) continue;
            const metadata = WorkflowInputValidatorMetadataSchema.parse(rawMetadata);
            const rawMethod = instance[methodName];
            if (typeof rawMethod !== 'function') continue;
            this.register(target, {
                name: metadata.name,
                handler: rawMethod.bind(instance) as WorkflowInputValidatorHandler,
            });
            added++;
        }
        return added;
    }

    private register(
        target: Map<string, WorkflowInputValidatorRegistration>,
        registration: WorkflowInputValidatorRegistration,
    ): void {
        if (target.has(registration.name)) {
            throw new Error(
                `Duplicate workflow input validator name "${registration.name}".`,
            );
        }
        target.set(registration.name, registration);
    }

    private ensureLoaded(): void {
        if (!this.loaded) this.reload();
    }

    private async runValidator(
        execute: () => unknown,
    ): Promise<unknown> {
        try {
            return await execute();
        } catch (error) {
            const typed = coerceWorkflowInputValidatorFailure(error);
            if (typed !== null) throw typed;
            throw error;
        }
    }

    private assertNoPackageCollisions(): void {
        const duplicate = this.packageDelegate?.validatorNames()
            .find((name) => this.validators.has(name));
        if (duplicate !== undefined) {
            throw new Error(
                `Duplicate workflow input validator name "${duplicate}" across host and package runtime.`,
            );
        }
    }
}

function coerceWorkflowInputValidatorFailure(
    error: unknown,
): WorkflowInputValidatorFailureError | null {
    if (error instanceof WorkflowInputValidatorFailureError) return error;
    if (
        typeof error === 'object'
        && error !== null
        && 'name' in error
        && 'code' in error
        && 'message' in error
        && (error as {name: unknown}).name === 'WorkflowInputValidatorFailureError'
        && typeof (error as {code: unknown}).code === 'string'
        && typeof (error as {message: unknown}).message === 'string'
    ) {
        const parsedCode = WorkflowInputValidatorFailureCodeSchema.safeParse(
            (error as {code: string}).code,
        );
        if (!parsedCode.success) return null;
        return new WorkflowInputValidatorFailureError(
            parsedCode.data as WorkflowInputValidatorFailureCode,
            (error as {message: string}).message,
            error,
        );
    }
    if (!isSproutWorkflowFailureError(error)) return null;
    const parsedCode = WorkflowInputValidatorFailureCodeSchema.safeParse(
        error.workflowFailure.code,
    );
    if (!parsedCode.success) return null;
    return new WorkflowInputValidatorFailureError(
        parsedCode.data as WorkflowInputValidatorFailureCode,
        error.message,
        error,
    );
}
