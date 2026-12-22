import {createHash, randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {FeatureBenchInstance} from './contracts';
import {runtimeSignature} from './dataset';
import {dockerImageId} from './docker';
import {commandSucceeds, runCommand} from './process';
import {BENCHMARK_ROOT, FIXTURES_ROOT, REPOSITORY_ROOT, UPSTREAM_ROOT} from './paths';

export type PreparedFixture = {
    name: string;
    root: string;
    repository: string;
    patches: string;
};

export async function prepareFixture(
    instance: FeatureBenchInstance,
    datasetSha: string,
): Promise<PreparedFixture> {
    const name = `fb-${createHash('sha256').update(`${datasetSha}:${instance.instance_id}`).digest('hex').slice(0, 24)}`;
    const root = path.join(FIXTURES_ROOT, name);
    const repository = path.join(root, 'repository');
    const patches = path.join(root, 'patches');
    const metadataPath = path.join(root, 'fixture.json');
    const signature = runtimeSignature(instance);
    if (!await commandSucceeds('docker', ['image', 'inspect', signature.imageName], REPOSITORY_ROOT)) {
        await runCommand('docker', ['pull', signature.imageName], {cwd: REPOSITORY_ROOT});
    }
    const imageId = await dockerImageId(signature.imageName);
    if (fs.existsSync(metadataPath) && fs.existsSync(repository)) {
        const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8')) as unknown;
        if (fixtureMetadataMatches(metadata, instance.instance_id, datasetSha, signature.imageName, imageId)) {
            fs.mkdirSync(patches, {recursive: true});
            return {name, root, repository, patches};
        }
        fs.rmSync(root, {recursive: true, force: true});
    }
    fs.mkdirSync(root, {recursive: true});
    fs.mkdirSync(patches, {recursive: true});
    const container = `sprout-fb-init-${randomUUID().slice(0, 8)}`;
    const instancePath = path.join(root, 'instance.json');
    const logPath = path.join(root, 'initialize.log');
    fs.writeFileSync(instancePath, `${JSON.stringify(instance)}\n`, 'utf8');
    try {
        await runCommand('docker', [
            'run', '-d', '--name', container,
            '--platform', 'linux/amd64',
            '--entrypoint', '/bin/bash',
            signature.imageName, '-lc', 'tail -f /dev/null',
        ], {cwd: REPOSITORY_ROOT, quiet: true});
        await runCommand('uv', [
            'run', '--project', UPSTREAM_ROOT,
            'python', path.join(BENCHMARK_ROOT, 'scripts', 'initialize_fixture.py'),
            '--container', container,
            '--instance', instancePath,
            '--log', logPath,
        ], {cwd: REPOSITORY_ROOT});
        fs.mkdirSync(repository, {recursive: true});
        await runCommand('docker', ['cp', `${container}:/testbed/.`, repository], {
            cwd: REPOSITORY_ROOT,
            quiet: true,
        });
        removeNestedGitMetadata(repository);
        assertHiddenTestsAbsent(repository, instance.FAIL_TO_PASS);
        fs.writeFileSync(metadataPath, `${JSON.stringify({
            instanceId: instance.instance_id,
            datasetSha,
            imageName: signature.imageName,
            imageId,
        }, null, 2)}\n`, 'utf8');
        return {name, root, repository, patches};
    } catch (error) {
        fs.rmSync(repository, {recursive: true, force: true});
        throw error;
    } finally {
        await runCommand('docker', ['rm', '-f', container], {cwd: REPOSITORY_ROOT, quiet: true}).catch(() => {});
    }
}

export function writeFixturePatch(fixture: PreparedFixture, name: string, patch: string): string {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(name)) throw new Error(`Unsafe fixture patch name: ${name}`);
    fs.mkdirSync(fixture.patches, {recursive: true});
    fs.writeFileSync(path.join(fixture.patches, name), patch.endsWith('\n') ? patch : `${patch}\n`, 'utf8');
    return name;
}

function removeNestedGitMetadata(directory: string): void {
    for (const entry of fs.readdirSync(directory, {withFileTypes: true})) {
        const target = path.join(directory, entry.name);
        if (entry.name === '.git') {
            fs.rmSync(target, {recursive: true, force: true});
        } else if (entry.isDirectory() && !entry.isSymbolicLink()) {
            removeNestedGitMetadata(target);
        }
    }
}

export function fixtureMetadataMatches(
    value: unknown,
    instanceId: string,
    datasetSha: string,
    imageName: string,
    imageId: string,
): boolean {
    return value !== null
        && typeof value === 'object'
        && 'instanceId' in value
        && 'datasetSha' in value
        && 'imageName' in value
        && 'imageId' in value
        && value.instanceId === instanceId
        && value.datasetSha === datasetSha
        && value.imageName === imageName
        && value.imageId === imageId;
}

function assertHiddenTestsAbsent(repository: string, tests: string[]): void {
    for (const test of tests) {
        const relative = test.replace(/^\/testbed\//u, '').split('::', 1)[0] ?? '';
        if (!relative || path.isAbsolute(relative) || relative.split('/').includes('..')) continue;
        if (fs.existsSync(path.join(repository, relative))) {
            throw new Error(`FeatureBench clean-room fixture still exposes FAIL_TO_PASS path ${relative}`);
        }
    }
}
