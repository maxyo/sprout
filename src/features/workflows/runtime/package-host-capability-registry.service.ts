import {Injectable} from '@nestjs/common';
import type {PackageModuleArtifactSnapshot} from '../catalog/package-module-loader';
import type {
    PackageInvocationConfigSnapshot,
} from '../catalog/package-invocation-config';

export type PackageHostCapabilityInvocation = Readonly<{
    packageName: string;
    packageVersion: string;
    packageDependencies?: readonly string[];
    capability: string;
    operation: string;
    input: unknown;
    signal: AbortSignal;
    principal?: Readonly<{
        userId: string | null;
        teamId: string | null;
    }>;
    execution?: Readonly<{
        runId: string;
        rootWorkflowRunId: string;
        workflowName: string;
        stepId: string;
        catalogSnapshotId: string;
        stepAttemptId: number;
        context: Readonly<Record<string, unknown>>;
        packageModuleArtifacts?: readonly PackageModuleArtifactSnapshot[];
        packageInvocationConfigs?: readonly PackageInvocationConfigSnapshot[];
    }>;
    packageConfig?: unknown;
    integration?: Readonly<{
        provider: string;
        config: Readonly<Record<string, unknown>>;
    }>;
}>;

export type PackageHostCapabilityContextAccess = Readonly<{
    principal?: boolean;
    execution?: boolean;
    packageConfig?: boolean;
    integration?: boolean;
}>;

export interface PackageHostCapabilityAdapter {
    readonly capability: string;
    readonly contextAccess: PackageHostCapabilityContextAccess;
    invoke(invocation: PackageHostCapabilityInvocation): Promise<unknown>;
}

export class PackageHostCapabilityError extends Error {
    override readonly name = 'PackageHostCapabilityError';

    public constructor(
        public readonly code:
            | 'capability_unavailable'
            | 'operation_unsupported'
            | 'invocation_invalid'
            | 'request_failed'
            | 'request_aborted'
            | 'response_too_large',
        message: string,
    ) {
        super(message);
    }
}

@Injectable()
export class PackageHostCapabilityRegistry {
    private readonly adapters = new Map<string, PackageHostCapabilityAdapter>();

    register(adapter: PackageHostCapabilityAdapter): void {
        const capability = adapter.capability.trim();
        if (capability.length === 0 || capability !== adapter.capability) {
            throw new Error('Package host capability id must be non-empty and canonical.');
        }
        if (this.adapters.has(capability)) {
            throw new Error(`Package host capability "${capability}" is already registered.`);
        }
        this.adapters.set(capability, adapter);
    }

    listCapabilities(): readonly string[] {
        return [...this.adapters.keys()].sort();
    }

    assertAvailable(requiredCapabilities: readonly string[]): void {
        const missing = [...new Set(requiredCapabilities)]
            .filter((capability) => !this.adapters.has(capability))
            .sort();
        if (missing.length > 0) {
            throw new PackageHostCapabilityError(
                'capability_unavailable',
                `Required package host capabilities are unavailable: ${missing.join(', ')}.`,
            );
        }
    }

    invoke(invocation: PackageHostCapabilityInvocation): Promise<unknown> {
        if (invocation.signal.aborted) {
            return Promise.reject(new PackageHostCapabilityError(
                'request_aborted',
                'Package host capability invocation was aborted.',
            ));
        }
        const adapter = this.adapters.get(invocation.capability);
        if (adapter === undefined) {
            return Promise.reject(new PackageHostCapabilityError(
                'capability_unavailable',
                `Package host capability "${invocation.capability}" is unavailable.`,
            ));
        }
        return adapter.invoke(scopeInvocation(invocation, adapter.contextAccess));
    }
}

function scopeInvocation(
    invocation: PackageHostCapabilityInvocation,
    access: PackageHostCapabilityContextAccess,
): PackageHostCapabilityInvocation {
    return {
        packageName: invocation.packageName,
        packageVersion: invocation.packageVersion,
        ...(invocation.packageDependencies === undefined
            ? {}
            : {packageDependencies: invocation.packageDependencies}),
        capability: invocation.capability,
        operation: invocation.operation,
        input: invocation.input,
        signal: invocation.signal,
        ...(access.principal === true && invocation.principal !== undefined
            ? {principal: invocation.principal}
            : {}),
        ...(access.execution === true && invocation.execution !== undefined
            ? {execution: invocation.execution}
            : {}),
        ...(access.packageConfig === true && invocation.packageConfig !== undefined
            ? {packageConfig: invocation.packageConfig}
            : {}),
        ...(access.integration === true && invocation.integration !== undefined
            ? {integration: invocation.integration}
            : {}),
    };
}
