import {Injectable} from '@nestjs/common';
import {
    WorkflowActionAdapterAdmissionSchema,
    WorkflowActionPackageRuntimeBindingSchema,
    type WorkflowActionAdapterAdmission,
    type WorkflowActionPackageRuntimeBinding,
    type WorkflowEngineIntegrationCredentialBinding,
} from '../action-admission';
import {
    stableJson,
    WorkflowLiteralNameSchema,
} from '../common';
import type {
    WorkflowActionInspection,
    WorkflowResolvedActionGuard,
} from './action-contracts';
import type {
    PackageInvocationConfigSnapshot,
} from '../../catalog/package-invocation-config';

export type WorkflowActionInspectionPhase =
    | 'before_dispatch'
    | 'after_dispatch'
    | 'poll'
    | 'reconcile';

export type WorkflowActionPrincipal = {
    userId: string;
    teamId: string | null;
};

export type WorkflowActionBindingAuthority = {
    capabilityDigest: string;
    bindings: readonly WorkflowEngineIntegrationCredentialBinding[];
    selectedBinding: WorkflowEngineIntegrationCredentialBinding | null;
    packageRuntimeBinding: WorkflowActionPackageRuntimeBinding | null;
};

export type WorkflowActionExecutionOptions = {
    signal: AbortSignal;
    timeoutMs: number;
    bindings: readonly WorkflowEngineIntegrationCredentialBinding[];
    packageInvocationConfigs?: readonly PackageInvocationConfigSnapshot[];
};

export type WorkflowActionAdapterContext = {
    actionSetId: string;
    approvalLevel: 'none' | 'normal' | 'critical';
    workflowRunId: string;
    rootWorkflowRunId: string;
    workflowName: string;
    catalogSnapshotId: string;
    executionEpoch: number;
    leaseToken: string;
    stepId: string;
    stepAttemptId: number | null;
    runStartedAt: string | null;
    actionId: string;
    operation: string;
    requestBytes: Uint8Array;
    requestDigest: string;
    guards: readonly WorkflowResolvedActionGuard[];
    principal: WorkflowActionPrincipal;
    bindingAuthority: WorkflowActionBindingAuthority;
    signal: AbortSignal;
    phase: WorkflowActionInspectionPhase;
    dispatchError: string | null;
    originInspection: WorkflowActionInspection | null;
    packageInvocationConfigs?: readonly PackageInvocationConfigSnapshot[];
};

export interface WorkflowActionAdapter {
    readonly operation: string;
    readonly admission: WorkflowActionAdapterAdmission;
    resolveApproval?(
        context: Omit<WorkflowActionAdapterContext, 'phase' | 'dispatchError'>,
    ): Promise<'none' | 'normal' | 'critical'>;
    inspect(context: WorkflowActionAdapterContext): Promise<WorkflowActionInspection>;
    dispatch(
        context: Omit<WorkflowActionAdapterContext, 'phase' | 'dispatchError'>,
    ): Promise<WorkflowActionInspection> | Promise<void>;
}

export type PackageMutationToolDelegate = {
    mutationToolNames(): readonly string[];
    activeMutationToolBinding(
        operation: string,
    ): WorkflowActionPackageRuntimeBinding | undefined;
    mutationToolAdmission(
        operation: string,
    ): WorkflowActionAdapterAdmission | undefined;
    mutationToolAdapter(
        binding: WorkflowActionPackageRuntimeBinding,
    ): WorkflowActionAdapter;
};

export type HostMutationToolDelegate = {
    mutationToolNames(): readonly string[];
    mutationToolAdmission(operation: string): WorkflowActionAdapterAdmission | undefined;
    mutationToolAdapter(operation: string): WorkflowActionAdapter;
};

@Injectable()
export class WorkflowActionAdapterRegistry {
    private readonly adapters = new Map<string, {
        adapter: WorkflowActionAdapter;
        admission: WorkflowActionAdapterAdmission;
        admissionJson: string;
    }>();
    private packageDelegate: PackageMutationToolDelegate | null = null;
    private hostToolDelegate: HostMutationToolDelegate | null = null;

    setHostToolDelegate(delegate: HostMutationToolDelegate): void {
        if (this.hostToolDelegate !== null && this.hostToolDelegate !== delegate) {
            throw new Error('Host mutation Tool delegate is already registered.');
        }
        this.hostToolDelegate = delegate;
    }

    setPackageDelegate(delegate: PackageMutationToolDelegate): void {
        if (this.packageDelegate !== null && this.packageDelegate !== delegate) {
            throw new Error('Package mutation-function delegate is already registered.');
        }
        this.packageDelegate = delegate;
        this.assertPackageNamesAvailable(delegate.mutationToolNames());
    }

    assertPackageNamesAvailable(names: readonly string[]): void {
        const duplicate = names.find((name) => this.adapters.has(name));
        if (duplicate !== undefined) {
            throw new Error(
                `Duplicate workflow action adapter "${duplicate}" across host and package runtime.`,
            );
        }
    }

    register(adapter: WorkflowActionAdapter): void {
        const operation = WorkflowLiteralNameSchema.parse(adapter.operation);
        const admission = WorkflowActionAdapterAdmissionSchema.parse(adapter.admission);
        const canonicalIntegrations = [...new Set(admission.requiredIntegrations)]
            .sort((left, right) => left.localeCompare(right));
        if (stableJson(canonicalIntegrations) !== stableJson(admission.requiredIntegrations)) {
            throw new Error(
                `Workflow action adapter "${operation}" requiredIntegrations must be unique `
                + 'and lexicographically sorted.',
            );
        }
        if (this.adapters.has(operation)) {
            throw new Error(`Workflow action adapter "${operation}" is already registered.`);
        }
        this.adapters.set(operation, {
            adapter,
            admission,
            admissionJson: stableJson(admission),
        });
    }

    get(
        operationInput: string,
        packageBinding?: WorkflowActionPackageRuntimeBinding | null,
    ): WorkflowActionAdapter {
        const operation = WorkflowLiteralNameSchema.parse(operationInput);
        const exactPackageBinding = packageBinding
            ?? (this.adapters.has(operation)
                ? undefined
                : this.packageDelegate?.activeMutationToolBinding(operation));
        if (exactPackageBinding !== undefined) {
            const parsedBinding = WorkflowActionPackageRuntimeBindingSchema.safeParse(
                exactPackageBinding,
            );
            if (
                !parsedBinding.success
                || parsedBinding.data.id !== operation
                || this.packageDelegate === null
            ) {
                throw new Error(
                    `Workflow action adapter "${operation}" has an invalid package tool `
                    + 'binding.',
                );
            }
            return this.packageDelegate.mutationToolAdapter(parsedBinding.data);
        }
        const registered = this.adapters.get(operation);
        if (registered !== undefined) {
            const currentAdmission = WorkflowActionAdapterAdmissionSchema.parse(
                registered.adapter.admission,
            );
            if (stableJson(currentAdmission) !== registered.admissionJson) {
                throw new Error(
                    `Workflow action adapter "${operation}" admission metadata changed after registration.`,
                );
            }
            return registered.adapter;
        }
        if (this.hostToolDelegate?.mutationToolNames().includes(operation) === true) {
            return this.hostToolDelegate.mutationToolAdapter(operation);
        }
        throw new Error(`Workflow action adapter "${operation}" is not registered.`);
    }

    getAdmission(
        operationInput: string,
        packageBinding?: WorkflowActionPackageRuntimeBinding | null,
    ): WorkflowActionAdapterAdmission {
        const operation = WorkflowLiteralNameSchema.parse(operationInput);
        const exactPackageBinding = packageBinding
            ?? (this.adapters.has(operation)
                ? undefined
                : this.packageDelegate?.activeMutationToolBinding(operation));
        if (exactPackageBinding !== undefined) {
            const adapter = this.get(operation, exactPackageBinding);
            return WorkflowActionAdapterAdmissionSchema.parse(adapter.admission);
        }
        const registered = this.adapters.get(operation);
        if (registered !== undefined) {
            this.get(operation);
            return WorkflowActionAdapterAdmissionSchema.parse(
                JSON.parse(registered.admissionJson) as unknown,
            );
        }
        const hostAdmission = this.hostToolDelegate?.mutationToolAdmission(operation);
        if (hostAdmission !== undefined) {
            return WorkflowActionAdapterAdmissionSchema.parse(hostAdmission);
        }
        throw new Error(`Workflow action adapter "${operation}" is not registered.`);
    }

    listOperations(): string[] {
        return [...new Set([
            ...this.adapters.keys(),
            ...(this.hostToolDelegate?.mutationToolNames() ?? []),
            ...(this.packageDelegate?.mutationToolNames() ?? []),
        ])].sort((left, right) => left.localeCompare(right));
    }
}
