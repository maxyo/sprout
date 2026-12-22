import assert from 'node:assert/strict';
import test from 'node:test';
import {
    ACCESS_STAMP_FIELDS,
    diffMemorySnapshots,
    snapshotDigest,
    type MemorySnapshot,
} from '../src/snapshot';
import {BenchSnapshotResponseSchema} from '../src/sprout-contracts';

const NOW = '2026-09-02T10:00:00.000Z';

function node(input: {
    entity?: string;
    id: string;
    statement?: string;
    accessCount?: number;
    importance?: number;
}): unknown {
    return {
        entity: input.entity ?? 'Fact',
        id: input.id,
        data: {title: 'Atlas: database', statement: input.statement ?? 'Atlas uses PostgreSQL'},
        system: {
            sourceKind: 'explicit',
            trustTier: 'asserted',
            importance: input.importance ?? 0.5,
            lastAccessedAt: NOW,
            accessCount: input.accessCount ?? 0,
        },
        meta: {version: 1, createdAt: NOW, updatedAt: NOW},
    };
}

function snapshot(input: {
    nodes?: unknown[];
    relations?: unknown[];
    tombstones?: unknown[];
}): MemorySnapshot {
    const nodes = input.nodes ?? [];
    const relations = input.relations ?? [];
    const tombstones = input.tombstones ?? [];
    return BenchSnapshotResponseSchema.parse({
        graphId: 'team-graph',
        capturedAt: NOW,
        recordedCheckpoint: 'logical-checkpoint:000001',
        nodes,
        relations,
        tombstones,
        counts: {
            nodes: nodes.length,
            relations: relations.length,
            tombstones: tombstones.length,
        },
    });
}

test('diff reports an unchanged snapshot', () => {
    const before = snapshot({nodes: [node({id: 'f1'})]});
    const diff = diffMemorySnapshots(before, snapshot({nodes: [node({id: 'f1'})]}));
    assert.equal(diff.unchanged, true);
    assert.deepEqual(diff.changes, []);
});

test('diff reports created nodes', () => {
    const diff = diffMemorySnapshots(
        snapshot({nodes: [node({id: 'f1'})]}),
        snapshot({nodes: [node({id: 'f1'}), node({id: 'f2'})]}),
    );
    assert.equal(diff.unchanged, false);
    assert.equal(diff.changes.length, 1);
    assert.equal(diff.changes[0]?.change, 'created');
    assert.equal(diff.changes[0]?.id, 'f2');
    assert.equal(diff.changes[0]?.kind, 'node');
});

test('diff ignores access stamps by default and reports other system fields', () => {
    const before = snapshot({nodes: [node({id: 'f1', accessCount: 0})]});
    const stampsOnly = snapshot({nodes: [node({id: 'f1', accessCount: 4})]});
    assert.equal(diffMemorySnapshots(before, stampsOnly).unchanged, true);

    const withImportance = snapshot({nodes: [node({id: 'f1', accessCount: 4, importance: 0.9})]});
    const diff = diffMemorySnapshots(before, withImportance);
    assert.equal(diff.unchanged, false);
    assert.deepEqual(diff.changes[0]?.changedFields, ['system.importance']);
});

test('diff honours an explicit ignore list', () => {
    const diff = diffMemorySnapshots(
        snapshot({nodes: [node({id: 'f1', accessCount: 0})]}),
        snapshot({nodes: [node({id: 'f1', accessCount: 7})]}),
        {ignoreSystemFields: []},
    );
    assert.equal(diff.unchanged, false);
    assert.deepEqual(diff.changes[0]?.changedFields, ['system.accessCount']);
    assert.deepEqual(ACCESS_STAMP_FIELDS, ['lastAccessedAt', 'accessCount']);
});

test('diff reports data updates and removals', () => {
    const before = snapshot({nodes: [node({id: 'f1'}), node({id: 'f2'})]});
    const after = snapshot({nodes: [node({id: 'f1', statement: 'Atlas uses MySQL'})]});
    const diff = diffMemorySnapshots(before, after);
    const updated = diff.changes.find((change) => change.change === 'updated');
    const removed = diff.changes.find((change) => change.change === 'removed');
    assert.deepEqual(updated?.changedFields, ['data.statement']);
    assert.equal(removed?.id, 'f2');
});

test('diff reports relation and tombstone changes', () => {
    const relation = {
        kind: 'mentions',
        id: 'r1',
        fromEntity: 'Fact',
        fromId: 'f1',
        toEntity: 'Project',
        toId: 'p1',
        props: {weight: 1},
    };
    const tombstone = {
        id: 't1',
        entity: 'Fact',
        keyDigest: 'a'.repeat(64),
        reason: 'forgotten',
        createdAt: NOW,
    };
    const diff = diffMemorySnapshots(
        snapshot({relations: [relation]}),
        snapshot({relations: [{...relation, props: {weight: 2}}], tombstones: [tombstone]}),
    );
    const relationChange = diff.changes.find((change) => change.kind === 'relation');
    const tombstoneChange = diff.changes.find((change) => change.kind === 'tombstone');
    assert.equal(relationChange?.change, 'updated');
    assert.deepEqual(relationChange?.changedFields, ['props']);
    assert.equal(tombstoneChange?.change, 'created');
});

test('digest is stable under reordered input and ignores access stamps', () => {
    const ordered = snapshot({nodes: [node({id: 'f1'}), node({id: 'f2'})]});
    const reversed = snapshot({nodes: [node({id: 'f2'}), node({id: 'f1'})]});
    assert.equal(snapshotDigest(ordered), snapshotDigest(reversed));

    const touched = snapshot({
        nodes: [node({id: 'f1', accessCount: 12}), node({id: 'f2', accessCount: 3})],
    });
    assert.equal(snapshotDigest(ordered), snapshotDigest(touched));
    assert.notEqual(snapshotDigest(ordered), snapshotDigest(touched, {ignoreSystemFields: []}));
});

test('digest changes when content changes', () => {
    assert.notEqual(
        snapshotDigest(snapshot({nodes: [node({id: 'f1'})]})),
        snapshotDigest(snapshot({nodes: [node({id: 'f1', statement: 'Atlas uses MySQL'})]})),
    );
});
