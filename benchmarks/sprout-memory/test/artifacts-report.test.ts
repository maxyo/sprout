import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {ArtifactStore} from '../src/artifacts';
import {buildRunManifest} from '../src/manifest';
import {renderReportJson, renderStandaloneHtmlReport} from '../src/report';
import {checkpoint, manifest} from './helpers';

void test('checkpoint store round-trips only matching run fingerprints', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sprout-memory-artifacts-'));
    const store = new ArtifactStore(root, 'smoke-run');
    const run = manifest();
    const result = checkpoint(run);
    store.saveManifest(run);
    store.saveCheckpoint(result);
    assert.deepEqual(store.loadManifest(), run);
    assert.deepEqual(store.loadCheckpoint({
        caseId: 11,
        profile: 'fts',
        trial: 1,
        runFingerprint: run.runFingerprint,
    }), result);
    assert.throws(() => store.loadCheckpoint({
        caseId: 11,
        profile: 'fts',
        trial: 1,
        runFingerprint: 'f'.repeat(64),
    }), /fingerprint mismatch/u);
    assert.throws(() => new ArtifactStore(root, '../escape'), /escapes/u);
});

void test('a resumable run refuses a checkpoint written under a different fingerprint', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sprout-memory-resume-'));
    const store = new ArtifactStore(root, 'smoke-run');
    const run = manifest();
    const result = checkpoint(run);
    store.saveManifest(run);
    store.saveCheckpoint(result);

    const reloaded = store.loadCheckpoint({
        caseId: 11,
        profile: 'fts',
        trial: 1,
        runFingerprint: run.runFingerprint,
    });
    assert.equal(reloaded?.status, 'completed');
    assert.equal(reloaded?.error, null);

    // A run whose identity moved (a flag flipped, a model or the dataset changed) must not
    // resume from checkpoints produced by the old identity.
    const movedIdentity = buildRunManifest({
        runId: run.runId,
        startedAt: run.startedAt,
        completedAt: run.completedAt,
        tier: run.tier,
        retrievalProfile: run.retrievalProfile,
        dataset: run.dataset,
        sprout: run.sprout,
        contractFlags: {...run.contractFlags, M1: true},
        models: run.models,
    });
    assert.notEqual(movedIdentity.runFingerprint, run.runFingerprint);
    assert.throws(() => store.loadCheckpoint({
        caseId: 11,
        profile: 'fts',
        trial: 1,
        runFingerprint: movedIdentity.runFingerprint,
    }), /fingerprint mismatch/u);
    assert.throws(() => store.listCheckpoints(movedIdentity.runFingerprint), /different run fingerprint/u);
    assert.deepEqual(store.loadCheckpoint({
        caseId: 12,
        profile: 'fts',
        trial: 1,
        runFingerprint: run.runFingerprint,
    }), null);
});

void test('report.json carries the manifest, the summary and every checkpoint', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sprout-memory-report-json-'));
    const store = new ArtifactStore(root, 'smoke-run');
    const run = manifest();
    const result = checkpoint(run);
    const file = store.writeJsonReport(renderReportJson({manifest: run, checkpoints: [result]}));
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as {
        manifest: {runFingerprint: string};
        summary: {
            checkpoints: number;
            metrics: Array<{name: string; samples: number}>;
            memory: {
                sourceMessages: number;
                formationTurns: number;
                finalFacts: number;
                judgeTokens: {input: number; cachedInput: number; output: number};
            };
        };
        checkpoints: unknown[];
    };
    assert.equal(parsed.manifest.runFingerprint, run.runFingerprint);
    assert.equal(parsed.summary.checkpoints, 1);
    assert.equal(parsed.checkpoints.length, 1);
    assert.ok(parsed.summary.metrics.some((metric) => metric.name === 'latency' && metric.samples === 1));
    assert.deepEqual(parsed.summary.memory, {
        ...parsed.summary.memory,
        sourceMessages: 1,
        formationTurns: 1,
        finalFacts: 1,
        judgeTokens: {input: 30, cachedInput: 5, output: 4},
    });
});

void test('the HTML report renders metric distributions and failing check detail', () => {
    const run = manifest();
    const result = checkpoint(run);
    result.expectedRed = 'M7';
    result.expectedRedTargets = [{
        probe: 'database-probe',
        layer: 'memory',
        checkIndex: 0,
        kind: 'retrieval_rank',
    }];
    result.classification = 'expected_red';
    result.strictPassed = false;
    result.probes[0]?.layers.push({
        layer: 'memory',
        status: 'failed',
        checks: [{
            kind: 'retrieval_rank',
            status: 'failed',
            message: 'Fact#fact-1 ranked 7 in the preview stage',
            expected: {stage: 'preview', maxRank: 5},
            actual: {rank: 7},
        }],
    });
    const html = renderStandaloneHtmlReport({manifest: run, checkpoints: [result]});
    assert.match(html, /Efficiency metrics/u);
    assert.match(html, /p95/u);
    assert.match(html, /ranked 7 in the preview stage/u);
    assert.match(html, /expected: \{/u);
    assert.match(html, /actual: \{/u);
    assert.match(html, /database-probe\/memory\/0\/retrieval_rank/u);
    assert.match(html, /Automatic memory preparation and formation by source message/u);
    assert.match(html, /Atlas uses PostgreSQL\./u);
    assert.match(html, /Fact#fact-1 evidenced by MessageSource#source-1/u);
    assert.match(html, /Tool calls: parameters and responses/u);
    assert.match(html, /Judge runs/u);
    assert.match(html, /The answer names PostgreSQL/u);
    assert.match(html, /Atlas database/u);
    assert.match(html, /Complete stored record/u);
    assert.match(html, /table-layout:fixed/u);
    assert.match(html, /overflow-wrap:anywhere/u);
});

void test('standalone HTML report is readable, self-contained, and escapes case content', () => {
    const run = manifest();
    const result = checkpoint(run);
    result.layers[0]?.checks.push({
        kind: 'llm_judge',
        status: 'failed',
        message: '<script>alert("unsafe")</script>',
    });
    const html = renderStandaloneHtmlReport({manifest: run, checkpoints: [result]});
    assert.match(html, /^<!doctype html>/u);
    assert.match(html, /Results by layer/u);
    assert.match(html, /Recorded checkpoints/u);
    assert.match(html, /logical-checkpoint/u);
    assert.doesNotMatch(html, /<script>alert/u);
    assert.match(html, /&lt;script&gt;alert/u);
    assert.doesNotMatch(html, /https?:\/\//u);
});
