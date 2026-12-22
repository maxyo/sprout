import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    REDACTED_VALUE,
    TOOL_METADATA_KEY,
    redactToolPayload,
    type ToolMetadata,
} from '@sprout/sdk';
import type {McpToolContext} from '../../../src/features/mcp/contracts/mcp-tool.types';
import {
    MEMORY_CORRECT_TOOL_INPUT_CONTRACT_ID,
    MEMORY_CORRECT_TOOL_OUTPUT_CONTRACT_ID,
    MEMORY_CONFIRM_TOOL_INPUT_CONTRACT_ID,
    MEMORY_CONFIRM_TOOL_OUTPUT_CONTRACT_ID,
    MEMORY_FORGET_TOOL_INPUT_CONTRACT_ID,
    MEMORY_FORGET_TOOL_OUTPUT_CONTRACT_ID,
    MEMORY_RECALL_TOOL_INPUT_CONTRACT_ID,
    MEMORY_RECALL_TOOL_OUTPUT_CONTRACT_ID,
    MEMORY_REMEMBER_TOOL_INPUT_CONTRACT_ID,
    MEMORY_REMEMBER_TOOL_OUTPUT_CONTRACT_ID,
} from '../../../src/features/memory/memory-tool-contracts';
import {
    MemoryRecallOutputSchema,
    MemoryToolGroup,
} from '../../../src/features/memory/memory-tools.group';
import type {MemoryService} from '../../../src/features/memory/memory.service';
import type {AppConfig} from '../../../src/platform/config/app.config';
import {memoryTestConfig} from './memory-harness';

type MemoryToolMethod = 'recall' | 'remember' | 'confirm' | 'correct' | 'forget';

type ExactToolMetadata = ToolMetadata & Required<Pick<
    ToolMetadata,
    'input' | 'output' | 'effect' | 'idempotent' | 'surfaces'
>>;

function metadata(method: MemoryToolMethod): ExactToolMetadata {
    const found = Reflect.getMetadata(
        TOOL_METADATA_KEY,
        MemoryToolGroup.prototype,
        method,
    ) as ExactToolMetadata | undefined;
    assert.ok(found, `Missing tool metadata for MemoryToolGroup.${method}`);
    return found;
}

void test('the memory facade exposes exactly five task-level tools', () => {
    assert.deepEqual(
        (['recall', 'remember', 'confirm', 'correct', 'forget'] as const)
            .map((method) => metadata(method).name),
        ['memory_recall', 'memory_remember', 'memory_confirm', 'memory_correct', 'memory_forget'],
    );
    assert.deepEqual(
        (['recall', 'remember', 'confirm', 'correct', 'forget'] as const)
            .map((method) => [
                metadata(method).inputContractId,
                metadata(method).outputContractId,
            ]),
        [
            [MEMORY_RECALL_TOOL_INPUT_CONTRACT_ID, MEMORY_RECALL_TOOL_OUTPUT_CONTRACT_ID],
            [MEMORY_REMEMBER_TOOL_INPUT_CONTRACT_ID, MEMORY_REMEMBER_TOOL_OUTPUT_CONTRACT_ID],
            [MEMORY_CONFIRM_TOOL_INPUT_CONTRACT_ID, MEMORY_CONFIRM_TOOL_OUTPUT_CONTRACT_ID],
            [MEMORY_CORRECT_TOOL_INPUT_CONTRACT_ID, MEMORY_CORRECT_TOOL_OUTPUT_CONTRACT_ID],
            [MEMORY_FORGET_TOOL_INPUT_CONTRACT_ID, MEMORY_FORGET_TOOL_OUTPUT_CONTRACT_ID],
        ],
    );
});

void test('recall requires exactly one of query or anchor and is explicitly read-only', () => {
    const recall = metadata('recall');

    assert.equal(recall.annotations?.readOnlyHint, true);
    assert.equal(recall.effect, 'read');
    assert.equal(recall.idempotent, true);
    assert.deepEqual(recall.surfaces, ['agent', 'workflow']);
    assert.equal(recall.output, MemoryRecallOutputSchema);
    assert.equal(recall.input.safeParse({}).success, false);
    assert.equal(recall.input.safeParse({query: '  '}).success, false);
    // query and anchor are alternatives, and exactly one is required.
    assert.equal(
        recall.input.safeParse({query: 'deploy', anchor: {entity: 'Note', id: 'n1'}}).success,
        false,
    );
    assert.deepEqual(recall.input.parse({query: 'deploy'}), {
        query: 'deploy',
        includeRelations: false,
        includeContract: false,
    });
    assert.deepEqual(recall.input.parse({anchor: {entity: 'Note', id: 'n1'}}), {
        anchor: {entity: 'Note', id: 'n1'},
        includeRelations: false,
        includeContract: false,
    });
    assert.equal(recall.input.safeParse({query: 'deploy', asOf: 'last tuesday'}).success, false);
    assert.equal(recall.input.safeParse({
        query: 'deploy',
        asOf: '2026-08-29T09:00:00.000Z',
    }).success, false);
    assert.equal(recall.input.safeParse({
        query: 'deploy',
        validAt: '2026-08-29T09:00:00.000Z',
    }).success, true);
    assert.equal(recall.input.safeParse({
        query: 'deploy',
        entities: ['Note', 'Note'],
    }).success, false);
    assert.equal(recall.input.safeParse({query: 'deploy', fields: []}).success, false);
    assert.equal(recall.input.safeParse({
        query: 'deploy',
        fields: ['title', 'title'],
    }).success, false);
    assert.equal(recall.input.safeParse({
        anchor: {entity: 'Note', id: 'n1'},
        asOf: 'r1:0000000000000001:2026-08-29T09:00:00.000Z',
    }).success, false);
    assert.equal(recall.input.safeParse({
        query: 'deploy',
        asOf: 'r1:0000000000000001:2026-08-29T09:00:00.000Z',
        includeRelations: true,
    }).success, false);
});

void test('recall selects policy from the exact invocation origin and exposes workflow context', async () => {
    const calls: string[] = [];
    const result = {
        hits: [],
        relations: [],
        lifecycleMarkers: [],
    } as const;
    const group = new MemoryToolGroup({
        recall: () => {
            calls.push('agent');
            return Promise.resolve(result);
        },
        recallForWorkflow: () => {
            calls.push('workflow');
            return Promise.resolve(result);
        },
    } as unknown as MemoryService, memoryTestConfig() as AppConfig);

    const agentContext = {
        origin: {kind: 'agent', agentName: 'assistant'},
        agentName: 'assistant',
    } as McpToolContext;
    const workflowContext = {
        origin: {
            kind: 'workflow',
            workflowName: 'plan-task',
            runId: 'run-1',
            stepId: 'memory-context',
        },
        workflowRun: {id: 'run-1', workflowName: 'plan-task'},
        workflowName: 'plan-task',
    } as McpToolContext;

    const input = {
        query: 'deploy',
        includeRelations: false,
        includeContract: false,
    };
    const agentOutput = await group.recall(input, agentContext);
    const workflowOutput = await group.recall(input, workflowContext);

    assert.deepEqual(calls, ['agent', 'workflow']);
    // The digest is compact text now, not JSON: three scm workflows paste it
    // straight into a prompt, and JSON spent most of the budget on structure.
    assert.equal(agentOutput.contextJson, 'No memory entries matched.');
    assert.equal(workflowOutput.contextJson, 'No memory entries matched.');
    assert.equal(workflowOutput.hitCount, 0);
});

void test('recall projects hit and relation payloads onto explicitly selected fields', async () => {
    const node = {
        entity: 'Note',
        id: 'n1',
        version: 1,
        system: {
            sourceKind: null,
            trustTier: null,
            confidence: null,
            importance: null,
            observedAt: null,
            contentUpdatedAt: null,
            volatility: null,
            claimTitle: null,
            claimAttribute: null,
            normalizedScalar: null,
            lifecycleState: 'active' as const,
            reviewState: null,
            retractionReason: null,
            supersededBy: null,
            validFrom: null,
            validTo: null,
            lastAccessedAt: null,
            accessCount: null,
        },
        data: {title: 'WAL mode', body: 'The complete explanation must stay hidden.'},
        createdAt: '2026-08-01T00:00:00.000Z',
        updatedAt: '2026-08-02T00:00:00.000Z',
    };
    const group = new MemoryToolGroup({
        recall: () => Promise.resolve({
            hits: [{...node, score: 0.9, snippet: 'The complete explanation must stay hidden.'}],
            lifecycleMarkers: [],
            relations: [{
                source: {entity: 'Note', id: 'n1'},
                relation: 'relatesTo',
                direction: 'out' as const,
                node: {...node, id: 'n2', data: {title: 'Neighbour', body: 'Hidden neighbour'}},
            }],
        }),
    } as unknown as MemoryService, memoryTestConfig() as AppConfig);

    const output = await group.recall({
        query: 'WAL',
        fields: ['title'],
        includeRelations: true,
        includeContract: false,
    }, {
        origin: {kind: 'agent', agentName: 'assistant'},
        agentName: 'assistant',
    } as McpToolContext);

    assert.deepEqual(output.hits[0]?.data, {title: 'WAL mode'});
    assert.equal(output.hits[0]?.snippet, undefined);
    assert.deepEqual(output.relations?.[0]?.node.data, {title: 'Neighbour'});
    assert.match(output.contextJson, /title: WAL mode/u);
    assert.doesNotMatch(JSON.stringify(output), /complete explanation|Hidden neighbour/u);
});

void test('recall exposes lifecycle markers through a payload-free result channel', async () => {
    const group = new MemoryToolGroup({
        recall: () => Promise.resolve({
            hits: [],
            lifecycleMarkers: [{
                entry: {entity: 'Fact', id: 'fact-128'},
                state: 'contradicted' as const,
            }],
        }),
    } as unknown as MemoryService, memoryTestConfig() as AppConfig);

    const output = await group.recall({
        query: 'Atlas database',
        includeRelations: false,
        includeContract: false,
    }, {
        origin: {kind: 'agent', agentName: 'assistant'},
        agentName: 'assistant',
    } as McpToolContext);

    assert.deepEqual(output.lifecycleMarkers, [{
        entry: {entity: 'Fact', id: 'fact-128'},
        state: 'contradicted',
    }]);
    assert.equal(output.lifecycleMarkerCount, 1);
    assert.match(output.contextJson, /Fact fact-128 state=contradicted/u);
    assert.deepEqual(Object.keys(output.lifecycleMarkers[0] ?? {}).sort(), ['entry', 'state']);
    assert.equal(MemoryRecallOutputSchema.safeParse({
        ...output,
        lifecycleMarkers: [{
            entry: {entity: 'Fact', id: 'fact-128'},
            state: 'contradicted',
            relatedEntry: {
                entity: 'Ticket',
                id: 'hidden-id',
                data: {title: 'must not cross the contract'},
            },
        }],
    }).success, false);
});

void test('recall bounds its complete structured response and reports omitted hits', async () => {
    const base = {
        entity: 'Note',
        version: 1,
        system: {
            sourceKind: null,
            trustTier: null,
            confidence: null,
            importance: null,
            observedAt: null,
            contentUpdatedAt: null,
            volatility: null,
            claimTitle: null,
            claimAttribute: null,
            normalizedScalar: null,
            lifecycleState: 'active' as const,
            reviewState: null,
            retractionReason: null,
            supersededBy: null,
            validFrom: null,
            validTo: null,
            lastAccessedAt: null,
            accessCount: null,
        },
        createdAt: '2026-08-01T00:00:00.000Z',
        updatedAt: '2026-08-02T00:00:00.000Z',
    } as const;
    const hits = [
        {...base, id: 'oversized', data: {body: 'x'.repeat(8_000)}, score: 1},
        ...Array.from({length: 8}, (_, index) => ({
            ...base,
            id: `compact-${index}`,
            data: {title: `Compact ${index}`},
            score: 0.9 - index / 100,
        })),
    ];
    const maxBytes = 4_096;
    const group = new MemoryToolGroup({
        recall: () => Promise.resolve({hits, lifecycleMarkers: []}),
    } as unknown as MemoryService, {
        ...memoryTestConfig(),
        mcpToolResultMaxBytes: maxBytes,
        memoryRecallContextMaxBytes: 12_000,
    } as AppConfig);

    const output = await group.recall({
        query: 'compact',
        includeRelations: false,
        includeContract: false,
    }, {
        origin: {kind: 'agent', agentName: 'assistant'},
        agentName: 'assistant',
    } as McpToolContext);

    assert.ok(Buffer.byteLength(JSON.stringify(output), 'utf8') <= maxBytes);
    assert.equal(output.hitCount, hits.length);
    assert.equal(output.omitted?.hits, hits.length - output.hits.length);
    assert.equal(output.hits.some(({id}) => id === 'oversized'), false);
    assert.equal(output.hits[0]?.id, 'compact-0');
    assert.deepEqual(
        output.hits.map(({id}) => id),
        hits.map(({id}) => id).filter((id) => output.hits.some((hit) => hit.id === id)),
    );
});

void test('recall bounds lifecycle markers and reports how many were omitted', async () => {
    const lifecycleMarkers = Array.from({length: 100}, (_, index) => ({
        entry: {entity: 'Fact', id: `fact-${index}-${'x'.repeat(180)}`},
        state: 'contradicted' as const,
    }));
    const maxBytes = 4_096;
    const group = new MemoryToolGroup({
        recall: () => Promise.resolve({hits: [], lifecycleMarkers}),
    } as unknown as MemoryService, {
        ...memoryTestConfig(),
        mcpToolResultMaxBytes: maxBytes,
    } as AppConfig);

    const output = await group.recall({
        query: 'bounded lifecycle',
        includeRelations: false,
        includeContract: false,
    }, {
        origin: {kind: 'agent', agentName: 'assistant'},
        agentName: 'assistant',
    } as McpToolContext);

    assert.ok(Buffer.byteLength(JSON.stringify(output), 'utf8') <= maxBytes);
    assert.equal(output.lifecycleMarkerCount, lifecycleMarkers.length);
    assert.ok(output.lifecycleMarkers.length < lifecycleMarkers.length);
    assert.equal(
        output.omitted?.lifecycleMarkers,
        lifecycleMarkers.length - output.lifecycleMarkers.length,
    );
});

void test('remember is open structurally and has no row-level visibility selector', () => {
    const remember = metadata('remember');
    const parsed = remember.input.parse({
        candidates: [{
            ref: 'subject',
            entity: 'EntityThatComesFromTheActiveCatalog',
            data: {open: true},
        }],
    }) as Readonly<Record<string, unknown>>;

    assert.equal(remember.annotations?.readOnlyHint, false);
    assert.equal(remember.effect, 'mutation');
    assert.equal(remember.idempotent, true);
    assert.equal(remember.approvalFloor, 'none');
    assert.deepEqual(remember.surfaces, ['agent', 'workflow']);
    assert.ok(remember.output);
    assert.equal('visibility' in parsed, false);
    assert.deepEqual(parsed.candidates, [{
        ref: 'subject',
        entity: 'EntityThatComesFromTheActiveCatalog',
        data: {open: true},
        relations: [],
    }]);
    assert.equal(remember.input.safeParse({candidates: []}).success, false);
    assert.equal(remember.input.safeParse({
        candidates: [{ref: 'subject', entity: 'Note', data: {body: 'x'}}],
        visibility: 'team',
    }).success, false);
    assert.equal(remember.input.safeParse({
        candidates: [{ref: 'subject', entity: 'Note', data: {body: 'x'}}],
    }).success, true);
    assert.equal(remember.input.safeParse({
        candidates: [{ref: 'subject', entity: 'Note', data: {body: 'x'}}],
        reason: 'unused rationale',
    }).success, false);
});

void test('remember and correct never request human approval', () => {
    assert.equal(metadata('remember').approval, undefined);
    assert.equal(metadata('remember').approvalFloor, 'none');
    assert.equal(metadata('correct').approval, undefined);
    assert.equal(metadata('correct').approvalFloor, 'none');
});

void test('confirm accepts only an exact proposed-memory coordinate', () => {
    const confirm = metadata('confirm');

    assert.equal(confirm.annotations?.readOnlyHint, false);
    assert.equal(confirm.effect, 'mutation');
    assert.equal(confirm.idempotent, false);
    assert.equal(confirm.approvalFloor, 'none');
    assert.deepEqual(confirm.surfaces, ['agent']);
    assert.equal(confirm.input.safeParse({
        entity: 'OperatingRule',
        id: 'rule-1',
        expectedVersion: 3,
    }).success, true);
    assert.equal(confirm.input.safeParse({
        entity: 'Fact',
        id: 'fact-1',
        expectedVersion: 3,
    }).success, false);
    assert.equal(confirm.input.safeParse({
        entity: 'Preference',
        id: 'preference-1',
        expectedVersion: 0,
    }).success, false);
});

void test('correct requires optimistic concurrency and an explicit correction semantic', () => {
    const correct = metadata('correct');

    assert.equal(correct.annotations?.readOnlyHint, false);
    assert.equal(correct.effect, 'mutation');
    assert.equal(correct.idempotent, false);
    assert.equal(correct.approvalFloor, 'none');
    assert.deepEqual(correct.surfaces, ['agent']);
    assert.ok(correct.output);
    assert.equal(correct.input.safeParse({
        entity: 'Note',
        id: 'note-1',
        expectedVersion: 3,
        data: {body: 'corrected'},
        reason: 'wrong',
        visibility: 'team',
    }).success, false);
    assert.equal(correct.input.safeParse({
        entity: 'Note',
        id: 'note-1',
        expectedVersion: 3,
        data: {body: 'corrected'},
        reason: 'wrong',
        relations: [{
            relation: 'relatesTo',
            direction: 'out',
            target: {candidateRef: 'spoofed'},
        }],
    }).success, false);
    assert.equal(correct.input.safeParse({
        entity: 'Note',
        id: 'note-1',
        data: {body: 'corrected'},
        reason: 'wrong',
    }).success, false);
    assert.equal(correct.input.safeParse({
        entity: 'Note',
        id: 'note-1',
        expectedVersion: 3,
        data: {body: 'corrected'},
    }).success, false);
    assert.equal(correct.input.safeParse({
        entity: 'Note',
        id: 'note-1',
        expectedVersion: 3,
        data: {body: 'corrected'},
        reason: 'changed',
    }).success, true);
    assert.equal(correct.input.safeParse({
        entity: 'Note',
        id: 'note-1',
        expectedVersion: 3,
        data: {body: 'corrected'},
        reason: 'wrong',
    }).success, true);
    assert.equal(correct.input.safeParse({
        entity: 'Note',
        id: 'note-1',
        expectedVersion: 3,
        data: {body: 'corrected'},
        reason: 'changed',
        supersede: true,
    }).success, false);
});

void test('forget is an agent-only non-idempotent mutation with an exact output', () => {
    const forget = metadata('forget');

    assert.equal(forget.effect, 'mutation');
    assert.equal(forget.idempotent, false);
    assert.equal(forget.approvalFloor, 'none');
    assert.deepEqual(forget.surfaces, ['agent']);
    assert.ok(forget.output);
});

void test('facade tools retain memory payloads with field redaction', () => {
    for (const method of ['recall', 'remember', 'confirm', 'correct', 'forget'] as const) {
        assert.equal('audit' in metadata(method), false);
    }
    assert.deepEqual(metadata('remember').redaction?.input, ['candidates']);
    assert.deepEqual(metadata('correct').redaction?.input, ['id', 'data', 'relations.*.data']);

    const privateId = 'MEMORY-CORRECT-ID-SENTINEL-DO-NOT-LOG';
    const redacted = redactToolPayload({
        entity: 'Note',
        id: privateId,
        data: {body: 'updated'},
    }, metadata('correct').redaction?.input);
    assert.deepEqual(redacted, {
        entity: 'Note',
        id: REDACTED_VALUE,
        data: REDACTED_VALUE,
    });
    assert.doesNotMatch(JSON.stringify(redacted), new RegExp(privateId, 'u'));
});
