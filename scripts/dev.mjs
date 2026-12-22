import {spawn} from 'node:child_process';
import {existsSync, mkdirSync} from 'node:fs';
import path from 'node:path';

import {
    prepareDevBuildState,
    recordSuccessfulDevBuild,
} from './dev-build-state.mjs';
import {monitorTypeScriptCompilation} from './dev-tsc-monitor.mjs';

const cwd = process.cwd();
const cacheDirectory = path.join(cwd, 'node_modules/.cache/sprout');
const tscBuildInfoPath = path.join(cacheDirectory, 'server-dev.tsbuildinfo');
const tscBuildStatePath = path.join(cacheDirectory, 'server-dev-state.json');
const tscCliPath = path.join(cwd, 'node_modules/typescript/bin/tsc');
const tsconfigPath = path.join(cwd, 'tsconfig.json');

function extractInspectArgs() {
    const raw = process.env.NODE_OPTIONS ?? '';
    if (!raw.trim()) return [];
    const tokens = raw.split(/\s+/).filter(Boolean);
    const keep = [];
    const inspect = [];
    for (const token of tokens) {
        if (/^--inspect(-brk|-port)?(=.*)?$/.test(token)) {
            inspect.push(token);
        } else {
            keep.push(token);
        }
    }
    process.env.NODE_OPTIONS = keep.join(' ');
    return inspect;
}

const childInspectArgs = extractInspectArgs();

mkdirSync(cacheDirectory, {recursive: true});
const devBuildState = prepareDevBuildState({
    buildInfoPath: tscBuildInfoPath,
    statePath: tscBuildStatePath,
    tsconfigPath,
});
const entrypoint = path.join(devBuildState.outputDirectory, 'main.js');
process.stdout.write(
    `[dev] TypeScript build cache: ${devBuildState.reuseBuildInfo ? 'reused' : 'reset'}\n`,
);

function run(cmd, args, opts = {}) {
    return spawn(cmd, args, {
        stdio: 'inherit',
        shell: false,
        env: process.env,
        ...opts,
    });
}

function waitForExit(child) {
    return new Promise((resolve) => {
        child.once('exit', (code, signal) => resolve({code, signal}));
    });
}

const tsc = run(process.execPath, [
    tscCliPath,
    '--project',
    tsconfigPath,
    '--watch',
    '--preserveWatchOutput',
    '--pretty',
    'false',
    '--incremental',
    '--noEmitOnError',
    'true',
    '--tsBuildInfoFile',
    tscBuildInfoPath,
], {
    stdio: ['inherit', 'pipe', 'inherit'],
});
const initialCompilation = monitorTypeScriptCompilation(
    tsc,
    () => recordSuccessfulDevBuild(devBuildState),
);
tsc.stdout.pipe(process.stdout);

let app = null;
let shuttingDown = false;

function shutdown(signal = 'SIGTERM') {
    if (shuttingDown) return;
    shuttingDown = true;
    if (app && app.exitCode === null) app.kill(signal);
    if (tsc && tsc.exitCode === null) tsc.kill(signal);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

tsc.on('exit', (code, signal) => {
    if (!shuttingDown) {
        console.error(`[dev] tsc --watch exited unexpectedly (code=${code} signal=${signal})`);
        shutdown('SIGTERM');
        process.exitCode = code ?? 1;
    }
});

try {
    await initialCompilation;
} catch (error) {
    console.error(`[dev] ${error instanceof Error ? error.message : String(error)}`);
    shutdown('SIGTERM');
    process.exit(1);
}
if (!existsSync(entrypoint)) {
    console.error(`[dev] initial compilation did not produce ${entrypoint}`);
    shutdown('SIGTERM');
    process.exit(1);
}

app = run('node', [
    ...childInspectArgs,
    '--enable-source-maps',
    '--watch',
    path.relative(cwd, entrypoint),
], {
    env: {
        ...process.env,
        APP_NAME: process.env.APP_NAME ?? 'sprout',
        CONFIG_FILE: process.env.CONFIG_FILE ?? './config.json',
    },
});

const {code} = await waitForExit(app);
const exitCode = process.exitCode ?? code ?? 0;
shutdown('SIGTERM');
process.exit(exitCode);
