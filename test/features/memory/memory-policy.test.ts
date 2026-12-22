import assert from 'node:assert/strict';
import {test} from 'node:test';
import {parseAgentConfigs} from '../../../src/features/agent-configs/schemas/agent-config.schema';
import {
    MISSING_MEMORY_POLICY,
    resolveMemoryAccessPolicy,
} from '../../../src/features/memory/memory-policy';
import {
    assertMemoryForgettable,
    assertMemoryReadable,
    assertMemoryWritable,
} from '../../../src/features/memory/memory-access';
import {MemoryAccessDeniedError} from '../../../src/features/memory/memory.contracts';
import {permitsAutomaticMemoryFormation} from '../../../src/features/memory/formation/memory-formation-policy';
import {allowedRelations} from '../../../src/features/memory/retrieval/memory-read-policy';
import type {
    MemoryEntityDefinition,
    MemoryRelationDefinition,
} from '../../../src/features/memory/memory-graph-schema';

function agentWithMemory(memory: unknown): Record<string, unknown> {
    return {
        schemaVersion: 2,
        name: 'probe',
        identity: {description: 'probe', task: 'probe'},
        runtime: {mode: 'direct'},
        ...(memory === undefined ? {} : {memory}),
    };
}

void test('an agent without a memory block is denied every memory capability', () => {
    assert.deepEqual(resolveMemoryAccessPolicy(undefined), MISSING_MEMORY_POLICY);
});

void test('memory access is expressed as capabilities rather than scopes', () => {
    const [parsed] = parseAgentConfigs([agentWithMemory({
        read: true,
        write: true,
        forget: true,
    })]);
    assert.equal(parsed.memory?.read, true);
    assert.equal(parsed.memory?.write, true);
    assert.equal(parsed.memory?.forget, true);
    assert.equal(parsed.memory?.maxImportance, 1);
    assert.throws(
        () => parseAgentConfigs([agentWithMemory({read: ['user'], write: false})]),
        /boolean/u,
    );
});

void test('memory importance authority defaults to one and rejects invalid bounds', () => {
    const [defaulted] = parseAgentConfigs([agentWithMemory({read: true})]);
    assert.equal(defaulted.memory?.maxImportance, 1);

    const [bounded] = parseAgentConfigs([agentWithMemory({
        read: true,
        write: true,
        maxImportance: 0.7,
    })]);
    assert.equal(resolveMemoryAccessPolicy(bounded.memory).maxImportance, 0.7);

    for (const maxImportance of [-0.01, 1.01]) {
        assert.throws(
            () => parseAgentConfigs([agentWithMemory({read: true, maxImportance})]),
            /maxImportance/u,
        );
    }
});

void test('write must be readable and forget must be writable', () => {
    assert.throws(
        () => parseAgentConfigs([agentWithMemory({
            read: true,
            write: false,
            forget: true,
        })]),
        /requires memory.write=true/u,
    );
    assert.throws(
        () => parseAgentConfigs([agentWithMemory({read: false, write: true})]),
        /requires memory.read=true/u,
    );
});

void test('automatic formation requires a write grant', () => {
    assert.throws(
        () => parseAgentConfigs([agentWithMemory({
            read: true,
            write: false,
            formation: true,
        })]),
        /memory.write=true/u,
    );
    assert.equal(permitsAutomaticMemoryFormation({
        read: true,
        write: true,
        forget: true,
        formation: true,
        maxImportance: 1,
    }), true);
});

void test('memory preparation keeps bounded standing and topical projections', () => {
    const [parsed] = parseAgentConfigs([{
        ...agentWithMemory({
            read: true,
            write: false,
            entities: ['Fact', 'Decision'],
            preparation: {
                query: {source: 'currentMessage'},
                standing: {detail: 'summary', entities: ['Decision']},
                topical: {detail: 'title', entities: ['Fact']},
            },
        }),
        tools: ['memory_recall'],
    }]);
    assert.deepEqual(parsed.memory?.preparation, {
        query: {source: 'currentMessage'},
        standing: {
            detail: 'summary',
            entities: ['Decision'],
            limit: 25,
            maxBytes: 2_048,
        },
        topical: {
            detail: 'title',
            entities: ['Fact'],
            limit: 25,
            maxBytes: 4_096,
        },
    });
});

void test('entity allowlists remain independent from team ownership', () => {
    const [parsed] = parseAgentConfigs([agentWithMemory({
        read: true,
        write: true,
        entities: ['Note', 'Person'],
    })]);
    assert.deepEqual(resolveMemoryAccessPolicy(parsed.memory).entities, ['Note', 'Person']);
});

void test('a canonical team is required even when policy grants memory', () => {
    const policy = resolveMemoryAccessPolicy({read: true, write: true, maxImportance: 1});
    assertMemoryReadable({agentName: 'assistant', teamId: 'T1'}, policy);
    assertMemoryWritable({agentName: 'assistant', teamId: 'T1'}, policy);
    assert.throws(
        () => assertMemoryWritable({agentName: 'assistant'}, policy),
        MemoryAccessDeniedError,
    );
});

void test('write and forget grants are enforced inside the selected team graph', () => {
    const context = {agentName: 'assistant', teamId: 'T1'};
    const readOnly = resolveMemoryAccessPolicy({read: true, write: false, maxImportance: 1});
    assert.throws(() => assertMemoryWritable(context, readOnly), MemoryAccessDeniedError);

    const writeOnly = resolveMemoryAccessPolicy({
        read: true,
        write: true,
        forget: false,
        maxImportance: 1,
    });
    assertMemoryWritable(context, writeOnly);
    assert.throws(
        () => assertMemoryForgettable(context, writeOnly),
        MemoryAccessDeniedError,
    );
});

void test('excluding an entity kind takes its relations with it', () => {
    const entities = new Map<string, MemoryEntityDefinition>([
        ['Person', {name: 'Person'} as MemoryEntityDefinition],
        ['Project', {name: 'Project'} as MemoryEntityDefinition],
    ]);
    const relations = new Map<string, MemoryRelationDefinition>([
        ['worksOn', {
            name: 'worksOn',
            from: ['Person'],
            to: ['Project'],
        } as unknown as MemoryRelationDefinition],
        ['noteAbout', {
            name: 'noteAbout',
            from: ['Note'],
            to: ['Project'],
        } as unknown as MemoryRelationDefinition],
    ]);
    assert.deepEqual([...allowedRelations(relations, entities).keys()], ['worksOn']);
});
