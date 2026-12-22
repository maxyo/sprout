import assert from 'node:assert/strict';
import {execFile, spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';

const execute = promisify(execFile);

void test('controller flock excludes a second deployment and releases after its owner exits', {timeout: 10_000}, async (t) => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'sprout-deploy-lock-test-'));
    const helper = path.resolve('deploy/ansible/deploy-lock.sh');
    const holder = spawn('bash', ['-c', 'source "$1"; acquire_sprout_deploy_lock "$2"; printf "locked\\n"; read -r release', '--', helper, directory], {stdio: ['pipe', 'pipe', 'pipe']});
    t.after(async () => {
        if (holder.exitCode === null) holder.kill('SIGKILL');
        await rm(directory, {recursive: true, force: true});
    });
    assert.ok(holder.stdout);
    assert.ok(holder.stdin);
    const [ready] = await once(holder.stdout, 'data');
    assert.equal(String(ready), 'locked\n');
    await assert.rejects(
        execute('bash', ['-c', 'source "$1"; acquire_sprout_deploy_lock "$2"', '--', helper, directory]),
        (error: unknown) => error instanceof Error && 'code' in error && error.code === 75
            && 'stderr' in error && String(error.stderr).includes('another Sprout deployment'),
    );
    const exited = once(holder, 'exit');
    holder.stdin.end('release\n');
    await exited;
    await execute('bash', ['-c', 'source "$1"; acquire_sprout_deploy_lock "$2"', '--', helper, directory]);
    const wrapper = await readFile('deploy/ansible/deploy.sh', 'utf8');
    assert.ok(wrapper.indexOf('acquire_sprout_deploy_lock') < wrapper.indexOf('docker build'));
});
