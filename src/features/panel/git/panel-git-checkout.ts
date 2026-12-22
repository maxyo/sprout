import {createHash} from 'node:crypto';
import {mkdtemp, mkdir, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Readable, Transform, Writable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {createGunzip} from 'node:zlib';
import {extract} from 'tar-stream';
import {z} from 'zod';
import type {InstalledSproutPackage} from '../../integrations/packages/installed-sprout-package-registry.service';

const PackageIdentitySchema = z.object({name: z.string(), version: z.string(), dependencies: z.record(z.string(), z.string()).default({}), peerDependencies: z.record(z.string(), z.string()).default({})});

export async function withPanelGitCheckout<T>(archive: Buffer, run: (directory: string) => Promise<T>): Promise<T> {
    const directory = await mkdtemp(path.join(tmpdir(), 'sprout-panel-git-'));
    try {
        const extractor = extract();
        let entries = 0;
        let bytes = 0;
        let root: string | undefined;
        const seen = new Set<string>();
        const bound = new Transform({transform(chunk: Buffer, _encoding, callback) {
            bytes += chunk.byteLength;
            callback(bytes > 128 * 1024 * 1024 ? new Error('Repository archive exceeds 128 MiB.') : null, chunk);
        }});
        extractor.on('entry', (header, stream, next) => {
            void (async () => {
                if (++entries > 30_000) throw new Error('Repository archive has too many entries.');
                if (header.type !== 'file' && header.type !== 'directory') throw new Error('Repository archive contains an unsupported link or special file.');
                const segments = header.name.replace(/\/$/u, '').split('/');
                if (segments.some((segment) => !segment || segment === '.' || segment === '..' || segment === '.git' || segment.includes('\\') || segment.includes('\0'))) throw new Error('Repository archive has an unsafe path.');
                root ??= segments[0];
                if (segments[0] !== root) throw new Error('Repository archive has multiple roots.');
                const relative = segments.slice(1).join('/');
                if (seen.has(relative)) throw new Error('Repository archive has duplicate paths.');
                seen.add(relative);
                const destination = path.join(directory, relative);
                if (header.type === 'directory') { await mkdir(destination, {recursive: true}); stream.resume(); }
                else {
                    if (!relative || header.size > 16 * 1024 * 1024) throw new Error('Repository archive file is too large.');
                    await mkdir(path.dirname(destination), {recursive: true});
                    const chunks: Buffer[] = [];
                    for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
                    await writeFile(destination, Buffer.concat(chunks), {flag: 'wx', mode: 0o600});
                }
                next();
            })().catch((error: unknown) => { extractor.destroy(error instanceof Error ? error : new Error('Invalid repository archive.')); });
        });
        const sink = new Writable({
            write(chunk: Buffer, _encoding, callback) {
                if (extractor.write(chunk)) callback();
                else extractor.once('drain', callback);
            },
            final(callback) { extractor.once('finish', callback); extractor.end(null); },
            destroy(error, callback) { extractor.destroy(error); callback(error); },
        });
        extractor.on('error', (error) => { sink.destroy(error); });
        await pipeline(Readable.from(archive), createGunzip(), bound, sink);
        if (entries === 0) throw new Error('Repository archive is empty.');
        return await run(directory);
    } finally { await rm(directory, {recursive: true, force: true}); }
}

export async function verifyPanelGitPackage(checkout: string, packageDirectory: string, installed: InstalledSproutPackage): Promise<void> {
    const remoteRoot = path.join(checkout, packageDirectory);
    const [remotePackage, installedPackage] = await Promise.all([
        readFile(path.join(remoteRoot, 'package.json'), 'utf8'), readFile(installed.packageJsonPath, 'utf8'),
    ]);
    const remote = PackageIdentitySchema.parse(JSON.parse(remotePackage));
    const local = PackageIdentitySchema.parse(JSON.parse(installedPackage));
    if (JSON.stringify(canonical(remote)) !== JSON.stringify(canonical(local))) throw new Error('Repository package identity or dependency declarations differ from the installed package.');
    for (const metadata of [installed.metadata.workflows, installed.metadata.agents]) {
        if (metadata === undefined) continue;
        const localFiles = await inventory(path.join(installed.packageRoot, metadata.directory));
        const remoteFiles = await inventory(path.join(remoteRoot, metadata.directory));
        if (JSON.stringify(localFiles) !== JSON.stringify(remoteFiles)) throw new Error('Repository workflow or agent files differ from the installed package. Deploy that exact base revision before editing it.');
    }
}

async function inventory(directory: string, prefix = ''): Promise<Array<[string, string]>> {
    const rows: Array<[string, string]> = [];
    for (const entry of (await readdir(directory, {withFileTypes: true})).sort((a, b) => a.name.localeCompare(b.name))) {
        const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
        const filename = path.join(directory, entry.name);
        if (entry.isDirectory()) rows.push(...await inventory(filename, relative));
        else if (entry.isFile()) rows.push([relative, createHash('sha256').update(await readFile(filename)).digest('hex')]);
        else throw new Error('Package workflow and agent files must be regular files.');
    }
    return rows;
}

function canonical(value: z.infer<typeof PackageIdentitySchema>) {
    return {name: value.name, version: value.version, dependencies: Object.entries(value.dependencies).sort(([a], [b]) => a.localeCompare(b)), peerDependencies: Object.entries(value.peerDependencies).sort(([a], [b]) => a.localeCompare(b))};
}
