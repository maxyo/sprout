import assert from 'node:assert/strict';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {afterEach, test} from 'node:test';
import type {AppConfig} from '../../src/platform/config/app.config';
import {
    RuntimeResourcesService,
    type RuntimeResourcesOptions,
} from '../../src/platform/diagnostics/runtime-resources.service';
import {RuntimeResourcesSnapshotSchema} from '../../src/platform/diagnostics/runtime-resources.types';

const temporaryDirectories: string[] = [];

afterEach(async () => {
    await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, {recursive: true, force: true})));
});

void test('RuntimeResourcesService reads process, cgroup v2, and storage filesystem resources', async () => {
    const fixture = await createFixture();
    await mkdir(path.join(fixture.procRoot, 'self'), {recursive: true});
    await writeFile(path.join(fixture.procRoot, 'self/cgroup'), '0::/diagnostics\n');
    const cgroup = path.join(fixture.cgroupRoot, 'diagnostics');
    await mkdir(cgroup, {recursive: true});
    await Promise.all([
        writeFile(path.join(cgroup, 'memory.current'), '1048576\n'),
        writeFile(path.join(cgroup, 'memory.max'), '2097152\n'),
        writeFile(path.join(cgroup, 'cpu.stat'), 'usage_usec 2500000\nuser_usec 1500000\n'),
        writeFile(path.join(cgroup, 'cpu.max'), '50000 100000\n'),
        writeFile(path.join(cgroup, 'pids.current'), '7\n'),
        writeFile(path.join(cgroup, 'pids.max'), 'max\n'),
    ]);

    const snapshot = await fixture.service.snapshot();
    assert.doesNotThrow(() => RuntimeResourcesSnapshotSchema.parse(snapshot));
    assert.equal(snapshot.scope, 'process_container');
    assert.equal(snapshot.process.pid, process.pid);
    assert.equal(snapshot.filesystem.status, 'available');
    if (snapshot.filesystem.status === 'available') {
        assert.ok(snapshot.filesystem.totalInodes >= snapshot.filesystem.freeInodes);
        assert.ok(snapshot.filesystem.totalInodes >= 0);
    }
    assert.doesNotMatch(JSON.stringify(snapshot), /agent-system-resources-|tasks\.sqlite/);
    assert.equal(snapshot.cgroup.status, 'available');
    if (snapshot.cgroup.status !== 'available') return;
    assert.equal(snapshot.cgroup.version, 'v2');
    assert.deepEqual(snapshot.cgroup.memoryCurrentBytes, {status: 'available', value: 1_048_576});
    assert.deepEqual(snapshot.cgroup.memoryLimitBytes, {status: 'available', value: 2_097_152});
    assert.deepEqual(snapshot.cgroup.cpuUsageSeconds, {status: 'available', value: 2.5});
    assert.deepEqual(snapshot.cgroup.cpuQuotaCores, {status: 'available', value: 0.5});
    assert.deepEqual(snapshot.cgroup.pidsCurrent, {status: 'available', value: 7});
    assert.deepEqual(snapshot.cgroup.pidsLimit, {status: 'unlimited'});
});

void test('RuntimeResourcesService falls back to cgroup v1 and recognizes unlimited limits', async () => {
    const fixture = await createFixture();
    await mkdir(path.join(fixture.procRoot, 'self'), {recursive: true});
    await writeFile(path.join(fixture.procRoot, 'self/cgroup'), [
        '5:memory:/diagnostics',
        '4:cpu,cpuacct:/diagnostics',
        '3:pids:/diagnostics',
        '',
    ].join('\n'));
    const memory = path.join(fixture.cgroupRoot, 'memory/diagnostics');
    const cpu = path.join(fixture.cgroupRoot, 'cpu,cpuacct/diagnostics');
    const pids = path.join(fixture.cgroupRoot, 'pids/diagnostics');
    await Promise.all([mkdir(memory, {recursive: true}), mkdir(cpu, {recursive: true}), mkdir(pids, {recursive: true})]);
    await Promise.all([
        writeFile(path.join(memory, 'memory.usage_in_bytes'), '4096\n'),
        writeFile(path.join(memory, 'memory.limit_in_bytes'), '9223372036854771712\n'),
        writeFile(path.join(cpu, 'cpuacct.usage'), '2000000000\n'),
        writeFile(path.join(cpu, 'cpu.cfs_quota_us'), '-1\n'),
        writeFile(path.join(cpu, 'cpu.cfs_period_us'), '100000\n'),
        writeFile(path.join(pids, 'pids.current'), '3\n'),
        writeFile(path.join(pids, 'pids.max'), '32\n'),
    ]);

    const snapshot = await fixture.service.snapshot();
    assert.equal(snapshot.cgroup.status, 'available');
    if (snapshot.cgroup.status !== 'available') return;
    assert.equal(snapshot.cgroup.version, 'v1');
    assert.deepEqual(snapshot.cgroup.memoryLimitBytes, {status: 'unlimited'});
    assert.deepEqual(snapshot.cgroup.cpuUsageSeconds, {status: 'available', value: 2});
    assert.deepEqual(snapshot.cgroup.cpuQuotaCores, {status: 'unlimited'});
    assert.deepEqual(snapshot.cgroup.pidsLimit, {status: 'available', value: 32});
});

void test('RuntimeResourcesService reports unavailable cgroup data without failing the snapshot', async () => {
    const fixture = await createFixture();
    const snapshot = await fixture.service.snapshot();
    assert.deepEqual(snapshot.cgroup, {status: 'unavailable', reason: 'not_found'});
    assert.equal(snapshot.filesystem.status, 'available');
    assert.ok(snapshot.process.rssBytes > 0);
});

void test('RuntimeResourcesService distinguishes absent, unlimited, and invalid constrained memory', async () => {
    let constrainedMemory: number | undefined;
    const fixture = await createFixture({constrainedMemory: () => constrainedMemory});

    const absent = await fixture.service.snapshot();
    assert.deepEqual(absent.process.constrainedMemoryBytes, {status: 'unavailable', reason: 'not_supported'});

    constrainedMemory = 0;
    const unlimited = await fixture.service.snapshot();
    assert.deepEqual(unlimited.process.constrainedMemoryBytes, {status: 'unlimited'});

    constrainedMemory = Number('18446744073709551615');
    const uint64Sentinel = await fixture.service.snapshot();
    assert.deepEqual(uint64Sentinel.process.constrainedMemoryBytes, {status: 'unavailable', reason: 'invalid_data'});
});

async function createFixture(options: RuntimeResourcesOptions = {}): Promise<{
    procRoot: string;
    cgroupRoot: string;
    service: RuntimeResourcesService;
}> {
    const root = await mkdtemp(path.join(os.tmpdir(), 'sprout-resources-'));
    temporaryDirectories.push(root);
    const procRoot = path.join(root, 'proc');
    const cgroupRoot = path.join(root, 'cgroup');
    const storage = path.join(root, 'data');
    await Promise.all([
        mkdir(procRoot, {recursive: true}),
        mkdir(cgroupRoot, {recursive: true}),
        mkdir(storage, {recursive: true}),
    ]);
    const service = new RuntimeResourcesService(
        {storagePath: path.join(storage, 'tasks.sqlite')} as AppConfig,
        {...options, procRoot, cgroupRoot},
    );
    return {procRoot, cgroupRoot, service};
}
