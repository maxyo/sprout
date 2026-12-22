import {createHash} from 'node:crypto';
import {Injectable} from '@nestjs/common';
import {
    StorageInspectWorkspaceInputSchema,
    StorageInspectWorkspaceOutputSchema,
    StorageReadWorkspaceDiffInputSchema,
    StorageReadWorkspaceDiffOutputSchema,
    type StorageOwner,
    type StorageReference,
} from '@sprout/sdk';
import type {McpToolContext} from '../../mcp/contracts/mcp-tool.types';
import {Tool, ToolGroup} from '../../mcp/tools/tool-group';
import {StorageService} from '../../storages/storage.service';
import type {
    StorageRecord,
    StorageRequester,
} from '../../storages/contracts/storage.contracts';
import {WorkflowNodeError} from '../runtime/workflow-node.error';
import {
    STORAGE_ACTION_OPERATIONS,
    STORAGE_INSPECT_WORKSPACE_TOOL,
    STORAGE_INSPECT_WORKSPACE_TOOL_METADATA,
    STORAGE_MUTATION_TOOL_METADATA,
    STORAGE_READ_WORKSPACE_DIFF_TOOL,
    STORAGE_READ_WORKSPACE_DIFF_TOOL_METADATA,
} from './storage-workflow-tool-metadata';
import {StorageWorkflowMutationService} from './storage-workflow-mutation.service';
import {StorageWorkflowProcessorService} from './storage-workflow-processor.service';

export {
    STORAGE_INSPECT_WORKSPACE_TOOL,
    STORAGE_INSPECT_WORKSPACE_TOOL_METADATA,
    STORAGE_READ_WORKSPACE_DIFF_TOOL,
    STORAGE_READ_WORKSPACE_DIFF_TOOL_METADATA,
} from './storage-workflow-tool-metadata';

@ToolGroup()
@Injectable()
export class StorageWorkflowToolGroup {
    constructor(
        private readonly storages: StorageService,
        private readonly processor: StorageWorkflowProcessorService,
        private readonly mutations: StorageWorkflowMutationService,
    ) {}

    @Tool({...STORAGE_INSPECT_WORKSPACE_TOOL_METADATA})
    async inspectWorkspace(
        input: unknown,
        context: McpToolContext,
    ): Promise<unknown> {
        const workflow = requireWorkflowContext(STORAGE_INSPECT_WORKSPACE_TOOL, context);
        const parsed = StorageInspectWorkspaceInputSchema.parse(input);
        const lease = await this.storages.resolveAndPin({
            requester: storageRequester(context),
            reference: parsed.storage,
            consumerId: storageConsumerId(context, workflow.stepId, 'inspect-workspace'),
            access: 'readOnly',
        });
        try {
            const inspection = await this.processor.inspectWorkspace({
                backendRef: lease.backendRef,
                path: parsed.path,
                ...(parsed.baseBranch ? {baseBranch: parsed.baseBranch} : {}),
                signal: context.signal,
            });
            return StorageInspectWorkspaceOutputSchema.parse({
                storage: publicStorageReference(lease.storage),
                path: parsed.path,
                inspection,
            });
        } finally {
            await lease.release();
        }
    }

    @Tool({...STORAGE_READ_WORKSPACE_DIFF_TOOL_METADATA})
    async readWorkspaceDiff(
        input: unknown,
        context: McpToolContext,
    ): Promise<unknown> {
        const workflow = requireWorkflowContext(STORAGE_READ_WORKSPACE_DIFF_TOOL, context);
        const parsed = StorageReadWorkspaceDiffInputSchema.parse(input);
        const lease = await this.storages.resolveAndPin({
            requester: storageRequester(context),
            reference: parsed.storage,
            consumerId: storageConsumerId(context, workflow.stepId, 'read-workspace-diff'),
            access: 'readOnly',
        });
        try {
            const diff = await this.processor.readWorkspaceDiff({
                backendRef: lease.backendRef,
                path: parsed.path,
                ...(parsed.maxFiles === undefined ? {} : {maxFiles: parsed.maxFiles}),
                ...(parsed.maxFilePatchBytes === undefined
                    ? {}
                    : {maxFilePatchBytes: parsed.maxFilePatchBytes}),
                ...(parsed.maxTotalPatchBytes === undefined
                    ? {}
                    : {maxTotalPatchBytes: parsed.maxTotalPatchBytes}),
                ...(parsed.paths === undefined ? {} : {paths: parsed.paths}),
                signal: context.signal,
            });
            return StorageReadWorkspaceDiffOutputSchema.parse({
                storage: publicStorageReference(lease.storage),
                path: parsed.path,
                diff,
            });
        } finally {
            await lease.release();
        }
    }

    @Tool({...STORAGE_MUTATION_TOOL_METADATA[STORAGE_ACTION_OPERATIONS.create]})
    createStorage(input: unknown, context: McpToolContext): Promise<unknown> {
        return this.executeMutation(STORAGE_ACTION_OPERATIONS.create, input, context);
    }

    @Tool({...STORAGE_MUTATION_TOOL_METADATA[STORAGE_ACTION_OPERATIONS.checkout]})
    checkoutStorage(input: unknown, context: McpToolContext): Promise<unknown> {
        return this.executeMutation(STORAGE_ACTION_OPERATIONS.checkout, input, context);
    }

    @Tool({
        ...STORAGE_MUTATION_TOOL_METADATA[STORAGE_ACTION_OPERATIONS.installNpmDependencies],
    })
    installNpmDependencies(input: unknown, context: McpToolContext): Promise<unknown> {
        return this.executeMutation(
            STORAGE_ACTION_OPERATIONS.installNpmDependencies,
            input,
            context,
        );
    }

    @Tool({
        ...STORAGE_MUTATION_TOOL_METADATA[STORAGE_ACTION_OPERATIONS.commitAndPushRepository],
    })
    commitAndPushRepository(input: unknown, context: McpToolContext): Promise<unknown> {
        return this.executeMutation(
            STORAGE_ACTION_OPERATIONS.commitAndPushRepository,
            input,
            context,
        );
    }

    @Tool({...STORAGE_MUTATION_TOOL_METADATA[STORAGE_ACTION_OPERATIONS.runProjectCheck]})
    runProjectCheck(input: unknown, context: McpToolContext): Promise<unknown> {
        return this.executeMutation(STORAGE_ACTION_OPERATIONS.runProjectCheck, input, context);
    }

    @Tool({...STORAGE_MUTATION_TOOL_METADATA[STORAGE_ACTION_OPERATIONS.update]})
    updateStorage(input: unknown, context: McpToolContext): Promise<unknown> {
        return this.executeMutation(STORAGE_ACTION_OPERATIONS.update, input, context);
    }

    @Tool({...STORAGE_MUTATION_TOOL_METADATA[STORAGE_ACTION_OPERATIONS.delete]})
    deleteStorage(input: unknown, context: McpToolContext): Promise<unknown> {
        return this.executeMutation(STORAGE_ACTION_OPERATIONS.delete, input, context);
    }

    private executeMutation(
        operation: (typeof STORAGE_ACTION_OPERATIONS)[keyof typeof STORAGE_ACTION_OPERATIONS],
        input: unknown,
        context: McpToolContext,
    ): Promise<unknown> {
        return this.mutations.execute(operation, input, context);
    }
}

function requireWorkflowContext(
    toolName: string,
    context: McpToolContext,
): Extract<NonNullable<McpToolContext['origin']>, {kind: 'workflow'}> {
    if (context.origin?.kind !== 'workflow' || context.workflowRun === undefined) {
        throw new WorkflowNodeError(`Tool "${toolName}" requires an approved workflow run.`);
    }
    if (context.signal === undefined) {
        throw new WorkflowNodeError(`Tool "${toolName}" requires a workflow cancellation signal.`);
    }
    return context.origin;
}

function storageRequester(context: McpToolContext): StorageRequester {
    const workflowRunId = context.workflowRun?.rootWorkflowRunId
        ?? context.workflowRun?.id;
    if (workflowRunId === undefined) {
        throw new WorkflowNodeError('Storage workflow tools require a root workflow run id.');
    }
    const userId = nonEmpty(context.userId);
    const teamId = nonEmpty(context.teamId);
    return {
        workflowRunId,
        ...(userId === null ? {} : {userId}),
        ...(teamId === null ? {} : {teamId}),
    };
}

function publicStorageReference(record: StorageRecord): StorageReference {
    return {
        id: record.id,
        name: record.name,
        owner: record.owner as StorageOwner,
    };
}

function storageConsumerId(
    context: McpToolContext,
    stepId: string,
    operation: string,
): string {
    const workflowRunId = context.workflowRun?.rootWorkflowRunId
        ?? context.workflowRun?.id;
    if (workflowRunId === undefined) {
        throw new WorkflowNodeError('Storage workflow tools require a root workflow run id.');
    }
    const identity = [
        workflowRunId,
        stepId,
        context.workflowRun?.executionEpoch ?? 0,
        operation,
    ].join(':');
    return `workflow-storage:${createHash('sha256').update(identity).digest('hex')}`;
}

function nonEmpty(value: unknown): string | null {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}
