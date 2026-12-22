import {randomUUID} from 'node:crypto';
import {Injectable} from '@nestjs/common';
import {
    AgentConversationSessionService,
    WORKFLOW_MASTER_AGENT_NAME,
    workflowMasterConversationKey,
} from '../../agents/llm/sessions/agent-conversation-session.service';
import type {
    PackageModuleArtifactSnapshot,
    PackageRuntimeBinding,
} from '../catalog/package-module-loader';
import {PackageRuntimeRegistryService} from '../catalog/package-runtime-registry.service';
import {WorkflowCatalogRegistryService} from '../catalog/workflow-catalog-registry.service';
import {
    DynamicWorkflowCapabilityCatalogService,
    type DynamicWorkflowCapabilityCatalogSnapshot,
} from './dynamic-workflow-capability-catalog.service';
import {
    DynamicWorkflowCompilerService,
    DynamicWorkflowValidationError,
} from './dynamic-workflow-compiler.service';
import {
    DynamicWorkflowDefinitionRepository,
    DynamicWorkflowDefinitionRepositoryError,
    type StoredDynamicWorkflowSource,
} from './dynamic-workflow-definition.repository';
import {
    DynamicWorkflowOwnerSchema,
    type CreateDynamicWorkflowInput,
    type DeleteDynamicWorkflowConversationInput,
    type DynamicWorkflowCapabilityBinding,
    type DynamicWorkflowDefinition,
    type DynamicWorkflowDefinitionAvailability,
    type DynamicWorkflowOwnedGet,
    type DynamicWorkflowOwnedLookup,
    type DynamicWorkflowOwner,
    type ValidateDynamicWorkflowInput,
    type ValidatedDynamicWorkflow,
} from './dynamic-workflow.contracts';

export class DynamicWorkflowAdmissionError extends Error {
    public readonly code = 'dynamic_workflow_admission_failed' as const;

    public constructor(message: string, public readonly cause?: unknown) {
        super(message);
        this.name = 'DynamicWorkflowAdmissionError';
    }
}

export class DynamicWorkflowDefinitionUnavailableError extends Error {
    public readonly code = 'dynamic_workflow_unavailable' as const;

    public constructor(
        public readonly reason: Extract<
            DynamicWorkflowDefinitionAvailability,
            {availability: 'unavailable'}
        >['reason'],
        public readonly summary: Extract<
            DynamicWorkflowDefinitionAvailability,
            {availability: 'unavailable'}
        >['summary'],
        public readonly cause?: unknown,
    ) {
        super(reason.message);
        this.name = 'DynamicWorkflowDefinitionUnavailableError';
    }
}

@Injectable()
export class DynamicWorkflowDefinitionService {
    public constructor(
        private readonly compiler: DynamicWorkflowCompilerService,
        private readonly definitions: DynamicWorkflowDefinitionRepository,
        private readonly conversations: AgentConversationSessionService,
        private readonly capabilities: DynamicWorkflowCapabilityCatalogService,
        private readonly catalog: WorkflowCatalogRegistryService,
        private readonly packages: PackageRuntimeRegistryService,
    ) {}

    async validate(input: ValidateDynamicWorkflowInput): Promise<ValidatedDynamicWorkflow> {
        this.assertWorkflowMaster(input.authorAgentName);
        const owner = ownerFrom(input);
        await this.assertActiveBinding(
            owner,
            input.conversationBindingId,
            input.conversationBindingRevision,
        );
        return this.compiler.validate(input);
    }

    async create(input: CreateDynamicWorkflowInput): Promise<DynamicWorkflowDefinition> {
        this.assertWorkflowMaster(input.authorAgentName);
        const owner = ownerFrom(input);
        await this.assertActiveBinding(
            owner,
            input.conversationBindingId,
            input.conversationBindingRevision,
        );
        const validated = await this.compiler.validate(input);
        await this.assertActiveBinding(
            owner,
            input.conversationBindingId,
            input.conversationBindingRevision,
        );
        const createdAt = new Date();
        try {
            const stored = await this.definitions.create({
                id: randomUUID(),
                ownerUserId: owner.ownerUserId,
                ownerTeamId: owner.ownerTeamId,
                conversationBindingId: input.conversationBindingId,
                conversationBindingRevision: input.conversationBindingRevision,
                source: input.source,
                sourceDigest: validated.sourceDigest,
                workflowName: validated.workflowName,
                description: validated.description,
                createdAt,
            });
            return this.materialize(stored, validated);
        } catch (error) {
            if (
                error instanceof DynamicWorkflowDefinitionRepositoryError
                && error.code === 'definition_quota_exceeded'
            ) {
                throw new DynamicWorkflowValidationError(
                    'definition_quota_exceeded',
                    error.message,
                    [],
                    error,
                );
            }
            if (error instanceof DynamicWorkflowAdmissionError) {
                throw new DynamicWorkflowValidationError(
                    'catalog_unavailable',
                    error.message,
                    [],
                    error,
                );
            }
            throw error;
        }
    }

    async listActiveOwned(
        input: DynamicWorkflowOwnedLookup,
    ): Promise<DynamicWorkflowDefinitionAvailability[]> {
        const owner = ownerFrom(input);
        await this.assertActiveBinding(owner, input.conversationBindingId);
        const stored = await this.definitions.listActiveOwned({
            ...owner,
            conversationBindingId: input.conversationBindingId,
        });
        return Promise.all(stored.map(async (definition) => {
            try {
                return Object.freeze({
                    availability: 'available' as const,
                    definition: await this.compileStored(definition),
                });
            } catch (error) {
                return unavailableDefinition(definition, error);
            }
        }));
    }

    async getActiveOwned(
        input: DynamicWorkflowOwnedGet,
    ): Promise<DynamicWorkflowDefinition | null> {
        const owner = ownerFrom(input);
        await this.assertActiveBinding(owner, input.conversationBindingId);
        const stored = await this.definitions.getActiveOwned({
            ...owner,
            conversationBindingId: input.conversationBindingId,
            id: input.id,
        });
        if (stored === null) return null;
        try {
            return await this.compileStored(stored);
        } catch (error) {
            const unavailable = unavailableDefinition(stored, error);
            throw new DynamicWorkflowDefinitionUnavailableError(
                unavailable.reason,
                unavailable.summary,
                error,
            );
        }
    }

    async deleteByConversationBinding(
        input: DeleteDynamicWorkflowConversationInput,
    ): Promise<number> {
        const owner = ownerFrom(input);
        return this.definitions.deleteByConversationBinding({
            ...owner,
            conversationBindingId: input.conversationBindingId,
        });
    }

    async resolvePackageArtifacts(
        definition: DynamicWorkflowDefinition,
    ): Promise<readonly PackageModuleArtifactSnapshot[]> {
        let available: readonly PackageModuleArtifactSnapshot[];
        try {
            available = await this.catalog.listPackageModuleSnapshots(
                definition.catalogSnapshotId,
            );
        } catch (error) {
            throw admissionFailure(
                'The exact package artifacts for the dynamic workflow are unavailable.',
                error,
            );
        }
        const resolved = definition.requiredPackageModules.map((required) => {
            const artifact = available.find((candidate) =>
                candidate.packageName === required.packageName
                && candidate.packageVersion === required.packageVersion
                && candidate.artifactDigest === required.artifactDigest
                && candidate.descriptorDigest === required.descriptorDigest
                && candidate.handlerDigest === required.handlerDigest
            );
            if (artifact === undefined) {
                throw admissionFailure(
                    `Exact package artifact "${required.packageName}@${required.packageVersion}" is unavailable.`,
                );
            }
            return artifact;
        });
        const availableByPackageName = new Map(available.map((artifact) => [
            artifact.packageName,
            artifact,
        ]));
        const closureByPackageName = new Map(resolved.map((artifact) => [
            artifact.packageName,
            artifact,
        ]));
        const pending = [...resolved];
        while (pending.length > 0) {
            const artifact = pending.shift();
            if (artifact === undefined) continue;
            for (const dependencyName of artifact.runtime.dependencies) {
                if (closureByPackageName.has(dependencyName)) continue;
                const dependency = availableByPackageName.get(dependencyName);
                if (dependency === undefined) {
                    throw admissionFailure(
                        `Exact package artifact dependency "${dependencyName}" required by `
                        + `"${artifact.packageName}" is unavailable.`,
                    );
                }
                closureByPackageName.set(dependencyName, dependency);
                pending.push(dependency);
            }
        }
        const closure = [...closureByPackageName.values()];
        for (const capability of definition.capabilityBindings) {
            const packageBinding = capability.packageBinding;
            if (packageBinding === null) continue;
            this.assertArtifactContainsBinding(closure, capability, packageBinding);
        }
        return Object.freeze(closure);
    }

    async assertCurrentAdmission(definition: DynamicWorkflowDefinition): Promise<void> {
        const owner = ownerFrom(definition.provenance);
        await this.assertActiveBinding(
            owner,
            definition.provenance.conversationBindingId,
        );
        let current;
        try {
            current = await this.capabilities.snapshot({
                userId: owner.ownerUserId,
                teamId: owner.ownerTeamId,
            });
        } catch (error) {
            throw admissionFailure(
                'The current authorized capability catalog is unavailable.',
                error,
            );
        }
        const directWorkflowNames = new Set(
            definition.definition.compiledGraph.literalChildWorkflowNames,
        );
        for (const binding of definition.capabilityBindings) {
            if (binding.kind === 'workflow') {
                await this.assertCurrentWorkflowBinding(
                    binding.id,
                    binding.descriptorDigest,
                    directWorkflowNames.has(binding.id),
                    current,
                    owner,
                );
                continue;
            }
            const packageBinding = binding.packageBinding;
            const item = current.items.find((candidate) =>
                candidate.kind === binding.kind
                && candidate.id === binding.id
                && candidate.descriptorDigest === binding.descriptorDigest
                && (
                    packageBinding === null
                    || (
                        candidate.packageName === packageBinding.packageName
                        && candidate.packageVersion === packageBinding.packageVersion
                    )
                )
            );
            if (item === undefined) {
                throw admissionFailure(
                    `Capability "${binding.kind}:${binding.id}" is no longer authorized exactly.`,
                );
            }
            if (packageBinding !== null) {
                try {
                    this.packages.resolveExact(packageBinding);
                } catch (error) {
                    throw admissionFailure(
                        `Capability "${binding.kind}:${binding.id}" has no exact live package binding.`,
                        error,
                    );
                }
            }
        }
        const finalCatalog = await this.catalog.getActiveSnapshot();
        if (
            finalCatalog?.id !== current.catalogSnapshotId
            || finalCatalog.catalogSnapshotHash !== current.catalogSnapshotHash
        ) {
            throw admissionFailure(
                'The active workflow catalog changed during dynamic admission; retry launch.',
            );
        }
        await this.resolvePackageArtifacts(definition);
    }

    private async assertCurrentWorkflowBinding(
        workflowName: string,
        graphDigest: string,
        direct: boolean,
        current: DynamicWorkflowCapabilityCatalogSnapshot,
        owner: DynamicWorkflowOwner,
    ): Promise<void> {
        const workflow = direct
            ? await this.catalog.getActiveWorkflow(workflowName)
            : await this.catalog.getWorkflowFromSnapshot(
                current.catalogSnapshotId,
                workflowName,
            );
        if (
            workflow === null
            || workflow.catalogSnapshotId !== current.catalogSnapshotId
            || workflow.catalogSnapshotHash !== current.catalogSnapshotHash
            || workflow.graphDigest !== graphDigest
            || workflow.compiledGraph.graphDigest !== graphDigest
            || (direct && (!workflow.entrypoint || !workflow.compiledGraph.entrypoint))
        ) {
            throw admissionFailure(
                `Workflow capability "${workflowName}" is no longer available exactly.`,
            );
        }
        if (this.capabilities.isWorkflowAuthorized({
            userId: owner.ownerUserId,
            teamId: owner.ownerTeamId,
        }, workflow)) return;
        throw admissionFailure(
            `Workflow capability "${workflowName}" is no longer authorized.`,
        );
    }

    private assertWorkflowMaster(authorAgentName: string): void {
        if (authorAgentName === WORKFLOW_MASTER_AGENT_NAME) return;
        throw admissionFailure('Only workflow-master may author dynamic workflows.');
    }

    private async compileStored(
        stored: StoredDynamicWorkflowSource,
    ): Promise<DynamicWorkflowDefinition> {
        assertSupportedStoredDslVersion(stored);
        const validated = await this.compiler.validate({
            ownerUserId: stored.ownerUserId,
            ownerTeamId: stored.ownerTeamId,
            conversationBindingId: stored.conversationBindingId,
            conversationBindingRevision: stored.conversationBindingRevision,
            authorAgentName: WORKFLOW_MASTER_AGENT_NAME,
            source: stored.source,
        });
        return this.materialize(stored, validated);
    }

    private materialize(
        stored: StoredDynamicWorkflowSource,
        validated: ValidatedDynamicWorkflow,
    ): DynamicWorkflowDefinition {
        const {workflowName, description, ...compiled} = validated;
        const provenance = Object.freeze({
            source: WORKFLOW_MASTER_AGENT_NAME,
            authorAgentName: WORKFLOW_MASTER_AGENT_NAME,
            ownerUserId: stored.ownerUserId,
            ownerTeamId: stored.ownerTeamId,
            conversationBindingId: stored.conversationBindingId,
            conversationBindingRevision: stored.conversationBindingRevision,
            createdAt: stored.createdAt.toISOString(),
        });
        return Object.freeze({
            ...compiled,
            id: stored.id,
            provenance,
            origin: Object.freeze({
                type: 'dynamic-v1' as const,
                definitionId: stored.id,
                digest: compiled.definitionDigest,
            }),
            workflowName,
            description,
            createdAt: stored.createdAt,
        });
    }

    private async assertActiveBinding(
        owner: DynamicWorkflowOwner,
        conversationBindingId: string,
        revision?: number,
    ): Promise<void> {
        await this.conversations.assertActiveBinding({
            ...workflowMasterConversationKey(owner.ownerUserId, owner.ownerTeamId),
            bindingId: conversationBindingId,
            ...(revision === undefined ? {} : {revision}),
        });
    }

    private assertArtifactContainsBinding(
        artifacts: readonly PackageModuleArtifactSnapshot[],
        capability: DynamicWorkflowCapabilityBinding,
        binding: PackageRuntimeBinding,
    ): void {
        const artifact = artifacts.find((candidate) =>
            candidate.packageName === binding.packageName
            && candidate.packageVersion === binding.packageVersion
            && candidate.artifactDigest === binding.artifactDigest
        );
        const descriptor = artifact?.runtime.descriptors.find((candidate) =>
            sameRuntimeBinding(candidate.binding, binding)
        );
        if (descriptor !== undefined) return;
        throw admissionFailure(
            `Exact package binding for capability "${capability.kind}:${capability.id}" is unavailable.`,
        );
    }
}

const CURRENT_DYNAMIC_WORKFLOW_DSL_VERSION = 3;

function sourceDslVersion(source: Readonly<Record<string, unknown>>): number | null {
    return typeof source.dslVersion === 'number' && Number.isInteger(source.dslVersion)
        ? source.dslVersion
        : null;
}

function assertSupportedStoredDslVersion(stored: StoredDynamicWorkflowSource): void {
    const version = sourceDslVersion(stored.source);
    if (version === CURRENT_DYNAMIC_WORKFLOW_DSL_VERSION) return;
    throw new DynamicWorkflowDefinitionUnavailableError(
        {
            code: 'dsl_version_unsupported',
            message: version === null
                ? 'Dynamic workflow source has no supported DSL version; recreate it with DSL v3.'
                : `Dynamic workflow DSL version ${version} is unsupported; recreate it with DSL v3.`,
        },
        storedSummary(stored),
    );
}

function storedSummary(
    stored: StoredDynamicWorkflowSource,
): Extract<
    DynamicWorkflowDefinitionAvailability,
    {availability: 'unavailable'}
>['summary'] {
    return Object.freeze({
        id: stored.id,
        name: stored.workflowName,
        description: stored.description,
        sourceDslVersion: sourceDslVersion(stored.source),
    });
}

function unavailableDefinition(
    stored: StoredDynamicWorkflowSource,
    error: unknown,
): Extract<
    DynamicWorkflowDefinitionAvailability,
    {availability: 'unavailable'}
> {
    if (error instanceof DynamicWorkflowDefinitionUnavailableError) {
        return Object.freeze({
            availability: 'unavailable' as const,
            summary: error.summary,
            reason: error.reason,
        });
    }
    return Object.freeze({
        availability: 'unavailable' as const,
        summary: storedSummary(stored),
        reason: Object.freeze({
            code: 'compilation_failed' as const,
            message: error instanceof Error
                ? error.message
                : 'Dynamic workflow compilation failed.',
        }),
    });
}

function ownerFrom(input: DynamicWorkflowOwner): DynamicWorkflowOwner {
    return DynamicWorkflowOwnerSchema.parse({
        ownerUserId: input.ownerUserId,
        ownerTeamId: input.ownerTeamId,
    });
}

function sameRuntimeBinding(left: PackageRuntimeBinding, right: PackageRuntimeBinding): boolean {
    return left.packageName === right.packageName
        && left.packageVersion === right.packageVersion
        && left.artifactDigest === right.artifactDigest
        && left.kind === right.kind
        && left.id === right.id
        && left.descriptorDigest === right.descriptorDigest
        && left.handlerDigest === right.handlerDigest;
}

function admissionFailure(message: string, cause?: unknown): DynamicWorkflowAdmissionError {
    return new DynamicWorkflowAdmissionError(message, cause);
}
