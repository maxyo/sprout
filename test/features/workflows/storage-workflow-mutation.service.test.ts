import assert from 'node:assert/strict';
import test from 'node:test';

import type {StorageRecord} from '../../../src/features/storages/contracts/storage.contracts';
import type {StorageService} from '../../../src/features/storages/storage.service';
import type {
    WorkflowEngineIntegrationCredentialBinding,
} from '../../../src/features/workflows/engine/action-admission';
import {stableSha256} from '../../../src/features/workflows/engine/common';
import {
    StorageWorkflowMutationService,
    type StorageWorkflowMutationJournalContext,
} from '../../../src/features/workflows/tools/storage-workflow-mutation.service';
import type {StorageWorkflowProcessorService} from '../../../src/features/workflows/tools/storage-workflow-processor.service';
import {StorageWorkflowToolGroup} from '../../../src/features/workflows/tools/storage-workflow-tools.group';

const NOW = new Date('2026-01-02T03:04:05.000Z');

const STORAGE: StorageRecord = {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'developer_something',
    description: 'Repository checkout for implementation',
    type: 'docker',
    owner: {kind: 'workflow', id: 'run-1'},
    creator: {kind: 'workflow', id: 'run-1'},
    status: 'active',
    createdAt: NOW,
    updatedAt: NOW,
    deletedAt: null,
    lastUsedAt: null,
    lastError: null,
    checkoutMetadata: null,
};

const CHECKED_OUT_STORAGE: StorageRecord = {
    ...STORAGE,
    checkoutMetadata: {
        repositoryIdentity: {
            provider: 'gitlab',
            externalId: '8472',
            path: 'group/project',
        },
        repositoryUrl: 'https://gitlab.example.test/group/project.git',
        baseRef: 'main',
        baseSha: 'b'.repeat(40),
        headRef: 'feature/task',
        headSha: 'a'.repeat(40),
        currentHeadSha: 'a'.repeat(40),
        connectionBindingRef: `sha256:${'1'.repeat(64)}`,
    },
};

void test('storage mutation tools fail closed without durable journal authority', async () => {
    const service = new StorageWorkflowMutationService(
        {} as StorageService,
        {} as StorageWorkflowProcessorService,
        undefined,
    );
    const tools = new StorageWorkflowToolGroup(
        {} as StorageService,
        {} as StorageWorkflowProcessorService,
        service,
    );

    await assert.rejects(
        tools.createStorage(
            {name: 'workspace', description: 'Temporary workspace', type: 'docker'},
            workflowToolContext(journalContext()),
        ),
        /must execute through the durable workflow action journal/u,
    );
});

void test('storage mutation tools execute create through matching journal authority', async () => {
    const captured: unknown[] = [];
    const storages = {
        create: async (input: unknown) => {
            captured.push(input);
            return STORAGE;
        },
    } as unknown as StorageService;
    const service = new StorageWorkflowMutationService(
        storages,
        {} as StorageWorkflowProcessorService,
        undefined,
    );
    const tools = new StorageWorkflowToolGroup(
        {} as StorageService,
        {} as StorageWorkflowProcessorService,
        service,
    );
    const authority = journalContext();

    const output = await service.runWithJournalContext(authority, () => (
        tools.createStorage(
            {name: 'workspace', description: 'Temporary workspace', type: 'docker'},
            workflowToolContext(authority),
        )
    ));

    assert.deepEqual(captured, [{
        requester: {
            workflowRunId: authority.workflowRunId,
            userId: authority.principal.userId,
            teamId: authority.principal.teamId,
        },
        name: 'workspace',
        description: 'Temporary workspace',
        type: 'docker',
        owner: {kind: 'workflow', id: authority.workflowRunId},
        postTerminalRetentionMs: undefined,
    }]);
    assert.deepEqual(output, {
        storage: {
            id: STORAGE.id,
            name: STORAGE.name,
            description: STORAGE.description,
            type: STORAGE.type,
            owner: STORAGE.owner,
            status: STORAGE.status,
            createdAt: STORAGE.createdAt.toISOString(),
            updatedAt: STORAGE.updatedAt.toISOString(),
            deletedAt: null,
            lastUsedAt: null,
            error: null,
            postTerminalRetentionMs: 0,
        },
    });
});

void test('storage.installNpmDependencies propagates useCache to the storage processor', async () => {
    const observed: Array<boolean | undefined> = [];
    const storages = {
        resolveAndPin: async () => ({
            pinId: '22222222-2222-4222-8222-222222222222',
            backendRef: 'sprout-storage-test',
            storage: CHECKED_OUT_STORAGE,
            renew: async () => undefined,
            release: async () => undefined,
            signal: new AbortController().signal,
        }),
        recordNpmInstallReceipt: async () => undefined,
    } as unknown as StorageService;
    const processor = {
        installNpmDependencies: async (input: {useCache?: boolean}) => {
            observed.push(input.useCache);
            return {
                command: 'ci' as const,
                lockfile: 'package-lock.json' as const,
                inputDigest: `sha256:${'a'.repeat(64)}`,
            };
        },
    } as unknown as StorageWorkflowProcessorService;
    const service = new StorageWorkflowMutationService(storages, processor, undefined);
    const tools = new StorageWorkflowToolGroup(
        {} as StorageService,
        {} as StorageWorkflowProcessorService,
        service,
    );
    const authority = journalContext();
    const reference = {
        id: CHECKED_OUT_STORAGE.id,
        name: CHECKED_OUT_STORAGE.name,
        owner: CHECKED_OUT_STORAGE.owner,
    };

    await service.runWithJournalContext(authority, () => (
        tools.installNpmDependencies(
            {storage: reference, path: 'repo'},
            workflowToolContext(authority),
        )
    ));
    await service.runWithJournalContext(authority, () => (
        tools.installNpmDependencies(
            {storage: reference, path: 'repo', useCache: false},
            workflowToolContext(authority),
        )
    ));

    assert.deepEqual(observed, [true, false]);
});

void test('storage mutation tools release pinned storage on immutable binding mismatch', async () => {
    let released = 0;
    const storages = {
        resolveAndPin: async () => ({
            pinId: 'pin-1',
            backendRef: 'storage-backend',
            storage: CHECKED_OUT_STORAGE,
            renew: async () => undefined,
            release: async () => {
                released += 1;
            },
            signal: new AbortController().signal,
        }),
    } as unknown as StorageService;
    const service = new StorageWorkflowMutationService(
        storages,
        {} as StorageWorkflowProcessorService,
        undefined,
    );
    const tools = new StorageWorkflowToolGroup(
        {} as StorageService,
        {} as StorageWorkflowProcessorService,
        service,
    );
    const authority = journalContext({
        bindingAuthority: {
            selectedBinding: integrationBinding(),
        },
    });

    await assert.rejects(
        service.runWithJournalContext(authority, () => (
            tools.commitAndPushRepository(
                {
                    storage: {
                        id: CHECKED_OUT_STORAGE.id,
                        name: CHECKED_OUT_STORAGE.name,
                        owner: CHECKED_OUT_STORAGE.owner,
                    },
                    path: 'repo',
                    message: 'Apply implementation plan',
                    connectionBindingRef: `sha256:${'1'.repeat(64)}`,
                },
                workflowToolContext(authority),
            )
        )),
        /has no matching immutable repository binding/u,
    );
    assert.equal(released, 1);
});

function integrationBinding(): WorkflowEngineIntegrationCredentialBinding {
    const immutable = {
        provider: 'gitlab' as const,
        connectionId: 'connection-gitlab-1',
        connectionReference: {
            provider: 'gitlab' as const,
            scope: {kind: 'user' as const, id: 'U1'},
            connectionRef: 'gitlab-reference-1',
        },
        packageBinding: {
            packageName: '@sprout/scm',
            packageVersion: '1.0.0',
            credentialSchemaVersion: 1,
            configRevision: 'v1',
        },
        credentialRevision: '2026-07-28T08:00:00.000Z',
        credentialDigest: `sha256:${'d'.repeat(64)}`,
        credentialOwnerUserId: 'U1',
        audit: {
            source: 'user' as const,
            provider: 'gitlab' as const,
        },
    };
    return {
        ...immutable,
        bindingRef: stableSha256({
            kind: 'workflow_integration_binding',
            provider: immutable.provider,
            connectionId: immutable.connectionId,
            connectionReference: immutable.connectionReference,
            packageBinding: immutable.packageBinding,
            credentialOwnerUserId: immutable.credentialOwnerUserId,
            credentialRevision: immutable.credentialRevision,
            credentialDigest: immutable.credentialDigest,
        }),
        authType: 'pat_bearer',
        accountId: null,
        scopes: null,
    };
}

function journalContext(
    overrides: Partial<StorageWorkflowMutationJournalContext> = {},
): StorageWorkflowMutationJournalContext {
    return {
        actionSetId: 'action-set-1',
        workflowRunId: 'run-1',
        rootWorkflowRunId: 'root-run',
        workflowName: 'develop',
        catalogSnapshotId: 'snapshot-1',
        executionEpoch: 3,
        leaseToken: 'lease-1',
        stepId: 'commit',
        stepAttemptId: 2,
        actionId: 'action-1',
        requestDigest: `sha256:${'a'.repeat(64)}`,
        principal: {
            userId: 'U1',
            teamId: 'T1',
        },
        signal: new AbortController().signal,
        bindingAuthority: {
            selectedBinding: null,
        },
        ...overrides,
    };
}

function workflowToolContext(
    authority: StorageWorkflowMutationJournalContext,
): {
    origin: {
        kind: 'workflow';
        workflowName: string;
        runId: string;
        stepId: string;
    };
    signal: AbortSignal;
    userId: string;
    teamId: string | undefined;
    workflowName: string;
    workflowRun: {
        id: string;
        rootWorkflowRunId: string;
        workflowName: string;
        nodeId: string;
        executionEpoch: number;
        leaseToken: string;
        catalogSnapshotId: string;
        stepAttemptId: number | undefined;
    };
    actionInstanceId: string;
    idempotencyKey: string;
} {
    return {
        origin: {
            kind: 'workflow',
            workflowName: authority.workflowName,
            runId: authority.workflowRunId,
            stepId: authority.stepId,
        },
        signal: authority.signal,
        userId: authority.principal.userId,
        teamId: authority.principal.teamId ?? undefined,
        workflowName: authority.workflowName,
        workflowRun: {
            id: authority.workflowRunId,
            rootWorkflowRunId: authority.rootWorkflowRunId,
            workflowName: authority.workflowName,
            nodeId: authority.stepId,
            executionEpoch: authority.executionEpoch,
            leaseToken: authority.leaseToken,
            catalogSnapshotId: authority.catalogSnapshotId,
            stepAttemptId: authority.stepAttemptId ?? undefined,
        },
        actionInstanceId: authority.actionId,
        idempotencyKey: [
            authority.actionSetId,
            authority.actionId,
            authority.requestDigest,
        ].join(':'),
    };
}
