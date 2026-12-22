import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import {test} from 'node:test';

function read(path: string): string {
  return readFileSync(path, 'utf8');
}

void test('deployment has one Docker and Ansible path', () => {
  for (const path of [
    'deploy/docker/app.Dockerfile',
    'deploy/docker/worker.Dockerfile',
    'deploy/config.example.json',
    'deploy/ansible/deploy.sh',
    'deploy/ansible/deploy.yml',
    'deploy/ansible/inventory.example.yml',
    'deploy/ansible/roles/sprout/tasks/main.yml',
    'deploy/ansible/roles/sprout/templates/sprout.service.j2',
  ]) {
    assert.equal(existsSync(path), true, path);
  }
});

void test('worker images package the pinned filesystem-only Claude fork SDK', () => {
  const worker = read('deploy/docker/worker.Dockerfile');
  const evalImage = read('test/eval/Dockerfile.eval');
  const workerCommon = read('docker/lib/worker-common.sh');
  const helper = read('docker/claude-session-fork.mjs');

  for (const [dockerfile, source] of [
    ['deploy/docker/worker.Dockerfile', worker],
    ['test/eval/Dockerfile.eval', evalImage],
  ] as const) {
    assert.match(source, /ARG CODEX_NPM_PACKAGE=@openai\/codex@0\.164\.0/u, dockerfile);
    assert.match(source, /ARG CLAUDE_VERSION=2\.1\.310/u, dockerfile);
    assert.match(source, /ARG CLAUDE_AGENT_SDK_VERSION=0\.3\.310/u, dockerfile);
    assert.match(source, /--prefix \/usr\/local\/lib\/sprout-claude-agent-sdk/u, dockerfile);
    assert.match(source, /--omit=optional(?: \\\n\s*|\s+)--omit=peer/u, dockerfile);
    assert.match(source, /--no-package-lock/u, dockerfile);
    assert.match(source, /-name 'claude-agent-sdk-\*' -print -quit/u, dockerfile);
    assert.match(source, /p\.claudeCodeVersion !== process\.argv\[3\]/u, dockerfile);
    assert.match(source, /typeof sdk\.forkSession!=="function"/u, dockerfile);
    assert.match(source, /docker\/claude-session-fork\.mjs/u, dockerfile);
    if (dockerfile === 'deploy/docker/worker.Dockerfile') {
      assert.match(source, /\/usr\/local\/bin\/claude-session-fork\.mjs \\/u, dockerfile);
    } else {
      assert.match(source, /chmod \+x \/opt\/sprout\/docker\/\*\.mjs/u, dockerfile);
    }
    assert.doesNotMatch(source, /claude --help \| grep -F -- '--fork-session'/u, dockerfile);
  }

  assert.match(
    workerCommon,
    /SPROUT_CLAUDE_AGENT_SDK_NODE_PATH:-\/usr\/local\/lib\/sprout-claude-agent-sdk\/node_modules/u,
  );
  assert.match(helper, /sdk\.forkSession\(sourceSessionId, \{dir: projectCwd\}\)/u);
});

void test('deploy transfers a checksummed image layout incrementally', () => {
  const script = read('deploy/ansible/deploy.sh');
  assert.match(script, /deploy\/docker\/app\.Dockerfile/u);
  assert.match(script, /deploy\/docker\/worker\.Dockerfile/u);
  assert.ok(script.includes('--build-arg "APP_BUILD_TIME=${BUILD_TIME}"'));
  assert.match(script, /docker save "\$\{APP_IMAGE\}" "\$\{WORKER_IMAGE\}"/u);
  assert.match(script, /IMAGE_FILES/u);
  assert.match(script, /SHA256SUMS/u);
  assert.match(script, /sprout_image_layout_src/u);
  assert.match(script, /ansible-playbook/u);
  assert.doesNotMatch(script, /gzip|docker push|docker login/u);
});

void test('playbook bootstraps supported Linux families and activates serially', () => {
  const playbook = read('deploy/ansible/deploy.yml');
  const tasks = read('deploy/ansible/roles/sprout/tasks/main.yml');
  assert.match(playbook, /serial: 1/u);
  assert.match(playbook, /any_errors_fatal: true/u);
  assert.match(tasks, /ansible_os_family in \['Debian', 'RedHat'\]/u);
  assert.match(tasks, /Upload changed image layout files/u);
  assert.match(tasks, /Verify image layout manifest checksum/u);
  assert.match(tasks, /Verify cached image file checksums/u);
  assert.match(tasks, /Build release image archive from cached layers/u);
  assert.match(tasks, /Require exact loaded image identities/u);
  assert.ok((tasks.match(/sprout-preflight/gu)?.length ?? 0) >= 3);
  assert.match(tasks, /Create verified cold database backup/u);
  assert.match(tasks, /Create verified cold memory database backup/u);
  assert.match(tasks, /Verify cold memory database backup/u);
  assert.match(tasks, /Verify memory backup carries a usable graph/u);
  assert.match(tasks, /Migrate memory graph schema/u);
  assert.match(tasks, /dist\/features\/memory\/memory-schema-migrate\.cli\.js/u);
  assert.ok(
    tasks.indexOf('Migrate memory graph schema') < tasks.indexOf('Start Sprout release'),
  );
  assert.match(
    tasks,
    /when: sprout_database\.stat\.exists or sprout_memory_database\.stat\.exists/u,
  );
  assert.match(tasks, /health\/startup/u);
  assert.match(tasks, /health\/ready/u);
});

void test('memory migration uses the same database paths as the application', () => {
  const tasks = read('deploy/ansible/roles/sprout/tasks/main.yml');
  const unit = read('deploy/ansible/roles/sprout/templates/sprout.service.j2');
  const migration = tasks.slice(
    tasks.indexOf('    - name: Migrate memory graph schema'),
    tasks.indexOf('    - name: Install Sprout systemd unit'),
  );
  for (const assignment of [
    'STORAGE_PATH={{ sprout_data_dir }}/tasks.sqlite',
    'MEMORY_STORAGE_PATH={{ sprout_data_dir }}/memory.sqlite',
  ]) {
    assert.ok(migration.includes(`"${assignment}"`), `Migration must set ${assignment}`);
    assert.ok(unit.includes(`-e ${assignment}`), `Application must set ${assignment}`);
  }
});

void test('systemd unit gives the app only its required runtime mounts', () => {
  const unit = read('deploy/ansible/roles/sprout/templates/sprout.service.j2');
  assert.match(unit, /\/var\/run\/docker\.sock/u);
  assert.match(unit, /LLM_RUNTIME_DOCKER_IMAGE/u);
  assert.match(unit, /CONFIG_FILE/u);
  assert.match(unit, /--cap-drop=ALL/u);
  assert.match(unit, /--security-opt=no-new-privileges/u);
});

void test('production supervises the runtime and allows child graceful shutdown before outer termination', () => {
  const unit = read('deploy/ansible/roles/sprout/templates/sprout.service.j2');
  assert.match(read('deploy/docker/app.Dockerfile'), /CMD \["node", "dist\/supervisor\.js"\]/u);
  assert.match(read('package.json'), /node dist\/supervisor\.js/u);
  assert.doesNotMatch(unit, /ConditionPathIsRegular/u);
  assert.ok(unit.indexOf('ExecStartPre=/usr/bin/test -f') < unit.indexOf('ExecStartPre=-/usr/bin/docker rm'));
  assert.match(unit, /TimeoutStopSec=30/u);
  assert.match(unit, /docker stop --time=20/u);
});

