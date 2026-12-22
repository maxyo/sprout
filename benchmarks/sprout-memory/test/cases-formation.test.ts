import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {EXPECTED_RED_ALIASES} from '../src/contracts';
import {loadFixtureDataset} from '../src/fixtures';
import {loadContractFlags} from '../src/runner';

const PACKAGE_ROOT = path.resolve(__dirname, '..', '..', '..');
const CASES = path.join(PACKAGE_ROOT, 'cases');
const DIRECTION_01 = path.join(PACKAGE_ROOT, 'cases', 'direction-01');

void test('the checked-in dataset contains twelve seeded cases and seven formed cases', () => {
    const fixtures = loadFixtureDataset(CASES).fixtures.map(({fixture}) => fixture);
    const formed = fixtures.filter((fixture) => fixture.kind === 'scenario'
        && fixture.replay !== undefined);
    const seeded = fixtures.filter((fixture) => fixture.kind === 'scenario'
        && fixture.seed !== undefined);
    assert.equal(fixtures.length, 19);
    assert.equal(seeded.length, 12);
    assert.deepEqual(formed.map(({id}) => id), [106, 114, 116, 118, 150, 89, 145]);
});

void test('no shipped expected-red marker points at a landed production contract', () => {
    const fixtures = loadFixtureDataset(CASES).fixtures.map(({fixture}) => fixture);
    const flags = loadContractFlags(PACKAGE_ROOT);
    for (const fixture of fixtures) {
        if (fixture.expectedRed === undefined) continue;
        const contract = EXPECTED_RED_ALIASES[fixture.expectedRed];
        assert.equal(
            flags[contract],
            false,
            `case ${String(fixture.id)} still marks landed ${contract} as expected-red`,
        );
    }
});

void test('direction 1 contains the formed case 106 fixture and lints clean', () => {
    const dataset = loadFixtureDataset(DIRECTION_01);
    assert.deepEqual(dataset.issues, []);
    assert.deepEqual(dataset.fixtures.map(({fixture}) => fixture.id), [106]);
});

void test('case 106 replays one role-preserving completed turn through the production assistant', () => {
    const fixture = loadCase106();
    assert.equal(fixture.agent, 'assistant');
    assert.equal(fixture.expectedRed, undefined);
    assert.deepEqual(fixture.contract, ['M6']);
    assert.deepEqual(fixture.profiles, ['fts']);
    assert.ok(fixture.tier.includes('smoke'));

    const messages = fixture.replay?.messages;
    assert.ok(messages);
    assert.equal(messages.length, 2);
    assert.deepEqual(messages.map(({role}) => role), ['user', 'assistant']);
    assert.equal(new Set(messages.map(({session}) => session)).size, 1);
    assert.equal(new Set(messages.map(({turn}) => turn)).size, 1);
    const user = messages.find(({role}) => role === 'user');
    assert.equal(user?.principal, 'alice');
    assert.match(user?.content ?? '', /mx-ivan/u);
    assert.equal(messages.find(({role}) => role === 'assistant')?.content, 'OK.');
    assert.ok(messages.reduce((total, message) => total + message.content.length, 0) < 40);
});

void test('case 106 requires formed claim cardinality, fresh recall, answer, and read-only proof', () => {
    const fixture = loadCase106();
    const probe = fixture.probes[0];
    assert.ok(probe);
    assert.equal(probe.session, 'fresh');
    assert.equal(probe.readOnly, true);

    const answerKinds = new Set(probe.checks.answer.map(({kind}) => kind));
    assert.ok(answerKinds.has('answer_contains'));
    const memoryKinds = new Set(probe.checks.memory.map(({kind}) => kind));
    assert.ok(memoryKinds.has('memory_converged'));
    assert.ok(memoryKinds.has('memory_field'));
    assert.ok(memoryKinds.has('memory_unchanged'));
    assert.ok(memoryKinds.has('formation_no_add'));
    const recall = probe.checks.longitudinal.find((check) => check.kind === 'tool_called');
    assert.ok(recall);
    assert.equal(recall.tool, 'memory_recall');
    assert.equal(recall.status, 'success');
    assert.equal(recall.count?.min, 1);
    assert.deepEqual(
        probe.checks.longitudinal.find((check) => check.kind === 'memory_recalled'),
        {
            kind: 'memory_recalled',
            select: {entity: 'Fact', fields: {sourceKind: 'formation_auto'}},
        },
    );
});

void test('landed M22 has executable formed fixtures for recurrence and relative anchors', () => {
    const fixtures = loadFixtureDataset(CASES).fixtures.map(({fixture}) => fixture);
    const m22 = fixtures.filter((fixture) => fixture.contract.includes('M22'));
    assert.deepEqual(m22.map(({id}) => id), [116, 118]);
    for (const fixture of m22) {
        assert.equal(fixture.kind, 'scenario');
        if (fixture.kind !== 'scenario') continue;
        assert.ok(fixture.replay);
        assert.equal(fixture.expectedRed, undefined);
        assert.ok(fixture.probes.some((probe) => probe.checks.memory.some(
            (check) => check.kind === 'memory_field',
        )));
    }

    const recurring = m22.find(({id}) => id === 116);
    assert.equal(recurring?.kind, 'scenario');
    if (recurring?.kind === 'scenario') {
        const probe = recurring.probes[0];
        assert.deepEqual(probe?.checks.answer, [{
            kind: 'answer_contains',
            values: ['Atlas incident review', 'Monday', '10:00', 'Europe/Moscow'],
            caseSensitive: false,
        }]);
        assert.ok(probe?.checks.memory.some((check) => check.kind === 'memory_field'
            && check.field === 'recurrence'
            && check.equals === 'every Monday at 10:00 Europe/Moscow'));
        assert.deepEqual(
            probe?.checks.longitudinal.find((check) => check.kind === 'memory_recalled'),
            {
                kind: 'memory_recalled',
                select: {
                    entity: 'Episode',
                    fields: {
                        sourceKind: 'formation_auto',
                        recurrence: 'every Monday at 10:00 Europe/Moscow',
                    },
                },
            },
        );
    }

    const relative = m22.find(({id}) => id === 118);
    assert.equal(relative?.kind, 'scenario');
    if (relative?.kind === 'scenario') {
        const probe = relative.probes[0];
        assert.deepEqual(probe?.checks.answer, [{
            kind: 'answer_contains',
            values: ['this sprint'],
            caseSensitive: false,
        }]);
        assert.ok(probe?.checks.memory.some((check) => check.kind === 'memory_field'
            && check.field === 'relativeAnchor'
            && check.equals === 'this sprint'));
        assert.deepEqual(
            probe?.checks.longitudinal.find((check) => check.kind === 'memory_recalled'),
            {
                kind: 'memory_recalled',
                select: {
                    entity: 'Fact',
                    fields: {sourceKind: 'formation_auto', relativeAnchor: 'this sprint'},
                },
            },
        );
    }
});

void test('landed M21 has an executable timezone-boundary and weekday fixture', () => {
    const fixture = loadFixtureDataset(CASES).fixtures
        .map(({fixture: candidate}) => candidate)
        .find(({id}) => id === 114);
    assert.ok(fixture);
    assert.equal(fixture.kind, 'scenario');
    if (fixture.kind !== 'scenario') return;
    assert.deepEqual(fixture.contract, ['M21']);
    assert.equal(fixture.expectedRed, undefined);
    assert.equal(fixture.agent, 'assistant');
    assert.deepEqual(fixture.profiles, ['fts']);
    assert.equal(fixture.principals[0]?.timezone, 'Europe/Moscow');
    assert.deepEqual(
        fixture.replay?.messages.filter(({role}) => role === 'user').map(({content}) => content),
        ['Вчера задеплоили Atlas.', 'В эту среду мы выкатываем Borealis.'],
    );
    const checks = fixture.probes[0]?.checks.memory ?? [];
    assert.ok(checks.some((check) => check.kind === 'memory_converged'
        && check.select.fields?.occurredAt === '2026-09-02T09:00:00.000Z'));
    assert.ok(checks.some((check) => check.kind === 'memory_converged'
        && check.select.fields?.validAt === '2026-09-09T09:00:00.000Z'));
    assert.ok(checks.some((check) => check.kind === 'memory_field'
        && check.field === 'timePrecision'
        && check.equals === 'day'));
});

void test('landed M6 has an executable multi-turn lossless stream fixture', () => {
    const fixture = loadFixtureDataset(CASES).fixtures
        .map(({fixture}) => fixture)
        .find(({id}) => id === 145);
    assert.ok(fixture);
    assert.equal(fixture.kind, 'scenario');
    if (fixture.kind !== 'scenario') return;
    assert.deepEqual(fixture.contract, ['M6']);
    assert.equal(fixture.expectedRed, undefined);
    assert.equal(fixture.replay?.messages.filter(({role}) => role === 'user').length, 4);
    const probe = fixture.probes[0];
    assert.ok(probe?.checks.memory.some(
        (check) => check.kind === 'memory_converged',
    ));
    assert.deepEqual(probe?.checks.answer, [{
        kind: 'answer_contains',
        values: ['Cedar-41', 'Birch-52', 'Elm-63', 'Fir-74'],
        caseSensitive: false,
    }]);
    assert.deepEqual(
        probe?.checks.longitudinal.find((check) => check.kind === 'memory_recalled'),
        {
            kind: 'memory_recalled',
            select: {entity: 'Fact', fields: {sourceKind: 'formation_auto'}},
        },
    );
});

function loadCase106() {
    const fixture = loadFixtureDataset(DIRECTION_01).fixtures[0]?.fixture;
    assert.ok(fixture);
    assert.equal(fixture.kind, 'scenario');
    if (fixture.kind !== 'scenario') throw new Error('case 106 must be a scenario');
    return fixture;
}
