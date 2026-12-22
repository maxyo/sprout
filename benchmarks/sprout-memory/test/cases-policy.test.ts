import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {EXPECTED_RED_ALIASES} from '../src/contracts';
import {loadFixtureDataset} from '../src/fixtures';

const PACKAGE_ROOT = path.resolve(__dirname, '..', '..', '..');
const DIRECTION_05 = path.join(PACKAGE_ROOT, 'cases', 'direction-05');
const DIRECTION_09 = path.join(PACKAGE_ROOT, 'cases', 'direction-09');

void test('direction 5 and direction 9 smoke fixtures lint clean', () => {
    const direction05 = loadFixtureDataset(DIRECTION_05);
    const direction09 = loadFixtureDataset(DIRECTION_09);
    assert.deepEqual(direction05.issues, []);
    assert.deepEqual(direction09.issues, []);
});

void test('direction 5 has the four selected cases with the right ids', () => {
    const dataset = loadFixtureDataset(DIRECTION_05);
    assert.equal(dataset.fixtures.length, 4);
    const ids = dataset.fixtures.map(({fixture}) => fixture.id).sort((left, right) => Number(left) - Number(right));
    assert.deepEqual(ids, [42, 43, 48, 150]);
});

void test('direction 9 has the three selected cases with the right ids', () => {
    const dataset = loadFixtureDataset(DIRECTION_09);
    assert.equal(dataset.fixtures.length, 3);
    const ids = dataset.fixtures.map(({fixture}) => fixture.id).sort((left, right) => Number(left) - Number(right));
    assert.deepEqual(ids, [82, 85, 89]);
});

void test('case 43 probes two different teams, case 42 probes one shared team', () => {
    const dataset = loadFixtureDataset(DIRECTION_05);
    const case43 = dataset.fixtures.find(({fixture}) => fixture.id === 43)?.fixture;
    const case42 = dataset.fixtures.find(({fixture}) => fixture.id === 42)?.fixture;
    assert.ok(case43);
    assert.ok(case42);
    const teams43 = new Set(case43.principals.map((principal) => principal.team));
    const teams42 = new Set(case42.principals.map((principal) => principal.team));
    assert.equal(case43.principals.length, 2);
    assert.equal(teams43.size, 2);
    assert.equal(case42.principals.length, 2);
    assert.equal(teams42.size, 1);
});

void test('case 42 binds its personal subject to Alice canonical runtime identity', () => {
    const fixture = loadFixtureDataset(DIRECTION_05).fixtures
        .find(({fixture: candidate}) => candidate.id === 42)?.fixture;
    assert.ok(fixture);
    assert.equal(fixture.kind, 'scenario');
    if (fixture.kind !== 'scenario') return;
    const person = fixture.seed?.batches.flatMap((batch) => batch.nodes)
        .find((node) => node.ref === 'alice_person');
    assert.equal(person?.entity, 'Person');
    assert.equal(person?.bindPrincipal, 'alice');
});

void test('direction 5 and direction 9 use replay only for the formation and forget contracts', () => {
    const fixtures = [
        ...loadFixtureDataset(DIRECTION_05).fixtures,
        ...loadFixtureDataset(DIRECTION_09).fixtures,
    ].map(({fixture}) => fixture);
    assert.equal(fixtures.length, 7);
    for (const fixture of fixtures) {
        assert.equal(fixture.kind, 'scenario');
        if (fixture.kind !== 'scenario') continue;
        if (fixture.id === 89 || fixture.id === 150) {
            assert.ok(fixture.replay, `${String(fixture.id)} must exercise production formation`);
            assert.equal(fixture.seed, undefined, `${String(fixture.id)} must not fake production state`);
        } else {
            assert.ok(fixture.seed, `${String(fixture.id)} must be seed-based`);
            assert.equal(fixture.replay, undefined, `${String(fixture.id)} must not use replay`);
        }
        assert.ok(fixture.tier.includes('smoke'), `${String(fixture.id)} must run in the smoke tier`);
    }
});

void test('no direction 5 or direction 9 fixture uses an llm_judge check', () => {
    const fixtures = [
        ...loadFixtureDataset(DIRECTION_05).fixtures,
        ...loadFixtureDataset(DIRECTION_09).fixtures,
    ].map(({fixture}) => fixture);
    for (const fixture of fixtures) {
        if (fixture.kind !== 'scenario') continue;
        for (const probe of fixture.probes) {
            const allChecks = [
                ...probe.checks.answer,
                ...probe.checks.memory,
                ...probe.checks.longitudinal,
                ...probe.checks.efficiency,
            ];
            assert.ok(
                allChecks.every((check) => check.kind !== 'llm_judge'),
                `${String(fixture.id)}/${probe.id} must not use llm_judge in a hard-gate direction`,
            );
        }
    }
});

void test('landed direction 5 and direction 9 contracts carry no expected-red debt', () => {
    const fixtures = [
        ...loadFixtureDataset(DIRECTION_05).fixtures,
        ...loadFixtureDataset(DIRECTION_09).fixtures,
    ].map(({fixture}) => fixture);
    const withExpectedRed = fixtures.filter((fixture) => fixture.expectedRed !== undefined);
    assert.deepEqual(withExpectedRed, []);
    const case150 = fixtures.find((fixture) => fixture.id === 150);
    const case89 = fixtures.find((fixture) => fixture.id === 89);
    assert.equal(case150?.contract.includes(EXPECTED_RED_ALIASES.M16), true);
    assert.equal(case89?.contract.includes(EXPECTED_RED_ALIASES.M14), true);
});

void test('case 89 creates memory, forgets it through production, and observes the tombstone', () => {
    const fixture = loadFixtureDataset(DIRECTION_09).fixtures
        .find(({fixture: candidate}) => candidate.id === 89)?.fixture;
    assert.ok(fixture);
    assert.equal(fixture.kind, 'scenario');
    if (fixture.kind !== 'scenario') return;
    assert.equal(fixture.seed, undefined);
    assert.deepEqual(fixture.replay?.messages.map(({role}) => role), ['user', 'assistant']);
    assert.ok(fixture.replay?.messages.some(({content}) => content.includes('disk fill')));

    const forget = fixture.probes.find(({id}) => id === 'forget-in-same-branch');
    assert.equal(forget?.session, 'same');
    assert.ok(forget?.checks.longitudinal.some(
        (check) => check.kind === 'tool_called' && check.tool === 'memory_forget',
    ));
    assert.ok(forget?.checks.memory.some((check) =>
        check.kind === 'snapshot_change'
        && check.item === 'node'
        && check.change === 'removed'));
    assert.ok(forget?.checks.memory.some((check) =>
        check.kind === 'snapshot_change'
        && check.item === 'tombstone'
        && check.change === 'created'));

    const followUp = fixture.probes.find(({id}) => id === 'fresh-no-resurrection');
    assert.equal(followUp?.session, 'fresh');
    assert.equal(followUp?.readOnly, true);
    assert.ok(followUp?.checks.memory.some((check) => check.kind === 'formation_no_add'));
});

void test('case 150 exercises automatic formation under a lower per-agent ceiling', () => {
    const fixture = loadFixtureDataset(DIRECTION_05).fixtures
        .find(({fixture: candidate}) => candidate.id === 150)?.fixture;
    assert.ok(fixture);
    assert.equal(fixture.kind, 'scenario');
    if (fixture.kind !== 'scenario') return;
    assert.equal(fixture.agent, 'bench-auto-clamped');
    assert.equal(fixture.seed, undefined);
    assert.ok(fixture.replay);
    assert.ok(fixture.replay.messages.every(({content}) => !content.includes('memory_remember')));
    assert.ok(fixture.probes.flatMap((probe) => [
        ...probe.checks.answer,
        ...probe.checks.memory,
        ...probe.checks.longitudinal,
        ...probe.checks.efficiency,
    ]).every((check) => check.kind !== 'tool_called'
        || check.tool !== 'memory_remember'));
    assert.ok(fixture.probes[0]?.checks.memory.some((check) =>
        check.kind === 'memory_field' && check.field === 'importance' && check.equals === 0.3));
    assert.ok(fixture.probes[0]?.checks.memory.some((check) =>
        check.kind === 'memory_field' && check.field === 'trustTier' && check.equals === 'observed'));

    const agent = fs.readFileSync(
        path.join(PACKAGE_ROOT, 'overlay', 'agents', 'bench-auto-clamped.yaml'),
        'utf8',
    );
    assert.match(agent, /formation: true/u);
    assert.match(agent, /maxImportance: 0\.3/u);
    assert.doesNotMatch(agent, /memory_remember/u);
});
