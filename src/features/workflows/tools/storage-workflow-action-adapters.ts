import {TextDecoder} from 'node:util';
import {Inject, Injectable, Optional, type OnModuleInit} from '@nestjs/common';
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
    StorageRunProjectCheckInputSchema,
    StorageRunProjectCheckOutputSchema,
    StorageInstallNpmDependenciesOutputSchema,
    StorageUpdateInputSchema,
    StorageUpdateOutputSchema,
    type StorageOwner,
    type StorageOwnerKind,
    type StoragePublicRecord,
    type StorageReference,
} from '@sprout/sdk';
import {z} from 'zod';

import {ToolRegistryService} from '../../mcp/tools/tool-registry.service';
import {
    StorageService,
    StorageServiceError,
} from '../../storages/storage.service';
import type {
    StorageCheckoutMetadata,
    StoragePinLease,
    StorageRecord,
    StorageRequester,
} from '../../storages/contracts/storage.contracts';
import {
    WorkflowActionAdapterRegistry,
    WorkflowActionInspectionSchema,
    type WorkflowActionAdapter,
    type WorkflowActionAdapterContext,
    type WorkflowActionInspection,
} from '../engine/actions';
import {stableJson, stableSha256} from '../engine/common';
import {
    assertExactHostMutationToolDefinition,
    workflowActionToolContext,
} from '../engine/actions/host-mutation-tool-adapter.service';
import {
    REPOSITORY_AUTH_RESOLVER,
    type RepositoryAuthResolver,
} from '../runtime/repository-auth-resolver';
import {
    ENGINE_STORAGE_ACTION_DESCRIPTORS,
    STORAGE_ACTION_OPERATIONS,
} from './storage-workflow-action-descriptors';
import {StorageWorkflowMutationService} from './storage-workflow-mutation.service';
import {
    StorageWorkflowProcessorService,
    type StorageGitCredentials,
} from './storage-workflow-processor.service';

const UTF8 = new TextDecoder('utf-8', {fatal: true});
const RECONCILIATION_POLL_AFTER_MS = 5_000;
const STORAGE_WRITE_PIN_CONFLICT_REASON = 'storage_write_pin_conflict';

export {STORAGE_ACTION_OPERATIONS} from './storage-workflow-action-descriptors';

@Injectable()
abstract class StorageActionAdapterBase implements OnModuleInit {
    abstract readonly operation: string;
    abstract readonly admission: WorkflowActionAdapter['admission'];

    constructor(
        protected readonly storages: StorageService,
        protected readonly processor: StorageWorkflowProcessorService,
        @Optional()
        @Inject(REPOSITORY_AUTH_RESOLVER)
        protected readonly repositoryAuth: RepositoryAuthResolver | undefined,
        private readonly adapters: WorkflowActionAdapterRegistry,
        protected readonly mutations: StorageWorkflowMutationService,
        @Inject(ToolRegistryService)
        private readonly tools: Pick<ToolRegistryService, 'byName'>,
    ) {}

    onModuleInit(): void {
        this.adapters.register(this as unknown as WorkflowActionAdapter);
    }

    protected parse<T>(context: WorkflowActionAdapterContext, schema: z.ZodType<T>): T {
        let decoded: string;
        try {
            decoded = UTF8.decode(context.requestBytes);
        } catch {
            throw new TypeError(`Storage action "${context.operation}" request must be valid UTF-8.`);
        }
        let raw: unknown;
        try {
            raw = JSON.parse(decoded) as unknown;
        } catch {
            throw new TypeError(`Storage action "${context.operation}" request must be valid JSON.`);
        }
        if (decoded !== stableJson(raw)) {
            throw new TypeError(
                `Storage action "${context.operation}" request must use canonical JSON.`,
            );
        }
        return schema.parse(raw);
    }

    protected inspection(
        decision: 'dispatch' | 'pending' | 'applied' | 'not_applied' | 'ambiguous',
        evidence: unknown,
        lookup: string,
    ): WorkflowActionInspection {
        return WorkflowActionInspectionSchema.parse({
            decision,
            evidence,
            authoritativeLookup: decision === 'ambiguous' ? null : lookup,
            pollAfterMs: decision === 'pending' ? RECONCILIATION_POLL_AFTER_MS : null,
        });
    }

    protected requester(context: WorkflowActionAdapterContext): StorageRequester {
        return {
            workflowRunId: context.workflowRunId,
            userId: context.principal.userId,
            ...(context.principal.teamId === null ? {} : {teamId: context.principal.teamId}),
        };
    }

    protected async getExact(
        context: WorkflowActionAdapterContext,
        reference: StorageReference,
    ): Promise<StorageRecord | null> {
        try {
            return await this.storages.getIncludingDeleted(this.requester(context), reference);
        } catch (error) {
            if (error instanceof StorageServiceError && error.code === 'not_found') return null;
            throw error;
        }
    }

    protected async gitCredentials(
        context: WorkflowActionAdapterContext,
        connectionBindingRef: string,
        repositoryProvider: string,
        repositoryUrl: string,
    ): Promise<StorageGitCredentials> {
        if (new URL(repositoryUrl).protocol !== 'https:') {
            throw new TypeError('Repository credentials may only be used with HTTPS remotes.');
        }
        const binding = context.bindingAuthority.selectedBinding;
        if (
            binding === null
            || binding.bindingRef !== connectionBindingRef
            || binding.provider !== repositoryProvider
        ) {
            throw new TypeError(
                `Storage action "${context.operation}" has no matching immutable repository binding.`,
            );
        }
        if (this.repositoryAuth === undefined) {
            throw new Error(
                `Storage action "${context.operation}" repository auth resolver is unavailable.`,
            );
        }
        return this.repositoryAuth.resolveRepositoryAuth({
            binding,
            callerUserId: context.principal.userId,
            workflowName: context.workflowName,
            repositoryUrl,
            signal: context.signal,
            attribution: {actorUserId: context.principal.userId, teamId: context.principal.teamId,
                workflowRunId: context.workflowRunId, rootWorkflowRunId: context.rootWorkflowRunId,
                workflowName: context.workflowName, stepId: context.stepId, actionSetId: context.actionSetId},
        });
    }

    protected async dispatchTool(
        context: Omit<WorkflowActionAdapterContext, 'phase' | 'dispatchError'>,
        input: unknown,
    ): Promise<void> {
        const definition = this.assertToolAccess(context.workflowName);
        await this.mutations.runWithJournalContext(context, () => (
            definition.handler(input, workflowActionToolContext(context))
        ));
    }

    protected assertToolAccess(workflowName: string) {
        const definition = this.tools.byName(this.operation);
        if (definition === undefined) {
            throw new Error(`Storage mutation Tool "${this.operation}" is not registered.`);
        }
        assertExactHostMutationToolDefinition(
            definition,
            this.operation,
            workflowName,
        );
        return definition;
    }
}

@Injectable()
export class StorageCreateActionAdapter
    extends StorageActionAdapterBase
    implements WorkflowActionAdapter {
    readonly operation = STORAGE_ACTION_OPERATIONS.create;
    readonly admission = ENGINE_STORAGE_ACTION_DESCRIPTORS[this.operation].admission;

    async inspect(context: WorkflowActionAdapterContext): Promise<WorkflowActionInspection> {
        this.assertToolAccess(context.workflowName);
        const input = this.parse(context, StorageCreateInputSchema);
        const owner = storageOwner(input.owner?.kind ?? 'workflow', context);
        const existing = await findByOwnerName(
            this.storages,
            this.requester(context),
            owner,
            input.name,
        );
        const lookup = storageLookup(owner, input.name, this.operation);
        if (existing === null) {
            return this.inspection(
                context.phase === 'before_dispatch' ? 'dispatch' : 'not_applied',
                {reason: 'storage_not_found'},
                lookup,
            );
        }
        if (
            existing.description !== input.description
            || (existing.postTerminalRetentionMs ?? 0) !== (input.postTerminalRetentionMs ?? 0)
            || !sameOwner(existing.owner, owner)
        ) {
            return this.inspection(
                context.phase === 'before_dispatch' ? 'not_applied' : 'ambiguous',
                {reason: 'storage_identity_conflict', storage: publicStorage(existing)},
                lookup,
            );
        }
        if (existing.status === 'active') {
            return this.inspection(
                'applied',
                StorageCreateOutputSchema.parse({storage: publicStorage(existing)}),
                lookup,
            );
        }
        if (existing.status === 'creating') {
            return this.inspection(
                'pending',
                {reason: 'storage_creation_pending', storage: publicStorage(existing)},
                lookup,
            );
        }
        return this.inspection(
            'ambiguous',
            {reason: 'storage_creation_uncertain', storage: publicStorage(existing)},
            lookup,
        );
    }

    async dispatch(
        context: Omit<WorkflowActionAdapterContext, 'phase' | 'dispatchError'>,
    ): Promise<void> {
        const full = withDispatchPhase(context);
        const input = this.parse(full, StorageCreateInputSchema);
        await this.dispatchTool(context, input);
    }
}

@Injectable()
export class StorageCheckoutActionAdapter
    extends StorageActionAdapterBase
    implements WorkflowActionAdapter {
    readonly operation = STORAGE_ACTION_OPERATIONS.checkout;
    readonly admission = ENGINE_STORAGE_ACTION_DESCRIPTORS[this.operation].admission;

    async inspect(context: WorkflowActionAdapterContext): Promise<WorkflowActionInspection> {
        this.assertToolAccess(context.workflowName);
        const input = this.parse(context, StorageCheckoutInputSchema);
        const storage = await this.getExact(context, input.storage);
        const lookup = storagePathLookup(input.storage.id, input.path, this.operation);
        if (
            storage === null
            || storage.status !== 'active'
            || storage.name !== input.storage.name
            || !sameOwner(storage.owner, input.storage.owner)
        ) {
            return this.inspection(
                'not_applied',
                {reason: 'stale_storage_reference'},
                lookup,
            );
        }
        if (
            checkoutMetadataMatches(storage.checkoutMetadata, input.source)
        ) {
            try {
                const lease = await this.storages.resolveAndPin({
                    requester: this.requester(context),
                    reference: input.storage,
                    consumerId: actionConsumerId(context, 'checkout-inspect'),
                    access: 'readOnly',
                });
                try {
                    const workspace = await this.processor.inspectWorkspace({
                        backendRef: lease.backendRef,
                        path: input.path,
                        baseBranch: input.source.base.ref,
                        signal: context.signal,
                    });
                    if (workspace.head === input.source.head.sha) {
                        return this.inspection(
                            'applied',
                            StorageCheckoutOutputSchema.parse({
                                storage: publicStorageReference(storage),
                                path: input.path,
                                ...input.source,
                            }),
                            lookup,
                        );
                    }
                } finally {
                    await lease.release();
                }
            } catch {
                if (context.phase !== 'before_dispatch') {
                    return this.inspection(
                        'ambiguous',
                        {reason: 'checkout_inspection_failed'},
                        lookup,
                    );
                }
            }
        }
        if (context.phase === 'before_dispatch') {
            return this.inspection('dispatch', {reason: 'exact_checkout_missing'}, lookup);
        }
        if (
            context.phase === 'after_dispatch'
            && context.dispatchError !== null
            && /ref changed|base ref changed|commit is unavailable/iu.test(context.dispatchError)
        ) {
            return this.inspection(
                'not_applied',
                {reason: 'stale_checkout_spec'},
                lookup,
            );
        }
        const pendingPinConflict = pendingStorageWritePinConflictInspection(context, lookup);
        if (pendingPinConflict !== null) return pendingPinConflict;
        return this.inspection(
            'ambiguous',
            {reason: 'checkout_outcome_uncertain'},
            lookup,
        );
    }

    async dispatch(
        context: Omit<WorkflowActionAdapterContext, 'phase' | 'dispatchError'>,
    ): Promise<void> {
        const full = withDispatchPhase(context);
        const input = this.parse(full, StorageCheckoutInputSchema);
        await this.dispatchTool(context, input);
    }
}

@Injectable()
export class StorageInstallNpmDependenciesActionAdapter
    extends StorageActionAdapterBase
    implements WorkflowActionAdapter {
    readonly operation = STORAGE_ACTION_OPERATIONS.installNpmDependencies;
    readonly admission = ENGINE_STORAGE_ACTION_DESCRIPTORS[this.operation].admission;

    async inspect(context: WorkflowActionAdapterContext): Promise<WorkflowActionInspection> {
        this.assertToolAccess(context.workflowName);
        const input = this.parse(context, StorageInstallNpmDependenciesInputSchema);
        const storage = await this.getExact(context, input.storage);
        const lookup = storagePathLookup(input.storage.id, input.path, this.operation);
        if (
            storage === null
            || storage.status !== 'active'
            || storage.name !== input.storage.name
            || !sameOwner(storage.owner, input.storage.owner)
            || storage.checkoutMetadata === null
        ) {
            return this.inspection(
                'not_applied',
                {reason: 'exact_checkout_provenance_missing'},
                lookup,
            );
        }
        const receipt = storage.checkoutMetadata.lastNpmInstall;
        if (
            receipt?.requestDigest === context.requestDigest
            && receipt.path === input.path
        ) {
            const lease = await this.storages.resolveAndPin({
                requester: this.requester(context),
                reference: input.storage,
                consumerId: actionConsumerId(context, 'install-npm-inspect'),
                access: 'readOnly',
            });
            try {
                const state = await this.processor.inspectNpmDependencies({
                    backendRef: lease.backendRef,
                    path: input.path,
                    signal: context.signal,
                });
                if (
                    state.installed
                    && state.command === receipt.command
                    && state.lockfile === receipt.lockfile
                    && state.inputDigest === receipt.inputDigest
                ) {
                    return this.inspection(
                        'applied',
                        StorageInstallNpmDependenciesOutputSchema.parse({
                            storage: publicStorageReference(storage),
                            path: input.path,
                            command: receipt.command,
                            lockfile: receipt.lockfile,
                            inputDigest: receipt.inputDigest,
                        }),
                        lookup,
                    );
                }
            } finally {
                await lease.release();
            }
        }
        const pendingPinConflict = pendingStorageWritePinConflictInspection(context, lookup);
        if (pendingPinConflict !== null) return pendingPinConflict;
        return this.inspection(
            context.phase === 'before_dispatch' ? 'dispatch' : 'ambiguous',
            {reason: 'npm_install_receipt_missing_or_stale'},
            lookup,
        );
    }

    async dispatch(
        context: Omit<WorkflowActionAdapterContext, 'phase' | 'dispatchError'>,
    ): Promise<void> {
        const full = withDispatchPhase(context);
        const input = this.parse(full, StorageInstallNpmDependenciesInputSchema);
        await this.dispatchTool(context, input);
    }
}

@Injectable()
export class StorageCommitAndPushRepositoryActionAdapter
    extends StorageActionAdapterBase
    implements WorkflowActionAdapter {
    readonly operation = STORAGE_ACTION_OPERATIONS.commitAndPushRepository;
    readonly admission = ENGINE_STORAGE_ACTION_DESCRIPTORS[this.operation].admission;

    async inspect(context: WorkflowActionAdapterContext): Promise<WorkflowActionInspection> {
        this.assertToolAccess(context.workflowName);
        const input = this.parse(context, StorageCommitAndPushRepositoryInputSchema);
        const lookup = storagePathLookup(input.storage.id, input.path, this.operation);
        let lease: StoragePinLease;
        try {
            lease = await this.storages.resolveAndPin({
                requester: this.requester(context),
                reference: input.storage,
                consumerId: actionConsumerId(context, 'commit-push-inspect'),
                access: 'readOnly',
            });
        } catch (error) {
            if (
                error instanceof StorageServiceError
                && (error.code === 'not_found' || error.code === 'not_active')
            ) {
                return this.inspection(
                    'not_applied',
                    {reason: 'exact_checkout_provenance_missing'},
                    lookup,
                );
            }
            throw error;
        }
        try {
            const storage = lease.storage;
            const metadata = storage.checkoutMetadata;
            const receipt = metadata?.lastPublication;
            if (
                storage.status !== 'active'
                || storage.name !== input.storage.name
                || !sameOwner(storage.owner, input.storage.owner)
                || metadata === null
                || metadata.connectionBindingRef !== input.connectionBindingRef
            ) {
                return this.inspection(
                    'not_applied',
                    {reason: 'exact_checkout_provenance_missing'},
                    lookup,
                );
            }
            if (
                receipt?.requestDigest === context.requestDigest
                && receipt.path === input.path
                && receipt.connectionBindingRef === input.connectionBindingRef
            ) {
                const git = await this.gitCredentials(
                    context,
                    input.connectionBindingRef,
                    metadata.repositoryIdentity.provider,
                    metadata.repositoryUrl,
                );
                const [workspace, remote] = await Promise.all([
                    this.processor.inspectWorkspace({
                        backendRef: lease.backendRef,
                        path: input.path,
                        baseBranch: metadata.baseRef,
                        signal: context.signal,
                    }),
                    this.processor.inspectRemoteHead({
                        backendRef: lease.backendRef,
                        path: input.path,
                        repositoryUrl: metadata.repositoryUrl,
                        branch: receipt.branch,
                        git,
                        signal: context.signal,
                    }),
                ]);
                if (
                    !workspace.dirty
                    && workspace.head === receipt.commitSha
                    && remote.headSha === receipt.commitSha
                ) {
                    return this.inspection(
                        'applied',
                        StorageCommitAndPushRepositoryOutputSchema.parse({
                            storage: publicStorageReference(storage),
                            path: input.path,
                            branch: receipt.branch,
                            committed: receipt.committed,
                            pushed: receipt.pushed,
                            commitSha: receipt.commitSha,
                        }),
                        lookup,
                    );
                }
            }
            const pendingPinConflict = pendingStorageWritePinConflictInspection(context, lookup);
            if (pendingPinConflict !== null) return pendingPinConflict;
            return this.inspection(
                context.phase === 'before_dispatch' ? 'dispatch' : 'ambiguous',
                {reason: 'repository_publication_not_authoritative'},
                lookup,
            );
        } finally {
            await lease.release();
        }
    }

    async dispatch(
        context: Omit<WorkflowActionAdapterContext, 'phase' | 'dispatchError'>,
    ): Promise<void> {
        const full = withDispatchPhase(context);
        const input = this.parse(full, StorageCommitAndPushRepositoryInputSchema);
        await this.dispatchTool(context, input);
    }
}

@Injectable()
export class StorageUpdateActionAdapter
    extends StorageActionAdapterBase
    implements WorkflowActionAdapter {
    readonly operation = STORAGE_ACTION_OPERATIONS.update;
    readonly admission = ENGINE_STORAGE_ACTION_DESCRIPTORS[this.operation].admission;

    async inspect(context: WorkflowActionAdapterContext): Promise<WorkflowActionInspection> {
        this.assertToolAccess(context.workflowName);
        const input = this.parse(context, StorageUpdateInputSchema);
        const storage = await this.getExact(context, input.storage);
        const lookup = storageLookup(input.storage.owner, input.storage.name, this.operation);
        if (storage === null) {
            return this.inspection('not_applied', {reason: 'storage_not_found'}, lookup);
        }
        const targetName = input.name ?? input.storage.name;
        const targetDescription = input.description ?? storage.description;
        if (
            storage.status === 'active'
            && storage.name === targetName
            && storage.description === targetDescription
            && sameOwner(storage.owner, input.storage.owner)
        ) {
            return this.inspection(
                'applied',
                StorageUpdateOutputSchema.parse({storage: publicStorage(storage)}),
                lookup,
            );
        }
        if (
            context.phase === 'before_dispatch'
            && (
                storage.status !== 'active'
                || storage.name !== input.storage.name
                || !sameOwner(storage.owner, input.storage.owner)
            )
        ) {
            return this.inspection(
                'not_applied',
                {reason: 'stale_storage_reference', storage: publicStorage(storage)},
                lookup,
            );
        }
        return this.inspection(
            context.phase === 'before_dispatch' ? 'dispatch' : 'not_applied',
            {reason: 'storage_update_not_applied', storage: publicStorage(storage)},
            lookup,
        );
    }

    async dispatch(
        context: Omit<WorkflowActionAdapterContext, 'phase' | 'dispatchError'>,
    ): Promise<void> {
        const full = withDispatchPhase(context);
        const input = this.parse(full, StorageUpdateInputSchema);
        await this.dispatchTool(context, input);
    }
}

@Injectable()
export class StorageDeleteActionAdapter
    extends StorageActionAdapterBase
    implements WorkflowActionAdapter {
    readonly operation = STORAGE_ACTION_OPERATIONS.delete;
    readonly admission = ENGINE_STORAGE_ACTION_DESCRIPTORS[this.operation].admission;

    async inspect(context: WorkflowActionAdapterContext): Promise<WorkflowActionInspection> {
        this.assertToolAccess(context.workflowName);
        const input = this.parse(context, StorageDeleteInputSchema);
        const storage = await this.getExact(context, input.storage);
        const lookup = storageLookup(input.storage.owner, input.storage.name, this.operation);
        if (storage === null) {
            return this.inspection('not_applied', {reason: 'storage_not_found'}, lookup);
        }
        if (
            storage.name !== input.storage.name
            || !sameOwner(storage.owner, input.storage.owner)
        ) {
            return this.inspection(
                'not_applied',
                {reason: 'stale_storage_reference', storage: publicStorage(storage)},
                lookup,
            );
        }
        if (storage.status === 'deleted') {
            return this.inspection(
                'applied',
                StorageDeleteOutputSchema.parse({storage: publicStorage(storage)}),
                lookup,
            );
        }
        if (storage.status === 'deleting') {
            return this.inspection(
                'pending',
                {reason: 'storage_deletion_pending', storage: publicStorage(storage)},
                lookup,
            );
        }
        return this.inspection(
            context.phase === 'before_dispatch' ? 'dispatch' : 'not_applied',
            {reason: 'storage_deletion_not_applied', storage: publicStorage(storage)},
            lookup,
        );
    }

    async dispatch(
        context: Omit<WorkflowActionAdapterContext, 'phase' | 'dispatchError'>,
    ): Promise<void> {
        const full = withDispatchPhase(context);
        const input = this.parse(full, StorageDeleteInputSchema);
        await this.dispatchTool(context, input);
    }
}

/**
 * Runs the project's own declared checks inside the checkout. It is an action
 * rather than a read-only function because a build or test run writes to the
 * working tree — artifacts, caches, coverage — and that belongs in the journal.
 * The report is persisted with the exact post-check workspace revision. A
 * resume reuses it only while both the request and authoritative workspace
 * state still match.
 */
@Injectable()
export class StorageRunProjectCheckActionAdapter
    extends StorageActionAdapterBase
    implements WorkflowActionAdapter {
    readonly operation = STORAGE_ACTION_OPERATIONS.runProjectCheck;
    readonly admission = ENGINE_STORAGE_ACTION_DESCRIPTORS[this.operation].admission;

    async inspect(context: WorkflowActionAdapterContext): Promise<WorkflowActionInspection> {
        this.assertToolAccess(context.workflowName);
        const input = this.parse(context, StorageRunProjectCheckInputSchema);
        const lookup = storagePathLookup(input.storage.id, input.path, this.operation);
        let lease: StoragePinLease;
        try {
            lease = await this.storages.resolveAndPin({
                requester: this.requester(context),
                reference: input.storage,
                consumerId: actionConsumerId(context, 'run-project-check-inspect'),
                access: 'readOnly',
            });
        } catch (error) {
            if (
                error instanceof StorageServiceError
                && (error.code === 'not_found' || error.code === 'not_active')
            ) {
                return this.inspection('not_applied', {reason: 'storage_not_available'}, lookup);
            }
            throw error;
        }
        try {
            const storage = lease.storage;
            if (
                storage.status !== 'active'
                || storage.name !== input.storage.name
                || !sameOwner(storage.owner, input.storage.owner)
            ) {
                return this.inspection('not_applied', {reason: 'storage_not_available'}, lookup);
            }
            const receipt = storage.checkoutMetadata?.lastProjectCheck;
            if (
                receipt !== undefined
                && receipt.requestDigest === context.requestDigest
                && receipt.path === input.path
            ) {
                const workspaceRevision = await this.processor.inspectWorkspaceRevision({
                    backendRef: lease.backendRef,
                    path: input.path,
                    signal: storageOperationSignal(lease, context.signal),
                });
                if (receipt.workspaceRevision === workspaceRevision) {
                    return this.inspection(
                        'applied',
                        StorageRunProjectCheckOutputSchema.parse({
                            storage: publicStorageReference(storage),
                            path: input.path,
                            report: receipt.report,
                        }),
                        lookup,
                    );
                }
            }
            const pendingPinConflict = pendingStorageWritePinConflictInspection(context, lookup);
            if (pendingPinConflict !== null) return pendingPinConflict;
            return this.inspection(
                context.phase === 'before_dispatch' ? 'dispatch' : 'ambiguous',
                {reason: 'project_check_receipt_missing_or_stale'},
                lookup,
            );
        } finally {
            await lease.release();
        }
    }

    async dispatch(
        context: Omit<WorkflowActionAdapterContext, 'phase' | 'dispatchError'>,
    ): Promise<void> {
        const full = withDispatchPhase(context);
        const input = this.parse(full, StorageRunProjectCheckInputSchema);
        await this.dispatchTool(context, input);
    }
}

export const STORAGE_WORKFLOW_ACTION_ADAPTERS = [
    StorageCreateActionAdapter,
    StorageCheckoutActionAdapter,
    StorageInstallNpmDependenciesActionAdapter,
    StorageCommitAndPushRepositoryActionAdapter,
    StorageRunProjectCheckActionAdapter,
    StorageUpdateActionAdapter,
    StorageDeleteActionAdapter,
] as const;

function withDispatchPhase(
    context: Omit<WorkflowActionAdapterContext, 'phase' | 'dispatchError'>,
): WorkflowActionAdapterContext {
    return {...context, phase: 'before_dispatch', dispatchError: null};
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
    context: Pick<WorkflowActionAdapterContext, 'workflowRunId' | 'principal'>,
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

async function findByOwnerName(
    storages: StorageService,
    requester: StorageRequester,
    owner: StorageOwner,
    name: string,
): Promise<StorageRecord | null> {
    try {
        return await storages.get(requester, {name, owner});
    } catch (error) {
        if (error instanceof StorageServiceError && error.code === 'not_found') return null;
        throw error;
    }
}

function checkoutMetadataMatches(
    metadata: StorageCheckoutMetadata | null,
    source: z.infer<typeof StorageCheckoutInputSchema>['source'],
): boolean {
    return metadata !== null
        && stableJson(metadata.repositoryIdentity) === stableJson(source.repository)
        && metadata.repositoryUrl === source.repositoryUrl
        && metadata.baseRef === source.base.ref
        && metadata.baseSha === source.base.sha
        && metadata.headRef === source.head.ref
        && metadata.headSha === source.head.sha
        && (metadata.connectionBindingRef ?? null) === (source.connectionBindingRef ?? null);
}

function sameOwner(left: StorageOwner, right: StorageOwner): boolean {
    return left.kind === right.kind && left.id === right.id;
}

function storageLookup(owner: StorageOwner, name: string, operation: string): string {
    return `${operation}:${owner.kind}:${owner.id}:${name}`;
}

function storagePathLookup(id: string, path: string, operation: string): string {
    return `${operation}:${id}:${path}`;
}

function pendingStorageWritePinConflictInspection(
    context: WorkflowActionAdapterContext,
    lookup: string,
): WorkflowActionInspection | null {
    if (
        context.phase === 'after_dispatch'
        && hasStorageWritePinConflict(context.dispatchError)
    ) {
        return WorkflowActionInspectionSchema.parse({
            decision: 'pending',
            evidence: {reason: STORAGE_WRITE_PIN_CONFLICT_REASON},
            authoritativeLookup: lookup,
            pollAfterMs: RECONCILIATION_POLL_AFTER_MS,
        });
    }
    if (
        (context.phase === 'poll' || context.phase === 'reconcile')
        && context.originInspection?.decision === 'pending'
        && isStorageWritePinConflictEvidence(context.originInspection.evidence)
    ) {
        return WorkflowActionInspectionSchema.parse({
            decision: 'pending',
            evidence: {reason: STORAGE_WRITE_PIN_CONFLICT_REASON},
            authoritativeLookup: lookup,
            pollAfterMs: RECONCILIATION_POLL_AFTER_MS,
        });
    }
    return null;
}

function actionConsumerId(
    context: Pick<
        WorkflowActionAdapterContext,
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

function hasStorageWritePinConflict(error: string | null): boolean {
    return error !== null
        && /active read-write lifecycle pin held by another consumer/iu.test(error);
}

function isStorageWritePinConflictEvidence(value: unknown): boolean {
    return typeof value === 'object'
        && value !== null
        && 'reason' in value
        && (value as {reason?: unknown}).reason === STORAGE_WRITE_PIN_CONFLICT_REASON;
}
