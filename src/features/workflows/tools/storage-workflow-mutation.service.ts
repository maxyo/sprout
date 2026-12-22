import {integrationInvocationContext} from '../../integrations/audit/integration-invocation-context';
import {AsyncLocalStorage} from 'node:async_hooks';
import {Inject, Injectable, Optional} from '@nestjs/common';
import {
    StorageCheckoutInputSchema,
    StorageCheckoutOutputSchema,
    StorageCommitAndPushRepositoryInputSchema,
    StorageCommitAndPushRepositoryOutputSchema,
    StorageCreateInputSchema,
    StorageCreateOutputSchema,
    StorageDeleteInputSchema,
    StorageDeleteOutputSchema,
    StorageInstallNpmDependenciesInputSchema,
    StorageInstallNpmDependenciesOutputSchema,
    StorageRunProjectCheckInputSchema,
    StorageRunProjectCheckOutputSchema,
    StorageUpdateInputSchema,
    StorageUpdateOutputSchema,
    type StorageOwner,
    type StorageOwnerKind,
    type StoragePublicRecord,
    type StorageReference,
} from '@sprout/sdk';

import {
    StorageService,
} from '../../storages/storage.service';
import type {
    StoragePinLease,
    StorageRecord,
    StorageRequester,
} from '../../storages/contracts/storage.contracts';
import type {McpToolContext} from '../../mcp/contracts/mcp-tool.types';
import {
    stableSha256,
} from '../engine/common';
import type {
    WorkflowActionAdapterContext,
    WorkflowActionPrincipal,
} from '../engine/actions';
import type {
    WorkflowEngineIntegrationCredentialBinding,
} from '../engine/action-admission';
import {WorkflowNodeError} from '../runtime/workflow-node.error';
import {
    REPOSITORY_AUTH_RESOLVER,
    type RepositoryAuthResolver,
} from '../runtime/repository-auth-resolver';
import {
    STORAGE_ACTION_OPERATIONS,
} from './storage-workflow-tool-metadata';
import {
    StorageWorkflowProcessorService,
    type StorageGitCredentials,
} from './storage-workflow-processor.service';

type StorageMutationOperation =
    (typeof STORAGE_ACTION_OPERATIONS)[keyof typeof STORAGE_ACTION_OPERATIONS];

export type StorageWorkflowMutationJournalContext = Readonly<{
    actionSetId: string;
    workflowRunId: string;
    rootWorkflowRunId: string;
    workflowName: string;
    catalogSnapshotId: string;
    executionEpoch: number;
    leaseToken: string;
    stepId: string;
    stepAttemptId: number | null;
    actionId: string;
    requestDigest: string;
    principal: WorkflowActionPrincipal;
    signal: AbortSignal;
    bindingAuthority: Readonly<{
        selectedBinding: WorkflowEngineIntegrationCredentialBinding | null;
    }>;
}>;

type StorageWorkflowMutationJournalContextInput =
    | StorageWorkflowMutationJournalContext
    | Omit<WorkflowActionAdapterContext, 'phase' | 'dispatchError'>;

const journalStorage = new AsyncLocalStorage<StorageWorkflowMutationJournalContext>();

@Injectable()
export class StorageWorkflowMutationService {
    constructor(
        private readonly storages: StorageService,
        private readonly processor: StorageWorkflowProcessorService,
        @Optional()
        @Inject(REPOSITORY_AUTH_RESOLVER)
        private readonly repositoryAuth: RepositoryAuthResolver | undefined,
    ) {}

    runWithJournalContext<T>(
        context: StorageWorkflowMutationJournalContextInput,
        fn: () => Promise<T> | T,
    ): Promise<T> {
        return integrationInvocationContext.run({actorUserId: context.principal.userId, teamId: context.principal.teamId,
            workflowRunId: context.workflowRunId, rootWorkflowRunId: context.rootWorkflowRunId,
            workflowName: context.workflowName, stepId: context.stepId, actionSetId: context.actionSetId,
        }, () => Promise.resolve(journalStorage.run(normalizeJournalContext(context), fn)));
    }

    async execute(
        operation: StorageMutationOperation,
        input: unknown,
        context: McpToolContext,
    ): Promise<unknown> {
        const authority = requireMatchingJournalAuthority(operation, context, journalStorage.getStore());
        switch (operation) {
            case STORAGE_ACTION_OPERATIONS.create:
                return this.executeCreate(input, authority);
            case STORAGE_ACTION_OPERATIONS.checkout:
                return this.executeCheckout(input, authority);
            case STORAGE_ACTION_OPERATIONS.installNpmDependencies:
                return this.executeInstallNpmDependencies(input, authority);
            case STORAGE_ACTION_OPERATIONS.commitAndPushRepository:
                return this.executeCommitAndPushRepository(input, authority);
            case STORAGE_ACTION_OPERATIONS.runProjectCheck:
                return this.executeRunProjectCheck(input, authority);
            case STORAGE_ACTION_OPERATIONS.update:
                return this.executeUpdate(input, authority);
            case STORAGE_ACTION_OPERATIONS.delete:
                return this.executeDelete(input, authority);
        }
    }

    private async executeCreate(
        input: unknown,
        authority: StorageWorkflowMutationJournalContext,
    ): Promise<unknown> {
        const parsed = StorageCreateInputSchema.parse(input);
        const created = await this.storages.create({
            requester: this.requester(authority),
            name: parsed.name,
            description: parsed.description,
            type: parsed.type,
            owner: storageOwner(parsed.owner?.kind ?? 'workflow', authority),
            postTerminalRetentionMs: parsed.postTerminalRetentionMs,
        });
        return StorageCreateOutputSchema.parse({storage: publicStorage(created)});
    }

    private async executeCheckout(
        input: unknown,
        authority: StorageWorkflowMutationJournalContext,
    ): Promise<unknown> {
        const parsed = StorageCheckoutInputSchema.parse(input);
        const git = parsed.source.connectionBindingRef === undefined
            ? undefined
            : await this.gitCredentials(
                authority,
                parsed.source.connectionBindingRef,
                parsed.source.repository.provider,
                parsed.source.repositoryUrl,
                STORAGE_ACTION_OPERATIONS.checkout,
            );
        const lease = await this.storages.resolveAndPin({
            requester: this.requester(authority),
            reference: parsed.storage,
            consumerId: actionConsumerId(authority, 'checkout'),
            access: 'readWrite',
        });
        try {
            await lease.renew();
            const result = await this.processor.checkout({
                backendRef: lease.backendRef,
                path: parsed.path,
                repositoryUrl: parsed.source.repositoryUrl,
                branch: parsed.source.head.ref,
                baseBranch: parsed.source.base.ref,
                expectedBaseSha: parsed.source.base.sha,
                expectedHeadSha: parsed.source.head.sha,
                ...(git === undefined ? {} : {git}),
                signal: storageOperationSignal(lease, authority.signal),
            });
            if (
                result.baseSha !== parsed.source.base.sha
                || result.headSha !== parsed.source.head.sha
            ) {
                throw new TypeError('Storage checkout processor returned stale repository refs.');
            }
            await this.storages.recordCheckoutMetadata({
                pinId: lease.pinId,
                metadata: {
                    repositoryIdentity: parsed.source.repository,
                    repositoryUrl: parsed.source.repositoryUrl,
                    baseRef: parsed.source.base.ref,
                    baseSha: parsed.source.base.sha,
                    headRef: parsed.source.head.ref,
                    headSha: parsed.source.head.sha,
                    ...(parsed.source.connectionBindingRef === undefined
                        ? {}
                        : {connectionBindingRef: parsed.source.connectionBindingRef}),
                },
            });
            return StorageCheckoutOutputSchema.parse({
                storage: publicStorageReference(lease.storage),
                path: parsed.path,
                ...parsed.source,
            });
        } finally {
            await lease.release();
        }
    }

    private async executeInstallNpmDependencies(
        input: unknown,
        authority: StorageWorkflowMutationJournalContext,
    ): Promise<unknown> {
        const parsed = StorageInstallNpmDependenciesInputSchema.parse(input);
        const lease = await this.storages.resolveAndPin({
            requester: this.requester(authority),
            reference: parsed.storage,
            consumerId: actionConsumerId(authority, 'install-npm'),
            access: 'readWrite',
        });
        try {
            await lease.renew();
            const result = await this.processor.installNpmDependencies({
                backendRef: lease.backendRef,
                path: parsed.path,
                useCache: parsed.useCache,
                signal: storageOperationSignal(lease, authority.signal),
            });
            await this.storages.recordNpmInstallReceipt({
                pinId: lease.pinId,
                receipt: {
                    requestDigest: authority.requestDigest,
                    path: parsed.path,
                    ...result,
                },
            });
            return StorageInstallNpmDependenciesOutputSchema.parse({
                storage: publicStorageReference(lease.storage),
                path: parsed.path,
                ...result,
            });
        } finally {
            await lease.release();
        }
    }

    private async executeCommitAndPushRepository(
        input: unknown,
        authority: StorageWorkflowMutationJournalContext,
    ): Promise<unknown> {
        const parsed = StorageCommitAndPushRepositoryInputSchema.parse(input);
        const lease = await this.storages.resolveAndPin({
            requester: this.requester(authority),
            reference: parsed.storage,
            consumerId: actionConsumerId(authority, 'commit-push'),
            access: 'readWrite',
        });
        try {
            const storage = lease.storage;
            const metadata = storage.checkoutMetadata;
            if (
                storage.status !== 'active'
                || storage.name !== parsed.storage.name
                || !sameOwner(storage.owner, parsed.storage.owner)
                || metadata === null
                || metadata.connectionBindingRef !== parsed.connectionBindingRef
            ) {
                throw new TypeError(
                    'storage.commitAndPushRepository requires exact storage.checkout provenance.',
                );
            }
            const git = await this.gitCredentials(
                authority,
                parsed.connectionBindingRef,
                metadata.repositoryIdentity.provider,
                metadata.repositoryUrl,
                STORAGE_ACTION_OPERATIONS.commitAndPushRepository,
            );
            await lease.renew();
            const result = await this.processor.commitAndPushRepository({
                backendRef: lease.backendRef,
                path: parsed.path,
                repositoryUrl: metadata.repositoryUrl,
                message: parsed.message,
                expectedHeadSha: metadata.currentHeadSha ?? metadata.headSha,
                git,
                ...(parsed.branch ? {branch: parsed.branch} : {}),
                ...(parsed.authorName ? {authorName: parsed.authorName} : {}),
                ...(parsed.authorEmail ? {authorEmail: parsed.authorEmail} : {}),
                signal: storageOperationSignal(lease, authority.signal),
            });
            await this.storages.recordRepositoryPublicationReceipt({
                pinId: lease.pinId,
                receipt: {
                    requestDigest: authority.requestDigest,
                    path: parsed.path,
                    connectionBindingRef: parsed.connectionBindingRef,
                    ...result,
                },
            });
            return StorageCommitAndPushRepositoryOutputSchema.parse({
                storage: publicStorageReference(storage),
                path: parsed.path,
                ...result,
            });
        } finally {
            await lease.release();
        }
    }

    private async executeRunProjectCheck(
        input: unknown,
        authority: StorageWorkflowMutationJournalContext,
    ): Promise<unknown> {
        const parsed = StorageRunProjectCheckInputSchema.parse(input);
        const lease = await this.storages.resolveAndPin({
            requester: this.requester(authority),
            reference: parsed.storage,
            consumerId: actionConsumerId(authority, 'run-project-check'),
            access: 'readWrite',
        });
        try {
            await lease.renew();
            const signal = storageOperationSignal(lease, authority.signal);
            const report = await this.processor.runProjectCheck({
                backendRef: lease.backendRef,
                path: parsed.path,
                checks: parsed.checks,
                ...(parsed.timeoutMs === undefined ? {} : {timeoutMs: parsed.timeoutMs}),
                ...(parsed.maxOutputBytes === undefined
                    ? {}
                    : {maxOutputBytes: parsed.maxOutputBytes}),
                signal,
            });
            const workspaceRevision = await this.processor.inspectWorkspaceRevision({
                backendRef: lease.backendRef,
                path: parsed.path,
                signal,
            });
            await this.storages.recordProjectCheckReceipt({
                pinId: lease.pinId,
                receipt: {
                    requestDigest: authority.requestDigest,
                    path: parsed.path,
                    workspaceRevision,
                    report,
                },
            });
            return StorageRunProjectCheckOutputSchema.parse({
                storage: publicStorageReference(lease.storage),
                path: parsed.path,
                report,
            });
        } finally {
            await lease.release();
        }
    }

    private async executeUpdate(
        input: unknown,
        authority: StorageWorkflowMutationJournalContext,
    ): Promise<unknown> {
        const parsed = StorageUpdateInputSchema.parse(input);
        const updated = await this.storages.update({
            requester: this.requester(authority),
            reference: parsed.storage,
            ...(parsed.name ? {name: parsed.name} : {}),
            ...(parsed.description ? {description: parsed.description} : {}),
        });
        return StorageUpdateOutputSchema.parse({storage: publicStorage(updated)});
    }

    private async executeDelete(
        input: unknown,
        authority: StorageWorkflowMutationJournalContext,
    ): Promise<unknown> {
        const parsed = StorageDeleteInputSchema.parse(input);
        const deleted = await this.storages.delete({
            requester: this.requester(authority),
            reference: parsed.storage,
        });
        return StorageDeleteOutputSchema.parse({storage: publicStorage(deleted)});
    }

    private requester(authority: StorageWorkflowMutationJournalContext): StorageRequester {
        return {
            workflowRunId: authority.workflowRunId,
            userId: authority.principal.userId,
            ...(authority.principal.teamId === null ? {} : {teamId: authority.principal.teamId}),
        };
    }

    private async gitCredentials(
        authority: StorageWorkflowMutationJournalContext,
        connectionBindingRef: string,
        repositoryProvider: string,
        repositoryUrl: string,
        operation: StorageMutationOperation,
    ): Promise<StorageGitCredentials> {
        if (new URL(repositoryUrl).protocol !== 'https:') {
            throw new TypeError('Repository credentials may only be used with HTTPS remotes.');
        }
        const binding = authority.bindingAuthority.selectedBinding;
        if (
            binding === null
            || binding.bindingRef !== connectionBindingRef
            || binding.provider !== repositoryProvider
        ) {
            throw new TypeError(
                `Storage action "${operation}" has no matching immutable repository binding.`,
            );
        }
        if (this.repositoryAuth === undefined) {
            throw new Error(
                `Storage action "${operation}" repository auth resolver is unavailable.`,
            );
        }
        return this.repositoryAuth.resolveRepositoryAuth({
            binding,
            callerUserId: authority.principal.userId,
            workflowName: authority.workflowName,
            repositoryUrl,
            ...(operation === STORAGE_ACTION_OPERATIONS.commitAndPushRepository ? {purpose: 'commit' as const} : {}),
            signal: authority.signal,
        });
    }
}

function normalizeJournalContext(
    context: StorageWorkflowMutationJournalContextInput,
): StorageWorkflowMutationJournalContext {
    return Object.freeze({
        actionSetId: context.actionSetId,
        workflowRunId: context.workflowRunId,
        rootWorkflowRunId: context.rootWorkflowRunId,
        workflowName: context.workflowName,
        catalogSnapshotId: context.catalogSnapshotId,
        executionEpoch: context.executionEpoch,
        leaseToken: context.leaseToken,
        stepId: context.stepId,
        stepAttemptId: context.stepAttemptId,
        actionId: context.actionId,
        requestDigest: context.requestDigest,
        principal: Object.freeze({
            userId: context.principal.userId,
            teamId: context.principal.teamId,
        }),
        signal: context.signal,
        bindingAuthority: Object.freeze({
            selectedBinding: context.bindingAuthority.selectedBinding,
        }),
    });
}

function requireMatchingJournalAuthority(
    toolName: StorageMutationOperation,
    context: McpToolContext,
    authority: StorageWorkflowMutationJournalContext | undefined,
): StorageWorkflowMutationJournalContext {
    const workflow = requireWorkflowContext(toolName, context);
    if (authority === undefined) {
        throw new WorkflowNodeError(
            `Tool "${toolName}" must execute through the durable workflow action journal.`,
        );
    }
    if (context.signal !== authority.signal) {
        throw new WorkflowNodeError(`Tool "${toolName}" received a mismatched workflow signal.`);
    }
    if (
        workflow.workflowName !== authority.workflowName
        || workflow.runId !== authority.workflowRunId
        || workflow.stepId !== authority.stepId
    ) {
        throw new WorkflowNodeError(
            `Tool "${toolName}" received a mismatched workflow journal origin.`,
        );
    }
    if (
        context.workflowRun?.id !== authority.workflowRunId
        || context.workflowRun.rootWorkflowRunId !== authority.rootWorkflowRunId
        || context.workflowRun.workflowName !== authority.workflowName
        || context.workflowRun.nodeId !== authority.stepId
        || context.workflowRun.executionEpoch !== authority.executionEpoch
        || context.workflowRun.leaseToken !== authority.leaseToken
        || context.workflowRun.catalogSnapshotId !== authority.catalogSnapshotId
        || (context.workflowRun.stepAttemptId ?? null) !== authority.stepAttemptId
    ) {
        throw new WorkflowNodeError(
            `Tool "${toolName}" received a mismatched workflow journal runtime state.`,
        );
    }
    if (
        context.userId !== authority.principal.userId
        || (context.teamId ?? null) !== authority.principal.teamId
    ) {
        throw new WorkflowNodeError(
            `Tool "${toolName}" received a mismatched workflow principal.`,
        );
    }
    const expectedActionInstanceId = authority.actionId;
    if (context.workflowName !== authority.workflowName) {
        throw new WorkflowNodeError(
            `Tool "${toolName}" received a mismatched workflow name.`,
        );
    }
    if (context.actionInstanceId !== expectedActionInstanceId) {
        throw new WorkflowNodeError(
            `Tool "${toolName}" received a mismatched workflow action instance id.`,
        );
    }
    const expectedIdempotencyKey = [
        authority.actionSetId,
        authority.actionId,
        authority.requestDigest,
    ].join(':');
    if (context.idempotencyKey !== expectedIdempotencyKey) {
        throw new WorkflowNodeError(
            `Tool "${toolName}" received a mismatched workflow idempotency key.`,
        );
    }
    return authority;
}

function requireWorkflowContext(
    toolName: StorageMutationOperation,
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

function publicStorage(record: StorageRecord): StoragePublicRecord {
    return {
        id: record.id,
        name: record.name,
        description: record.description,
        type: record.type,
        owner: record.owner as StorageOwner,
        status: record.status,
        createdAt: record.createdAt.toISOString(),
        updatedAt: record.updatedAt.toISOString(),
        deletedAt: record.deletedAt?.toISOString() ?? null,
        lastUsedAt: record.lastUsedAt?.toISOString() ?? null,
        error: record.lastError,
        postTerminalRetentionMs: record.postTerminalRetentionMs ?? 0,
    };
}

function publicStorageReference(record: StorageRecord): StorageReference {
    return {
        id: record.id,
        name: record.name,
        owner: record.owner as StorageOwner,
    };
}

function storageOwner(
    kind: StorageOwnerKind,
    context: Pick<StorageWorkflowMutationJournalContext, 'workflowRunId' | 'principal'>,
): StorageOwner {
    const id = kind === 'workflow'
        ? context.workflowRunId
        : kind === 'user'
            ? context.principal.userId
            : kind === 'team'
                ? context.principal.teamId
                : null;
    if (id === null) {
        throw new TypeError(`Storage owner kind "${kind}" is unavailable in action context.`);
    }
    return {kind, id};
}

function sameOwner(left: StorageOwner, right: StorageOwner): boolean {
    return left.kind === right.kind && left.id === right.id;
}

function actionConsumerId(
    context: Pick<
        StorageWorkflowMutationJournalContext,
        'workflowRunId' | 'actionSetId' | 'actionId' | 'executionEpoch'
    >,
    operation: string,
): string {
    return `workflow-action:${stableSha256({
        workflowRunId: context.workflowRunId,
        actionSetId: context.actionSetId,
        actionId: context.actionId,
        executionEpoch: context.executionEpoch,
        operation,
    }).slice('sha256:'.length)}`;
}

function storageOperationSignal(lease: StoragePinLease, signal: AbortSignal): AbortSignal {
    return AbortSignal.any([signal, lease.signal]);
}
