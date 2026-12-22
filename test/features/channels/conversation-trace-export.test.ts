import assert from 'node:assert/strict';
import {access, readFile} from 'node:fs/promises';
import {inflateRawSync} from 'node:zlib';
import {test} from 'node:test';
import type {DataSource} from 'typeorm';
import type {LlmRawTraceEventService} from '../../../src/features/agents/llm/raw-trace';
import type {LlmContinuationStore} from '../../../src/features/agents/llm/sessions/llm-continuation.store';
import type {ChannelRegistryService} from '../../../src/features/channels/core/channel-registry.service';
import type {ChatContext, PrivateFile} from '../../../src/features/channels/core/contracts/chat.types';
import {ConversationTraceExportService} from '../../../src/features/channels/core/trace/conversation-trace-export.service';
import type {UserService} from '../../../src/features/identity/users/user.service';
import {stableSha256} from '../../../src/features/workflows/engine/common';

const snapshotSource = {
    dslVersion: 1,
    name: 'Snapshot authored workflow',
    steps: [{id: 'snapshot-step', value: {ok: true}}],
};
const legacySource = {
    dslVersion: 1,
    name: 'Legacy authored workflow',
    steps: [{id: 'legacy-step', value: {ok: true}}],
};
const snapshotDefinitionDigest = `sha256:${'b'.repeat(64)}`;
const legacyDefinitionDigest = `sha256:${'c'.repeat(64)}`;

type ExportedContinuation = Record<string, unknown> & {
    state?: {
        state?: {
            files?: Array<{
                path?: string;
                archivePath?: string;
                contentBase64?: string;
            }>;
            input?: Array<{content?: string}>;
        };
    };
};

type ExportedRawTraceEvent = Record<string, unknown> & {
    kind?: string;
    payload?: {
        rawCaptureAvailability?: string;
        rawResult?: {
            workflowRunId?: string;
            unavailable?: boolean;
            reason?: string;
            step?: {
                metadata?: {
                    sessionRef?: unknown;
                };
            };
        };
    };
};

void test('ConversationTraceExportService builds an admin-only plaintext forensic archive and delivers it privately', async () => {
    const calls: Array<{sql: string; parameters: unknown[]}> = [];
    const operationOrder: string[] = [];
    let delivered: {ctx: ChatContext; file: PrivateFile; bytes: Buffer} | null = null;
    const dataSource = {
        async query(sql: string, parameters: unknown[] = []) {
            operationOrder.push('query');
            calls.push({sql, parameters});
            if (sql.includes('SELECT "run".*')) {
                return [
                    {
                        id: 10,
                        agent: 'assistant',
                        scopeId: 'slack:C1:T1',
                        sessionId: 'continuation-1',
                        prompt: 'raw prompt',
                        promptMetadataJson: '{"length":10}',
                        tokenUsageRawJson: '{"secret":"raw"}',
                        errorCode: null,
                    },
                    {
                        id: 11,
                        agent: 'workflow-master',
                        parentRunId: 10,
                        response: 'raw response',
                        sessionId: null,
                        errorCode: 'persistence_failed',
                        errorMessage: 'token=[REDACTED] no such column',
                        errorAt: '2026-08-11T00:00:03Z',
                    },
                ];
            }
            if (sql.includes('FROM "workflow_runs" WHERE')) {
                return [
                    {
                        id: 'wf-root',
                        workflowName: 'root',
                        workflowDisplayName: 'Root delivery',
                        workflowDescription: 'Runs the delivery.',
                        workflowSource: 'catalog',
                        status: 'running',
                        createdAt: '2026-08-11T00:00:00Z',
                        finishedAt: null,
                        executableSnapshotJson: '{"source":{"type":"catalog-v1","workflow":"root"},"sessionRef":{"checkpointId":"checkpoint-1"},"nested":{"requestBytes":{"http":{"method":"POST"}}},"jsonSchema":{"properties":{"toString":{"type":"string"}}}}',
                        connectionBindingsJson: '{"repository":{"token":"binding plaintext"}}',
                        inputsJson: '{"payloadEncrypted":"ordinary-value","secret":"payload"}',
                        error: 'token=secret-value workflow failure',
                    },
                    {
                        id: 'wf-child',
                        workflowName: 'child',
                        workflowSource: 'dynamic',
                        dynamicWorkflowDefinitionId: 'definition-missing',
                        dynamicWorkflowDefinitionDigest: `sha256:${'a'.repeat(64)}`,
                        executableSnapshotJson: 'snapshot-mismatch',
                        status: 'completed',
                        createdAt: '2026-08-11T00:00:01Z',
                        finishedAt: '2026-08-11T00:00:02Z',
                    },
                    {
                        id: 'wf-snapshot',
                        workflowName: 'snapshot-technical',
                        workflowDisplayName: 'Snapshot authored workflow',
                        workflowDescription: 'Snapshot source example.',
                        workflowSource: 'dynamic',
                        dynamicWorkflowDefinitionId: 'definition-snapshot',
                        dynamicWorkflowDefinitionDigest: snapshotDefinitionDigest,
                        executableSnapshotJson: 'snapshot-valid',
                        status: 'completed',
                        createdAt: '2026-08-11T00:00:03Z',
                        finishedAt: '2026-08-11T00:00:04Z',
                    },
                    {
                        id: 'wf-legacy',
                        workflowName: 'legacy-technical',
                        workflowDisplayName: 'Legacy authored workflow',
                        workflowDescription: null,
                        workflowSource: 'dynamic',
                        dynamicWorkflowDefinitionId: 'definition-legacy',
                        dynamicWorkflowDefinitionDigest: legacyDefinitionDigest,
                        status: 'completed',
                        createdAt: '2026-08-11T00:00:05Z',
                        finishedAt: '2026-08-11T00:00:06Z',
                    },
                ];
            }
            if (sql.includes('FROM "tool_call_logs" AS "tool"')) {
                return [{
                    id: 7,
                    runId: 10,
                    toolName: 'run_workflow',
                    params: '{"workflowRunId":"wf-root"}',
                    response: '{"workflowRunId":"wf-root","ok":true}',
                    status: 'failure',
                    errorCode: 'persistence_failed',
                    errorMessage: 'no such column',
                    errorAt: '2026-08-11T00:00:03Z',
                }];
            }
            if (sql.includes('FROM "llm_continuations"')) return [{id: 'continuation-1'}];
            if (sql.includes('FROM "llm_continuation_revocations"')) {
                return [{
                    continuationId: 'continuation-parent',
                    revokedAt: '2026-08-11T00:00:00Z',
                }];
            }
            if (sql.includes('FROM "dynamic_workflow_definitions"')) {
                return parameters[0] === 'definition-snapshot'
                    ? [{
                        id: 'definition-snapshot',
                        sourceDigest: stableSha256(snapshotSource),
                        sourceJson: JSON.stringify(snapshotSource),
                    }]
                    : parameters[0] === 'definition-legacy'
                    ? [{
                        id: 'definition-legacy',
                        sourceDigest: stableSha256(legacySource),
                        sourceJson: JSON.stringify(legacySource),
                    }]
                    : [];
            }
            if (sql.includes('FROM "workflow_run_relations"')) {
                return [{id: 'relation-1', parentWorkflowRunId: 'wf-root', childWorkflowRunId: 'wf-child'}];
            }
            if (sql.includes('FROM "sqlite_master"')) {
                return [
                    {name: 'llm_raw_trace_events'},
                    {name: 'runs'},
                    {name: 'tool_call_logs'},
                    {name: 'workflow_action_journal'},
                    {name: 'workflow_action_sets'},
                    {name: 'workflow_runs'},
                    {name: 'workflow_step_states'},
                    {name: 'workflow_session_checkpoints'},
                ];
            }
            if (sql.includes('PRAGMA table_info(')) {
                return [{name: 'id'}, {name: 'workflowRunId'}, {name: 'continuationId'}];
            }
            if (sql.includes('FROM "workflow_step_states"')) {
                return [{
                    id: parameters[0] === 'wf-root' ? 1 : 2,
                    workflowRunId: parameters[0],
                    outputJson: parameters[0] === 'wf-root'
                        ? '{"result":"workflow-step-output-1"}'
                        : '{"private":"payload"}',
                    metadataJson: parameters[0] === 'wf-root'
                        ? JSON.stringify({
                            sessionRef: 'checkpoint-1',
                        })
                        : '{}',
                    error: 'token=step-secret failed',
                }];
            }
            if (sql.includes('FROM "tool_call_logs" WHERE')) {
                return parameters[0] === 'wf-root'
                    ? [
                        {id: 20, workflowRunId: 'wf-root', toolName: 'read', params: '{}', response: '{}'},
                        {id: 21, workflowRunId: 'wf-root', toolName: 'write', params: '{}', response: '{}'},
                    ]
                    : [];
            }
            if (sql.includes('FROM "workflow_action_sets"')) {
                return parameters[0] === 'wf-root'
                    ? [{
                        id: 'action-set-1',
                        workflowRunId: 'wf-root',
                        requestBytesJson: '{"http":{"method":"POST"}}',
                    }]
                    : [];
            }
            if (sql.includes('FROM "workflow_action_journal"')) {
                return parameters[0] === 'wf-root'
                    ? [{
                        id: 'journal-1',
                        workflowRunId: 'wf-root',
                        resultJson: '{"version":1,"result":{"secret":"result plaintext"}}',
                    }]
                    : [];
            }
            if (sql.includes('FROM "workflow_session_checkpoints"')) {
                return parameters[0] === 'wf-root' || parameters[0] === 'checkpoint-1'
                    ? [{
                        id: 'checkpoint-1',
                        workflowRunId: 'wf-root',
                        ownerUserId: 'canonical-U1',
                        continuationId: 'continuation-1',
                        parentCheckpointId: null,
                        metadataJson: '{"detail":"checkpoint"}',
                        descriptorJson: '{"checkpointId":"checkpoint-1","workflowRunId":"wf-root","continuationId":"continuation-1","detail":"checkpoint plaintext"}',
                        createdAt: '2026-08-11T00:00:07Z',
                    }]
                    : [];
            }
            if (sql.includes('SELECT * FROM "runs" WHERE "workflowRunId"')) {
                return parameters[0] === 'wf-root'
                    ? [{id: 30, workflowRunId: 'wf-root', sessionId: 'continuation-1'}]
                    : [];
            }
            if (sql.includes('FROM "llm_raw_trace_events"')) {
                throw new Error('Raw trace ciphertext must not use generic workflow export.');
            }
            throw new Error(`Unexpected query: ${sql}`);
        },
    } as unknown as DataSource;
    const registry = {
        get() {
            operationOrder.push('channel');
            return {
                client: {
                    async postPrivateFile(ctx: ChatContext, file: PrivateFile) {
                        delivered = {ctx, file, bytes: await readFile(file.path)};
                    },
                },
            };
        },
    } as unknown as ChannelRegistryService;
    const users = {
        async getOrCreateForChannel(channel: string, externalUserId: string) {
            operationOrder.push('identity');
            assert.equal(channel, 'slack');
            assert.equal(externalUserId, 'U1');
            return {userId: 'canonical-U1', role: 'admin'};
        },
        isAdmin(user: {role?: string} | null) {
            return user?.role === 'admin';
        },
    } as unknown as UserService;
    const rawTraceEvents = {
        async list(input: {runIds?: readonly number[]; workflowRunIds?: readonly string[]}) {
            operationOrder.push('raw-trace');
            assert.deepEqual(input.runIds, [10, 11, 30]);
            assert.deepEqual(input.workflowRunIds, [
                'wf-root',
                'wf-child',
                'wf-snapshot',
                'wf-legacy',
            ]);
            return [
                {
                    id: 1,
                    runId: 10,
                    workflowRunId: null,
                    exchangeId: 'exchange-provider',
                    kind: 'provider_request',
                    sessionId: 'continuation-1',
                    provider: 'codex',
                    model: 'gpt-5',
                    runtime: 'api',
                    payload: {physicalAttempt: 1, request: {messages: [{role: 'user', content: 'raw prompt'}]}},
                    createdAt: new Date('2026-08-11T00:00:00Z'),
                },
                {
                    id: 2,
                    runId: 10,
                    workflowRunId: null,
                    exchangeId: 'exchange-provider',
                    kind: 'provider_response',
                    sessionId: 'continuation-1',
                    provider: 'codex',
                    model: 'gpt-5',
                    runtime: 'api',
                    payload: {physicalAttempt: 1, response: {output: [{type: 'message', text: 'done'}]}},
                    createdAt: new Date('2026-08-11T00:00:01Z'),
                },
                {
                    id: 3,
                    runId: 10,
                    workflowRunId: null,
                    exchangeId: 'exchange-tool',
                    kind: 'tool_request',
                    sessionId: null,
                    provider: null,
                    model: null,
                    runtime: null,
                    payload: {
                        agentName: 'assistant',
                        toolName: 'run_workflow',
                        modelArgs: {workflowRunId: 'wf-root'},
                        effectiveArgs: {workflowRunId: 'wf-root'},
                    },
                    createdAt: new Date('2026-08-11T00:00:02Z'),
                },
                {
                    id: 4,
                    runId: 10,
                    workflowRunId: null,
                    exchangeId: 'exchange-tool',
                    kind: 'tool_response',
                    sessionId: null,
                    provider: null,
                    model: null,
                    runtime: null,
                    payload: {
                        agentName: 'assistant',
                        toolName: 'run_workflow',
                        rawCaptureAvailability: 'unavailable',
                        rawResult: {
                            unavailable: true,
                            reason: 'serialization_aborted_before_snapshot',
                            step: {
                                metadata: {
                                    sessionRef: {checkpointId: 'checkpoint-1'},
                                },
                            },
                        },
                        content: '{"workflowRunId":"wf-root","ok":true}',
                        status: 'success',
                        operationCompleted: true,
                    },
                    createdAt: new Date('2026-08-11T00:00:03Z'),
                },
            ];
        },
    } as unknown as LlmRawTraceEventService;
    const continuations = {
        async readForensicChain(ids: readonly string[]) {
            operationOrder.push('continuations');
            assert.deepEqual(ids, ['continuation-1']);
            return {
                records: [{
                    id: 'continuation-parent',
                    parentId: null,
                    scopeId: 'slack:C1:T1',
                    usage: 'interactive',
                    provider: 'codex',
                    model: 'gpt-5',
                    runtimeMode: 'api',
                    principalUserId: 'canonical-U1',
                    credentialOwnerUserId: 'canonical-U1',
                    teamId: 'TEAM1',
                    credentialSource: 'personal',
                    credentialFingerprint: `sha256:${'1'.repeat(64)}`,
                    bindingDigest: null,
                    compatibilityDigest: `sha256:${'2'.repeat(64)}`,
                    agentName: 'assistant',
                    createdAt: new Date('2026-08-10T23:59:59Z'),
                    expiresAt: new Date('2026-08-10T23:59:59Z'),
                    stateDigest: `sha256:${'4'.repeat(64)}`,
                    state: {
                        version: 1,
                        id: 'continuation-parent',
                        parentId: null,
                        usage: 'interactive',
                        access: {
                            provider: 'codex',
                            model: 'gpt-5',
                            runtimeMode: 'api',
                            principalUserId: 'canonical-U1',
                            credentialOwnerUserId: 'canonical-U1',
                            teamId: 'TEAM1',
                            credentialSource: 'personal',
                            credentialFingerprint: `sha256:${'1'.repeat(64)}`,
                            bindingDigest: null,
                            compatibilityDigest: `sha256:${'2'.repeat(64)}`,
                        },
                        agentName: 'assistant',
                        scopeId: 'slack:C1:T1',
                        stateKind: 'openai_responses_input',
                        stateDigest: `sha256:${'4'.repeat(64)}`,
                        createdAt: '2026-08-10T23:59:59.000Z',
                        expiresAt: '2026-08-10T23:59:59.000Z',
                        state: {
                            kind: 'openai_responses_input',
                            input: [{role: 'assistant', content: 'parent plaintext'}],
                            remoteId: 'response-parent',
                        },
                    },
                }, {
                    id: 'continuation-1',
                    parentId: 'continuation-parent',
                    scopeId: 'slack:C1:T1',
                    usage: 'interactive',
                    provider: 'codex',
                    model: 'gpt-5',
                    runtimeMode: 'cli',
                    principalUserId: 'canonical-U1',
                    credentialOwnerUserId: 'canonical-U1',
                    teamId: 'TEAM1',
                    credentialSource: 'personal',
                    credentialFingerprint: `sha256:${'1'.repeat(64)}`,
                    bindingDigest: null,
                    compatibilityDigest: `sha256:${'2'.repeat(64)}`,
                    agentName: 'assistant',
                    createdAt: new Date('2026-08-11T00:00:00Z'),
                    expiresAt: new Date('2026-08-12T00:00:00Z'),
                    revokedAt: null,
                    stateDigest: `sha256:${'3'.repeat(64)}`,
                    state: {
                        version: 1,
                        id: 'continuation-1',
                        parentId: 'continuation-parent',
                        usage: 'interactive',
                        access: {
                            provider: 'codex',
                            model: 'gpt-5',
                            runtimeMode: 'cli',
                            principalUserId: 'canonical-U1',
                            credentialOwnerUserId: 'canonical-U1',
                            teamId: 'TEAM1',
                            credentialSource: 'personal',
                            credentialFingerprint: `sha256:${'1'.repeat(64)}`,
                            bindingDigest: null,
                            compatibilityDigest: `sha256:${'2'.repeat(64)}`,
                        },
                        agentName: 'assistant',
                        scopeId: 'slack:C1:T1',
                        stateKind: 'executor_state',
                        stateDigest: `sha256:${'3'.repeat(64)}`,
                        createdAt: '2026-08-11T00:00:00.000Z',
                        expiresAt: '2026-08-12T00:00:00.000Z',
                        state: {
                            kind: 'executor_state',
                            nativeSessionId: 'native-1',
                            files: [{
                                path: 'trace/native-session.jsonl',
                                contentBase64: Buffer.from('{"line":1}\n', 'utf8').toString('base64'),
                                mode: 384,
                            }],
                        },
                    },
                }],
                missingIds: [],
            };
        },
    } as unknown as LlmContinuationStore;
    const service = new ConversationTraceExportService(
        dataSource,
        registry,
        users,
        rawTraceEvents,
        continuations,
    );
    const ctx: ChatContext = {
        channel: 'slack',
        channelId: 'C1',
        threadId: 'T1',
        externalUserId: 'U1',
        userId: 'canonical-U1',
        tenantId: 'TEAM1',
        isDirectMessage: false,
    };

    const result = await service.exportToPrivate(ctx);

    assert.equal(operationOrder[0], 'identity');
    assert.deepEqual(result.workflowCount, 4);
    assert.deepEqual(result.sessionRunCount, 2);
    assert.ok(delivered !== null);
    const archive = delivered as {ctx: ChatContext; file: PrivateFile; bytes: Buffer};
    assert.equal(archive.ctx, ctx);
    assert.equal(archive.file.contentType, 'application/zip');
    assert.equal(archive.bytes.subarray(0, 4).toString('hex'), '504b0304');
    const entries = readZipEntries(archive.bytes);
    const manifest = parseEntry(entries, 'manifest.json') as {
        version: number;
        traceMode: string;
        traceProfile: Record<string, unknown>;
        session: Record<string, unknown>;
        rawTrace: Record<string, unknown>;
        workflows: Array<Record<string, unknown>>;
    };
    assert.equal(manifest.version, 1);
    assert.equal(manifest.traceMode, 'admin-plaintext-forensic');
    assert.deepEqual(manifest.traceProfile, {
        access: 'admin-only',
        confidentiality: 'plaintext',
        purpose: 'forensic',
    });
    assert.deepEqual(manifest.session, {
        runCount: 2,
        continuationCount: 2,
        missingContinuationCount: 0,
        checkpointCount: 1,
        toolCallCount: 1,
    });
    assert.deepEqual(manifest.rawTrace, {
        path: 'raw-trace/events.json',
        eventCount: 4,
        providerEventCount: 2,
        providerExchangeCount: 1,
        unmatchedProviderExchangeCount: 0,
        toolEventCount: 2,
        toolExchangeCount: 1,
        unmatchedToolExchangeCount: 0,
        unavailableToolPayloadCount: 1,
        persistedToolCallCount: 3,
        expectedRunCount: 3,
        coveredRunCount: 1,
        missingRunCount: 2,
        completeness: 'partial',
        cliArtifactCount: 1,
    });
    assert.deepEqual(manifest.workflows[0], {
        id: 'wf-root',
        workflowName: 'root',
        workflowDisplayName: 'Root delivery',
        workflowDescription: 'Runs the delivery.',
        status: 'running',
        createdAt: '2026-08-11T00:00:00Z',
        finishedAt: null,
        toolCallCount: 2,
        dynamicWorkflowSource: {
            availability: 'not_dynamic',
            path: null,
            sourceDigest: null,
        },
        incomplete: true,
    });
    assert.deepEqual(manifest.workflows[1]?.workflowDisplayName, 'child');
    assert.deepEqual(manifest.workflows[1]?.workflowDescription, null);
    assert.deepEqual(manifest.workflows[1]?.toolCallCount, 0);
    assert.deepEqual(manifest.workflows[1]?.dynamicWorkflowSource, {
        availability: 'unavailable_legacy',
        path: null,
        sourceDigest: null,
    });
    assert.deepEqual(manifest.workflows[2]?.dynamicWorkflowSource, {
        availability: 'available_legacy',
        path: 'workflows/wf-snapshot/dynamic-workflow-source.json',
        sourceDigest: stableSha256(snapshotSource),
    });
    assert.deepEqual(manifest.workflows[3]?.dynamicWorkflowSource, {
        availability: 'available_legacy',
        path: 'workflows/wf-legacy/dynamic-workflow-source.json',
        sourceDigest: stableSha256(legacySource),
    });
    assert.deepEqual(
        parseEntry(entries, 'workflows/wf-snapshot/dynamic-workflow-source.json'),
        snapshotSource,
    );
    assert.deepEqual(
        parseEntry(entries, 'workflows/wf-legacy/dynamic-workflow-source.json'),
        legacySource,
    );

    const agentRuns = parseEntry(entries, 'session/agent-runs.json') as Array<Record<string, unknown>>;
    assert.equal(agentRuns[0]?.prompt, 'raw prompt');
    assert.equal(agentRuns[1]?.response, 'raw response');
    assert.equal(agentRuns[0]?.tokenUsageRawJson, '{"secret":"raw"}');
    assert.equal(agentRuns[1]?.errorCode, 'persistence_failed');
    assert.equal(agentRuns[1]?.errorMessage, 'token=[REDACTED] no such column');

    const sessionContinuations = parseEntry<Array<Record<string, unknown>>>(
        entries,
        'session/continuations.json',
    );
    const cliContinuation = sessionContinuations.find(
        (row) => row.id === 'continuation-1',
    ) as ExportedContinuation | undefined;
    assert.ok(cliContinuation);
    assert.equal(cliContinuation.state?.state?.files?.[0]?.path, 'trace/native-session.jsonl');
    assert.equal(
        cliContinuation.state?.state?.files?.[0]?.archivePath,
        'provider-sessions/codex/continuation-1/trace/native-session.jsonl',
    );
    assert.equal(cliContinuation.state?.state?.files?.[0]?.contentBase64, undefined);
    const parentContinuation = sessionContinuations.find(
        (row) => row.id === 'continuation-parent',
    ) as ExportedContinuation | undefined;
    assert.equal(
        parentContinuation?.state?.state?.input?.[0]?.content,
        'parent plaintext',
    );
    assert.equal(
        entries.get('provider-sessions/codex/continuation-1/trace/native-session.jsonl')?.toString('utf8'),
        '{"line":1}\n',
    );

    const rawEvents = parseEntry<ExportedRawTraceEvent[]>(entries, 'raw-trace/events.json');
    assert.equal(rawEvents.length, 4);
    assert.equal(rawEvents[0]?.kind, 'provider_request');
    assert.equal(rawEvents[3]?.payload?.rawCaptureAvailability, 'unavailable');
    assert.equal(
        rawEvents[3]?.payload?.rawResult?.reason,
        'serialization_aborted_before_snapshot',
    );
    assert.deepEqual(
        rawEvents[3]?.payload?.rawResult?.step?.metadata?.sessionRef,
        {checkpointId: 'checkpoint-1'},
    );

    const toolCalls = parseEntry(entries, 'session/tool-calls.json') as Array<Record<string, unknown>>;
    assert.equal(toolCalls[0]?.params, '{"workflowRunId":"wf-root"}');
    assert.equal(toolCalls[0]?.response, '{"workflowRunId":"wf-root","ok":true}');
    assert.equal(toolCalls[0]?.errorMessage, 'no such column');

    const rootTrace = parseEntry(entries, 'workflows/wf-root/trace.json') as {
        workflowRun: Record<string, unknown>;
        tables: Record<string, Array<Record<string, unknown>>>;
    };
    assert.deepEqual(JSON.parse(String(rootTrace.workflowRun.executableSnapshotJson)), {
        source: {type: 'catalog-v1', workflow: 'root'},
        sessionRef: {checkpointId: 'checkpoint-1'},
        nested: {requestBytes: {http: {method: 'POST'}}},
        jsonSchema: {properties: {toString: {type: 'string'}}},
    });
    assert.deepEqual(JSON.parse(String(rootTrace.workflowRun.connectionBindingsJson)), {
        repository: {token: 'binding plaintext'},
    });
    assert.equal(
        rootTrace.workflowRun.inputsJson,
        '{"payloadEncrypted":"ordinary-value","secret":"payload"}',
    );
    assert.equal(rootTrace.workflowRun.error, 'token=secret-value workflow failure');
    assert.deepEqual(
        JSON.parse(String(rootTrace.tables.workflow_step_states?.[0]?.outputJson)),
        {result: 'workflow-step-output-1'},
    );
    assert.equal(rootTrace.tables.workflow_step_states?.[0]?.error, 'token=step-secret failed');
    assert.deepEqual(
        JSON.parse(String(rootTrace.tables.workflow_step_states?.[0]?.metadataJson)),
        {sessionRef: 'checkpoint-1'},
    );
    assert.deepEqual(JSON.parse(String(
        rootTrace.tables.workflow_session_checkpoints?.[0]?.descriptorJson,
    )), {
        checkpointId: 'checkpoint-1',
        workflowRunId: 'wf-root',
        continuationId: 'continuation-1',
        detail: 'checkpoint plaintext',
    });
    assert.deepEqual(JSON.parse(String(
        rootTrace.tables.workflow_action_sets?.[0]?.requestBytesJson,
    )), {
        http: {method: 'POST'},
    });
    assert.deepEqual(JSON.parse(String(
        rootTrace.tables.workflow_action_journal?.[0]?.resultJson,
    )), {
        version: 1,
        result: {secret: 'result plaintext'},
    });
    assert.equal(entries.has('workflows/wf-child/dynamic-workflow-source.json'), false);
    for (const [name, entry] of entries) {
        assert.equal(entry.includes('enc:v1:'), false, `${name} must not contain ciphertext`);
    }
    await assert.rejects(access(archive.file.path));
    assert.equal(calls.some((call) => call.parameters.includes('slack:TEAM1:C1:T1')), true);
    assert.equal(calls.filter((call) => call.sql.includes('FROM "workflow_step_states"')).length, 4);
    const legacyQueries = calls.filter((call) =>
        call.sql.includes('FROM "dynamic_workflow_definitions"')
    );
    assert.equal(
        legacyQueries.some((call) => call.parameters[0] === 'definition-snapshot'),
        true,
    );
    assert.equal(
        legacyQueries.some((call) => call.parameters[0] === 'definition-legacy'),
        true,
    );
});

void test('ConversationTraceExportService exports only an exact workflow subtree', async () => {
    const queries: string[] = [];
    let deliveredBytes: Buffer | null = null;
    const dataSource = {
        async query(sql: string, parameters: unknown[] = []) {
            queries.push(sql);
            if (sql.includes('"selected_workflow_ids"')) {
                assert.deepEqual(parameters, ['wf-selected']);
                return [
                    {
                        id: 'wf-selected',
                        workflowName: 'selected',
                        workflowSource: 'catalog',
                        conversationTraceId: 'slack:C-origin:T-origin',
                        launchChannel: 'slack',
                        launchChannelId: 'C-origin',
                        launchThreadId: 'T-origin',
                        launchExternalUserId: 'U-origin',
                        launchTenantId: 'TEAM-origin',
                        launchIsDirectMessage: 0,
                        status: 'completed',
                        createdAt: '2026-08-11T00:00:00Z',
                        finishedAt: '2026-08-11T00:00:01Z',
                        executableSnapshotJson: 'selected-snapshot',
                        connectionBindingsJson: 'selected-bindings',
                    },
                    {
                        id: 'wf-selected-child',
                        workflowName: 'selected-child',
                        workflowSource: 'catalog',
                        status: 'completed',
                        createdAt: '2026-08-11T00:00:02Z',
                        finishedAt: '2026-08-11T00:00:03Z',
                        executableSnapshotJson: 'child-snapshot',
                        connectionBindingsJson: 'child-bindings',
                    },
                ];
            }
            if (sql.includes('FROM "sqlite_master"')) {
                return [
                    {name: 'llm_raw_trace_events'},
                    {name: 'runs'},
                    {name: 'tool_call_logs'},
                    {name: 'workflow_runs'},
                ];
            }
            if (sql.includes('PRAGMA table_info(')) {
                return [{name: 'id'}, {name: 'workflowRunId'}];
            }
            if (sql.includes('SELECT * FROM "workflow_run_relations"')) {
                return [{
                    id: 'relation-selected',
                    parentWorkflowRunId: 'wf-selected',
                    childWorkflowRunId: 'wf-selected-child',
                }];
            }
            if (sql.includes('SELECT * FROM "runs" WHERE "workflowRunId"')) {
                return [{
                    id: parameters[0] === 'wf-selected' ? 101 : 102,
                    workflowRunId: parameters[0],
                    sessionId: null,
                }];
            }
            if (sql.includes('FROM "tool_call_logs" WHERE')) return [];
            throw new Error(`Unexpected workflow-only query: ${sql}`);
        },
    } as unknown as DataSource;
    const service = new ConversationTraceExportService(
        dataSource,
        {
            get() {
                return {
                    client: {
                        async postPrivateFile(_ctx: ChatContext, file: PrivateFile) {
                            deliveredBytes = await readFile(file.path);
                        },
                    },
                };
            },
        } as unknown as ChannelRegistryService,
        {
            async getOrCreateForChannel() {
                return {userId: 'canonical-U1', role: 'admin'};
            },
            isAdmin(user: {role?: string} | null) {
                return user?.role === 'admin';
            },
        } as unknown as UserService,
        {
            async list(input: {runIds?: readonly number[]; workflowRunIds?: readonly string[]}) {
                assert.deepEqual(input, {
                    runIds: [101, 102],
                    workflowRunIds: ['wf-selected', 'wf-selected-child'],
                });
                return [];
            },
        } as unknown as LlmRawTraceEventService,
        {
            async readForensicChain() {
                assert.fail('Workflow subtree with no continuation references must not read continuations.');
            },
        } as unknown as LlmContinuationStore,
    );
    const result = await service.exportWorkflowToPrivate({
        channel: 'slack',
        channelId: 'U1',
        threadId: null,
        externalUserId: 'U1',
        userId: 'canonical-U1',
        tenantId: 'TEAM1',
        isDirectMessage: true,
    }, 'wf-selected');

    assert.equal(result.workflowCount, 2);
    assert.equal(result.sessionRunCount, 0);
    assert.ok(deliveredBytes);
    const entries = readZipEntries(deliveredBytes);
    const manifest = parseEntry<{
        selection: Record<string, unknown>;
        conversation: Record<string, unknown>;
        session: {runCount: number; toolCallCount: number};
        workflows: Array<{id: string}>;
    }>(entries, 'manifest.json');
    assert.deepEqual(manifest.selection, {
        kind: 'workflow',
        rootWorkflowRunId: 'wf-selected',
        includesRecursiveChildren: true,
    });
    assert.deepEqual(manifest.conversation, {
        traceId: 'slack:C-origin:T-origin',
        channel: 'slack',
        channelId: 'C-origin',
        threadId: 'T-origin',
        tenantId: 'TEAM-origin',
        isDirectMessage: false,
        launchExternalUserId: 'U-origin',
        requestedByUserId: 'canonical-U1',
        requestedByExternalUserId: 'U1',
    });
    assert.deepEqual(manifest.session.runCount, 0);
    assert.deepEqual(manifest.session.toolCallCount, 0);
    assert.deepEqual(manifest.workflows.map((workflow) => workflow.id), [
        'wf-selected',
        'wf-selected-child',
    ]);
    assert.equal(entries.has('workflows/wf-selected/trace.json'), true);
    assert.equal(entries.has('workflows/wf-selected-child/trace.json'), true);
    assert.equal(entries.has('workflows/wf-unrelated/trace.json'), false);
    assert.equal(
        queries.some((sql) => sql.includes('WHERE "scopeId" = ?')),
        false,
    );
    assert.equal(
        queries.some((sql) => sql.includes('FROM "llm_continuations"')),
        false,
    );
});

void test('ConversationTraceExportService rejects non-admin export before channel delivery or SQL reads', async () => {
    let channelRequested = false;
    let queryCount = 0;
    const dataSource = {
        async query() {
            queryCount += 1;
            return [];
        },
    } as unknown as DataSource;
    const registry = {
        get() {
            channelRequested = true;
            throw new Error('channel adapter must not be requested');
        },
    } as unknown as ChannelRegistryService;
    const users = {
        async getOrCreateForChannel() {
            return {userId: 'canonical-U1', role: 'user'};
        },
        isAdmin(user: {role?: string} | null) {
            return user?.role === 'admin';
        },
    } as unknown as UserService;
    const service = new ConversationTraceExportService(
        dataSource,
        registry,
        users,
        {} as LlmRawTraceEventService,
        {} as LlmContinuationStore,
    );

    await assert.rejects(
        service.exportToPrivate({
            channel: 'slack',
            channelId: 'C1',
            threadId: 'T1',
            externalUserId: 'U1',
            userId: 'canonical-U1',
            tenantId: 'TEAM1',
            isDirectMessage: false,
        }),
        /requires an exact admin identity/u,
    );
    assert.equal(channelRequested, false);
    assert.equal(queryCount, 0);
});

void test('ConversationTraceExportService rejects mismatched canonical admin identity before trace reads', async () => {
    await assertForensicExportDeniedBeforeTrace(async () => ({
        userId: 'canonical-other',
        role: 'admin',
    }), /requires an exact admin identity/u);
});

void test('ConversationTraceExportService rejects unknown identity before trace reads', async () => {
    await assertForensicExportDeniedBeforeTrace(async () => {
        throw new Error('identity unavailable');
    }, /identity unavailable/u);
});

async function assertForensicExportDeniedBeforeTrace(
    resolveUser: () => Promise<{userId: string; role: string}>,
    expectedError: RegExp,
): Promise<void> {
    let traceReads = 0;
    let channelRequested = false;
    const service = new ConversationTraceExportService(
        {
            async query() {
                traceReads += 1;
                return [];
            },
        } as unknown as DataSource,
        {
            get() {
                channelRequested = true;
                throw new Error('channel adapter must not be requested');
            },
        } as unknown as ChannelRegistryService,
        {
            getOrCreateForChannel: resolveUser,
            isAdmin(user: {role?: string} | null) {
                return user?.role === 'admin';
            },
        } as unknown as UserService,
        {
            async list() {
                traceReads += 1;
                return [];
            },
        } as unknown as LlmRawTraceEventService,
        {
            async readForensicChain() {
                traceReads += 1;
                return {records: [], missingIds: []};
            },
        } as unknown as LlmContinuationStore,
    );
    await assert.rejects(service.exportToPrivate({
        channel: 'slack',
        channelId: 'C1',
        threadId: 'T1',
        externalUserId: 'U1',
        userId: 'canonical-U1',
        tenantId: 'TEAM1',
        isDirectMessage: false,
    }), expectedError);
    assert.equal(channelRequested, false);
    assert.equal(traceReads, 0);
}

function parseEntry<T = unknown>(entries: ReadonlyMap<string, Buffer>, name: string): T {
    const entry = entries.get(name);
    assert.ok(entry, `ZIP entry ${name} must exist`);
    return JSON.parse(entry.toString('utf8')) as T;
}

function readZipEntries(archive: Buffer): Map<string, Buffer> {
    const endSignature = 0x06054b50;
    let endOffset = -1;
    for (let offset = archive.length - 22; offset >= 0; offset--) {
        if (archive.readUInt32LE(offset) === endSignature) {
            endOffset = offset;
            break;
        }
    }
    assert.ok(endOffset >= 0, 'ZIP end-of-central-directory record must exist');
    const entryCount = archive.readUInt16LE(endOffset + 10);
    let centralOffset = archive.readUInt32LE(endOffset + 16);
    const entries = new Map<string, Buffer>();
    for (let index = 0; index < entryCount; index++) {
        assert.equal(archive.readUInt32LE(centralOffset), 0x02014b50);
        const method = archive.readUInt16LE(centralOffset + 10);
        const compressedSize = archive.readUInt32LE(centralOffset + 20);
        const nameLength = archive.readUInt16LE(centralOffset + 28);
        const extraLength = archive.readUInt16LE(centralOffset + 30);
        const commentLength = archive.readUInt16LE(centralOffset + 32);
        const localOffset = archive.readUInt32LE(centralOffset + 42);
        const name = archive.subarray(
            centralOffset + 46,
            centralOffset + 46 + nameLength,
        ).toString('utf8');
        assert.equal(archive.readUInt32LE(localOffset), 0x04034b50);
        const localNameLength = archive.readUInt16LE(localOffset + 26);
        const localExtraLength = archive.readUInt16LE(localOffset + 28);
        const contentOffset = localOffset + 30 + localNameLength + localExtraLength;
        const compressed = archive.subarray(contentOffset, contentOffset + compressedSize);
        entries.set(
            name,
            method === 0
                ? Buffer.from(compressed)
                : method === 8
                    ? inflateRawSync(compressed)
                    : assert.fail(`Unsupported ZIP compression method ${method}`),
        );
        centralOffset += 46 + nameLength + extraLength + commentLength;
    }
    return entries;
}
