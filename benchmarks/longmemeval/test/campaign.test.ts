import {createHash, randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
    CAMPAIGN_CHILD_TERMINATION_GRACE_MS,
    benchmarkConfigFingerprint,
    type CampaignChildProcess,
    planCampaignShards,
    runBenchmarkCampaign,
} from '../src/campaign';
import {MANAGED_SERVER_ABORT_CLEANUP_BOUND_MS} from '../src/docker';
import {acquireCampaignLease} from '../src/campaign-lease';
import {ARTIFACTS_ROOT} from '../src/paths';
import {ProcessTerminationError} from '../src/termination';
import {currentSubjectAdapterContract} from '../src/adapter-integrity';
import {judgeAgentBundleContract} from '../src/adapter-integrity';
import {loadConfig} from '../src/config';
import {datasetPath} from '../src/dataset';
import {loadModelBindings, modelContractFingerprint} from '../src/models';
import {createCampaignInputSnapshot} from '../src/campaign-input-snapshot';

const TEST_CONFIG = loadConfig();
const TEST_MODELS = loadModelBindings();
const EXECUTION_CONTRACT_BASE = {
    benchmarkConfigFingerprint: benchmarkConfigFingerprint(TEST_CONFIG),
    datasetSha256: createHash('sha256').update(fs.readFileSync(datasetPath('oracle'))).digest('hex'),
    modelContractFingerprint: modelContractFingerprint(TEST_MODELS),
    runtimeImageId: `sha256:${'c'.repeat(64)}`,
    judgeBundleSha256: judgeAgentBundleContract().sha256,
    subjectAdapterSha256: currentSubjectAdapterContract().sha256,
    agentName: TEST_CONFIG.sprout.agentName,
    provider: TEST_CONFIG.sprout.provider,
    runtimeMode: TEST_CONFIG.sprout.runtimeMode,
    credentialKind: TEST_CONFIG.sprout.credentialKind,
    requestTimeoutMs: TEST_CONFIG.server.requestTimeoutMs,
};
const TEST_INPUT_SNAPSHOT = createCampaignInputSnapshot({
    dataset: 'oracle',
    benchmarkConfigFingerprint: EXECUTION_CONTRACT_BASE.benchmarkConfigFingerprint,
    datasetSha256: EXECUTION_CONTRACT_BASE.datasetSha256,
    modelContractFingerprint: EXECUTION_CONTRACT_BASE.modelContractFingerprint,
    judgeBundleSha256: EXECUTION_CONTRACT_BASE.judgeBundleSha256,
});
const EXECUTION_CONTRACT = {
    ...EXECUTION_CONTRACT_BASE,
    inputSnapshotSha256: TEST_INPUT_SNAPSHOT.sha256,
};

class FakeCampaignChild extends EventEmitter implements CampaignChildProcess {
    readonly kills: NodeJS.Signals[] = [];

    kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
        this.kills.push(signal);
        queueMicrotask(() => this.emit('exit', null, signal));
        return true;
    }

    exit(code: number, signal: NodeJS.Signals | null = null): void {
        this.emit('exit', code, signal);
    }
}

class StubbornCampaignChild extends FakeCampaignChild {
    override kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
        this.kills.push(signal);
        if (signal === 'SIGKILL') queueMicrotask(() => this.emit('exit', null, signal));
        return true;
    }
}

void test('campaign planner creates deterministic bounded offset shards', () => {
    assert.deepEqual(planCampaignShards({
        offset: 7,
        count: 25,
        shardSize: 10,
        output: 'oracle-full',
    }), [
        {index: 0, offset: 7, limit: 10, output: 'oracle-full-shards/shard-0007'},
        {index: 1, offset: 17, limit: 10, output: 'oracle-full-shards/shard-0017'},
        {index: 2, offset: 27, limit: 5, output: 'oracle-full-shards/shard-0027'},
    ]);
});

void test('campaign child grace exceeds the proven managed cleanup bound', () => {
    assert.ok(CAMPAIGN_CHILD_TERMINATION_GRACE_MS > MANAGED_SERVER_ABORT_CLEANUP_BOUND_MS);
});

void test('campaign inputs use one verified content-addressed snapshot', () => {
    const repeated = createCampaignInputSnapshot({
        dataset: 'oracle',
        benchmarkConfigFingerprint: EXECUTION_CONTRACT_BASE.benchmarkConfigFingerprint,
        datasetSha256: EXECUTION_CONTRACT_BASE.datasetSha256,
        modelContractFingerprint: EXECUTION_CONTRACT_BASE.modelContractFingerprint,
        judgeBundleSha256: EXECUTION_CONTRACT_BASE.judgeBundleSha256,
    });
    assert.equal(repeated.root, TEST_INPUT_SNAPSHOT.root);
    assert.equal(path.basename(repeated.root), repeated.sha256);
    for (const file of [repeated.configPath, repeated.modelsPath]) {
        const stat = fs.lstatSync(file);
        assert.equal(stat.isFile(), true);
        assert.equal(stat.isSymbolicLink(), false);
        assert.equal(stat.nlink, 1);
        assert.equal(stat.mode & 0o777, 0o600);
    }
    assert.throws(() => createCampaignInputSnapshot({
        dataset: 'oracle',
        benchmarkConfigFingerprint: 'f'.repeat(64),
        datasetSha256: EXECUTION_CONTRACT_BASE.datasetSha256,
        modelContractFingerprint: EXECUTION_CONTRACT_BASE.modelContractFingerprint,
        judgeBundleSha256: EXECUTION_CONTRACT_BASE.judgeBundleSha256,
    }), /config snapshot differs/u);
});

void test('campaign planner rejects unsafe or oversized shards', () => {
    assert.throws(
        () => planCampaignShards({offset: 0, count: 30, shardSize: 21, output: 'full'}),
        /shard size/u,
    );
    assert.throws(
        () => planCampaignShards({offset: 0, count: 30, shardSize: 1, output: '../outside'}),
        /must stay under/u,
    );
});

void test('campaign resume rejects an existing non-resumable merged output before spawning workers', async () => {
    const output = `campaign-complete-${randomUUID()}`;
    const outputDirectory = path.join(ARTIFACTS_ROOT, output);
    fs.mkdirSync(outputDirectory, {recursive: true});
    try {
        await assert.rejects(runBenchmarkCampaign({
            dataset: 'oracle',
            offset: 0,
            count: 1,
            shardSize: 1,
            workers: 1,
            basePort: 43_211,
            output,
            resume: true,
            executionContract: EXECUTION_CONTRACT,
        }), /merged output already exists and is non-resumable.*source shards only/u);
    } finally {
        fs.rmSync(outputDirectory, {recursive: true, force: true});
    }
});

void test('campaign abort forwards the original signal, reaps every child, and starts no more shards', async () => {
    const output = `campaign-abort-${randomUUID()}`;
    const children: FakeCampaignChild[] = [];
    const childArguments: string[][] = [];
    const controller = new AbortController();
    const running = runBenchmarkCampaign({
        dataset: 'oracle',
        offset: 0,
        count: 4,
        shardSize: 1,
        workers: 2,
        basePort: 43_220,
        output,
        resume: false,
        executionContract: EXECUTION_CONTRACT,
        signal: controller.signal,
    }, {
        spawnCli: (args) => {
            childArguments.push([...args]);
            const child = new FakeCampaignChild();
            children.push(child);
            return child;
        },
        terminationGraceMs: 10,
    });
    await waitFor(() => children.length === 2);

    controller.abort(new ProcessTerminationError('SIGINT'));
    await assert.rejects(running, /SIGINT/u);
    await nextTurn();

    assert.equal(children.length, 2);
    assert.deepEqual(children.map(({kills}) => kills), [['SIGINT'], ['SIGINT']]);
    for (const args of childArguments) {
        assert.deepEqual(
            argumentValue(args, '--expected-config-fingerprint'),
            EXECUTION_CONTRACT.benchmarkConfigFingerprint,
        );
        assert.deepEqual(argumentValue(args, '--server-image'), EXECUTION_CONTRACT.runtimeImageId);
        assert.deepEqual(
            argumentValue(args, '--expected-dataset-sha256'),
            EXECUTION_CONTRACT.datasetSha256,
        );
        assert.deepEqual(
            argumentValue(args, '--expected-model-contract-fingerprint'),
            EXECUTION_CONTRACT.modelContractFingerprint,
        );
        assert.equal(
            argumentValue(args, '--expected-judge-bundle-sha256'),
            EXECUTION_CONTRACT.judgeBundleSha256,
        );
        assert.equal(
            argumentValue(args, '--expected-subject-adapter-sha256'),
            EXECUTION_CONTRACT.subjectAdapterSha256,
        );
        assert.equal(
            argumentValue(args, '--expected-campaign-input-sha256'),
            EXECUTION_CONTRACT.inputSnapshotSha256,
        );
    }
    const lease = acquireCampaignLease(path.join(ARTIFACTS_ROOT, output));
    lease.release();
});

void test('one failed shard terminates and awaits its siblings before returning', async () => {
    const output = `campaign-child-failure-${randomUUID()}`;
    const children: FakeCampaignChild[] = [];
    const running = runBenchmarkCampaign({
        dataset: 'oracle',
        offset: 0,
        count: 4,
        shardSize: 1,
        workers: 2,
        basePort: 43_230,
        output,
        resume: false,
        executionContract: EXECUTION_CONTRACT,
    }, {
        spawnCli: () => {
            const child = new FakeCampaignChild();
            children.push(child);
            return child;
        },
        terminationGraceMs: 10,
    });
    await waitFor(() => children.length === 2);

    children[0]?.exit(1);
    await assert.rejects(running, /Campaign stopped with 2 failed worker/u);

    assert.equal(children.length, 2);
    assert.deepEqual(children[0]?.kills, []);
    assert.deepEqual(children[1]?.kills, ['SIGTERM']);
});

void test('campaign escalates an unresponsive child only after the cleanup grace expires', async () => {
    const output = `campaign-force-kill-${randomUUID()}`;
    const child = new StubbornCampaignChild();
    const controller = new AbortController();
    const running = runBenchmarkCampaign({
        dataset: 'oracle',
        offset: 0,
        count: 1,
        shardSize: 1,
        workers: 1,
        basePort: 43_235,
        output,
        resume: false,
        executionContract: EXECUTION_CONTRACT,
        signal: controller.signal,
    }, {
        spawnCli: () => child,
        terminationGraceMs: 0,
    });
    await waitFor(() => child.listenerCount('exit') > 0);

    controller.abort(new ProcessTerminationError('SIGTERM'));
    await assert.rejects(running, /SIGTERM/u);

    assert.deepEqual(child.kills, ['SIGTERM', 'SIGKILL']);
});

void test('an exclusive output lease rejects concurrent fresh and resume campaigns before spawn', async () => {
    const output = `campaign-exclusive-${randomUUID()}`;
    const children: FakeCampaignChild[] = [];
    const controller = new AbortController();
    const options = {
        dataset: 'oracle' as const,
        offset: 0,
        count: 1,
        shardSize: 1,
        workers: 1,
        basePort: 43_240,
        output,
        resume: false,
        executionContract: EXECUTION_CONTRACT,
        signal: controller.signal,
    };
    const first = runBenchmarkCampaign(options, {
        spawnCli: () => {
            const child = new FakeCampaignChild();
            children.push(child);
            return child;
        },
        terminationGraceMs: 10,
    });
    await waitFor(() => children.length === 1);
    let competingSpawns = 0;

    await assert.rejects(runBenchmarkCampaign({...options, resume: true, signal: undefined}, {
        spawnCli: () => {
            competingSpawns += 1;
            return new FakeCampaignChild();
        },
    }), /already leased/u);
    assert.equal(competingSpawns, 0);

    controller.abort(new ProcessTerminationError('SIGTERM'));
    await assert.rejects(first, /SIGTERM/u);
});

async function waitFor(condition: () => boolean): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
        if (condition()) return;
        await nextTurn();
    }
    throw new Error('Timed out waiting for campaign test state');
}

function nextTurn(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
}

function argumentValue(args: readonly string[], flag: string): string | undefined {
    const index = args.indexOf(flag);
    return index < 0 ? undefined : args[index + 1];
}
