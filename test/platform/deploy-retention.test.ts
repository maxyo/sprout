import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {existsSync} from 'node:fs';
import {mkdtemp, mkdir, readdir, readFile, rm, symlink, utimes, writeFile} from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import {test} from 'node:test';
import {z} from 'zod';

const execute = promisify(execFile);
const ansibleAvailable = ['/usr/bin/ansible-playbook', '/usr/local/bin/ansible-playbook'].some(existsSync);
const playbook = `
---
- name: Run retention fixture
  hosts: all
  gather_facts: false
  tasks:
    - ansible.builtin.include_tasks: "{{ retention_tasks }}"
`;

type Image = {ID: string; Repository: string; Tag: string; CreatedAt: string};
type DockerState = {images: Image[]; usedImageIds: string[]; removed: string[]};
const DockerStateSchema = z.object({images: z.array(z.object({ID: z.string(), Repository: z.string(), Tag: z.string(), CreatedAt: z.string()})), usedImageIds: z.array(z.string()), removed: z.array(z.string())});

async function createDocker(root: string): Promise<{bin: string; statePath: string}> {
  const bin = path.join(root, 'bin');
  await mkdir(bin);
  const statePath = path.join(root, 'docker-state.json');
  const state: DockerState = {
    images: [
      {ID: 'sha256:current', Repository: 'sprout-app', Tag: 'current-release', CreatedAt: '2026-09-16 12:00:00 +0000 UTC'},
      {ID: 'sha256:previous', Repository: 'sprout-app', Tag: 'previous-release', CreatedAt: '2026-09-16 11:00:00 +0000 UTC'},
      {ID: 'sha256:old-app', Repository: 'sprout-app', Tag: 'old-release', CreatedAt: '2026-09-16 10:00:00 +0000 UTC'},
      {ID: 'sha256:old-worker', Repository: 'sprout-worker', Tag: 'old-release', CreatedAt: '2026-09-16 09:00:00 +0000 UTC'},
      {ID: 'sha256:foreign', Repository: 'other-app', Tag: 'old-release', CreatedAt: '2026-09-16 08:00:00 +0000 UTC'},
      {ID: 'sha256:used', Repository: 'sprout-app', Tag: 'used-release', CreatedAt: '2026-09-16 07:00:00 +0000 UTC'},
    ],
    usedImageIds: ['sha256:used'],
    removed: [],
  };
  await writeFile(statePath, JSON.stringify(state));
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const statePath = process.env.SPROUT_FAKE_DOCKER_STATE;
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
const args = process.argv.slice(2);
if (args[0] === 'container' && args[1] === 'inspect' && args[2] === '--format' && args.at(-1) === 'sprout') {
  process.stdout.write(JSON.stringify({image: 'sprout-app:current-release', running: true}) + '\\n');
} else if (args[0] === 'image' && args[1] === 'ls') {
  for (const image of state.images) process.stdout.write(JSON.stringify(image) + '\\n');
} else if (args.join(' ') === 'container ls --all --quiet') {
  process.stdout.write('container-used\\ncontainer-other\\n');
} else if (args[0] === 'container' && args[1] === 'inspect' && args[2] === '--format') {
  for (const id of args.slice(4)) process.stdout.write((id === 'container-used' ? 'sha256:used' : 'sha256:other') + '\\n');
} else if (args[0] === 'image' && args[1] === 'rm') {
  if (args.includes('--force')) process.exit(3);
  const tag = args[2]; state.removed.push(tag); state.images = state.images.filter((image) => image.Repository + ':' + image.Tag !== tag);
  fs.writeFileSync(statePath, JSON.stringify(state));
} else { process.stderr.write('unexpected fake docker args: ' + args.join(' ') + '\\n'); process.exit(2); }
`;
  const docker = path.join(bin, 'docker');
  await writeFile(docker, script, {mode: 0o755});
  return {bin, statePath};
}

async function runRetention(healthy: boolean, releaseId = 'current-release'): Promise<{root: string; state: DockerState; result: string; exitCode: number}> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sprout-retention-'));
  const dataDir = path.join(root, 'data');
  const backups = path.join(dataDir, 'backups');
  await mkdir(backups, {recursive: true});
  const names = ['current-release', 'previous-release', 'old-release'];
  for (const name of names) {
    await mkdir(path.join(backups, name));
    await writeFile(path.join(backups, name, 'tasks.sqlite'), 'fixture');
  }
  await mkdir(path.join(backups, 'notes-folder'));
  await writeFile(path.join(backups, 'notes-folder', 'README.txt'), 'not a database backup');
  const now = Date.now() / 1000;
  await utimes(path.join(backups, names[0]), now - 30, now - 30);
  await utimes(path.join(backups, names[1]), now - 10, now - 10);
  await utimes(path.join(backups, names[2]), now - 20, now - 20);
  const symlinkTarget = path.join(root, 'symlink-target');
  await mkdir(symlinkTarget);
  await symlink(symlinkTarget, path.join(backups, 'preserved-link'));
  const docker = await createDocker(root);
  const server = http.createServer((_request, response) => {
    response.statusCode = healthy ? 200 : 503;
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({status: healthy ? 'up' : 'down'}));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const playbookPath = path.join(root, 'playbook.yml');
  const retentionPath = path.resolve('deploy/ansible/roles/sprout/tasks/retention.yml');
  await writeFile(playbookPath, playbook);
  const extraVars = JSON.stringify({sprout_release_id: releaseId, sprout_previous_release_id: 'previous-release', sprout_data_dir: dataDir, sprout_container_name: 'sprout', sprout_http_port: address.port, sprout_retention_generations: 2, retention_tasks: retentionPath});
  let result = '';
  let exitCode = -1;
  try {
    for (let iteration = 0; iteration < (healthy ? 2 : 1); iteration += 1) {
      const response = await execute('ansible-playbook', ['-i', 'localhost,', '-c', 'local', playbookPath, '--extra-vars', extraVars], {env: {...process.env, PATH: `${docker.bin}:${process.env.PATH ?? ''}`, SPROUT_FAKE_DOCKER_STATE: docker.statePath}, timeout: 30_000, maxBuffer: 64 * 1024});
      result += response.stdout;
    }
    exitCode = 0;
  } catch (error) {
    const failed = error as {stdout?: string; stderr?: string};
    result = `${failed.stdout ?? ''}\n${failed.stderr ?? ''}`;
    exitCode = typeof (error as {code?: unknown}).code === 'number' ? (error as {code: number}).code : 1;
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  const state = DockerStateSchema.parse(JSON.parse(await readFile(docker.statePath, 'utf8')));
  return {root, state, result, exitCode};
}

void test('retention runs after health, keeps two generations, and is idempotent', {skip: !ansibleAvailable}, async (t) => {
  const run = await runRetention(true);
  t.after(async () => {await rm(run.root, {recursive: true, force: true});});
  assert.equal(run.exitCode, 0);
  assert.match(run.result, /failed=0/u);
  assert.deepEqual(run.state.removed.sort(), ['sprout-app:old-release', 'sprout-worker:old-release']);
  assert.ok(run.state.images.some((image) => image.ID === 'sha256:used'), 'image referenced by a container must remain');
  const backups = await readdir(path.join(run.root, 'data/backups'));
  assert.deepEqual(backups.sort(), ['current-release', 'notes-folder', 'preserved-link', 'previous-release']);
  assert.deepEqual(await readdir(path.join(run.root, 'symlink-target')), []);
});

void test('retention health failure performs no deletion', {skip: !ansibleAvailable}, async (t) => {
  const run = await runRetention(false);
  t.after(async () => {await rm(run.root, {recursive: true, force: true});});
  assert.notEqual(run.exitCode, 0);
  assert.match(run.result, /failed=1/u);
  assert.deepEqual(run.state.removed, []);
});

void test('retention refuses a container running a different release', {skip: !ansibleAvailable}, async (t) => {
  const run = await runRetention(true, 'unexpected-release');
  t.after(async () => {await rm(run.root, {recursive: true, force: true});});
  assert.notEqual(run.exitCode, 0);
  assert.match(run.result, /failed=1/u);
  assert.deepEqual(run.state.removed, []);
});
