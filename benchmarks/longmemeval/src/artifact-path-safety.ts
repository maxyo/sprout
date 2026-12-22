import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {ARTIFACTS_ROOT, resolveContainedPath} from './paths';

export function ensureSafeArtifactDirectory(directory: string): void {
    const resolved = resolveContainedPath(ARTIFACTS_ROOT, directory);
    fs.mkdirSync(ARTIFACTS_ROOT, {recursive: true, mode: 0o700});
    makePrivateArtifactRoot();
    const relative = path.relative(path.resolve(ARTIFACTS_ROOT), resolved);
    let current = path.resolve(ARTIFACTS_ROOT);
    for (const segment of relative.split(path.sep).filter((value) => value.length > 0)) {
        current = path.join(current, segment);
        try {
            fs.mkdirSync(current, {mode: 0o700});
        } catch (error) {
            if (!isFileSystemError(error, 'EEXIST')) throw error;
            assertRealDirectory(current);
        }
    }
}

export function assertSafeArtifactDirectory(directory: string): void {
    const resolved = resolveContainedPath(ARTIFACTS_ROOT, directory);
    const relative = path.relative(path.resolve(ARTIFACTS_ROOT), resolved);
    let current = path.resolve(ARTIFACTS_ROOT);
    makePrivateArtifactRoot();
    for (const segment of relative.split(path.sep).filter((value) => value.length > 0)) {
        current = path.join(current, segment);
        assertRealDirectory(current);
    }
}

export function assertSafeArtifactFile(file: string): void {
    const resolved = resolveContainedPath(ARTIFACTS_ROOT, file);
    assertSafeArtifactDirectory(path.dirname(resolved));
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
        throw new Error(
            `Benchmark artifact path must be a real file, not a symlink or hardlink: ${resolved}`,
        );
    }
}

export function readSafeArtifactFile(file: string): Buffer {
    const resolved = resolveContainedPath(ARTIFACTS_ROOT, file);
    assertSafeArtifactDirectory(path.dirname(resolved));
    const noFollow = fs.constants.O_NOFOLLOW ?? 0;
    let descriptor: number | null = null;
    try {
        descriptor = fs.openSync(resolved, fs.constants.O_RDONLY | noFollow);
        const stat = fs.fstatSync(descriptor);
        if (!stat.isFile() || stat.nlink !== 1) {
            throw new Error(`Benchmark artifact path must be a private regular file: ${resolved}`);
        }
        return fs.readFileSync(descriptor);
    } catch (error) {
        if (isFileSystemError(error, 'ELOOP')) {
            throw new Error(`Benchmark artifact path must be a real file, not a symlink: ${resolved}`);
        }
        throw error;
    } finally {
        if (descriptor !== null) fs.closeSync(descriptor);
    }
}

export function atomicWriteArtifactFile(file: string, content: string): void {
    const resolved = resolveContainedPath(ARTIFACTS_ROOT, file);
    assertSafeArtifactDirectory(path.dirname(resolved));
    if (fs.existsSync(resolved)) assertSafeArtifactFile(resolved);
    const temporary = `${resolved}.tmp-${process.pid}-${randomUUID()}`;
    try {
        fs.writeFileSync(temporary, content, {
            encoding: 'utf8',
            flag: 'wx',
            mode: 0o600,
        });
        fs.renameSync(temporary, resolved);
    } finally {
        fs.rmSync(temporary, {force: true});
    }
}

function assertRealDirectory(directory: string): void {
    const stat = fs.lstatSync(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error(
            `Benchmark artifact path must be a real directory, not a symlink: ${directory}`,
        );
    }
}

function makePrivateArtifactRoot(): void {
    const initial = fs.lstatSync(ARTIFACTS_ROOT);
    if (initial.isSymbolicLink() || !initial.isDirectory()) {
        throw new Error(`Benchmark artifact root must be a real directory: ${ARTIFACTS_ROOT}`);
    }
    if (typeof process.geteuid === 'function' && initial.uid !== process.geteuid()) {
        throw new Error(`Benchmark artifact root must be owned by the current user: ${ARTIFACTS_ROOT}`);
    }
    fs.chmodSync(ARTIFACTS_ROOT, 0o700);
    const stat = fs.lstatSync(ARTIFACTS_ROOT);
    if (stat.isSymbolicLink() || !stat.isDirectory() || (stat.mode & 0o777) !== 0o700) {
        throw new Error(`Benchmark artifact root must be mode 0700: ${ARTIFACTS_ROOT}`);
    }
    if (typeof process.geteuid === 'function' && stat.uid !== process.geteuid()) {
        throw new Error(`Benchmark artifact root must be owned by the current user: ${ARTIFACTS_ROOT}`);
    }
}

function isFileSystemError(error: unknown, code: string): boolean {
    return error instanceof Error
        && 'code' in error
        && (error as NodeJS.ErrnoException).code === code;
}
