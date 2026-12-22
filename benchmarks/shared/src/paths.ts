import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function resolveContainedPath(root: string, relative: string): string {
    if (path.isAbsolute(relative)) {
        throw new Error(`Path must be relative to ${path.resolve(root)}: ${relative}`);
    }
    const resolvedRoot = path.resolve(root);
    const resolved = path.resolve(resolvedRoot, relative);
    const suffix = path.relative(resolvedRoot, resolved);
    if (suffix.startsWith('..') || path.isAbsolute(suffix)) {
        throw new Error(`Path must stay under ${resolvedRoot}: ${relative}`);
    }
    return resolved;
}

export function ensureDirectory(dir: string): void {
    fs.mkdirSync(dir, {recursive: true});
}

export function makeStateDirectory(prefix: string): string {
    const base = path.isAbsolute(prefix) ? prefix : path.join(os.tmpdir(), prefix);
    ensureDirectory(path.dirname(base));
    return fs.mkdtempSync(base);
}
