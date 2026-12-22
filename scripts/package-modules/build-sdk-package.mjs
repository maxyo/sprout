import {spawnSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath, pathToFileURL} from 'node:url';

import {publishBuiltDirectory} from './build-nest-package.mjs';
import {withPackageBuildLock} from './package-build-lock.mjs';

const PROJECT_ROOT = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../..',
);
const SDK_ROOT = path.join(PROJECT_ROOT, 'packages', 'sdk');
const DIST_DIRECTORY = path.join(SDK_ROOT, 'dist');
const TSCONFIG_PATH = path.join(SDK_ROOT, 'tsconfig.json');

function run(command, args, cwd = PROJECT_ROOT) {
    const result = spawnSync(command, args, {
        cwd,
        env: {
            ...process.env,
            npm_config_cache:
                process.env.SPROUT_PACKAGE_NPM_CACHE
                ?? path.join(os.tmpdir(), 'sprout-npm-cache'),
        },
        shell: false,
        stdio: 'inherit',
    });
    if (result.error !== undefined) {
        throw result.error;
    }
    if (result.status !== 0) {
        throw new Error(
            `${command} ${args.join(' ')} failed with status ${result.status}`,
        );
    }
}

function cleanSdkArtifacts() {
    rmSync(DIST_DIRECTORY, {force: true, recursive: true});
    rmSync(path.join(SDK_ROOT, 'tsconfig.tsbuildinfo'), {force: true});
}

async function buildSdkPackage() {
    const stagingDirectory = mkdtempSync(path.join(SDK_ROOT, 'dist-build-'));
    const buildInfoDirectory = mkdtempSync(path.join(SDK_ROOT, 'tsbuildinfo-'));
    try {
        mkdirSync(stagingDirectory, {recursive: true});
        const tscPath = path.join(
            PROJECT_ROOT,
            'node_modules/typescript/bin/tsc',
        );
        run(process.execPath, [
            tscPath,
            '-p',
            TSCONFIG_PATH,
            '--outDir',
            stagingDirectory,
            '--tsBuildInfoFile',
            path.join(buildInfoDirectory, 'tsconfig.tsbuildinfo'),
        ]);
        publishBuiltDirectory(stagingDirectory, DIST_DIRECTORY);
    } finally {
        rmSync(stagingDirectory, {force: true, recursive: true});
        rmSync(buildInfoDirectory, {force: true, recursive: true});
    }
}

async function main() {
    const command = process.argv[2] ?? 'build';
    if (command === 'clean') {
        cleanSdkArtifacts();
        return;
    }
    if (command !== 'build') {
        throw new Error(`Unsupported SDK build command: ${command}`);
    }
    await buildSdkPackage();
}

if (
    process.argv[1] !== undefined
    && import.meta.url === pathToFileURL(process.argv[1]).href
) {
    await withPackageBuildLock(main);
}
