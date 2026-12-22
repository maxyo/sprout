import {z} from 'zod';
import {IntegrationProviderIdSchema} from '@sprout/sdk';
import {
    ImmutableIntegrationCredentialBindingSchema,
} from '../../identity/auth/integration-credential.service';
import {
    stableSha256,
    WorkflowLiteralNameSchema,
    WorkflowNameSchema,
    WorkflowStepIdSchema,
} from './common';

export const WorkflowActionApprovalLevelSchema = z.enum(['none', 'normal', 'critical']);
export type WorkflowActionApprovalLevel =
    z.infer<typeof WorkflowActionApprovalLevelSchema>;

export const DynamicWorkflowActionApprovalModeSchema = z.enum([
    'inherited',
    'none',
    'normal',
    'critical',
]);
export type DynamicWorkflowActionApprovalMode =
    z.infer<typeof DynamicWorkflowActionApprovalModeSchema>;

export const CompiledDynamicWorkflowActionApprovalSetSchema = z.object({
    stepId: WorkflowStepIdSchema,
    mode: DynamicWorkflowActionApprovalModeSchema,
    executionApproval: WorkflowActionApprovalLevelSchema,
}).strict().superRefine((binding, context) => {
    const expected = binding.mode === 'inherited' ? 'none' : binding.mode;
    if (binding.executionApproval !== expected) {
        context.addIssue({
            code: 'custom',
            path: ['executionApproval'],
            message: `must be "${expected}" for dynamic approval mode "${binding.mode}"`,
        });
    }
});

export const CompiledDynamicWorkflowApprovalManifestSchema = z.object({
    source: z.enum(['catalog-v1', 'dynamic-v1']),
    actionSets: z.array(CompiledDynamicWorkflowActionApprovalSetSchema),
}).strict().superRefine((manifest, context) => {
    const seen = new Set<string>();
    for (const [index, actionSet] of manifest.actionSets.entries()) {
        if (seen.has(actionSet.stepId)) {
            context.addIssue({
                code: 'custom',
                path: ['actionSets', index, 'stepId'],
                message: `duplicate dynamic action-set step "${actionSet.stepId}"`,
            });
        }
        seen.add(actionSet.stepId);
    }
});

export type CompiledDynamicWorkflowActionApprovalSet =
    z.infer<typeof CompiledDynamicWorkflowActionApprovalSetSchema>;
export type CompiledDynamicWorkflowApprovalManifest =
    z.infer<typeof CompiledDynamicWorkflowApprovalManifestSchema>;

export function workflowActionApprovalRank(level: WorkflowActionApprovalLevel): number {
    switch (level) {
        case 'none':
            return 0;
        case 'normal':
            return 1;
        case 'critical':
            return 2;
    }
}

export function workflowActionApprovalSatisfies(
    declared: WorkflowActionApprovalLevel,
    required: WorkflowActionApprovalLevel,
): boolean {
    return workflowActionApprovalRank(declared) >= workflowActionApprovalRank(required);
}

export const WorkflowEngineBindingRefSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);

/**
 * The handle a mutation presents to prove it is using the exact credential binding
 * that launch admitted. It digests the whole binding — including the credential
 * revision — so a rotated credential or a swapped connection yields a different
 * ref instead of silently continuing an authorized run.
 */
export function workflowIntegrationBindingRef(
    binding: Pick<
        z.infer<typeof ImmutableIntegrationCredentialBindingSchema>,
        'provider'
        | 'connectionId'
        | 'connectionReference'
        | 'packageBinding'
        | 'credentialOwnerUserId'
        | 'credentialRevision'
        | 'credentialDigest'
    > & Readonly<{workflowAlias?: string}>,
): string {
    return stableSha256({
        kind: 'workflow_integration_binding',
        workflowAlias: binding.workflowAlias ?? binding.provider,
        provider: binding.provider,
        connectionId: binding.connectionId,
        connectionReference: binding.connectionReference,
        packageBinding: binding.packageBinding,
        credentialOwnerUserId: binding.credentialOwnerUserId,
        credentialRevision: binding.credentialRevision,
        credentialDigest: binding.credentialDigest,
    });
}

export const WorkflowEngineIntegrationCredentialBindingSchema =
    ImmutableIntegrationCredentialBindingSchema.safeExtend({
        workflowAlias: WorkflowLiteralNameSchema.optional(),
        bindingRef: WorkflowEngineBindingRefSchema,
        authType: z.string().min(1).max(64),
        accountId: z.string().nullable(),
        scopes: z.string().nullable(),
    }).strict().superRefine((binding, context) => {
        const expected = workflowIntegrationBindingRef(binding);
        if (binding.bindingRef !== expected) {
            context.addIssue({
                code: 'custom',
                path: ['bindingRef'],
                message: 'must match the exact immutable integration credential binding',
            });
        }
    });

export type WorkflowEngineIntegrationCredentialBinding =
    z.infer<typeof WorkflowEngineIntegrationCredentialBindingSchema>;

export const WorkflowActionRequestBindingRefSchema = z.object({
    path: z.array(z.string().trim().min(1).max(128)).min(1).max(8),
    required: z.boolean(),
}).strict();

export const WorkflowEngineBuiltinActionDescriptorSchema = z.object({
    namespace: z.string().trim().min(1).max(128),
    descriptorVersion: z.number().int().positive(),
    operation: z.string().trim().min(1).max(256),
    requestContractId: z.string().trim().min(1).max(512),
    requestSchemaDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    resultContractId: z.string().trim().min(1).max(512),
    resultSchemaDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    requiredApproval: WorkflowActionApprovalLevelSchema,
    requestBindingRef: WorkflowActionRequestBindingRefSchema.nullable(),
    descriptorDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
}).strict().superRefine((descriptor, context) => {
    const {descriptorDigest, ...identity} = descriptor;
    if (descriptorDigest !== stableSha256(identity)) {
        context.addIssue({
            code: 'custom',
            path: ['descriptorDigest'],
            message: 'must match the exact immutable built-in action descriptor',
        });
    }
});

export const WorkflowActionPackageRuntimeBindingSchema = z.object({
    packageName: z.string().trim().min(1).max(214),
    packageVersion: z.string().trim().min(1).max(128),
    artifactDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    kind: z.literal('tool'),
    id: z.string().trim().min(1).max(256),
    descriptorDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    handlerDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
}).strict();

export const WorkflowActionHostToolBindingSchema = z.object({
    kind: z.literal('host_tool'),
    id: z.string().trim().min(1).max(256),
    descriptorDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
}).strict();

export const WorkflowActionAdapterAdmissionSchema = z.object({
    capabilityDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    requiredIntegrations: z.array(IntegrationProviderIdSchema),
    requiredApproval: WorkflowActionApprovalLevelSchema.default('normal'),
    requestBindingRef: WorkflowActionRequestBindingRefSchema.nullable().default(null),
    engineDescriptor: WorkflowEngineBuiltinActionDescriptorSchema.optional(),
    hostToolBinding: WorkflowActionHostToolBindingSchema.optional(),
    packageRuntimeBinding: WorkflowActionPackageRuntimeBindingSchema.optional(),
}).strict().superRefine((admission, context) => {
    const descriptor = admission.engineDescriptor;
    const hostTool = admission.hostToolBinding;
    const packageTool = admission.packageRuntimeBinding;
    if (packageTool !== undefined && (hostTool !== undefined || descriptor !== undefined)) {
        context.addIssue({
            code: 'custom',
            message: 'package Tool authority cannot carry host Tool or engine recovery metadata',
        });
    }
    if (
        hostTool !== undefined
        && (
            admission.capabilityDigest !== hostTool.descriptorDigest
            || (descriptor !== undefined && descriptor.operation !== hostTool.id)
        )
    ) {
        context.addIssue({
            code: 'custom',
            path: ['hostToolBinding'],
            message: 'must bind the exact host Tool capability and matching recovery operation',
        });
    }
    if (descriptor === undefined) return;
    if (
        descriptor.requiredApproval !== admission.requiredApproval
        || stableSha256(descriptor.requestBindingRef)
            !== stableSha256(admission.requestBindingRef)
    ) {
        context.addIssue({
            code: 'custom',
            path: ['engineDescriptor'],
            message: 'must match the adapter approval and request binding policy',
        });
    }
    const expectedCapabilityDigest = stableSha256({
        kind: 'engine_builtin_action_admission',
        descriptorDigest: descriptor.descriptorDigest,
        requiredIntegrations: admission.requiredIntegrations,
    });
    if (hostTool === undefined && admission.capabilityDigest !== expectedCapabilityDigest) {
        context.addIssue({
            code: 'custom',
            path: ['capabilityDigest'],
            message: 'must bind the exact built-in action descriptor',
        });
    }
});

export type WorkflowActionAdapterAdmission =
    z.infer<typeof WorkflowActionAdapterAdmissionSchema>;

export const WorkflowEngineActionAdmissionBindingSchema = z.object({
    workflowName: WorkflowNameSchema,
    stepId: z.string().min(1).max(128),
    actionId: z.string().min(1).max(256),
    operation: z.string().min(1).max(256),
    capabilityDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    requiredApproval: WorkflowActionApprovalLevelSchema.default('normal'),
    requestBindingRef: WorkflowActionRequestBindingRefSchema.nullable().default(null),
    engineDescriptor: WorkflowEngineBuiltinActionDescriptorSchema.optional(),
    hostToolBinding: WorkflowActionHostToolBindingSchema.optional(),
    packageRuntimeBinding: WorkflowActionPackageRuntimeBindingSchema.optional(),
    bindingRefs: z.array(WorkflowEngineBindingRefSchema),
    selectableBindingRefs: z.array(WorkflowEngineBindingRefSchema).default([]),
}).strict().superRefine((binding, context) => {
    const descriptor = binding.engineDescriptor;
    const hostTool = binding.hostToolBinding;
    const packageTool = binding.packageRuntimeBinding;
    if (packageTool !== undefined && (hostTool !== undefined || descriptor !== undefined)) {
        context.addIssue({
            code: 'custom',
            message: 'package Tool authority cannot carry host Tool or engine recovery metadata',
        });
    }
    if (
        hostTool !== undefined
        && (
            hostTool.id !== binding.operation
            || hostTool.descriptorDigest !== binding.capabilityDigest
            || (descriptor !== undefined && descriptor.operation !== hostTool.id)
        )
    ) {
        context.addIssue({
            code: 'custom',
            path: ['hostToolBinding'],
            message: 'must match the exact admitted host Tool',
        });
    }
    if (descriptor === undefined) return;
    if (
        descriptor.operation !== binding.operation
        || descriptor.requiredApproval !== binding.requiredApproval
        || stableSha256(descriptor.requestBindingRef)
            !== stableSha256(binding.requestBindingRef)
    ) {
        context.addIssue({
            code: 'custom',
            path: ['engineDescriptor'],
            message: 'must match the exact admitted built-in action',
        });
    }
    const expectedCapabilityDigest = stableSha256({
        kind: 'engine_builtin_action_admission',
        descriptorDigest: descriptor.descriptorDigest,
        requiredIntegrations: [],
    });
    if (
        binding.capabilityDigest !== expectedCapabilityDigest
        && hostTool === undefined
        && packageTool === undefined
    ) {
        context.addIssue({
            code: 'custom',
            path: ['capabilityDigest'],
            message: 'must bind the exact built-in action descriptor',
        });
    }
});

export type WorkflowEngineActionAdmissionBinding =
    z.infer<typeof WorkflowEngineActionAdmissionBindingSchema>;
export type WorkflowActionPackageRuntimeBinding =
    z.infer<typeof WorkflowActionPackageRuntimeBindingSchema>;
export type WorkflowActionHostToolBinding =
    z.infer<typeof WorkflowActionHostToolBindingSchema>;
export type WorkflowEngineBuiltinActionDescriptor =
    z.infer<typeof WorkflowEngineBuiltinActionDescriptorSchema>;
