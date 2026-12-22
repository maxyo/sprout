import type {WorkflowRunEntity} from '../../src/features/workflows/entities/workflow-run.entity';

const NOW_MARKER = new Date('2026-01-01T00:00:00.000Z');

function defaultCatalogDigest(suffix: string): string {
    return `sha256:${suffix.repeat(64)}`;
}

export function catalogWorkflowRunFixture(input: Partial<WorkflowRunEntity> = {}): Partial<WorkflowRunEntity> {
    const now = input.startedAt ?? NOW_MARKER;
    return {
        workflowName: 'catalog-workflow',
        scope: 'personal',
        ownerUserId: 'owner',
        direction: null,
        createdByUserId: 'owner',
        workflowConfigId: 'workflow-config-1',
        dynamicWorkflowDefinitionId: null,
        dynamicWorkflowDefinitionDigest: null,
        idempotencyScope: null,
        idempotencyKey: null,
        idempotencyRequestHash: null,
        catalogSnapshotId: 'catalog-snapshot-1',
        workflowSource: 'catalog',
        launchChannel: null,
        launchChannelId: null,
        launchThreadId: null,
        launchExternalUserId: null,
        launchTenantId: null,
        launchIsDirectMessage: false,
        conversationTraceId: null,
        leaseOwnerId: 'worker',
        executionEpoch: 1,
        leaseToken: 'lease',
        executionPhase: 'source',
        resumeRequestedAt: null,
        completionMode: null,
        executableSnapshotJson: 'encrypted-snapshot',
        launchExecutableDigest: defaultCatalogDigest('a'),
        launchInputDigest: defaultCatalogDigest('b'),
        launchCapabilityDigest: defaultCatalogDigest('c'),
        launchPolicyDigest: defaultCatalogDigest('d'),
        heartbeatAt: now,
        lockExpiresAt: new Date(now.getTime() + 60_000),
        status: 'running',
        workflowConfigJson: '{}',
        inputsJson: '{}',
        callerContextJson: '{}',
        connectionBindingsJson: 'encrypted-bindings',
        runtimePolicyJson: '{}',
        outputsJson: null,
        pendingPromptJson: null,
        error: null,
        cancellationRequestedAt: null,
        resultEnvelopeJson: '{}',
        completionSequence: 0,
        recoveryJson: null,
        startedAt: now,
        finishedAt: null,
        dynamicLaunchApprovalAttestationJson: null,
        catalogLaunchApprovalAttestationJson: null,
        ...input,
    };
}
