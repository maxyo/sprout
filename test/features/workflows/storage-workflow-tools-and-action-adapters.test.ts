import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';

import {
    StorageCheckoutInputSchema,
    StorageInstallNpmDependenciesInputSchema,
    STORAGE_INSPECT_WORKSPACE_INPUT_CONTRACT_ID,
    STORAGE_INSPECT_WORKSPACE_OUTPUT_CONTRACT_ID,
    STORAGE_READ_WORKSPACE_DIFF_INPUT_CONTRACT_ID,
    STORAGE_READ_WORKSPACE_DIFF_OUTPUT_CONTRACT_ID,
    TOOL_METADATA_KEY,
    type McpToolContext,
    type ToolMetadata,
} from '@sprout/sdk';

import type {
    McpToolDefinition,
} from '../../../src/features/mcp/contracts/mcp-tool.types';
import type {ToolRegistryService} from '../../../src/features/mcp/tools/tool-registry.service';
import type {StorageCreateInput, StorageRecord} from '../../../src/features/storages/contracts/storage.contracts';
import type {StorageService} from '../../../src/features/storages/storage.service';
import type {
    WorkflowActionAdapter,
    WorkflowActionAdapterContext,
} from '../../../src/features/workflows/engine/actions';
import {WorkflowActionAdapterRegistry} from '../../../src/features/workflows/engine/actions';
import type {
    WorkflowEngineIntegrationCredentialBinding,
} from '../../../src/features/workflows/engine/action-admission';
import {stableJson, stableSha256} from '../../../src/features/workflows/engine/common';
import {
    ENGINE_STORAGE_ACTION_DESCRIPTORS,
    STORAGE_ACTION_OPERATIONS,
    STORAGE_MUTATION_TOOL_METADATA,
} from '../../../src/features/workflows/tools/storage-workflow-action-descriptors';
import {
    StorageCheckoutActionAdapter,
    StorageCommitAndPushRepositoryActionAdapter,
    StorageCreateActionAdapter,
    StorageDeleteActionAdapter,
    StorageInstallNpmDependenciesActionAdapter,
    StorageRunProjectCheckActionAdapter,
} from '../../../src/features/workflows/tools/storage-workflow-action-adapters';
import type {StorageWorkflowProcessorService} from '../../../src/features/workflows/tools/storage-workflow-processor.service';
import {StorageWorkflowMutationService} from '../../../src/features/workflows/tools/storage-workflow-mutation.service';
import {
    STORAGE_INSPECT_WORKSPACE_TOOL,
    STORAGE_READ_WORKSPACE_DIFF_TOOL,
    StorageWorkflowToolGroup,
} from '../../../src/features/workflows/tools/storage-workflow-tools.group';
import type {
    RepositoryAuthResolver,
} from '../../../src/features/workflows/runtime/repository-auth-resolver';

const NOW = new Date('2026-01-02T03:04:05.000Z');
const STORAGE: StorageRecord = {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'developer_something',
    description: 'Repository checkout for implementation',
    type: 'docker',
    owner: {kind: 'workflow', id: 'root-run'},
    creator: {kind: 'workflow', id: 'root-run'},
    status: 'active',
    createdAt: NOW,
    updatedAt: NOW,
    deletedAt: null,
    lastUsedAt: null,
    lastError: null,
    checkoutMetadata: null,
};

const STORAGE_REFERENCE = {
    id: STORAGE.id,
    name: STORAGE.name,
    owner: STORAGE.owner,
} as const;
const EXACT_SOURCE = {
    repository: {
        provider: 'gitlab',
        externalId: '8472',
        path: 'group/project',
    },
    repositoryUrl: 'https://gitlab.example.test/group/project.git',
    base: {ref: 'main', sha: 'b'.repeat(40)},
    head: {ref: 'feature/task', sha: 'a'.repeat(40)},
} as const;

void test('storage tool/action schemas require immutable targets and exact credential-free checkout specs', () => {
    assert.equal(StorageInstallNpmDependenciesInputSchema.safeParse({
        storage: 'developer_something',
        path: 'repo',
    }).success, false);
    assert.equal(StorageCheckoutInputSchema.safeParse({
        storage: STORAGE_REFERENCE,
        path: 'repo',
        source: {
            type: 'mergeRequest',
            repository: 'group/project',
            number: 42,
            ref: 'source',
        },
    }).success, false);
    assert.equal(StorageCheckoutInputSchema.safeParse({
        storage: STORAGE_REFERENCE,
        path: 'repo',
        source: {
            ...EXACT_SOURCE,
            repositoryUrl: 'https://oauth2:secret@gitlab.example.test/group/project.git',
        },
    }).success, false);
    assert.equal(StorageCheckoutInputSchema.safeParse({
        storage: STORAGE_REFERENCE,
        path: 'repo',
        source: EXACT_SOURCE,
    }).success, true);
});

void test('workspace inspection is exposed only as workflow read tools', () => {
    const methods = ['inspectWorkspace', 'readWorkspaceDiff'] as const;
    const metadata = methods.map((method) => Reflect.getMetadata(
        TOOL_METADATA_KEY,
        StorageWorkflowToolGroup.prototype,
        method,
    ) as ToolMetadata | undefined);
    assert.ok(metadata.every((entry) => entry !== undefined));
    assert.deepEqual(metadata.map((entry) => entry?.name), [
        STORAGE_INSPECT_WORKSPACE_TOOL,
        STORAGE_READ_WORKSPACE_DIFF_TOOL,
    ]);
    for (const entry of metadata) {
        assert.equal(entry?.effect, 'read');
        assert.equal(entry?.idempotent, true);
        assert.deepEqual(entry?.surfaces, ['workflow']);
        assert.equal(entry?.annotations?.readOnlyHint, true);
        assert.ok(entry?.input);
        assert.ok(entry?.output);
    }
    assert.deepEqual(metadata.map((entry) => [
        entry?.inputContractId,
        entry?.outputContractId,
    ]), [
        [
            STORAGE_INSPECT_WORKSPACE_INPUT_CONTRACT_ID,
            STORAGE_INSPECT_WORKSPACE_OUTPUT_CONTRACT_ID,
        ],
        [
            STORAGE_READ_WORKSPACE_DIFF_INPUT_CONTRACT_ID,
            STORAGE_READ_WORKSPACE_DIFF_OUTPUT_CONTRACT_ID,
        ],
    ]);
});

void test('storage mutations are canonical workflow-only tools backed by durable adapters', () => {
    const methods = [
        ['createStorage', STORAGE_ACTION_OPERATIONS.create],
        ['checkoutStorage', STORAGE_ACTION_OPERATIONS.checkout],
        ['installNpmDependencies', STORAGE_ACTION_OPERATIONS.installNpmDependencies],
        ['commitAndPushRepository', STORAGE_ACTION_OPERATIONS.commitAndPushRepository],
        ['runProjectCheck', STORAGE_ACTION_OPERATIONS.runProjectCheck],
        ['updateStorage', STORAGE_ACTION_OPERATIONS.update],
        ['deleteStorage', STORAGE_ACTION_OPERATIONS.delete],
    ] as const;

    for (const [method, operation] of methods) {
        const metadata = Reflect.getMetadata(
            TOOL_METADATA_KEY,
            StorageWorkflowToolGroup.prototype,
            method,
        ) as ToolMetadata | undefined;
        const canonical = STORAGE_MUTATION_TOOL_METADATA[operation];
        assert.ok(metadata, `Missing storage Tool metadata for ${operation}`);
        assert.equal(metadata.name, operation);
        assert.equal(metadata.input, canonical.input);
        assert.equal(metadata.inputContractId, canonical.inputContractId);
        assert.equal(metadata.output, canonical.output);
        assert.equal(metadata.outputContractId, canonical.outputContractId);
        assert.equal(metadata.effect, 'mutation');
        assert.equal(metadata.idempotent, false);
        assert.equal(metadata.approvalFloor, canonical.approvalFloor);
        assert.deepEqual(metadata.surfaces, ['workflow']);
        assert.deepEqual(metadata.integrationIds, []);
        assert.equal(metadata.annotations?.readOnlyHint, false);
    }
});

void test('storage mutation Tool handlers fail closed outside the durable journal', async () => {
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
        tools.createStorage({}, {
            origin: {kind: 'agent', agentName: 'assistant'},
            agentName: 'assistant',
        }),
        /requires an approved workflow run/u,
    );
    await assert.rejects(
        tools.createStorage({}, {
            origin: {
                kind: 'workflow',
                workflowName: 'develop',
                runId: 'run-1',
                stepId: 'create-storage',
            },
            signal: new AbortController().signal,
            workflowRun: {id: 'run-1', workflowName: 'develop'},
            actionInstanceId: 'action-1',
            idempotencyKey: 'set-1:action-1:sha256:test',
        }),
        /must execute through the durable workflow action journal/u,
    );
});

void test('durable storage adapters take precedence over the generic host mutation delegate', () => {
    const registry = new WorkflowActionAdapterRegistry();
    const admission = ENGINE_STORAGE_ACTION_DESCRIPTORS[STORAGE_ACTION_OPERATIONS.create]
        .admission;
    const explicit: WorkflowActionAdapter = {
        operation: STORAGE_ACTION_OPERATIONS.create,
        admission,
        inspect: () => Promise.reject(new Error('not invoked')),
        dispatch: async (): Promise<void> => {
            throw new Error('not invoked');
        },
    };
    const generic: WorkflowActionAdapter = {
        ...explicit,
        inspect: () => Promise.reject(new Error('generic not invoked')),
    };
    registry.register(explicit);
    registry.setHostToolDelegate({
        mutationToolNames: () => [STORAGE_ACTION_OPERATIONS.create],
        mutationToolAdmission: () => admission,
        mutationToolAdapter: () => generic,
    });

    assert.equal(registry.get(STORAGE_ACTION_OPERATIONS.create), explicit);
    assert.deepEqual(registry.getAdmission(STORAGE_ACTION_OPERATIONS.create), admission);
});

void test('workspace inspection rejects agent origin and propagates workflow cancellation', async () => {
    const processorInputs: Readonly<Record<string, unknown>>[] = [];
    let released = 0;
    const storages = {
        resolveAndPin: () => Promise.resolve({
            backendRef: 'storage-backend',
            storage: STORAGE,
            release: () => {
                released += 1;
                return Promise.resolve();
            },
        }),
    } as unknown as StorageService;
    const processor = {
        inspectWorkspace: (input: Readonly<Record<string, unknown>>) => {
            processorInputs.push(input);
            return Promise.resolve({
                schemaVersion: 1,
                head: null,
                dirty: false,
                statusEntries: [],
                statusTruncated: false,
                changedPaths: [],
                changedPathsTruncated: false,
                diffCheck: {ok: true, errors: [], truncated: false},
                errors: [],
            });
        },
    } as unknown as StorageWorkflowProcessorService;
    const tools = new StorageWorkflowToolGroup(
        storages,
        processor,
        {} as StorageWorkflowMutationService,
    );
    const input = {storage: STORAGE_REFERENCE, path: 'repo'};

    await assert.rejects(
        tools.inspectWorkspace(input, {
            origin: {kind: 'agent', agentName: 'assistant'},
            agentName: 'assistant',
            signal: new AbortController().signal,
        } as McpToolContext),
        /requires an approved workflow run/u,
    );

    const signal = new AbortController().signal;
    const output = await tools.inspectWorkspace(input, {
        origin: {
            kind: 'workflow',
            workflowName: 'implement-change',
            runId: 'nested-run',
            stepId: 'inspect',
        },
        userId: 'U1',
        teamId: 'T1',
        workflowRun: {
            id: 'nested-run',
            rootWorkflowRunId: 'root-run',
            workflowName: 'implement-change',
            executionEpoch: 4,
        },
        workflowName: 'implement-change',
        signal,
    } as McpToolContext);

    assert.equal(released, 1);
    assert.deepEqual(output, {
        storage: STORAGE_REFERENCE,
        path: 'repo',
        inspection: {
            schemaVersion: 1,
            head: null,
            dirty: false,
            statusEntries: [],
            statusTruncated: false,
            changedPaths: [],
            changedPathsTruncated: false,
            diffCheck: {ok: true, errors: [], truncated: false},
            errors: [],
        },
    });
    assert.equal(processorInputs[0]?.signal, signal);
});

void test('storage action metadata keeps workspace mutations approval-free and delete critical', () => {
    const registry = adapterRegistry();
    const storages = {} as StorageService;
    const processor = {} as StorageWorkflowProcessorService;
    const repositoryAuth = {} as RepositoryAuthResolver;
    const runtime = storageAdapterRuntimeArgs(storages, processor, repositoryAuth);
    const create = new StorageCreateActionAdapter(
        storages,
        processor,
        repositoryAuth,
        registry,
        ...runtime,
    );
    const checkout = new StorageCheckoutActionAdapter(
        storages,
        processor,
        repositoryAuth,
        registry,
        ...runtime,
    );
    const deletion = new StorageDeleteActionAdapter(
        storages,
        processor,
        repositoryAuth,
        registry,
        ...runtime,
    );

    assert.equal(create.admission.requiredApproval, 'none');
    assert.equal(checkout.admission.requiredApproval, 'none');
    assert.deepEqual(checkout.admission.requestBindingRef, {
        path: ['source', 'connectionBindingRef'],
        required: false,
    });
    assert.equal(deletion.admission.requiredApproval, 'critical');
});

void test('storage.create accepts canonical input before applying schema defaults', async () => {
    const storage = {
        ...STORAGE,
        name: 'dynamic-example-workspace',
        description: 'Workflow-owned scratch storage',
    };
    const storages = {
        get: () => Promise.resolve(storage),
    } as unknown as StorageService;
    const processor = {} as StorageWorkflowProcessorService;
    const adapter = new StorageCreateActionAdapter(
        storages,
        processor,
        undefined,
        adapterRegistry(),
        ...storageAdapterRuntimeArgs(storages, processor, undefined),
    );

    const result = await adapter.inspect(actionContext(adapter, {
        name: storage.name,
        description: storage.description,
        owner: {kind: 'workflow'},
    }));

    assert.equal(result.decision, 'applied');
});

void test('storage.create reconciliation requires the exact declared terminal retention', async () => {
    const storage = {...STORAGE, postTerminalRetentionMs: 0};
    const storages = {get: () => Promise.resolve(storage)} as unknown as StorageService;
    const processor = {} as StorageWorkflowProcessorService;
    const adapter = new StorageCreateActionAdapter(
        storages, processor, undefined, adapterRegistry(),
        ...storageAdapterRuntimeArgs(storages, processor, undefined),
    );
    const request = {name: storage.name, description: storage.description,
        owner: {kind: 'workflow'}, postTerminalRetentionMs: 604_800_000};
    assert.equal((await adapter.inspect(actionContext(adapter, request))).decision, 'not_applied');
    storage.postTerminalRetentionMs = 604_800_000;
    const matched = await adapter.inspect(actionContext(adapter, request));
    assert.equal(matched.decision, 'applied');
});

void test('storage.create carries retention through the canonical mutation handler', async () => {
    const inputs: StorageCreateInput[] = [];
    const storages = {
        create: (input: StorageCreateInput) => {
            inputs.push(input);
            return Promise.resolve({...STORAGE, postTerminalRetentionMs: input.postTerminalRetentionMs});
        },
    } as unknown as StorageService;
    const processor = {} as StorageWorkflowProcessorService;
    const adapter = new StorageCreateActionAdapter(
        storages, processor, undefined, adapterRegistry(),
        ...storageAdapterRuntimeArgs(storages, processor, undefined),
    );
    await adapter.dispatch(actionContext(adapter, {
        name: STORAGE.name, description: STORAGE.description,
        owner: {kind: 'workflow'}, postTerminalRetentionMs: 604_800_000,
    }));
    assert.equal(inputs.length, 1);
    assert.equal(inputs[0]?.postTerminalRetentionMs, 604_800_000);
    assert.deepEqual(inputs[0]?.owner, STORAGE.owner);
});

void test('storage.checkout adapter dispatches the canonical Tool handler', async () => {
    let released = 0;
    let renewed = 0;
    let toolHandlerCalls = 0;
    let metadata: unknown;
    let processorInput: unknown;
    const storages = {
        resolveAndPin: () => Promise.resolve({
            pinId: '22222222-2222-4222-8222-222222222222',
            storageId: STORAGE.id,
            backendRef: 'sprout-storage-test',
            storage: STORAGE,
            signal: new AbortController().signal,
            renew: () => {
                renewed += 1;
                return Promise.resolve();
            },
            release: () => {
                released += 1;
                return Promise.resolve();
            },
        }),
        recordCheckoutMetadata: (input: unknown) => {
            metadata = input;
            return Promise.resolve();
        },
    } as unknown as StorageService;
    const processor = {
        checkout: (input: unknown) => {
            processorInput = input;
            return Promise.resolve({
                branch: EXACT_SOURCE.head.ref,
                baseBranch: EXACT_SOURCE.base.ref,
                baseSha: EXACT_SOURCE.base.sha,
                headSha: EXACT_SOURCE.head.sha,
            });
        },
    } as unknown as StorageWorkflowProcessorService;
    const repositoryAuth = rejectingCredentials();
    const adapter = new StorageCheckoutActionAdapter(
        storages,
        processor,
        repositoryAuth,
        adapterRegistry(),
        ...storageAdapterRuntimeArgs(
            storages,
            processor,
            repositoryAuth,
            () => {
                toolHandlerCalls += 1;
            },
        ),
    );
    const context = actionContext(adapter, {
        storage: STORAGE_REFERENCE,
        path: 'repo',
        source: EXACT_SOURCE,
    });
    const {phase: _phase, dispatchError: _dispatchError, ...dispatchContext} = context;
    void _phase;
    void _dispatchError;

    await adapter.dispatch(dispatchContext);

    assert.equal(released, 1);
    assert.equal(renewed, 1);
    assert.equal(toolHandlerCalls, 1);
    assert.ok(processorInput !== null && typeof processorInput === 'object');
    const {signal, ...processorInputWithoutSignal} = processorInput as Record<string, unknown>;
    assert.ok(signal instanceof AbortSignal);
    assert.notEqual(signal, context.signal);
    assert.deepEqual(processorInputWithoutSignal, {
        backendRef: 'sprout-storage-test',
        path: 'repo',
        repositoryUrl: EXACT_SOURCE.repositoryUrl,
        branch: EXACT_SOURCE.head.ref,
        baseBranch: EXACT_SOURCE.base.ref,
        expectedBaseSha: EXACT_SOURCE.base.sha,
        expectedHeadSha: EXACT_SOURCE.head.sha,
    });
    assert.deepEqual(metadata, {
        pinId: '22222222-2222-4222-8222-222222222222',
        metadata: {
            repositoryIdentity: EXACT_SOURCE.repository,
            repositoryUrl: EXACT_SOURCE.repositoryUrl,
            baseRef: EXACT_SOURCE.base.ref,
            baseSha: EXACT_SOURCE.base.sha,
            headRef: EXACT_SOURCE.head.ref,
            headSha: EXACT_SOURCE.head.sha,
        },
    });
});

void test('storage.checkout rejects stale exact SHAs without claiming success', async () => {
    const storageService = {
        getIncludingDeleted: () => Promise.resolve(STORAGE),
    } as unknown as StorageService;
    const adapter = new StorageCheckoutActionAdapter(
        storageService,
        {} as StorageWorkflowProcessorService,
        rejectingCredentials(),
        adapterRegistry(),
        ...storageAdapterRuntimeArgs(
            storageService,
            {} as StorageWorkflowProcessorService,
            rejectingCredentials(),
        ),
    );
    const context = actionContext(adapter, {
        storage: STORAGE_REFERENCE,
        path: 'repo',
        source: EXACT_SOURCE,
    }, {
        phase: 'after_dispatch',
        dispatchError: 'Repository base ref changed while checkout was being prepared.',
    });

    const inspection = await adapter.inspect(context);

    assert.equal(inspection.decision, 'not_applied');
    assert.deepEqual(inspection.evidence, {reason: 'stale_checkout_spec'});
});

void test('storage.checkout waits for an active write-pin conflict instead of escalating to recovery', async () => {
    const storageService = {
        getIncludingDeleted: () => Promise.resolve(STORAGE),
    } as unknown as StorageService;
    const adapter = new StorageCheckoutActionAdapter(
        storageService,
        {} as StorageWorkflowProcessorService,
        rejectingCredentials(),
        adapterRegistry(),
        ...storageAdapterRuntimeArgs(
            storageService,
            {} as StorageWorkflowProcessorService,
            rejectingCredentials(),
        ),
    );
    const context = actionContext(adapter, {
        storage: STORAGE_REFERENCE,
        path: 'repo',
        source: EXACT_SOURCE,
    }, {
        phase: 'after_dispatch',
        dispatchError: 'Storage "developer_something" already has an active read-write lifecycle pin held by another consumer.',
    });

    const inspection = await adapter.inspect(context);

    assert.equal(inspection.decision, 'pending');
    assert.deepEqual(inspection.evidence, {reason: 'storage_write_pin_conflict'});
    assert.equal(inspection.authoritativeLookup, `storage_checkout:${STORAGE.id}:repo`);
    assert.equal(inspection.pollAfterMs, 5_000);
});

void test('storage.checkout keeps polling while a conflicting writer is still in flight', async () => {
    const storageService = {
        getIncludingDeleted: () => Promise.resolve(STORAGE),
    } as unknown as StorageService;
    const adapter = new StorageCheckoutActionAdapter(
        storageService,
        {} as StorageWorkflowProcessorService,
        rejectingCredentials(),
        adapterRegistry(),
        ...storageAdapterRuntimeArgs(
            storageService,
            {} as StorageWorkflowProcessorService,
            rejectingCredentials(),
        ),
    );
    const context = actionContext(adapter, {
        storage: STORAGE_REFERENCE,
        path: 'repo',
        source: EXACT_SOURCE,
    }, {
        phase: 'poll',
    });
    const inspection = await adapter.inspect({
        ...context,
        originInspection: {
            decision: 'pending',
            evidence: {reason: 'storage_write_pin_conflict'},
            authoritativeLookup: `storage_checkout:${STORAGE.id}:repo`,
            pollAfterMs: 5_000,
        },
    });

    assert.equal(inspection.decision, 'pending');
    assert.deepEqual(inspection.evidence, {reason: 'storage_write_pin_conflict'});
    assert.equal(inspection.authoritativeLookup, `storage_checkout:${STORAGE.id}:repo`);
    assert.equal(inspection.pollAfterMs, 5_000);
});

void test('storage.checkout aborts before mutation when its write lease is lost', async () => {
    const leaseLoss = new AbortController();
    let processorCalls = 0;
    let releases = 0;
    const storages = {
        resolveAndPin: () => Promise.resolve({
            pinId: '22222222-2222-4222-8222-222222222222',
            storageId: STORAGE.id,
            backendRef: 'sprout-storage-test',
            storage: STORAGE,
            signal: leaseLoss.signal,
            renew: () => {
                const error = new Error('Storage checkout write lease is no longer active.');
                leaseLoss.abort(error);
                return Promise.reject(error);
            },
            release: () => {
                releases += 1;
                return Promise.resolve();
            },
        }),
    } as unknown as StorageService;
    const processor = {
        checkout: () => {
            processorCalls += 1;
            return Promise.reject(new Error('A fenced checkout must not mutate the workspace.'));
        },
    } as unknown as StorageWorkflowProcessorService;
    const adapter = new StorageCheckoutActionAdapter(
        storages,
        processor,
        rejectingCredentials(),
        adapterRegistry(),
        ...storageAdapterRuntimeArgs(storages, processor, rejectingCredentials()),
    );
    const context = actionContext(adapter, {
        storage: STORAGE_REFERENCE,
        path: 'repo',
        source: EXACT_SOURCE,
    });
    const {phase: _phase, dispatchError: _dispatchError, ...dispatchContext} = context;
    void _phase;
    void _dispatchError;

    await assert.rejects(adapter.dispatch(dispatchContext), /lease is no longer active/u);
    assert.equal(processorCalls, 0);
    assert.equal(releases, 1);
});

void test('storage.installNpmDependencies aborts before mutation when its write lease is lost', async () => {
    const leaseLoss = new AbortController();
    let processorCalls = 0;
    let releases = 0;
    const storages = {
        resolveAndPin: () => Promise.resolve({
            pinId: '22222222-2222-4222-8222-222222222222',
            storageId: STORAGE.id,
            backendRef: 'sprout-storage-test',
            storage: STORAGE,
            signal: leaseLoss.signal,
            renew: () => {
                const error = new Error('Storage npm write lease is no longer active.');
                leaseLoss.abort(error);
                return Promise.reject(error);
            },
            release: () => {
                releases += 1;
                return Promise.resolve();
            },
        }),
    } as unknown as StorageService;
    const processor = {
        installNpmDependencies: () => {
            processorCalls += 1;
            return Promise.reject(new Error('A fenced npm install must not mutate the workspace.'));
        },
    } as unknown as StorageWorkflowProcessorService;
    const adapter = new StorageInstallNpmDependenciesActionAdapter(
        storages,
        processor,
        rejectingCredentials(),
        adapterRegistry(),
        ...storageAdapterRuntimeArgs(storages, processor, rejectingCredentials()),
    );
    const context = actionContext(adapter, {
        storage: STORAGE_REFERENCE,
        path: 'repo',
    });
    const {phase: _phase, dispatchError: _dispatchError, ...dispatchContext} = context;
    void _phase;
    void _dispatchError;

    await assert.rejects(adapter.dispatch(dispatchContext), /lease is no longer active/u);
    assert.equal(processorCalls, 0);
    assert.equal(releases, 1);
});

void test('storage.commitAndPushRepository pins exact provenance before credentials and push', async () => {
    const events: string[] = [];
    const binding = integrationBinding();
    const checkedOutStorage: StorageRecord = {
        ...STORAGE,
        checkoutMetadata: {
            repositoryIdentity: EXACT_SOURCE.repository,
            repositoryUrl: EXACT_SOURCE.repositoryUrl,
            baseRef: EXACT_SOURCE.base.ref,
            baseSha: EXACT_SOURCE.base.sha,
            headRef: EXACT_SOURCE.head.ref,
            headSha: EXACT_SOURCE.head.sha,
            connectionBindingRef: binding.bindingRef,
        },
    };
    let processorInput: unknown;
    let receiptInput: unknown;
    const storages = {
        getIncludingDeleted: () => {
            throw new Error('Unpinned storage provenance must not be read.');
        },
        resolveAndPin: () => {
            events.push('pin');
            return Promise.resolve({
                pinId: '22222222-2222-4222-8222-222222222222',
                storageId: STORAGE.id,
                backendRef: 'sprout-storage-test',
                storage: checkedOutStorage,
                signal: new AbortController().signal,
                renew: () => {
                    events.push('renew');
                    return Promise.resolve();
                },
                release: () => {
                    events.push('release');
                    return Promise.resolve();
                },
            });
        },
        recordRepositoryPublicationReceipt: (input: unknown) => {
            events.push('receipt');
            receiptInput = input;
            return Promise.resolve();
        },
    } as unknown as StorageService;
    const repositoryAuth = {
        resolveRepositoryAuth: (request) => {
            assert.equal(request.purpose, 'commit');
            events.push('mutationContext');
            return Promise.resolve({
                kind: 'git_http' as const,
                username: 'oauth2',
                password: 'secret-token',
            });
        },
    } satisfies RepositoryAuthResolver;
    const processor = {
        commitAndPushRepository: (input: unknown) => {
            events.push('commit');
            processorInput = input;
            return Promise.resolve({
                branch: EXACT_SOURCE.head.ref,
                committed: true,
                pushed: true,
                commitSha: EXACT_SOURCE.head.sha,
            });
        },
    } as unknown as StorageWorkflowProcessorService;
    const adapter = new StorageCommitAndPushRepositoryActionAdapter(
        storages,
        processor,
        repositoryAuth,
        adapterRegistry(),
        ...storageAdapterRuntimeArgs(storages, processor, repositoryAuth),
    );
    const context = actionContext(adapter, {
        storage: STORAGE_REFERENCE,
        path: 'repo',
        message: 'Implement exact checkout safety',
        connectionBindingRef: binding.bindingRef,
    }, {}, binding);
    const {phase: _phase, dispatchError: _dispatchError, ...dispatchContext} = context;
    void _phase;
    void _dispatchError;

    await adapter.dispatch(dispatchContext);

    assert.deepEqual(events, ['pin', 'mutationContext', 'renew', 'commit', 'receipt', 'release']);
    assert.ok(processorInput !== null && typeof processorInput === 'object');
    const {signal, ...processorInputWithoutSignal} = processorInput as Record<string, unknown>;
    assert.ok(signal instanceof AbortSignal);
    assert.notEqual(signal, context.signal);
    assert.deepEqual(processorInputWithoutSignal, {
        backendRef: 'sprout-storage-test',
        path: 'repo',
        repositoryUrl: EXACT_SOURCE.repositoryUrl,
        message: 'Implement exact checkout safety',
        expectedHeadSha: EXACT_SOURCE.head.sha,
        git: {
            kind: 'git_http',
            username: 'oauth2',
            password: 'secret-token',
        },
    });
    assert.deepEqual(receiptInput, {
        pinId: '22222222-2222-4222-8222-222222222222',
        receipt: {
            requestDigest: context.requestDigest,
            path: 'repo',
            connectionBindingRef: binding.bindingRef,
            branch: EXACT_SOURCE.head.ref,
            committed: true,
            pushed: true,
            commitSha: EXACT_SOURCE.head.sha,
        },
    });
});

void test('storage.commitAndPushRepository fences a lost lease at the push boundary', async () => {
    const binding = integrationBinding();
    let processorCalls = 0;
    let releases = 0;
    const leaseLoss = new AbortController();
    const checkedOutStorage: StorageRecord = {
        ...STORAGE,
        checkoutMetadata: {
            repositoryIdentity: EXACT_SOURCE.repository,
            repositoryUrl: EXACT_SOURCE.repositoryUrl,
            baseRef: EXACT_SOURCE.base.ref,
            baseSha: EXACT_SOURCE.base.sha,
            headRef: EXACT_SOURCE.head.ref,
            headSha: EXACT_SOURCE.head.sha,
            connectionBindingRef: binding.bindingRef,
        },
    };
    const storages = {
        resolveAndPin: () => Promise.resolve({
            pinId: '22222222-2222-4222-8222-222222222222',
            storageId: STORAGE.id,
            backendRef: 'sprout-storage-test',
            storage: checkedOutStorage,
            signal: leaseLoss.signal,
            renew: () => {
                const error = new Error('Storage lifecycle pin is no longer active.');
                leaseLoss.abort(error);
                return Promise.reject(error);
            },
            release: () => {
                releases += 1;
                return Promise.resolve();
            },
        }),
    } as unknown as StorageService;
    const processor = {
        commitAndPushRepository: () => {
            processorCalls += 1;
            return Promise.reject(new Error('A fenced writer must not reach Git push.'));
        },
    } as unknown as StorageWorkflowProcessorService;
    const repositoryAuth = {
        resolveRepositoryAuth: () => Promise.resolve({
            kind: 'git_http' as const,
            username: 'oauth2',
            password: 'secret-token',
        }),
    } satisfies RepositoryAuthResolver;
    const adapter = new StorageCommitAndPushRepositoryActionAdapter(
        storages,
        processor,
        repositoryAuth,
        adapterRegistry(),
        ...storageAdapterRuntimeArgs(storages, processor, repositoryAuth),
    );
    const context = actionContext(adapter, {
        storage: STORAGE_REFERENCE,
        path: 'repo',
        message: 'Do not let a fenced writer push',
        connectionBindingRef: binding.bindingRef,
    }, {}, binding);
    const {phase: _phase, dispatchError: _dispatchError, ...dispatchContext} = context;
    void _phase;
    void _dispatchError;

    await assert.rejects(adapter.dispatch(dispatchContext), /no longer active/u);
    assert.equal(processorCalls, 0);
    assert.equal(releases, 1);
});

void test('storage.runProjectCheck rejects a stale receipt after the workspace changes', async () => {
    const report = {
        schemaVersion: 1 as const,
        results: [{
            check: 'test' as const,
            status: 'passed' as const,
            exitCode: 0,
            durationMs: 25,
            outputTail: '',
            outputTruncated: false,
        }],
    };
    const previousRevision = `sha256:${'1'.repeat(64)}`;
    const currentRevision = `sha256:${'2'.repeat(64)}`;
    let releases = 0;
    const storages = {
        resolveAndPin: () => Promise.resolve({
                pinId: '22222222-2222-4222-8222-222222222222',
                storageId: STORAGE.id,
                backendRef: 'sprout-storage-test',
                storage: {
                    ...STORAGE,
                    checkoutMetadata: {
                        repositoryIdentity: EXACT_SOURCE.repository,
                        repositoryUrl: EXACT_SOURCE.repositoryUrl,
                        baseRef: EXACT_SOURCE.base.ref,
                        baseSha: EXACT_SOURCE.base.sha,
                        headRef: EXACT_SOURCE.head.ref,
                        headSha: EXACT_SOURCE.head.sha,
                        lastProjectCheck: {
                            requestDigest: `sha256:${'c'.repeat(64)}`,
                            path: 'repo',
                            workspaceRevision: previousRevision,
                            report,
                        },
                    },
                },
                signal: new AbortController().signal,
                renew: () => Promise.resolve(),
                release: () => {
                    releases += 1;
                    return Promise.resolve();
                },
        }),
    } as unknown as StorageService;
    const processor = {
        inspectWorkspaceRevision: () => Promise.resolve(currentRevision),
    } as unknown as StorageWorkflowProcessorService;
    const repositoryAuth = rejectingCredentials();
    const adapter = new StorageRunProjectCheckActionAdapter(
        storages,
        processor,
        repositoryAuth,
        adapterRegistry(),
        ...storageAdapterRuntimeArgs(storages, processor, repositoryAuth),
    );
    const context = actionContext(adapter, {
        storage: STORAGE_REFERENCE,
        path: 'repo',
        checks: ['test'],
    });

    const inspection = await adapter.inspect(context);

    assert.equal(inspection.decision, 'dispatch');
    assert.deepEqual(inspection.evidence, {reason: 'project_check_receipt_missing_or_stale'});
    assert.equal(releases, 1);
});

void test('storage.runProjectCheck receipts the authoritative post-check workspace revision', async () => {
    const report = {
        schemaVersion: 1 as const,
        results: [{
            check: 'typecheck' as const,
            status: 'passed' as const,
            exitCode: 0,
            durationMs: 50,
            outputTail: '',
            outputTruncated: false,
        }],
    };
    const workspaceRevision = `sha256:${'4'.repeat(64)}`;
    let receipt: unknown;
    const storages = {
        resolveAndPin: () => Promise.resolve({
                pinId: '22222222-2222-4222-8222-222222222222',
                storageId: STORAGE.id,
                backendRef: 'sprout-storage-test',
                storage: STORAGE,
                signal: new AbortController().signal,
                renew: () => Promise.resolve(),
                release: () => Promise.resolve(),
        }),
        recordProjectCheckReceipt: (input: unknown) => {
            receipt = input;
            return Promise.resolve();
        },
    } as unknown as StorageService;
    const processor = {
        runProjectCheck: () => Promise.resolve(report),
        inspectWorkspaceRevision: () => Promise.resolve(workspaceRevision),
    } as unknown as StorageWorkflowProcessorService;
    const repositoryAuth = rejectingCredentials();
    const adapter = new StorageRunProjectCheckActionAdapter(
        storages,
        processor,
        repositoryAuth,
        adapterRegistry(),
        ...storageAdapterRuntimeArgs(storages, processor, repositoryAuth),
    );
    const context = actionContext(adapter, {
        storage: STORAGE_REFERENCE,
        path: 'repo',
        checks: ['typecheck'],
    });
    const {phase: _phase, dispatchError: _dispatchError, ...dispatchContext} = context;
    void _phase;
    void _dispatchError;

    await adapter.dispatch(dispatchContext);

    assert.deepEqual(receipt, {
        pinId: '22222222-2222-4222-8222-222222222222',
        receipt: {
            requestDigest: context.requestDigest,
            path: 'repo',
            workspaceRevision,
            report,
        },
    });
});

void test('storage.commitAndPushRepository rejects changed checkout provenance and releases its pin', async () => {
    const binding = integrationBinding();
    let credentialCalls = 0;
    let processorCalls = 0;
    let releases = 0;
    const storages = {
        resolveAndPin: () => Promise.resolve({
            pinId: '22222222-2222-4222-8222-222222222222',
            storageId: STORAGE.id,
            backendRef: 'sprout-storage-test',
            storage: {
                ...STORAGE,
                checkoutMetadata: {
                    repositoryIdentity: EXACT_SOURCE.repository,
                    repositoryUrl: EXACT_SOURCE.repositoryUrl,
                    baseRef: EXACT_SOURCE.base.ref,
                    baseSha: EXACT_SOURCE.base.sha,
                    headRef: EXACT_SOURCE.head.ref,
                    headSha: EXACT_SOURCE.head.sha,
                    connectionBindingRef: `sha256:${'f'.repeat(64)}`,
                },
            },
            renew: () => Promise.resolve(),
            release: () => {
                releases += 1;
                return Promise.resolve();
            },
        }),
    } as unknown as StorageService;
    const repositoryAuth = {
        resolveRepositoryAuth: () => {
            credentialCalls += 1;
            return Promise.reject(new Error('Credential resolution must not be reached.'));
        },
    } satisfies RepositoryAuthResolver;
    const processor = {
        commitAndPushRepository: () => {
            processorCalls += 1;
            return Promise.reject(new Error('Repository mutation must not be reached.'));
        },
    } as unknown as StorageWorkflowProcessorService;
    const adapter = new StorageCommitAndPushRepositoryActionAdapter(
        storages,
        processor,
        repositoryAuth,
        adapterRegistry(),
        ...storageAdapterRuntimeArgs(storages, processor, repositoryAuth),
    );
    const context = actionContext(adapter, {
        storage: STORAGE_REFERENCE,
        path: 'repo',
        message: 'Do not push changed provenance',
        connectionBindingRef: binding.bindingRef,
    }, {}, binding);
    const {phase: _phase, dispatchError: _dispatchError, ...dispatchContext} = context;
    void _phase;
    void _dispatchError;

    await assert.rejects(
        adapter.dispatch(dispatchContext),
        /requires exact storage\.checkout provenance/u,
    );
    assert.equal(credentialCalls, 0);
    assert.equal(processorCalls, 0);
    assert.equal(releases, 1);
});

void test('storage processors verify exact refs before replacing checkout and expose read-only reconciliation', () => {
    const script = readFileSync('docker/storage-processor-entrypoint.sh', 'utf8');
    assert.match(script, /GIT_EXPECTED_BASE_SHA/);
    assert.match(script, /GIT_EXPECTED_HEAD_SHA/);
    assert.match(script, /Repository HEAD changed since the exact checkout/);
    assert.match(
        script,
        /mktemp -d[\s\S]*storage_git clone[\s\S]*base ref changed[\s\S]*rm -rf -- "\$\{destination_dir\}"/,
    );
    const checkoutSection = script.slice(
        script.indexOf('storage_checkout()'),
        script.indexOf('storage_materialize_npmrc()'),
    );
    assert.ok(
        checkoutSection.lastIndexOf('GIT_EXPECTED_HEAD_SHA') <
            checkoutSection.indexOf('rm -rf -- "${destination_dir}"'),
        'the final exact HEAD check must run before replacing the previous checkout',
    );
    assert.match(script, /inspect_npm_dependencies/);
    assert.match(script, /inputDigest/);
    assert.match(script, /inspect_remote_head/);
    assert.match(script, /NPM_CONFIG_IGNORE_SCRIPTS=true/);
    assert.doesNotMatch(script, /npm ci[\s\S]{0,200}\|\|[\s\S]{0,200}npm install/);
});

void test('storage Git processor keeps credentials out of repository-controlled commands', () => {
    const script = readFileSync('docker/storage-processor-entrypoint.sh', 'utf8');
    const service = readFileSync(
        'src/features/workflows/tools/storage-workflow-processor.service.ts',
        'utf8',
    );
    assert.match(script, /STORAGE_GIT_TOKEN="\$\{GIT_TOKEN:-\}"[\s\S]*unset GIT_TOKEN/);
    assert.match(script, /core\.hooksPath=\/dev\/null/);
    assert.match(script, /credential\.helper=/);
    assert.match(script, /protocol\.allow=never/);
    assert.match(script, /GIT_ALLOWED_HTTPS_ORIGIN/);
    assert.match(script, /Trusted repository URL is required/);
    assert.match(service, /'--env-file',\s*envFile\.path/);
    assert.match(service, /mode:\s*0o600/);
    assert.doesNotMatch(service, /'\/dev\/stdin'/);
});

function actionContext(
    adapter: Pick<WorkflowActionAdapter, 'operation' | 'admission'>,
    request: Record<string, unknown>,
    overrides: Partial<Pick<WorkflowActionAdapterContext, 'phase' | 'dispatchError'>> = {},
    binding: WorkflowEngineIntegrationCredentialBinding | null = null,
): WorkflowActionAdapterContext {
    return {
        actionSetId: '33333333-3333-4333-8333-333333333333',
        approvalLevel: 'none',
        workflowRunId: 'root-run',
        rootWorkflowRunId: 'root-run',
        workflowName: 'storage-test',
        runStartedAt: '2026-08-07T00:00:00.000Z',
        catalogSnapshotId: '44444444-4444-4444-8444-444444444444',
        executionEpoch: 2,
        leaseToken: 'lease-token',
        stepId: 'storage-step',
        stepAttemptId: 1,
        actionId: 'storage-action',
        operation: adapter.operation,
        requestBytes: Uint8Array.from(Buffer.from(stableJson(request), 'utf8')),
        requestDigest: `sha256:${'c'.repeat(64)}`,
        guards: [],
        principal: {userId: 'user-1', teamId: 'team-1'},
        bindingAuthority: {
            capabilityDigest: adapter.admission.capabilityDigest,
            bindings: binding === null ? [] : [binding],
            selectedBinding: binding,
            packageRuntimeBinding: null,
        },
        signal: new AbortController().signal,
        phase: overrides.phase ?? 'before_dispatch',
        dispatchError: overrides.dispatchError ?? null,
        originInspection: null,
    };
}

function integrationBinding(): WorkflowEngineIntegrationCredentialBinding {
    const immutable = {
        provider: 'gitlab' as const,
        connectionId: 'connection-gitlab-1',
        connectionReference: {
            provider: 'gitlab' as const,
            scope: {kind: 'user' as const, id: 'user-1'},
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
        credentialOwnerUserId: 'user-1',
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

function adapterRegistry(): WorkflowActionAdapterRegistry {
    return {
        register() {},
    } as unknown as WorkflowActionAdapterRegistry;
}

type StorageMutationOperation =
    (typeof STORAGE_ACTION_OPERATIONS)[keyof typeof STORAGE_ACTION_OPERATIONS];

function storageAdapterRuntimeArgs(
    storages: StorageService,
    processor: StorageWorkflowProcessorService,
    repositoryAuth: RepositoryAuthResolver | undefined,
    onToolHandler?: () => void,
): readonly [StorageWorkflowMutationService, Pick<ToolRegistryService, 'byName'>] {
    const mutations = new StorageWorkflowMutationService(
        storages,
        processor,
        repositoryAuth,
    );
    const group = new StorageWorkflowToolGroup(storages, processor, mutations);
    const tools: Pick<ToolRegistryService, 'byName'> = {
        byName(name: string): McpToolDefinition | undefined {
            const operation = Object.values(STORAGE_ACTION_OPERATIONS)
                .find((candidate) => candidate === name);
            if (operation === undefined) return undefined;
            const metadata = STORAGE_MUTATION_TOOL_METADATA[operation];
            return {
                name: metadata.name,
                description: metadata.description,
                parameters: metadata.input,
                inputContractId: metadata.inputContractId,
                output: metadata.output,
                outputContractId: metadata.outputContractId,
                requiredIntegrations: [...metadata.integrationIds],
                effect: metadata.effect,
                idempotent: metadata.idempotent,
                approvalFloor: metadata.approvalFloor,
                surfaces: [...metadata.surfaces],
                annotations: {...metadata.annotations},
                handler: (input, context) => {
                    onToolHandler?.();
                    return invokeStorageMutationTool(group, operation, input, context);
                },
            };
        },
    };
    return [mutations, tools];
}

function invokeStorageMutationTool(
    group: StorageWorkflowToolGroup,
    operation: StorageMutationOperation,
    input: unknown,
    context: McpToolContext,
): Promise<unknown> {
    switch (operation) {
        case STORAGE_ACTION_OPERATIONS.create:
            return group.createStorage(input, context);
        case STORAGE_ACTION_OPERATIONS.checkout:
            return group.checkoutStorage(input, context);
        case STORAGE_ACTION_OPERATIONS.installNpmDependencies:
            return group.installNpmDependencies(input, context);
        case STORAGE_ACTION_OPERATIONS.commitAndPushRepository:
            return group.commitAndPushRepository(input, context);
        case STORAGE_ACTION_OPERATIONS.runProjectCheck:
            return group.runProjectCheck(input, context);
        case STORAGE_ACTION_OPERATIONS.update:
            return group.updateStorage(input, context);
        case STORAGE_ACTION_OPERATIONS.delete:
            return group.deleteStorage(input, context);
    }
}

function rejectingCredentials(): RepositoryAuthResolver {
    return {
        resolveRepositoryAuth() {
            return Promise.reject(new Error('Credentials must not be resolved for a public checkout.'));
        },
    };
}
