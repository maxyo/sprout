import {
    STORAGE_CHECKOUT_REQUEST_CONTRACT_ID,
    STORAGE_CHECKOUT_RESULT_CONTRACT_ID,
    STORAGE_COMMIT_AND_PUSH_REPOSITORY_REQUEST_CONTRACT_ID,
    STORAGE_COMMIT_AND_PUSH_REPOSITORY_RESULT_CONTRACT_ID,
    STORAGE_CREATE_REQUEST_CONTRACT_ID,
    STORAGE_CREATE_RESULT_CONTRACT_ID,
    STORAGE_DELETE_REQUEST_CONTRACT_ID,
    STORAGE_DELETE_RESULT_CONTRACT_ID,
    STORAGE_INSPECT_WORKSPACE_INPUT_CONTRACT_ID,
    STORAGE_INSPECT_WORKSPACE_OUTPUT_CONTRACT_ID,
    STORAGE_INSTALL_NPM_DEPENDENCIES_REQUEST_CONTRACT_ID,
    STORAGE_INSTALL_NPM_DEPENDENCIES_RESULT_CONTRACT_ID,
    STORAGE_READ_WORKSPACE_DIFF_INPUT_CONTRACT_ID,
    STORAGE_READ_WORKSPACE_DIFF_OUTPUT_CONTRACT_ID,
    STORAGE_RUN_PROJECT_CHECK_REQUEST_CONTRACT_ID,
    STORAGE_RUN_PROJECT_CHECK_RESULT_CONTRACT_ID,
    STORAGE_UPDATE_REQUEST_CONTRACT_ID,
    STORAGE_UPDATE_RESULT_CONTRACT_ID,
    StorageCheckoutInputSchema,
    StorageCheckoutOutputSchema,
    StorageCommitAndPushRepositoryInputSchema,
    StorageCommitAndPushRepositoryOutputSchema,
    StorageCreateInputSchema,
    StorageCreateOutputSchema,
    StorageDeleteInputSchema,
    StorageDeleteOutputSchema,
    StorageInspectWorkspaceInputSchema,
    StorageInspectWorkspaceOutputSchema,
    StorageInstallNpmDependenciesInputSchema,
    StorageInstallNpmDependenciesOutputSchema,
    StorageReadWorkspaceDiffInputSchema,
    StorageReadWorkspaceDiffOutputSchema,
    StorageRunProjectCheckInputSchema,
    StorageRunProjectCheckOutputSchema,
    StorageUpdateInputSchema,
    StorageUpdateOutputSchema,
    type ToolMetadata,
} from '@sprout/sdk';
import type {ZodType} from 'zod';

export const STORAGE_INSPECT_WORKSPACE_TOOL = 'storage_inspect_workspace';
export const STORAGE_READ_WORKSPACE_DIFF_TOOL = 'storage_read_workspace_diff';

export const STORAGE_ACTION_OPERATIONS = Object.freeze({
    create: 'storage_create',
    checkout: 'storage_checkout',
    installNpmDependencies: 'storage_install_npm_dependencies',
    commitAndPushRepository: 'storage_commit_and_push_repository',
    runProjectCheck: 'storage_run_project_check',
    update: 'storage_update',
    delete: 'storage_delete',
});

type StorageReadToolMetadata = Readonly<{
    name: string;
    description: string;
    input: ZodType;
    inputContractId: string;
    output: ZodType;
    outputContractId: string;
    effect: 'read';
    idempotent: true;
    surfaces: readonly ['workflow'];
    integrationIds: readonly string[];
    annotations: Readonly<{readOnlyHint: true}>;
}>;

export type StorageMutationToolMetadata = Readonly<{
    name: string;
    description: string;
    input: ZodType;
    inputContractId: string;
    output: ZodType;
    outputContractId: string;
    effect: 'mutation';
    idempotent: false;
    approvalFloor: 'none' | 'normal' | 'critical';
    surfaces: readonly ['workflow'];
    integrationIds: readonly string[];
    annotations: Readonly<{readOnlyHint: false}>;
}>;

function storageReadToolMetadata(input: Readonly<{
    name: string;
    description: string;
    input: ZodType;
    inputContractId: string;
    output: ZodType;
    outputContractId: string;
}>): StorageReadToolMetadata {
    return Object.freeze({
        ...input,
        effect: 'read' as const,
        idempotent: true as const,
        surfaces: Object.freeze(['workflow'] as const),
        integrationIds: [],
        annotations: Object.freeze({readOnlyHint: true as const}),
    }) satisfies ToolMetadata;
}

function storageMutationToolMetadata(input: Readonly<{
    name: string;
    description: string;
    input: ZodType;
    inputContractId: string;
    output: ZodType;
    outputContractId: string;
    approvalFloor: 'none' | 'normal' | 'critical';
}>): StorageMutationToolMetadata {
    return Object.freeze({
        ...input,
        effect: 'mutation' as const,
        idempotent: false as const,
        surfaces: Object.freeze(['workflow'] as const),
        integrationIds: [],
        annotations: Object.freeze({readOnlyHint: false as const}),
    }) satisfies ToolMetadata;
}

export const STORAGE_INSPECT_WORKSPACE_TOOL_METADATA = storageReadToolMetadata({
    name: STORAGE_INSPECT_WORKSPACE_TOOL,
    description:
        'Inspect the bounded Git status, changed paths and diff-check result of a '
        + 'workflow-owned repository workspace.',
    input: StorageInspectWorkspaceInputSchema,
    inputContractId: STORAGE_INSPECT_WORKSPACE_INPUT_CONTRACT_ID,
    output: StorageInspectWorkspaceOutputSchema,
    outputContractId: STORAGE_INSPECT_WORKSPACE_OUTPUT_CONTRACT_ID,
});

export const STORAGE_READ_WORKSPACE_DIFF_TOOL_METADATA = storageReadToolMetadata({
    name: STORAGE_READ_WORKSPACE_DIFF_TOOL,
    description: 'Read a bounded structured diff from a workflow-owned repository workspace.',
    input: StorageReadWorkspaceDiffInputSchema,
    inputContractId: STORAGE_READ_WORKSPACE_DIFF_INPUT_CONTRACT_ID,
    output: StorageReadWorkspaceDiffOutputSchema,
    outputContractId: STORAGE_READ_WORKSPACE_DIFF_OUTPUT_CONTRACT_ID,
});

export const STORAGE_MUTATION_TOOL_METADATA = Object.freeze({
    [STORAGE_ACTION_OPERATIONS.create]: storageMutationToolMetadata({
        name: STORAGE_ACTION_OPERATIONS.create,
        description: 'Create a workflow-owned persistent storage.',
        input: StorageCreateInputSchema,
        inputContractId: STORAGE_CREATE_REQUEST_CONTRACT_ID,
        output: StorageCreateOutputSchema,
        outputContractId: STORAGE_CREATE_RESULT_CONTRACT_ID,
        approvalFloor: 'none',
    }),
    [STORAGE_ACTION_OPERATIONS.checkout]: storageMutationToolMetadata({
        name: STORAGE_ACTION_OPERATIONS.checkout,
        description: 'Checkout an exact repository revision into workflow storage.',
        input: StorageCheckoutInputSchema,
        inputContractId: STORAGE_CHECKOUT_REQUEST_CONTRACT_ID,
        output: StorageCheckoutOutputSchema,
        outputContractId: STORAGE_CHECKOUT_RESULT_CONTRACT_ID,
        approvalFloor: 'none',
    }),
    [STORAGE_ACTION_OPERATIONS.installNpmDependencies]: storageMutationToolMetadata({
        name: STORAGE_ACTION_OPERATIONS.installNpmDependencies,
        description: 'Install locked npm dependencies in a workflow-owned workspace.',
        input: StorageInstallNpmDependenciesInputSchema,
        inputContractId: STORAGE_INSTALL_NPM_DEPENDENCIES_REQUEST_CONTRACT_ID,
        output: StorageInstallNpmDependenciesOutputSchema,
        outputContractId: STORAGE_INSTALL_NPM_DEPENDENCIES_RESULT_CONTRACT_ID,
        approvalFloor: 'none',
    }),
    [STORAGE_ACTION_OPERATIONS.commitAndPushRepository]: storageMutationToolMetadata({
        name: STORAGE_ACTION_OPERATIONS.commitAndPushRepository,
        description: 'Commit and push an exact workflow-owned repository workspace.',
        input: StorageCommitAndPushRepositoryInputSchema,
        inputContractId: STORAGE_COMMIT_AND_PUSH_REPOSITORY_REQUEST_CONTRACT_ID,
        output: StorageCommitAndPushRepositoryOutputSchema,
        outputContractId: STORAGE_COMMIT_AND_PUSH_REPOSITORY_RESULT_CONTRACT_ID,
        approvalFloor: 'normal',
    }),
    [STORAGE_ACTION_OPERATIONS.runProjectCheck]: storageMutationToolMetadata({
        name: STORAGE_ACTION_OPERATIONS.runProjectCheck,
        description: 'Run bounded project checks in a workflow-owned workspace.',
        input: StorageRunProjectCheckInputSchema,
        inputContractId: STORAGE_RUN_PROJECT_CHECK_REQUEST_CONTRACT_ID,
        output: StorageRunProjectCheckOutputSchema,
        outputContractId: STORAGE_RUN_PROJECT_CHECK_RESULT_CONTRACT_ID,
        approvalFloor: 'none',
    }),
    [STORAGE_ACTION_OPERATIONS.update]: storageMutationToolMetadata({
        name: STORAGE_ACTION_OPERATIONS.update,
        description: 'Update the name or description of an exact workflow storage.',
        input: StorageUpdateInputSchema,
        inputContractId: STORAGE_UPDATE_REQUEST_CONTRACT_ID,
        output: StorageUpdateOutputSchema,
        outputContractId: STORAGE_UPDATE_RESULT_CONTRACT_ID,
        approvalFloor: 'none',
    }),
    [STORAGE_ACTION_OPERATIONS.delete]: storageMutationToolMetadata({
        name: STORAGE_ACTION_OPERATIONS.delete,
        description: 'Delete an exact workflow storage and its managed backend.',
        input: StorageDeleteInputSchema,
        inputContractId: STORAGE_DELETE_REQUEST_CONTRACT_ID,
        output: StorageDeleteOutputSchema,
        outputContractId: STORAGE_DELETE_RESULT_CONTRACT_ID,
        approvalFloor: 'critical',
    }),
});
