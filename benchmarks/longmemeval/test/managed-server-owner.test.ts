import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, {type TestContext} from 'node:test';
import {
    createManagedOwnerRecord,
    reapStaleManagedState,
    resolveAmbiguousManagedResourceCreation,
    type ManagedDockerOwnershipRuntime,
    type ManagedDockerResource,
    type ManagedHostRuntime,
    type ManagedOwnerRecord,
} from '../src/managed-server-owner';
import {prepareManagedServerHost} from '../src/docker';

const BASE_TIME_MS = Date.parse('2026-09-03T00:00:00.000Z');
const RUN_ID = 'ab12cd34-1111-4222-8333-123456789abc';
const NONCE = 'd'.repeat(64);
const IMAGE_ID = `sha256:${'a'.repeat(64)}`;
const CONTAINER_ID = 'c'.repeat(64);
const NETWORK_ID = 'b'.repeat(64);

void test('managed owner record is private, secret-free, and persists exact resource ids', (t) => {
    const {stateDirectory} = makeStateDirectory(t);
    const owner = createManagedOwnerRecord(ownerOptions(stateDirectory, ownerHost()));
    owner.transition('ready', {containerId: CONTAINER_ID, networkId: NETWORK_ID});

    const ownerFile = path.join(stateDirectory, 'owner.json');
    const serialized = fs.readFileSync(ownerFile, 'utf8');
    const stat = fs.lstatSync(ownerFile);
    assert.equal(stat.mode & 0o777, 0o600);
    assert.equal(serialized.includes('INTEGRATION_ENCRYPTION_KEY'), false);
    assert.equal(serialized.includes(Buffer.alloc(32, 7).toString('base64')), false);
    assert.deepEqual(owner.record().container, {
        name: 'sprout-longmemeval-ab12cd34111142228333123456789abc',
        id: CONTAINER_ID,
    });
    assert.deepEqual(owner.record().network, {
        name: 'sprout-longmemeval-net-ab12cd34111142228333123456789abc',
        id: NETWORK_ID,
    });
});

void test('stale reaper skips a live exact process owner', async (t) => {
    const {stateRoot, stateDirectory} = makeStateDirectory(t);
    const host = ownerHost();
    createManagedOwnerRecord(ownerOptions(stateDirectory, host));
    const operations: string[] = [];

    await reapStaleManagedState({
        stateRoot,
        host,
        docker: recordingDocker(operations),
        graceMs: 0,
    });

    assert.deepEqual(operations, []);
    assert.equal(fs.existsSync(stateDirectory), true);
});

void test('stale reaper fails closed when owner liveness cannot be established', async (t) => {
    const {stateRoot, stateDirectory} = makeStateDirectory(t);
    createManagedOwnerRecord(ownerOptions(stateDirectory, ownerHost()));
    const unknownHost: ManagedHostRuntime = {
        identity: {
            pid: 202,
            bootId: 'boot-a',
            processStartTicks: '2020',
        },
        now: () => new Date(BASE_TIME_MS),
        processStartTicks: (pid) => {
            assert.equal(pid, 101);
            throw new Error('proc unavailable');
        },
    };

    await assert.rejects(reapStaleManagedState({
        stateRoot,
        host: unknownHost,
        docker: recordingDocker([]),
        graceMs: 0,
    }), /owner liveness is unknown/u);
    assert.equal(fs.existsSync(path.join(stateDirectory, 'owner.json')), true);
});

void test('an old empty state directory without an owner record is safely removed', async (t) => {
    const {stateRoot, stateDirectory} = makeStateDirectory(t);
    const old = new Date(BASE_TIME_MS - 2_000);
    fs.utimesSync(stateDirectory, old, old);

    await assert.doesNotReject(reapStaleManagedState({
        stateRoot,
        host: deadOwnerReaperHost(),
        docker: recordingDocker([]),
        graceMs: 1_000,
    }));
    assert.equal(fs.existsSync(stateDirectory), false);
});

void test('an old non-empty state directory without an owner record fails closed', async (t) => {
    const {stateRoot, stateDirectory} = makeStateDirectory(t);
    fs.writeFileSync(path.join(stateDirectory, 'unknown-state'), 'preserve me');
    const old = new Date(BASE_TIME_MS - 2_000);
    fs.utimesSync(stateDirectory, old, old);

    await assert.rejects(reapStaleManagedState({
        stateRoot,
        host: deadOwnerReaperHost(),
        docker: recordingDocker([]),
        graceMs: 1_000,
    }), /has no owner record after creation grace/u);
    assert.equal(fs.existsSync(stateDirectory), true);
});

void test('stale reaper removes exact owned container, then network, then state', async (t) => {
    const {stateRoot, stateDirectory} = makeStateDirectory(t);
    const owner = createManagedOwnerRecord(ownerOptions(stateDirectory, ownerHost()));
    owner.transition('ready', {containerId: CONTAINER_ID, networkId: NETWORK_ID});
    const operations: string[] = [];
    const record = owner.record();
    const docker = recordingDocker(operations, {
        container: ownedResource(CONTAINER_ID, record),
        network: ownedResource(NETWORK_ID, record),
    });

    await reapStaleManagedState({
        stateRoot,
        host: deadOwnerReaperHost(),
        docker,
        graceMs: 0,
    });

    assert.deepEqual(operations, [
        `inspect-container:${CONTAINER_ID}`,
        `remove-container:${CONTAINER_ID}`,
        `inspect-network:${NETWORK_ID}`,
        `remove-network:${NETWORK_ID}`,
    ]);
    assert.equal(fs.existsSync(stateDirectory), false);
});

void test('stale reaper fails closed and restores the owner on a label mismatch', async (t) => {
    const {stateRoot, stateDirectory} = makeStateDirectory(t);
    const owner = createManagedOwnerRecord(ownerOptions(stateDirectory, ownerHost()));
    owner.transition('ready', {containerId: CONTAINER_ID, networkId: NETWORK_ID});
    const operations: string[] = [];
    const mismatched = {
        ...ownedResource(CONTAINER_ID, owner.record()),
        labels: {
            ...ownedResource(CONTAINER_ID, owner.record()).labels,
            'sprout.longmemeval.nonce': 'e'.repeat(64),
        },
    };

    await assert.rejects(reapStaleManagedState({
        stateRoot,
        host: deadOwnerReaperHost(),
        docker: recordingDocker(operations, {container: mismatched}),
        graceMs: 0,
    }), /ownership labels do not match owner record/u);

    assert.deepEqual(operations, [`inspect-container:${CONTAINER_ID}`]);
    assert.equal(fs.existsSync(path.join(stateDirectory, 'owner.json')), true);
    assert.deepEqual(
        fs.readdirSync(stateDirectory).filter((name) => name.startsWith('owner.reaping-')),
        [],
    );
});

void test('fresh unresolved creation is deferred and old unresolved creation is reconciled', async (t) => {
    const {stateRoot, stateDirectory} = makeStateDirectory(t);
    const owner = createManagedOwnerRecord(ownerOptions(stateDirectory, ownerHost()));
    owner.transition('container_creating', {networkId: NETWORK_ID});
    let nowMs = BASE_TIME_MS;
    const operations: string[] = [];
    const docker = recordingDocker(operations, {
        network: ownedResource(NETWORK_ID, owner.record()),
    });
    const host = deadOwnerReaperHost(() => new Date(nowMs));

    await reapStaleManagedState({stateRoot, host, docker, graceMs: 1_000});
    assert.deepEqual(
        operations,
        ['inspect-container:sprout-longmemeval-ab12cd34111142228333123456789abc'],
    );
    assert.equal(fs.existsSync(path.join(stateDirectory, 'owner.json')), true);

    nowMs += 1_001;
    await reapStaleManagedState({stateRoot, host, docker, graceMs: 1_000});
    assert.deepEqual(operations, [
        'inspect-container:sprout-longmemeval-ab12cd34111142228333123456789abc',
        'inspect-container:sprout-longmemeval-ab12cd34111142228333123456789abc',
        `inspect-network:${NETWORK_ID}`,
        `remove-network:${NETWORK_ID}`,
    ]);
    assert.equal(fs.existsSync(stateDirectory), false);
});

void test('a fresh atomic reaper claim cannot be stolen by a concurrent reaper', async (t) => {
    const {stateRoot, stateDirectory} = makeStateDirectory(t);
    const owner = createManagedOwnerRecord(ownerOptions(stateDirectory, ownerHost()));
    owner.transition('ready', {containerId: CONTAINER_ID, networkId: NETWORK_ID});
    let releaseInspection = (): void => {};
    let inspectionStarted = (): void => {};
    const inspectionGate = new Promise<void>((resolve) => { releaseInspection = resolve; });
    const inspectionStartedGate = new Promise<void>((resolve) => { inspectionStarted = resolve; });
    const operations: string[] = [];
    const resource = ownedResource(CONTAINER_ID, owner.record());
    const docker: ManagedDockerOwnershipRuntime = {
        inspectContainer: async (reference) => {
            operations.push(`inspect-container:${reference}`);
            inspectionStarted();
            await inspectionGate;
            return resource;
        },
        inspectNetwork: async (reference) => {
            operations.push(`inspect-network:${reference}`);
            return ownedResource(NETWORK_ID, owner.record());
        },
        removeContainer: async (id) => { operations.push(`remove-container:${id}`); },
        removeNetwork: async (id) => { operations.push(`remove-network:${id}`); },
    };
    const reaperOptions = {
        stateRoot,
        host: deadOwnerReaperHost(),
        docker,
        graceMs: 60_000,
    } as const;

    const first = reapStaleManagedState(reaperOptions);
    await inspectionStartedGate;
    await reapStaleManagedState(reaperOptions);
    assert.equal(fs.existsSync(stateDirectory), true);
    assert.deepEqual(operations, [`inspect-container:${CONTAINER_ID}`]);
    releaseInspection();
    await first;

    assert.equal(operations.filter((value) => value.startsWith('remove-container:')).length, 1);
    assert.equal(operations.filter((value) => value.startsWith('remove-network:')).length, 1);
});

void test('state deletion between enumeration and ownership claim is a benign race', async (t) => {
    const {stateRoot, stateDirectory} = makeStateDirectory(t);
    createManagedOwnerRecord(ownerOptions(stateDirectory, ownerHost()));
    const racingHost: ManagedHostRuntime = {
        identity: {
            pid: 202,
            bootId: 'boot-a',
            processStartTicks: '2020',
        },
        now: () => new Date(BASE_TIME_MS),
        processStartTicks: (pid) => {
            assert.equal(pid, 101);
            fs.rmSync(stateDirectory, {recursive: true, force: false});
            return null;
        },
    };

    await assert.doesNotReject(reapStaleManagedState({
        stateRoot,
        host: racingHost,
        docker: recordingDocker([]),
        graceMs: 0,
    }));
});

void test('ambiguous creation resolves only an exactly labelled resource', async (t) => {
    const {stateDirectory} = makeStateDirectory(t);
    const owner = createManagedOwnerRecord(ownerOptions(stateDirectory, ownerHost()));
    owner.transition('container_creating', {networkId: NETWORK_ID});
    const record = owner.record();
    const resource = ownedResource(CONTAINER_ID, record);

    const resolved = await resolveAmbiguousManagedResourceCreation({
        record,
        kind: 'container',
        docker: recordingDocker([], {container: resource}),
        host: deadOwnerReaperHost(),
        graceMs: 0,
    });
    assert.deepEqual(resolved, resource);

    assert.equal(await resolveAmbiguousManagedResourceCreation({
        record,
        kind: 'container',
        docker: recordingDocker([]),
        host: deadOwnerReaperHost(),
        graceMs: 0,
    }), null);

    await assert.rejects(resolveAmbiguousManagedResourceCreation({
        record,
        kind: 'container',
        docker: recordingDocker([], {
            container: {...resource, labels: {...resource.labels, 'sprout.longmemeval.run': RUN_ID.replace('a', 'f')}},
        }),
        host: deadOwnerReaperHost(),
        graceMs: 0,
    }), /ownership labels do not match owner record/u);
});

void test('managed host preparation reaps an orphan before probing its port', async (t) => {
    const {stateRoot, stateDirectory} = makeStateDirectory(t);
    const owner = createManagedOwnerRecord(ownerOptions(stateDirectory, ownerHost()));
    owner.transition('ready', {containerId: CONTAINER_ID, networkId: NETWORK_ID});
    const operations: string[] = [];
    const record = owner.record();

    await prepareManagedServerHost({
        stateRoot,
        port: 4311,
        host: deadOwnerReaperHost(),
        docker: recordingDocker(operations, {
            container: ownedResource(CONTAINER_ID, record),
            network: ownedResource(NETWORK_ID, record),
        }),
        portProbe: async (port) => { operations.push(`port:${String(port)}`); },
    });

    assert.deepEqual(operations, [
        `inspect-container:${CONTAINER_ID}`,
        `remove-container:${CONTAINER_ID}`,
        `inspect-network:${NETWORK_ID}`,
        `remove-network:${NETWORK_ID}`,
        'port:4311',
    ]);
});

function makeStateDirectory(t: TestContext): Readonly<{
    stateRoot: string;
    stateDirectory: string;
}> {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sprout-longmem-owner-'));
    fs.chmodSync(stateRoot, 0o700);
    const stateDirectory = fs.mkdtempSync(path.join(stateRoot, 'managed-'));
    fs.chmodSync(stateDirectory, 0o700);
    t.after(() => fs.rmSync(stateRoot, {recursive: true, force: true}));
    return {stateRoot, stateDirectory};
}

function ownerOptions(stateDirectory: string, host: ManagedHostRuntime) {
    return {
        stateDirectory,
        runId: RUN_ID,
        nonce: NONCE,
        imageId: IMAGE_ID,
        containerName: 'sprout-longmemeval-ab12cd34111142228333123456789abc',
        networkName: 'sprout-longmemeval-net-ab12cd34111142228333123456789abc',
        host,
    } as const;
}

function ownerHost(now: () => Date = () => new Date(BASE_TIME_MS)): ManagedHostRuntime {
    return {
        identity: {
            pid: 101,
            bootId: 'boot-a',
            processStartTicks: '1010',
        },
        now,
        processStartTicks: (pid) => pid === 101 ? '1010' : null,
    };
}

function deadOwnerReaperHost(
    now: () => Date = () => new Date(BASE_TIME_MS),
): ManagedHostRuntime {
    return {
        identity: {
            pid: 202,
            bootId: 'boot-b',
            processStartTicks: '2020',
        },
        now,
        processStartTicks: () => null,
    };
}

function ownedResource(id: string, record: ManagedOwnerRecord): ManagedDockerResource {
    return {
        id,
        labels: {
            'sprout.longmemeval.managed': 'true',
            'sprout.longmemeval.run': record.runId,
            'sprout.longmemeval.nonce': record.nonce,
        },
    };
}

function recordingDocker(
    operations: string[],
    resources: Readonly<{
        container?: ManagedDockerResource;
        network?: ManagedDockerResource;
    }> = {},
): ManagedDockerOwnershipRuntime {
    return {
        inspectContainer: async (reference) => {
            operations.push(`inspect-container:${reference}`);
            return resources.container ?? null;
        },
        inspectNetwork: async (reference) => {
            operations.push(`inspect-network:${reference}`);
            return resources.network ?? null;
        },
        removeContainer: async (id) => { operations.push(`remove-container:${id}`); },
        removeNetwork: async (id) => { operations.push(`remove-network:${id}`); },
    };
}
