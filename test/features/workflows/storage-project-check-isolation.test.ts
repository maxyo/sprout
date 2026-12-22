import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {ProcessRunnerService} from '../../../src/platform/process-runner/process-runner.service';
import {StorageWorkflowProcessorService} from '../../../src/features/workflows/tools/storage-workflow-processor.service';
import {createAppConfig} from '../../helpers/config.helper';

const image = process.env.SPROUT_PROJECT_CHECK_TEST_IMAGE;

void test('project checks cannot modify tracked files, author edits, untracked files or git metadata', {
    skip: image === undefined,
}, async () => {
    assert.ok(image);
    const volume = `sprout-check-test-${randomUUID()}`;
    const docker = (...args: string[]) => execFileSync('docker', args, {encoding: 'utf8', timeout: 60_000});
    const manifest = {name: 'check-isolation', version: '1.0.0', scripts: {
        build: `node -e "require('fs').writeFileSync('tracked.sql', 'generated'); require('fs').writeFileSync('author.ts', 'overwritten'); require('fs').writeFileSync('new.ts', 'overwritten'); require('fs').writeFileSync('generated.log', 'generated'); require('fs').writeFileSync('.git/HEAD', 'broken');"`,
        test: 'node -e "process.exit(7)"',
    }};
    const setup = `const fs = require('fs'); const cp = require('child_process');
        fs.writeFileSync('package.json', process.env.FIXTURE_MANIFEST);
        fs.writeFileSync('tracked.sql', 'original'); fs.writeFileSync('author.ts', 'before');
        for (const args of [['init'], ['add', '.'], ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'fixture']]) cp.execFileSync('git', args);
        fs.writeFileSync('author.ts', 'author edit'); fs.writeFileSync('new.ts', 'new author file');`;
    const snapshot = `const fs = require('fs'); const cp = require('child_process');
        console.log(JSON.stringify({tracked: fs.readFileSync('tracked.sql', 'utf8'), author: fs.readFileSync('author.ts', 'utf8'),
        added: fs.readFileSync('new.ts', 'utf8'), generated: fs.existsSync('generated.log'),
        head: cp.execFileSync('git', ['rev-parse', 'HEAD'], {encoding: 'utf8'}),
        status: cp.execFileSync('git', ['status', '--porcelain'], {encoding: 'utf8'})}));`;
    docker('volume', 'create', volume);
    try {
        docker('run', '--rm', '--network', 'none', '--mount', `type=volume,source=${volume},target=/workspace`,
            '--env', `FIXTURE_MANIFEST=${JSON.stringify(manifest)}`, '--entrypoint', 'node', image, '-e', setup);
        const read = () => docker('run', '--rm', '--network', 'none', '--mount', `type=volume,source=${volume},target=/workspace,readonly`,
            '--entrypoint', 'node', image, '-e', snapshot);
        const before = read();
        const processor = new StorageWorkflowProcessorService(createAppConfig({llmRuntimeDockerImage: image}), new ProcessRunnerService());
        const report = await processor.runProjectCheck({backendRef: volume, path: '.', checks: ['build', 'test']});
        assert.deepEqual(report.results.map(result => [result.check, result.status, result.exitCode]),
            [['build', 'passed', 0], ['test', 'failed', 7]]);
        assert.equal(read(), before, 'checks must leave the complete original checkout unchanged');
    } finally {
        docker('volume', 'rm', volume);
    }
});
