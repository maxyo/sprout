import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test, type TestContext} from 'node:test';
import {promisify} from 'node:util';

const execute = promisify(execFile);
type QueueFixture = {status: string; stage: string; lease: 'future' | 'expired' | 'malformed' | null};
type Fixture = {queue?: QueueFixture[]; usage?: string[]; workflow?: boolean; omitNewTables?: boolean};

async function fixture(t: TestContext, input: Fixture) {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'sprout-preflight-test-'));
    const databasePath = path.join(directory, 'tasks.sqlite');
    let before: Buffer | null = null;
    t.after(async () => {
        try {
            if (before !== null) assert.deepEqual(await readFile(databasePath), before, 'Preflight must not change persisted data');
        } finally {await rm(directory, {recursive: true, force: true});}
    });
    const bin = path.join(directory, 'bin');
    await mkdir(bin);
    await writeFile(path.join(bin, 'sqlite3'), `#!/usr/bin/env python3
import pathlib, sqlite3, sys
assert sys.argv[1:6]==['-readonly','-batch','-noheader','-cmd','.timeout 5000']
database=sqlite3.connect(pathlib.Path(sys.argv[-2]).as_uri()+'?mode=ro',uri=True)
database.execute('PRAGMA query_only=ON')
for row in database.execute(sys.argv[-1]): print('|'.join(str(value) for value in row))
database.close()
`, {mode: 0o755});
    await writeFile(path.join(bin, 'docker'), '#!/usr/bin/env bash\nset -euo pipefail\n[[ "$1" == ps && "$2" == --format ]]\n', {mode: 0o755});
    await execute('python3', ['-c', `
import json, sqlite3, sys
data=json.loads(sys.argv[2])
database=sqlite3.connect(sys.argv[1])
database.executescript("""
CREATE TABLE migrations(name TEXT);
INSERT INTO migrations VALUES ('FreshBaseline1786300000000');
CREATE TABLE workflow_runs(status TEXT,lockExpiresAt TEXT);
CREATE TABLE runs(id INTEGER,mode TEXT,status TEXT,finishedAt TEXT,createdAt TEXT);
INSERT INTO runs VALUES (39,'direct','running',NULL,'2026-09-08 12:00:00');
""")
if data.get('workflow'): database.execute("INSERT INTO workflow_runs VALUES ('running',datetime('now','+2 minutes'))")
if not data.get('omitNewTables'):
    database.executescript('CREATE TABLE conversation_turn_queue(status TEXT,stage TEXT,leaseExpiresAt TEXT,agentRunId INTEGER); CREATE TABLE panel_usage_facts(sourceType TEXT,status TEXT);')
    for row in data.get('queue',[]):
        lease=row['lease']
        if lease in ('future','expired'): lease=database.execute("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now',?)",('+2 minutes' if lease=='future' else '-2 minutes',)).fetchone()[0]
        database.execute('INSERT INTO conversation_turn_queue VALUES (?,?,?,NULL)',(row['status'],row['stage'],lease))
    for status in data.get('usage',[]): database.execute("INSERT INTO panel_usage_facts VALUES ('direct_provider_attempt',?)",(status,))
database.commit()
database.close()
`, databasePath, JSON.stringify(input)], {timeout: 5_000});
    before = await readFile(databasePath);
    const run = () => execute('bash', [path.resolve('deploy/ansible/roles/sprout/files/sprout-preflight.sh')], {
        env: {...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, SPROUT_DATA_DIR: directory, SPROUT_CONTAINER_NAME: 'sprout'},
        timeout: 10_000,
    });
    return run;
}

function deploymentBlocked(error: unknown, message: RegExp) {
    return error instanceof Error && 'code' in error && error.code === 1
        && 'stderr' in error && message.test(String(error.stderr));
}

void test('preflight blocks a live executing Slack turn even before agentRunId is recorded', async (t) => {
    const run = await fixture(t, {queue: [{status: 'processing', stage: 'executing', lease: 'future'}]});
    await assert.rejects(run(), error => deploymentBlocked(error, /1 conversation turns hold active or malformed leases/u));
});

void test('preflight protects every claimed conversation stage and malformed leases', async (t) => {
    for (const stage of ['queued', 'executed', 'delivering']) {
        await t.test(stage, async child => {
            const run = await fixture(child, {queue: [{status: 'processing', stage, lease: 'future'}]});
            await assert.rejects(run(), error => deploymentBlocked(error, /conversation turns/u));
        });
    }
    for (const lease of [null, 'malformed'] as const) {
        await t.test(`lease ${String(lease)}`, async child => {
            const run = await fixture(child, {queue: [{status: 'processing', stage: 'executing', lease}]});
            await assert.rejects(run(), error => deploymentBlocked(error, /conversation turns/u));
        });
    }
});

void test('preflight permits expired recoverable turns, pending work, terminal turns and old orphan run rows', async (t) => {
    const run = await fixture(t, {queue: [
        {status: 'processing', stage: 'executing', lease: 'expired'},
        {status: 'pending', stage: 'queued', lease: null},
        {status: 'completed', stage: 'delivering', lease: null},
        {status: 'failed', stage: 'executing', lease: null},
    ], usage: ['settled', 'released', 'charged_unknown']});
    await run();
});

void test('preflight blocks an inflight direct provider call without a workflow or conversation lease', async (t) => {
    const run = await fixture(t, {usage: ['reserved']});
    await assert.rejects(run(), error => deploymentBlocked(error, /1 direct provider attempts remain reserved/u));
});

void test('preflight tolerates earlier baseline schemas while preserving the workflow lease guard', async (t) => {
    const idle = await fixture(t, {omitNewTables: true});
    await idle();
    const busy = await fixture(t, {omitNewTables: true, workflow: true});
    await assert.rejects(busy(), error => deploymentBlocked(error, /workflow runs hold active/u));
});
