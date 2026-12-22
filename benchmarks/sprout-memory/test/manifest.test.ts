import assert from 'node:assert/strict';
import test from 'node:test';
import {classifyCaseOutcome, resultCountsAgainstGate} from '../src/classification';
import {
    buildRunManifest,
    contractFlagsFromActive,
    type RunManifestInput,
} from '../src/manifest';
import {manifest} from './helpers';

void test('fingerprint binds dataset, image, contract flags, models, and retrieval profile', () => {
    const baseline = manifest();
    const input: RunManifestInput = {
        runId: baseline.runId,
        startedAt: baseline.startedAt,
        completedAt: baseline.completedAt,
        tier: baseline.tier,
        retrievalProfile: baseline.retrievalProfile,
        dataset: baseline.dataset,
        sprout: baseline.sprout,
        contractFlags: baseline.contractFlags,
        models: baseline.models,
    };
    const differentRunMetadata = buildRunManifest({
        ...input,
        runId: 'another-run',
        startedAt: '2026-09-03T00:00:00.000Z',
    });
    assert.equal(differentRunMetadata.runFingerprint, baseline.runFingerprint);

    const changedFlag = buildRunManifest({
        ...input,
        contractFlags: {...baseline.contractFlags, M1: true},
    });
    assert.notEqual(changedFlag.runFingerprint, baseline.runFingerprint);

    const changedModel = buildRunManifest({
        ...input,
        models: {...baseline.models, extraction: {...baseline.models.extraction, model: 'new-fast-model'}},
    });
    assert.notEqual(changedModel.runFingerprint, baseline.runFingerprint);

    const changedDataset = buildRunManifest({
        ...input,
        dataset: {...baseline.dataset, sha256: 'c'.repeat(64)},
    });
    const changedImage = buildRunManifest({
        ...input,
        sprout: {...baseline.sprout, imageId: 'sha256:different'},
    });
    const changedProfile = buildRunManifest({...input, retrievalProfile: 'fts+vector'});
    for (const changed of [changedDataset, changedImage, changedProfile]) {
        assert.notEqual(changed.runFingerprint, baseline.runFingerprint);
    }
});

void test('expected-red results distinguish debt, stale markers, and unexpected green', () => {
    const inactive = contractFlagsFromActive(new Set());
    const active = contractFlagsFromActive(new Set(['M1']));
    const target = {probe: 'p1', layer: 'memory' as const, checkIndex: 0, kind: 'memory_field'};
    const targetFailure = {...target, status: 'failed' as const};
    assert.equal(classifyCaseOutcome({
        outcome: 'failed',
        expectedRed: 'mem-fix-1',
        expectedRedTargets: [target],
        checks: [targetFailure],
        contractFlags: inactive,
    }), 'expected_red');
    assert.equal(classifyCaseOutcome({
        outcome: 'passed',
        expectedRed: 'M1',
        expectedRedTargets: [target],
        checks: [{...target, status: 'passed'}],
        contractFlags: inactive,
    }), 'unexpected_green');
    assert.equal(classifyCaseOutcome({
        outcome: 'failed',
        expectedRed: 'M1',
        expectedRedTargets: [target],
        checks: [targetFailure],
        contractFlags: active,
    }), 'stale_expected_red');
    assert.equal(classifyCaseOutcome({outcome: 'error', expectedRed: 'M1', contractFlags: inactive}), 'failed');
    assert.equal(resultCountsAgainstGate('expected_red'), false);
    assert.equal(resultCountsAgainstGate('stale_expected_red'), true);
});

void test('expected-red fails closed for infrastructure errors and unrelated check failures', () => {
    const inactive = contractFlagsFromActive(new Set());
    const target = {probe: 'p1', layer: 'memory' as const, checkIndex: 0, kind: 'memory_field'};
    assert.equal(classifyCaseOutcome({
        outcome: 'failed',
        expectedRed: 'M1',
        expectedRedTargets: [target],
        checks: [{...target, status: 'error'}],
        contractFlags: inactive,
    }), 'failed');
    assert.equal(classifyCaseOutcome({
        outcome: 'passed',
        expectedRed: 'M1',
        expectedRedTargets: [target],
        checks: [],
        contractFlags: inactive,
    }), 'failed');
    assert.equal(classifyCaseOutcome({
        outcome: 'failed',
        expectedRed: 'M1',
        expectedRedTargets: [target],
        checks: [{probe: 'p1', layer: 'answer', checkIndex: 0, kind: 'answer_contains', status: 'failed'}],
        contractFlags: inactive,
    }), 'failed');
    assert.equal(classifyCaseOutcome({
        outcome: 'failed',
        expectedRed: 'M1',
        expectedRedTargets: [target],
        checks: [
            {...target, status: 'failed'},
            {probe: 'p1', layer: 'answer', checkIndex: 0, kind: 'answer_contains', status: 'failed'},
        ],
        contractFlags: inactive,
    }), 'failed');
    assert.equal(classifyCaseOutcome({
        outcome: 'failed',
        expectedRed: 'M1',
        contractFlags: inactive,
    }), 'failed');
});
