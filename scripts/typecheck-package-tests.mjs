import {spawnSync} from 'node:child_process';
import {existsSync, readdirSync} from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

const projectRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
);
const packagesRoot = path.join(projectRoot, 'packages');
const tscPath = path.join(projectRoot, 'node_modules/typescript/bin/tsc');

const testProjects = readdirSync(packagesRoot, {withFileTypes: true})
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(packagesRoot, entry.name, 'tsconfig.test.json'))
    .filter((configPath) => existsSync(configPath))
    .sort();

let failed = false;
for (const configPath of testProjects) {
    const result = spawnSync(
        process.execPath,
        [
            tscPath,
            '--noEmit',
            '--pretty',
            'false',
            '--target',
            'ES2022',
            '-p',
            configPath,
        ],
        {
            cwd: projectRoot,
            stdio: 'inherit',
        },
    );
    if (result.error !== undefined) {
        throw result.error;
    }
    if (result.status !== 0) {
        failed = true;
    }
}

if (failed) {
    process.exitCode = 1;
}
