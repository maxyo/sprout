import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {
    existsSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
    statSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import {test} from 'node:test';

import type {SpawnedProcess, ProcessRunnerService} from '../../../src/platform/process-runner/process-runner.service';
import {StorageWorkflowProcessorService} from '../../../src/features/workflows/tools/storage-workflow-processor.service';
import {createAppConfig} from '../../helpers/config.helper';

void test('storage processor sizes containers from the runtime policy and networks them from storages.processorNetworkMode', async () => {
    let dockerArgs: string[] = [];
    let envFilePath: string | null = null;
    let envFileContents = '';
    const token = 'processor-secret-token';
    const encodedToken = Buffer.from(token, 'utf8').toString('base64');
    const runner = {
        spawn(command: string, args: string[], options?: {stdio?: unknown}): SpawnedProcess {
            assert.equal(command, 'docker');
            dockerArgs = args;
            assert.deepEqual(options?.stdio, ['ignore', 'pipe', 'pipe']);
            envFilePath = argumentValue(args, '--env-file') ?? null;
            assert.ok(envFilePath);
            assert.notEqual(envFilePath, '/dev/stdin');
            assert.equal(statSync(envFilePath).mode & 0o777, 0o600);
            assert.equal(statSync(path.dirname(envFilePath)).mode & 0o777, 0o700);
            envFileContents = readFileSync(envFilePath, 'utf8');
            const child = new ProcessorProcess();
            process.nextTick(() => {
                child.stdout.end(JSON.stringify({
                    branch: 'feature/storage',
                    baseBranch: 'main',
                    baseSha: 'b'.repeat(40),
                    headSha: 'a'.repeat(40),
                }));
                child.emit('close', 0, null);
            });
            return child;
        },
    } as ProcessRunnerService;
    const processor = new StorageWorkflowProcessorService(
        createAppConfig({
            llmRuntimePolicy: {
                resources: {
                    memoryBytes: 805_306_368,
                    mcplsMemoryBytes: 1_073_741_824,
                    pidsLimit: 64,
                },
                network: {mode: 'none'},
            },
        }),
        runner,
    );

    await processor.checkout({
        backendRef: 'sprout-storage-test',
        path: 'repo',
        repositoryUrl: 'https://git.example.test/group/project.git',
        branch: 'feature/storage',
        baseBranch: 'main',
        git: {
            kind: 'git_http',
            username: 'oauth2',
            password: token,
        },
    });

    assert.ok(dockerArgs);
    assert.equal(argumentValue(dockerArgs, '--memory'), '805306368');
    assert.equal(argumentValue(dockerArgs, '--pids-limit'), '64');
    assert.equal(argumentValue(dockerArgs, '--network'), 'host');
    assert.equal(dockerArgs.includes(token), false);
    assert.equal(dockerArgs.includes(encodedToken), false);
    assert.doesNotMatch(dockerArgs.join(' '), /GIT_TOKEN|GIT_AUTH_USER/);
    assert.doesNotMatch(envFileContents, new RegExp(token));
    assert.match(envFileContents, new RegExp(`GIT_TOKEN__BASE64=${encodedToken}`));
    assert.ok(envFilePath);
    assert.equal(existsSync(envFilePath), false);
    assert.equal(existsSync(path.dirname(envFilePath)), false);
});

void test('storages.processorNetworkMode=none isolates configured storage operations', async () => {
    let dockerArgs: string[] = [];
    const runner = {
        spawn(command: string, args: string[]): SpawnedProcess {
            assert.equal(command, 'docker');
            dockerArgs = args;
            const child = new ProcessorProcess();
            process.nextTick(() => {
                child.stdout.end(JSON.stringify({
                    command: 'ci',
                    lockfile: 'package-lock.json',
                    inputDigest: `sha256:${'a'.repeat(64)}`,
                }));
                child.emit('close', 0, null);
            });
            return child;
        },
    } as ProcessRunnerService;

    const hostNetworked = new StorageWorkflowProcessorService(createAppConfig(), runner);
    await hostNetworked.installNpmDependencies({backendRef: 'sprout-storage-test', path: 'repo'});
    assert.equal(argumentValue(dockerArgs, '--network'), 'host');

    const isolated = new StorageWorkflowProcessorService(
        createAppConfig({storagesProcessorNetworkMode: 'none'}),
        runner,
    );
    await isolated.installNpmDependencies({backendRef: 'sprout-storage-test', path: 'repo'});
    assert.equal(argumentValue(dockerArgs, '--network'), 'none');
});

void test('npm installs share the configured host cache volume by default', async () => {
    const capture = npmInstallRunner();
    const processor = new StorageWorkflowProcessorService(createAppConfig(), capture.runner);

    await processor.installNpmDependencies({backendRef: 'sprout-storage-test', path: 'repo'});

    assert.deepEqual(argumentValues(capture.dockerArgs, '--mount'), [
        'type=volume,source=sprout-storage-test,target=/workspace',
        'type=volume,source=sprout-npm-cache,target=/npm-cache',
    ]);
    assert.equal(
        envFileValue(capture.envFileContents, 'NPM_CONFIG_CACHE'),
        '/npm-cache',
    );
});

void test('useCache=false installs without the shared npm cache volume', async () => {
    const capture = npmInstallRunner();
    const processor = new StorageWorkflowProcessorService(createAppConfig(), capture.runner);

    await processor.installNpmDependencies({
        backendRef: 'sprout-storage-test',
        path: 'repo',
        useCache: false,
    });

    assert.deepEqual(argumentValues(capture.dockerArgs, '--mount'), [
        'type=volume,source=sprout-storage-test,target=/workspace',
    ]);
    assert.equal(capture.dockerArgs.join(' ').includes('/npm-cache'), false);
    assert.equal(envFileValue(capture.envFileContents, 'NPM_CONFIG_CACHE'), undefined);
});

void test('an empty storages.npmCacheVolume disables the shared npm cache globally', async () => {
    const capture = npmInstallRunner();
    const processor = new StorageWorkflowProcessorService(
        createAppConfig({storagesNpmCacheVolume: ''}),
        capture.runner,
    );

    await processor.installNpmDependencies({
        backendRef: 'sprout-storage-test',
        path: 'repo',
        useCache: true,
    });

    assert.deepEqual(argumentValues(capture.dockerArgs, '--mount'), [
        'type=volume,source=sprout-storage-test,target=/workspace',
    ]);
    assert.equal(envFileValue(capture.envFileContents, 'NPM_CONFIG_CACHE'), undefined);
});

void test('untrusted-code operations never mount the shared npm cache volume', async () => {
    let dockerArgs: string[] = [];
    const runner = {
        spawn(command: string, args: string[]): SpawnedProcess {
            assert.equal(command, 'docker');
            dockerArgs = args;
            const child = new ProcessorProcess();
            process.nextTick(() => {
                child.stdout.end(args.some((arg) => arg.startsWith('sprout-storage-checkout-'))
                    ? JSON.stringify({
                        branch: 'feature/storage',
                        baseBranch: 'main',
                        baseSha: 'b'.repeat(40),
                        headSha: 'a'.repeat(40),
                    })
                    : JSON.stringify({
                        schemaVersion: 1,
                        results: [{
                            check: 'lint',
                            status: 'passed',
                            exitCode: 0,
                            durationMs: 10,
                            outputTail: '',
                            outputTruncated: false,
                        }],
                    }));
                child.emit('close', 0, null);
            });
            return child;
        },
    } as ProcessRunnerService;
    const processor = new StorageWorkflowProcessorService(createAppConfig(), runner);

    await processor.runProjectCheck({
        backendRef: 'sprout-storage-test',
        path: 'repo',
        checks: ['lint'],
    });
    assert.deepEqual(argumentValues(dockerArgs, '--mount'), [
        'type=volume,source=sprout-storage-test,target=/source-workspace,readonly',
    ]);

    await processor.checkout({
        backendRef: 'sprout-storage-test-checkout',
        path: 'repo',
        repositoryUrl: 'https://git.example.test/group/project.git',
        branch: 'feature/storage',
        baseBranch: 'main',
    });
    assert.deepEqual(argumentValues(dockerArgs, '--mount'), [
        'type=volume,source=sprout-storage-test-checkout,target=/workspace',
    ]);
});

void test('project checks run without network regardless of storages.processorNetworkMode', async () => {
    let dockerArgs: string[] = [];
    const runner = {
        spawn(command: string, args: string[]): SpawnedProcess {
            assert.equal(command, 'docker');
            dockerArgs = args;
            const child = new ProcessorProcess();
            process.nextTick(() => {
                child.stdout.end(JSON.stringify({
                    schemaVersion: 1,
                    results: [{
                        check: 'lint',
                        status: 'passed',
                        exitCode: 0,
                        durationMs: 10,
                        outputTail: '',
                        outputTruncated: false,
                    }],
                }));
                child.emit('close', 0, null);
            });
            return child;
        },
    } as ProcessRunnerService;
    const processor = new StorageWorkflowProcessorService(
        createAppConfig({storagesProcessorNetworkMode: 'bridge'}),
        runner,
    );

    await processor.runProjectCheck({
        backendRef: 'sprout-storage-test',
        path: 'repo',
        checks: ['lint'],
    });

    assert.equal(argumentValue(dockerArgs, '--network'), 'none');
});

void test('workspace diff paths cross the Docker env boundary as one exact JSON array', async () => {
    let envFileContents = '';
    const runner = {
        spawn(command: string, args: string[]): SpawnedProcess {
            assert.equal(command, 'docker');
            const envFilePath = argumentValue(args, '--env-file');
            assert.ok(envFilePath);
            envFileContents = readFileSync(envFilePath, 'utf8');
            const child = new ProcessorProcess();
            process.nextTick(() => {
                child.stdout.end(JSON.stringify({
                    schemaVersion: 1,
                    head: 'a'.repeat(40),
                    files: [],
                    filesTruncated: false,
                    totalFiles: 0,
                    totalInsertions: 0,
                    totalDeletions: 0,
                    patchBudgetExhausted: false,
                    errors: [],
                }));
                child.emit('close', 0, null);
            });
            return child;
        },
    } as ProcessRunnerService;
    const processor = new StorageWorkflowProcessorService(createAppConfig(), runner);

    await processor.readWorkspaceDiff({
        backendRef: 'sprout-storage-test',
        path: 'repo',
        paths: ['src/first.ts', 'src/second file.ts'],
    });

    const encoded = envFileContents
        .split('\n')
        .find((line) => line.startsWith('DIFF_PATHS_JSON__BASE64='))
        ?.slice('DIFF_PATHS_JSON__BASE64='.length);
    assert.ok(encoded);
    const decoded = Buffer.from(encoded, 'base64').toString('utf8');
    assert.equal(decoded.includes('\0'), false);
    assert.deepEqual(JSON.parse(decoded), ['src/first.ts', 'src/second file.ts']);
});

void test('storage processor removes its secret env file when Docker fails without exposing credentials', async () => {
    let envFilePath: string | null = null;
    let dockerArgs: string[] = [];
    const token = 'failed-processor-secret';
    const encodedToken = Buffer.from(token, 'utf8').toString('base64');
    const runner = {
        spawn(command: string, args: string[]): SpawnedProcess {
            assert.equal(command, 'docker');
            dockerArgs = args;
            envFilePath = argumentValue(args, '--env-file') ?? null;
            assert.ok(envFilePath);
            assert.equal(existsSync(envFilePath), true);
            const child = new ProcessorProcess();
            process.nextTick(() => {
                child.stderr.end('Docker rejected the processor invocation.');
                child.emit('close', 125, null);
            });
            return child;
        },
    } as ProcessRunnerService;
    const processor = new StorageWorkflowProcessorService(createAppConfig(), runner);

    await assert.rejects(
        processor.checkout({
            backendRef: 'sprout-storage-test',
            path: 'repo',
            repositoryUrl: 'https://git.example.test/group/project.git',
            branch: 'feature/storage',
            baseBranch: 'main',
            git: {
                kind: 'git_http',
                username: 'oauth2',
                password: token,
            },
        }),
        (error: unknown) => {
            assert.ok(error instanceof Error);
            assert.match(error.message, /exit code 125/);
            assert.doesNotMatch(error.message, new RegExp(`${token}|${encodedToken}`));
            return true;
        },
    );

    assert.equal(dockerArgs.includes(token), false);
    assert.equal(dockerArgs.includes(encodedToken), false);
    assert.ok(envFilePath);
    assert.equal(existsSync(envFilePath), false);
    assert.equal(existsSync(path.dirname(envFilePath)), false);
});

void test('storage processor removes its secret env file when Docker spawn throws synchronously', async () => {
    let envFilePath: string | null = null;
    const token = 'spawn-throw-secret';
    const runner = {
        spawn(command: string, args: string[]): SpawnedProcess {
            assert.equal(command, 'docker');
            envFilePath = argumentValue(args, '--env-file') ?? null;
            assert.ok(envFilePath);
            assert.equal(existsSync(envFilePath), true);
            throw new Error('Synthetic Docker spawn failure.');
        },
    } as ProcessRunnerService;
    const processor = new StorageWorkflowProcessorService(createAppConfig(), runner);

    await assert.rejects(
        processor.checkout({
            backendRef: 'sprout-storage-test',
            path: 'repo',
            repositoryUrl: 'https://git.example.test/group/project.git',
            branch: 'feature/storage',
            baseBranch: 'main',
            git: {
                kind: 'git_http',
                username: 'oauth2',
                password: token,
            },
        }),
        (error: unknown) => {
            assert.ok(error instanceof Error);
            assert.match(error.message, /Synthetic Docker spawn failure/);
            assert.doesNotMatch(error.message, new RegExp(token));
            return true;
        },
    );

    assert.ok(envFilePath);
    assert.equal(existsSync(envFilePath), false);
    assert.equal(existsSync(path.dirname(envFilePath)), false);
});

void test('storage processor removes its secret env file when aborted before Docker spawn', async () => {
    const temporaryRoot = mkdtempSync(path.join(tmpdir(), 'sprout-storage-abort-test-'));
    const previousTmpDir = process.env.TMPDIR;
    process.env.TMPDIR = temporaryRoot;
    let spawnCalls = 0;
    try {
        const runner = {
            spawn(): SpawnedProcess {
                spawnCalls += 1;
                throw new Error('Docker must not be spawned for an aborted processor.');
            },
        } as ProcessRunnerService;
        const processor = new StorageWorkflowProcessorService(createAppConfig(), runner);
        const abortController = new AbortController();
        abortController.abort(new Error('Processor cancelled before spawn.'));

        await assert.rejects(
            processor.checkout({
                backendRef: 'sprout-storage-test',
                path: 'repo',
                repositoryUrl: 'https://git.example.test/group/project.git',
                branch: 'feature/storage',
                baseBranch: 'main',
                signal: abortController.signal,
            }),
            /Processor cancelled before spawn/,
        );

        assert.equal(spawnCalls, 0);
        assert.deepEqual(readdirSync(temporaryRoot), []);
    } finally {
        if (previousTmpDir === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = previousTmpDir;
        rmSync(temporaryRoot, {recursive: true, force: true});
    }
});

class ProcessorProcess extends EventEmitter implements SpawnedProcess {
    readonly stdout = new PassThrough();
    readonly stderr = new PassThrough();
    readonly stdin = new PassThrough();
    killed = false;

    kill(): boolean {
        this.killed = true;
        return true;
    }
}

function argumentValue(args: readonly string[], name: string): string | undefined {
    const index = args.indexOf(name);
    return index < 0 ? undefined : args[index + 1];
}

type NpmInstallCapture = {
    readonly runner: ProcessRunnerService;
    readonly dockerArgs: string[];
    readonly envFileContents: string;
};

function npmInstallRunner(): NpmInstallCapture {
    let dockerArgs: string[] = [];
    let envFileContents = '';
    const runner = {
        spawn(command: string, args: string[]): SpawnedProcess {
            assert.equal(command, 'docker');
            dockerArgs = args;
            const envFilePath = argumentValue(args, '--env-file');
            assert.ok(envFilePath);
            envFileContents = readFileSync(envFilePath, 'utf8');
            const child = new ProcessorProcess();
            process.nextTick(() => {
                child.stdout.end(JSON.stringify({
                    command: 'ci',
                    lockfile: 'package-lock.json',
                    inputDigest: `sha256:${'a'.repeat(64)}`,
                }));
                child.emit('close', 0, null);
            });
            return child;
        },
    } as ProcessRunnerService;
    return {
        runner,
        get dockerArgs(): string[] {
            return dockerArgs;
        },
        get envFileContents(): string {
            return envFileContents;
        },
    };
}

function envFileValue(contents: string, key: string): string | undefined {
    const prefix = `${key}__BASE64=`;
    const line = contents.split('\n').find((entry) => entry.startsWith(prefix));
    return line === undefined
        ? undefined
        : Buffer.from(line.slice(prefix.length), 'base64').toString('utf8');
}

function argumentValues(args: readonly string[], name: string): string[] {
    const values: string[] = [];
    for (let index = 0; index < args.length; index += 1) {
        if (args[index] !== name) continue;
        const value = args[index + 1];
        if (value !== undefined) values.push(value);
    }
    return values;
}

void test('commit processor uses the authenticated connection identity instead of an unverified caller identity', async () => {
    let env = '';
    const runner = {
        spawn(_command: string, args: string[]): SpawnedProcess {
            env = readFileSync(argumentValue(args, '--env-file')!, 'utf8');
            const child = new ProcessorProcess();
            process.nextTick(() => {
                child.stdout.end(JSON.stringify({branch: 'feature/test', committed: true, pushed: true, commitSha: 'a'.repeat(40)}));
                child.emit('close', 0, null);
            });
            return child;
        },
    } as ProcessRunnerService;
    const processor = new StorageWorkflowProcessorService(createAppConfig(), runner);
    await processor.commitAndPushRepository({
        backendRef: 'sprout-storage-test', path: '.', repositoryUrl: 'https://git.example.test/group/project.git',
        message: 'Implement task', expectedHeadSha: 'b'.repeat(40), branch: 'feature/test',
        authorName: 'unverified', authorEmail: 'sprout@local',
        git: {kind: 'git_http', username: 'oauth2', password: 'test-secret', commitIdentity: {name: 'Verified User', email: 'verified@example.test'}},
    });
    assert.match(env, new RegExp(`GIT_AUTHOR_NAME__BASE64=${Buffer.from('Verified User').toString('base64')}`));
    assert.match(env, new RegExp(`GIT_AUTHOR_EMAIL__BASE64=${Buffer.from('verified@example.test').toString('base64')}`));
    assert.doesNotMatch(env, new RegExp(Buffer.from('sprout@local').toString('base64')));
});
