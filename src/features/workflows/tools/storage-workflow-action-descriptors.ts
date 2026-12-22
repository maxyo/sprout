import type {ZodType} from 'zod';
import {
    WorkflowEngineBuiltinActionDescriptorSchema,
    type WorkflowActionAdapterAdmission,
    type WorkflowEngineBuiltinActionDescriptor,
} from '../engine/action-admission';
import {stableSha256} from '../engine/common';
import {
    materializePackageZodSchema,
    type MaterializedPackageSchema,
    type PackageSchemaIo,
} from '../catalog/package-schema-materialization';
import {
    resolveWorkflowEngineTool,
} from '../catalog/workflow-engine-tool-catalog';
import {
    STORAGE_ACTION_OPERATIONS,
    STORAGE_MUTATION_TOOL_METADATA,
    type StorageMutationToolMetadata,
} from './storage-workflow-tool-metadata';

export {
    STORAGE_ACTION_OPERATIONS,
    STORAGE_MUTATION_TOOL_METADATA,
} from './storage-workflow-tool-metadata';

export const ENGINE_STORAGE_ACTION_DESCRIPTOR_VERSION = 1;

export type EngineStorageActionRuntimeDescriptor = Readonly<{
    descriptor: WorkflowEngineBuiltinActionDescriptor;
    requestSchema: ZodType;
    resultSchema: ZodType;
    request: MaterializedPackageSchema;
    result: MaterializedPackageSchema;
    admission: WorkflowActionAdapterAdmission;
}>;

function materialize(
    schema: ZodType,
    contractId: string,
    io: PackageSchemaIo,
): MaterializedPackageSchema {
    return materializePackageZodSchema(schema, contractId, io);
}

function actionDescriptor(input: {
    metadata: StorageMutationToolMetadata;
    requestBindingRef?: {path: string[]; required: boolean};
}): EngineStorageActionRuntimeDescriptor {
    const {metadata} = input;
    const request = materialize(metadata.input, metadata.inputContractId, 'input');
    const result = materialize(metadata.output, metadata.outputContractId, 'output');
    const requestBindingRef = input.requestBindingRef ?? null;
    const identity = {
        namespace: 'storage',
        descriptorVersion: ENGINE_STORAGE_ACTION_DESCRIPTOR_VERSION,
        operation: metadata.name,
        requestContractId: request.contractId,
        requestSchemaDigest: request.schemaDigest,
        resultContractId: result.contractId,
        resultSchemaDigest: result.schemaDigest,
        requiredApproval: metadata.approvalFloor,
        requestBindingRef,
    };
    const descriptor = WorkflowEngineBuiltinActionDescriptorSchema.parse({
        ...identity,
        descriptorDigest: stableSha256(identity),
    });
    const tool = resolveWorkflowEngineTool(metadata.name);
    if (tool === null || tool.descriptor.effect !== 'mutation') {
        throw new TypeError(`Storage mutation Tool "${metadata.name}" is unavailable.`);
    }
    const admission = {
        capabilityDigest: tool.descriptor.descriptorDigest,
        requiredIntegrations: [],
        requiredApproval: metadata.approvalFloor,
        requestBindingRef,
        hostToolBinding: {
            kind: 'host_tool' as const,
            id: metadata.name,
            descriptorDigest: tool.descriptor.descriptorDigest,
        },
        engineDescriptor: descriptor,
    } satisfies WorkflowActionAdapterAdmission;
    return Object.freeze({
        descriptor: Object.freeze(descriptor),
        requestSchema: metadata.input,
        resultSchema: metadata.output,
        request,
        result,
        admission: Object.freeze(admission),
    });
}

export const ENGINE_STORAGE_ACTION_DESCRIPTORS = Object.freeze({
    [STORAGE_ACTION_OPERATIONS.create]: actionDescriptor({
        metadata: STORAGE_MUTATION_TOOL_METADATA[STORAGE_ACTION_OPERATIONS.create],
    }),
    [STORAGE_ACTION_OPERATIONS.checkout]: actionDescriptor({
        metadata: STORAGE_MUTATION_TOOL_METADATA[STORAGE_ACTION_OPERATIONS.checkout],
        requestBindingRef: {
            path: ['source', 'connectionBindingRef'],
            required: false,
        },
    }),
    [STORAGE_ACTION_OPERATIONS.installNpmDependencies]: actionDescriptor({
        metadata:
            STORAGE_MUTATION_TOOL_METADATA[STORAGE_ACTION_OPERATIONS.installNpmDependencies],
    }),
    [STORAGE_ACTION_OPERATIONS.commitAndPushRepository]: actionDescriptor({
        metadata:
            STORAGE_MUTATION_TOOL_METADATA[STORAGE_ACTION_OPERATIONS.commitAndPushRepository],
        requestBindingRef: {
            path: ['connectionBindingRef'],
            required: true,
        },
    }),
    [STORAGE_ACTION_OPERATIONS.runProjectCheck]: actionDescriptor({
        metadata: STORAGE_MUTATION_TOOL_METADATA[STORAGE_ACTION_OPERATIONS.runProjectCheck],
    }),
    [STORAGE_ACTION_OPERATIONS.update]: actionDescriptor({
        metadata: STORAGE_MUTATION_TOOL_METADATA[STORAGE_ACTION_OPERATIONS.update],
    }),
    [STORAGE_ACTION_OPERATIONS.delete]: actionDescriptor({
        metadata: STORAGE_MUTATION_TOOL_METADATA[STORAGE_ACTION_OPERATIONS.delete],
    }),
});

const ENGINE_STORAGE_ACTION_DESCRIPTOR_MAP: ReadonlyMap<
    string,
    EngineStorageActionRuntimeDescriptor
> = new Map(Object.entries(ENGINE_STORAGE_ACTION_DESCRIPTORS));

export function resolveEngineStorageActionDescriptor(
    operation: string,
): EngineStorageActionRuntimeDescriptor | null {
    return ENGINE_STORAGE_ACTION_DESCRIPTOR_MAP.get(operation) ?? null;
}
