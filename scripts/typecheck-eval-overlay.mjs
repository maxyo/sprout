#!/usr/bin/env node
/**
 * Type-checks the eval overlay the way the eval image actually builds it.
 *
 * `test/eval/overlay` is excluded from `tsconfig.test.json`, and it has to be: its files
 * import production code by paths that are only correct **after** `Dockerfile.eval` copies
 * `test/eval/overlay/src/.` over `src/`. In place, `../features/...` points at nothing.
 *
 * The cost of that exclusion is that the overlay is type-checked nowhere except inside a
 * ten-minute Docker build, and a broken overlay therefore surfaces as "docker build failed"
 * during an eval run rather than as a type error in the gate. That is how a caller reading
 * a `status` field its callee never returned survived in the tree long enough for the eval
 * image to stop building entirely.
 *
 * This script reproduces the copy in a temporary tree and runs `tsc` over it, so the same
 * class of error costs seconds instead of a container build.
 */
import {execFileSync} from 'node:child_process';
import {cpSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

const repoRoot = path.resolve(import.meta.dirname, '..');
const workspace = mkdtempSync(path.join(tmpdir(), 'sprout-eval-overlay-'));

try {
    // Same order as the Dockerfile: production sources first, overlay on top.
    cpSync(path.join(repoRoot, 'src'), path.join(workspace, 'src'), {recursive: true});
    cpSync(path.join(repoRoot, 'test', 'eval', 'overlay', 'src'), path.join(workspace, 'src'), {
        recursive: true,
    });

    // Everything the compiler needs to resolve, without copying it.
    for (const entry of ['node_modules', 'packages']) {
        symlinkSync(path.join(repoRoot, entry), path.join(workspace, entry), 'dir');
    }

    // The repo tsconfig, with its relative `paths` re-anchored at the real repo so the
    // @sprout/* and @nicia-ai/* mappings still resolve from the temporary tree.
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
    process.stdout.write('Eval overlay type-checks against the production sources.\n');
} catch (error) {
    process.stderr.write(
        'Eval overlay does not type-check. These errors would otherwise appear only as\n'
        + '"docker build failed" during an eval run.\n',
    );
    process.exitCode = typeof error?.status === 'number' ? error.status : 1;
} finally {
    rmSync(workspace, {recursive: true, force: true});
}
