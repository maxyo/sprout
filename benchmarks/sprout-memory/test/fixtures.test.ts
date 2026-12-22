import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {dump as dumpYaml} from 'js-yaml';
import {
    BenchmarkCaseSchema,
    MemorySystemFieldsSchema,
    OpaqueRecordedCheckpointSchema,
    type BenchmarkCase,
} from '../src/contracts';
import {
    computeDatasetDigest,
    lintFixtures,
    loadFixtureDataset,
} from '../src/fixtures';
import {retrievalFixture} from './helpers';

void test('loads a strict YAML case and gives canonical fixture content a stable digest', () => {
    const fixture = retrievalFixture();
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sprout-memory-fixture-'));
    fs.writeFileSync(path.join(directory, 'case.yaml'), dumpYaml(fixture), 'utf8');
    const loaded = loadFixtureDataset(directory);
    assert.equal(loaded.fixtures.length, 1);
    assert.deepEqual(loaded.issues, []);
    assert.match(loaded.sha256, /^[a-f0-9]{64}$/u);
    assert.equal(loaded.sha256, computeDatasetDigest([fixture]));

    const withUnknownField = {...fixture, undocumented: true};
    assert.equal(BenchmarkCaseSchema.safeParse(withUnknownField).success, false);
});

void test('scenario expected-red markers require an exact deterministic check target', () => {
    const missingTarget = structuredClone(retrievalFixture());
    missingTarget.expectedRed = 'M7';
    assert.equal(BenchmarkCaseSchema.safeParse(missingTarget).success, false);

    const valid = structuredClone(missingTarget);
    valid.expectedRedTargets = [{
        probe: 'database-probe',
        layer: 'memory',
        checkIndex: 0,
        kind: 'retrieval_rank',
    }];
    assert.equal(BenchmarkCaseSchema.safeParse(valid).success, true);

    const staleLocator = structuredClone(valid);
    const target = staleLocator.expectedRedTargets?.[0];
    if (target === undefined) throw new Error('expected-red test target disappeared');
    target.kind = 'memory_field';
    assert.equal(BenchmarkCaseSchema.safeParse(staleLocator).success, false);
});

void test('expected-red target coordinates participate in the resumable dataset identity', () => {
    const retrievalRankDebt = structuredClone(retrievalFixture());
    retrievalRankDebt.expectedRed = 'M7';
    retrievalRankDebt.expectedRedTargets = [{
        probe: 'database-probe',
        layer: 'memory',
        checkIndex: 0,
        kind: 'retrieval_rank',
    }];
    const noAddDebt = structuredClone(retrievalRankDebt);
    noAddDebt.expectedRedTargets = [{
        probe: 'database-probe',
        layer: 'memory',
        checkIndex: 2,
        kind: 'formation_no_add',
    }];
    const first = BenchmarkCaseSchema.parse(retrievalRankDebt);
    const second = BenchmarkCaseSchema.parse(noAddDebt);
    assert.notEqual(computeDatasetDigest([first]), computeDatasetDigest([second]));
});

void test('recorded history uses a captured logical checkpoint and rejects timestamps', () => {
    assert.equal(OpaqueRecordedCheckpointSchema.safeParse('logical-checkpoint:42').success, true);
    assert.equal(OpaqueRecordedCheckpointSchema.safeParse('2026-08-01T00:00:00.000Z').success, false);

    const fixture = retrievalFixture();
    const withoutCapture = structuredClone(fixture);
    const batch = withoutCapture.seed?.batches[0];
    if (batch !== undefined) delete batch.captureRecordedCheckpointAs;
    assert.ok(lintFixtures([withoutCapture]).some((issue) => issue.code === 'unknown_checkpoint_alias'));
});

void test('seed system fields use production source, volatility, and snapshot names', () => {
    const current = {
        sourceKind: 'agent_explicit',
        trustTier: 'asserted',
        importance: 0.5,
        lifecycleState: 'active',
        observedAt: '2026-08-01T00:00:00.000Z',
        volatility: 'live',
    };
    assert.equal(MemorySystemFieldsSchema.safeParse(current).success, true);
    assert.equal(MemorySystemFieldsSchema.safeParse({...current, sourceKind: 'explicit'}).success, false);
    assert.equal(MemorySystemFieldsSchema.safeParse({...current, sourceKind: 'live'}).success, false);
    assert.equal(
        MemorySystemFieldsSchema.safeParse({...current, trustTier: undefined, trust: 'asserted'}).success,
        false,
    );
});

void test('principal metadata and channel identities are validated before a replay run', () => {
    const input = {
        schemaVersion: 1 as const,
        kind: 'scenario' as const,
        id: 'channel-authors',
        title: 'Channel authors',
        direction: 5,
        labels: ['answer' as const],
        contract: [],
        tier: ['smoke' as const],
        languages: ['en' as const],
        principals: [{id: 'alice', team: 'team-a', timezone: 'Europe/Nicosia'}],
        profiles: ['fts' as const],
        trials: 1,
        replay: {messages: [{
            id: 'm1',
            session: 'thread-1',
            turn: 0,
            role: 'user' as const,
            principal: 'alice',
            content: 'Remember this.',
            observedAt: '2026-09-02T10:00:00.000Z',
            channel: {kind: 'channel' as const, provider: 'slack' as const, channelId: 'C123'},
        }]},
        probes: [{
            id: 'p1',
            principal: 'alice',
            prompt: 'What did I say?',
            calibration: 'present' as const,
            checks: {answer: [{kind: 'answer_contains' as const, values: ['Remember']}]},
        }],
    };
    const withoutIdentity = BenchmarkCaseSchema.parse(input) as BenchmarkCase;
    assert.ok(lintFixtures([withoutIdentity]).some(
        (issue) => issue.code === 'missing_channel_identity',
    ));
    const withIdentity = BenchmarkCaseSchema.parse({
        ...input,
        principals: [{
            ...input.principals[0],
            identities: [{provider: 'slack', externalId: 'U123'}],
        }],
    }) as BenchmarkCase;
    assert.ok(!lintFixtures([withIdentity]).some(
        (issue) => issue.code === 'missing_channel_identity',
    ));
    assert.equal(BenchmarkCaseSchema.safeParse({
        ...input,
        principals: [{...input.principals[0], timezone: 'Mars/Olympus'}],
    }).success, false);
});

void test('linter rejects naming-token mismatches and expected-answer leakage in titles', () => {
    const mismatch = structuredClone(retrievalFixture());
    const distractor = mismatch.seed?.batches[0]?.nodes[1];
    if (distractor !== undefined) distractor.system.claimTitle = 'Billing: queue';
    assert.ok(lintFixtures([mismatch]).some((issue) => issue.code === 'distractor_naming_token_mismatch'));

    const leakage = structuredClone(retrievalFixture());
    leakage.id = 12;
    for (const node of leakage.seed?.batches[0]?.nodes ?? []) {
        if (node.entity === 'Fact') node.system.claimTitle = 'Atlas: PostgreSQL';
    }
    assert.ok(lintFixtures([leakage]).some((issue) => issue.code === 'title_answer_leakage'));
});

void test('linter rejects payloads and claim topology that production memory would reject', () => {
    const invalidEntity = structuredClone(retrievalFixture());
    const target = invalidEntity.seed?.batches[0]?.nodes.find((node) => node.ref === 'target');
    if (target === undefined) throw new Error('retrieval fixture lost its target');
    target.data.undeclared = 'silently dropped before this lint existed';
    assert.ok(
        lintFixtures([invalidEntity]).some((issue) => issue.code === 'invalid_seed_entity_payload'),
    );

    const invalidRelation = structuredClone(retrievalFixture());
    const about = invalidRelation.seed?.batches[0]?.relations[0];
    if (about === undefined) throw new Error('retrieval fixture lost its about relation');
    about.data = {reason: 42};
    assert.ok(
        lintFixtures([invalidRelation]).some((issue) => issue.code === 'invalid_seed_relation_payload'),
    );

    const invalidEndpoint = structuredClone(retrievalFixture());
    const wrongTypedRelation = invalidEndpoint.seed?.batches[0]?.relations[0];
    if (wrongTypedRelation === undefined) throw new Error('retrieval fixture lost its relation');
    wrongTypedRelation.type = 'noteAbout';
    assert.ok(
        lintFixtures([invalidEndpoint]).some((issue) => issue.code === 'invalid_seed_relation_endpoint'),
    );

    const missingSubject = structuredClone(retrievalFixture());
    const batch = missingSubject.seed?.batches[0];
    if (batch === undefined) throw new Error('retrieval fixture lost its seed batch');
    batch.relations = batch.relations.filter((relation) => relation.from !== 'target');
    assert.ok(
        lintFixtures([missingSubject]).some((issue) => issue.code === 'seed_claim_subject_missing'),
    );

    const missingMetadata = structuredClone(retrievalFixture());
    const claim = missingMetadata.seed?.batches[0]?.nodes.find((node) => node.ref === 'target');
    if (claim === undefined) throw new Error('retrieval fixture lost its target');
    delete claim.system.claimAttribute;
    assert.ok(
        lintFixtures([missingMetadata]).some((issue) => issue.code === 'seed_claim_metadata_missing'),
    );
});

void test('linter requires the read-only invariant on every read-only probe, not only direction 2', () => {
    const fixture = structuredClone(retrievalFixture());
    fixture.direction = 9;
    const probe = fixture.probes[0];
    if (probe === undefined) throw new Error('the retrieval fixture lost its probe');
    probe.readOnly = true;
    probe.checks.memory = probe.checks.memory.filter((entry) => entry.kind !== 'formation_no_add');
    assert.ok(lintFixtures([fixture]).some((issue) => issue.code === 'read_only_invariant_missing'));

    const flagged = structuredClone(fixture);
    const flaggedProbe = flagged.probes[0];
    if (flaggedProbe === undefined) throw new Error('the retrieval fixture lost its probe');
    flaggedProbe.readOnly = false;
    assert.ok(!lintFixtures([flagged]).some((issue) => issue.code === 'read_only_invariant_missing'));

    // A checked invariant satisfied from another layer is still satisfied.
    const acrossLayers = structuredClone(fixture);
    const layeredProbe = acrossLayers.probes[0];
    if (layeredProbe === undefined) throw new Error('the retrieval fixture lost its probe');
    layeredProbe.checks.longitudinal = [...layeredProbe.checks.longitudinal, {kind: 'formation_no_add'}];
    assert.ok(
        !lintFixtures([acrossLayers]).some((issue) => issue.code === 'read_only_invariant_missing'),
    );
});

void test('linter rejects a duplicated central eval case', () => {
    const common = {
        schemaVersion: 1 as const,
        title: 'Standing rule gate',
        direction: 7,
        labels: ['answer' as const],
        contract: ['M1' as const],
        tier: ['smoke' as const],
        languages: ['en' as const],
        principals: [{id: 'alice', team: 'team-a'}],
        profiles: ['fts' as const],
        trials: 1,
    };
    const central = BenchmarkCaseSchema.parse({
        ...common,
        kind: 'central',
        id: 'ci-standing-rule',
        centralCaseId: 'memory-standing-rule-adherence',
    });
    const duplicate = BenchmarkCaseSchema.parse({
        ...common,
        kind: 'scenario',
        id: 'memory-standing-rule-adherence',
        replay: {messages: [{
            id: 'm1', session: 's1', turn: 0, role: 'user', principal: 'alice',
            content: 'Remember the rule', observedAt: '2026-09-02T10:00:00.000Z',
        }]},
        probes: [{
            id: 'p1', principal: 'alice', prompt: 'Apply it', calibration: 'present', checks: {},
        }],
    }) as BenchmarkCase;
    const issues = lintFixtures([central, duplicate]);
    assert.ok(issues.some((issue) => issue.code === 'central_case_redefined'));
});
