import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
    acquireOutputLease,
    assertOutputLease,
} from '../src/output-lease';
import {STATE_ROOT} from '../src/paths';

void test('one canonical output has one lease namespace across operation purposes', () => {
    const target = path.join('/tmp', `longmemeval-output-${randomUUID()}`);
    const writer = acquireOutputLease('writer', target);
    try {
        assert.throws(() => acquireOutputLease('writer', target), /already leased/u);
        assert.throws(() => acquireOutputLease('campaign', target), /already leased/u);
        assertOutputLease(writer, 'writer', target);
    } finally {
        writer.release();
    }

    const campaign = acquireOutputLease('campaign', target);
    campaign.release();
    assert.throws(
        () => assertOutputLease(campaign, 'campaign', target),
        /does not cover/u,
    );
});

void test('a writer lease is reclaimed only after its exact process owner exits', () => {
    const target = path.join('/tmp', `longmemeval-stale-writer-${randomUUID()}`);
    createStaleLease('writer', target);

    const recovered = acquireOutputLease('writer', target);
    recovered.release();
});

void test('a stale campaign lease remains fail-closed because child writers may survive', () => {
    const target = path.join('/tmp', `longmemeval-stale-campaign-${randomUUID()}`);
    createStaleLease('campaign', target);
    try {
        assert.throws(
            () => acquireOutputLease('writer', target),
            /same-boot campaign lease is not reclaimed automatically/u,
        );
    } finally {
        fs.rmSync(leaseDirectory(target), {recursive: true, force: true});
    }
});

void test('a campaign lease from a previous host boot is safely reclaimed', () => {
    const target = path.join('/tmp', `longmemeval-reboot-campaign-${randomUUID()}`);
    createStaleLease('campaign', target);
    const ownerFile = path.join(leaseDirectory(target), 'owner.json');
    const owner = JSON.parse(fs.readFileSync(ownerFile, 'utf8')) as Record<string, unknown>;
    owner.bootId = `previous-boot-${randomUUID()}`;
    fs.writeFileSync(ownerFile, `${JSON.stringify(owner)}\n`, {encoding: 'utf8', mode: 0o600});

    const recovered = acquireOutputLease('campaign', target);
    recovered.release();
});

void test('an output lease refuses a symlink lock directory', () => {
    const target = path.join('/tmp', `longmemeval-symlink-lease-${randomUUID()}`);
    const directory = leaseDirectory(target);
    const outside = fs.mkdtempSync(path.join('/tmp', 'longmemeval-lease-'));
    fs.mkdirSync(path.dirname(directory), {recursive: true, mode: 0o700});
    fs.symlinkSync(outside, directory, 'dir');
    try {
        assert.throws(() => acquireOutputLease('writer', target), /real directory/u);
    } finally {
        fs.rmSync(directory, {force: true});
        fs.rmSync(outside, {recursive: true, force: true});
    }
});

function createStaleLease(purpose: 'campaign' | 'writer', target: string): void {
    const moduleFile = path.resolve(__dirname, '..', 'src', 'output-lease.js');
    const child = spawnSync(process.execPath, [
        '-e',
        'require(process.argv[1]).acquireOutputLease(process.argv[2], process.argv[3])',
        moduleFile,
        purpose,
        target,
    ], {encoding: 'utf8'});
    assert.equal(child.status, 0, child.stderr);
}

function leaseDirectory(target: string): string {
    const name = createHash('sha256').update(path.resolve(target)).digest('hex');
    return path.join(STATE_ROOT, 'output-leases', `${name}.lock`);
}
