#!/usr/bin/env node
/**
 * Type-checks the sprout-memory bench overlay the way its image actually builds it.
 *
 * `benchmarks/sprout-memory/overlay/src` imports production code by paths that are only
 * correct AFTER `benchmarks/sprout-memory/Dockerfile` copies `src/`, then the eval
 * overlay, then this overlay into one tree. In place, `../features/...` points at
 * nothing, so the overlay is excluded from ESLint and from every tsconfig — which would
 * otherwise leave it type-checked nowhere but inside a ten-minute container build.
 *
 * This reproduces both copies, in the Dockerfile's order, and runs `tsc` over the result.
 */
import {execFileSync} from 'node:child_process';
import {cpSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

const benchmarkRoot = path.resolve(import.meta.dirname, '..');
const repoRoot = path.resolve(benchmarkRoot, '..', '..');
const workspace = mkdtempSync(path.join(tmpdir(), 'sprout-memory-overlay-'));

try {
    // Same order as the Dockerfile: production, then the eval overlay, then this one.
    cpSync(path.join(repoRoot, 'src'), path.join(workspace, 'src'), {recursive: true});
    cpSync(path.join(repoRoot, 'test', 'eval', 'overlay', 'src'), path.join(workspace, 'src'), {
        recursive: true,
    });
    cpSync(path.join(benchmarkRoot, 'overlay', 'src'), path.join(workspace, 'src'), {
        recursive: true,
    });

    for (const entry of ['node_modules', 'packages']) {
        symlinkSync(path.join(repoRoot, entry), path.join(workspace, entry), 'dir');
    }

    const base = JSON.parse(
        execFileSync(
            path.join(repoRoot, 'node_modules', '.bin', 'tsc'),
            ['--showConfig', '-p', path.join(repoRoot, 'tsconfig.json')],
            {encoding: 'utf8', cwd: repoRoot},
        ),
    );
    const options = {...base.compilerOptions};
    delete options.outDir;
    delete options.tsBuildInfoFile;
    options.noEmit = true;
    options.baseUrl = repoRoot;
    if (options.paths !== undefined) {
        options.paths = Object.fromEntries(
            Object.entries(options.paths).map(([key, targets]) => [
                key,
                targets.map((target) => path.resolve(repoRoot, target)),
            ]),
        );
    }
    writeFileSync(
        path.join(workspace, 'tsconfig.json'),
        JSON.stringify({compilerOptions: options, include: ['src']}, null, 2),
        'utf8',
    );

    execFileSync(path.join(repoRoot, 'node_modules', '.bin', 'tsc'), ['--noEmit', '-p', '.'], {
        cwd: workspace,
        stdio: 'inherit',
    });
    process.stdout.write(
        'sprout-memory bench overlay type-checks against the production and eval sources.\n',
    );
} catch (error) {
    process.stderr.write(
        'sprout-memory bench overlay does not type-check. These errors would otherwise appear\n'
        + 'only as "docker build failed" during a benchmark run.\n',
    );
    process.exitCode = typeof error?.status === 'number' ? error.status : 1;
} finally {
    rmSync(workspace, {recursive: true, force: true});
}
