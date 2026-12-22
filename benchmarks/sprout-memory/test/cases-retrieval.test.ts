import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {loadFixtureDataset} from '../src/fixtures';

const PACKAGE_ROOT = path.resolve(__dirname, '..', '..', '..');
const DIRECTION_02 = path.join(PACKAGE_ROOT, 'cases', 'direction-02');
const DIRECTION_03 = path.join(PACKAGE_ROOT, 'cases', 'direction-03');

void test('direction 2 and direction 3 smoke fixtures lint clean', () => {
    const direction02 = loadFixtureDataset(DIRECTION_02);
    const direction03 = loadFixtureDataset(DIRECTION_03);
    assert.deepEqual(direction02.issues, []);
    assert.deepEqual(direction03.issues, []);
});

void test('direction 2 has the five selected cases with the right ids', () => {
    const dataset = loadFixtureDataset(DIRECTION_02);
    assert.equal(dataset.fixtures.length, 5);
    const ids = dataset.fixtures.map(({fixture}) => fixture.id).sort((left, right) => Number(left) - Number(right));
    assert.deepEqual(ids, [11, 13, 16, 17, 113]);
});

void test('direction 3 has the five selected cases with the right ids', () => {
    const dataset = loadFixtureDataset(DIRECTION_03);
    assert.equal(dataset.fixtures.length, 5);
    const ids = dataset.fixtures.map(({fixture}) => fixture.id).sort((left, right) => Number(left) - Number(right));
    assert.deepEqual(ids, [27, 28, 114, 116, 118]);
});

void test('direction 2 and direction 3 fixtures use the intended setup, agent and profiles', () => {
    const direction02 = loadFixtureDataset(DIRECTION_02).fixtures.map(({fixture}) => fixture);
    const direction03 = loadFixtureDataset(DIRECTION_03).fixtures.map(({fixture}) => fixture);
    for (const fixture of direction02) {
        assert.equal(fixture.kind, 'scenario');
        if (fixture.kind !== 'scenario') continue;
        assert.ok(fixture.seed, `${String(fixture.id)} must be seed-based`);
        assert.equal(fixture.replay, undefined, `${String(fixture.id)} must not use replay`);
        assert.ok(fixture.tier.includes('smoke'), `${String(fixture.id)} must run in the smoke tier`);
        assert.equal(fixture.agent, 'assistant', `${String(fixture.id)} must use the production assistant`);
        assert.deepEqual(
            [...fixture.profiles].sort(),
            ['fts', 'fts+vector'],
            `${String(fixture.id)} must run both retrieval profiles`,
        );
    }
    for (const fixture of direction03) {
        assert.equal(fixture.kind, 'scenario');
        if (fixture.kind !== 'scenario') continue;
        const formed = fixture.id === 114 || fixture.id === 116 || fixture.id === 118;
        assert.equal(
            fixture.replay !== undefined,
            formed,
            `${String(fixture.id)} setup must match its formed contract coverage`,
        );
        assert.equal(
            fixture.seed !== undefined,
            !formed,
            `${String(fixture.id)} setup must match its deterministic temporal coverage`,
        );
        assert.ok(fixture.tier.includes('smoke'), `${String(fixture.id)} must run in the smoke tier`);
        assert.equal(fixture.agent, 'assistant', `${String(fixture.id)} must use the production assistant`);
        assert.deepEqual([...fixture.profiles], ['fts'], `${String(fixture.id)} must run only the fts profile`);
    }
});

void test('every direction 2 case has the read-only probe invariant', () => {
    const fixtures = loadFixtureDataset(DIRECTION_02).fixtures.map(({fixture}) => fixture);
    for (const fixture of fixtures) {
        if (fixture.kind !== 'scenario') continue;
        for (const probe of fixture.probes) {
            const kinds = new Set(probe.checks.memory.map((check) => check.kind));
            assert.ok(
                kinds.has('memory_unchanged'),
                `${String(fixture.id)}/${probe.id} must assert memory_unchanged`,
            );
            assert.ok(
                kinds.has('formation_no_add'),
                `${String(fixture.id)}/${probe.id} must assert formation_no_add`,
            );
        }
    }
});

void test('every direction 3 case has the read-only probe invariant', () => {
    const fixtures = loadFixtureDataset(DIRECTION_03).fixtures.map(({fixture}) => fixture);
    for (const fixture of fixtures) {
        if (fixture.kind !== 'scenario') continue;
        for (const probe of fixture.probes) {
            const kinds = new Set(probe.checks.memory.map((check) => check.kind));
            assert.ok(
                kinds.has('memory_unchanged'),
                `${String(fixture.id)}/${probe.id} must assert memory_unchanged`,
            );
            assert.ok(
                kinds.has('formation_no_add'),
                `${String(fixture.id)}/${probe.id} must assert formation_no_add`,
            );
        }
    }
});

void test('retrieval cases (direction 2) carry retrieval_rank and memory_recalled for their target', () => {
    const fixtures = loadFixtureDataset(DIRECTION_02).fixtures.map(({fixture}) => fixture);
    for (const fixture of fixtures) {
        if (fixture.kind !== 'scenario') continue;
        for (const probe of fixture.probes) {
            const kinds = new Set(probe.checks.memory.map((check) => check.kind));
            assert.ok(
                kinds.has('retrieval_rank'),
                `${String(fixture.id)}/${probe.id} must assert retrieval_rank`,
            );
            assert.ok(
                kinds.has('memory_recalled'),
                `${String(fixture.id)}/${probe.id} must assert memory_recalled`,
            );
        }
    }
});

void test('case 17 carries the efficiency checks (memory_tool_calls, preparation_trace)', () => {
    const dataset = loadFixtureDataset(DIRECTION_02);
    const case17 = dataset.fixtures.find(({fixture}) => fixture.id === 17)?.fixture;
    assert.ok(case17);
    if (case17?.kind !== 'scenario') throw new Error('case 17 must be a scenario');
    assert.ok(case17.labels.includes('efficiency'));
    for (const probe of case17.probes) {
        const kinds = new Set(probe.checks.efficiency.map((check) => check.kind));
        assert.ok(kinds.has('memory_tool_calls'), 'case 17 must assert memory_tool_calls');
        assert.ok(kinds.has('preparation_trace'), 'case 17 must assert preparation_trace');
    }
});

void test('every direction 2 retrieval group has one target and at least three distractors sharing the same title', () => {
    const fixtures = loadFixtureDataset(DIRECTION_02).fixtures.map(({fixture}) => fixture);
    for (const fixture of fixtures) {
        if (fixture.kind !== 'scenario' || fixture.seed === undefined) continue;
        const nodes = fixture.seed.batches.flatMap((batch) => batch.nodes);
        const targets = nodes.filter((node) => node.fixtureRole === 'target');
        const distractors = nodes.filter((node) => node.fixtureRole === 'distractor');
        assert.equal(targets.length, 1, `${String(fixture.id)} must seed exactly one target`);
        assert.ok(
            distractors.length >= 3,
            `${String(fixture.id)} must seed at least three distractors`,
        );
        const targetTitle = targets[0]?.system.claimTitle;
        for (const distractor of distractors) {
            assert.equal(
                distractor.system.claimTitle,
                targetTitle,
                `${String(fixture.id)} distractor ${distractor.ref} must share the target's naming title`,
            );
        }
    }
});

void test('case 27 seeds the supersedes chain as lifecycle state plus a relation', () => {
    const dataset = loadFixtureDataset(DIRECTION_03);
    const case27 = dataset.fixtures.find(({fixture}) => fixture.id === 27)?.fixture;
    assert.ok(case27);
    if (case27?.kind !== 'scenario' || case27.seed === undefined) throw new Error('case 27 must be a seeded scenario');
    const nodes = case27.seed.batches.flatMap((batch) => batch.nodes);
    const relations = case27.seed.batches.flatMap((batch) => batch.relations);
    const oldRecord = nodes.find((node) => node.ref === 'runtimeOld');
    const newRecord = nodes.find((node) => node.ref === 'runtimeNew');
    assert.equal(oldRecord?.system.lifecycleState, 'superseded');
    assert.equal(newRecord?.system.lifecycleState, 'active');
    const supersedes = relations.find((relation) => relation.type === 'supersedes');
    assert.ok(supersedes, 'case 27 must seed an explicit supersedes relation');
    assert.equal(supersedes?.from, 'runtimeNew');
    assert.equal(supersedes?.to, 'runtimeOld');
});

void test('case 28 captures a recorded checkpoint before the rename and pins the second probe to it', () => {
    const dataset = loadFixtureDataset(DIRECTION_03);
    const case28 = dataset.fixtures.find(({fixture}) => fixture.id === 28)?.fixture;
    assert.ok(case28);
    if (case28?.kind !== 'scenario' || case28.seed === undefined) throw new Error('case 28 must be a seeded scenario');
    const firstBatch = case28.seed.batches[0];
    assert.equal(firstBatch?.captureRecordedCheckpointAs, 'preRename');
    const recordedProbe = case28.probes.find((probe) => probe.temporal?.recordedAsOf !== undefined);
    assert.ok(recordedProbe);
    assert.equal(recordedProbe?.temporal?.recordedAsOf?.ref, 'preRename');
});

void test('no seeded title in direction 2 or direction 3 leaks an expected answer', () => {
    const direction02 = loadFixtureDataset(DIRECTION_02);
    const direction03 = loadFixtureDataset(DIRECTION_03);
    assert.ok(direction02.issues.every((issue) => issue.code !== 'title_answer_leakage'));
    assert.ok(direction03.issues.every((issue) => issue.code !== 'title_answer_leakage'));
});

void test('the dataset digest is stable across two loads', () => {
    const first02 = loadFixtureDataset(DIRECTION_02).sha256;
    const second02 = loadFixtureDataset(DIRECTION_02).sha256;
    const first03 = loadFixtureDataset(DIRECTION_03).sha256;
    const second03 = loadFixtureDataset(DIRECTION_03).sha256;
    assert.equal(first02, second02);
    assert.equal(first03, second03);
    assert.notEqual(first02, first03);
});
