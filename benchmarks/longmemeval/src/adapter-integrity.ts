import {createHash, randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {z} from 'zod';
import {BENCHMARK_ROOT, STATE_ROOT} from './paths';

const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const PRIVATE_DIRECTORY_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const JUDGE_BUNDLE_FILES = [
    'agents/longmemeval-judge.md',
    'agents/longmemeval-judge.yaml',
] as const;

export const AdapterBundleContractSchema = z.object({
    version: z.literal(1),
    sha256: z.string().regex(SHA256_PATTERN),
}).strict();

export type AdapterBundleContract = z.infer<typeof AdapterBundleContractSchema>;

export const SUBJECT_ADAPTER_DIGEST_ENV = 'LONGMEMEVAL_SUBJECT_ADAPTER_SHA256';
export const BENCHMARK_ROOT_ENV = 'LONGMEMEVAL_BENCHMARK_ROOT';

export function currentSubjectAdapterContract(
    compiledSourceDirectory = __dirname,
): AdapterBundleContract {
    return AdapterBundleContractSchema.parse({
        version: 1,
        sha256: digestDirectory(compiledSourceDirectory, '.js'),
    });
}

export function judgeAgentBundleContract(
    benchmarkRoot = process.env.LONGMEMEVAL_JUDGE_BUNDLE_ROOT === undefined
        ? BENCHMARK_ROOT
        : path.resolve(process.env.LONGMEMEVAL_JUDGE_BUNDLE_ROOT),
): AdapterBundleContract {
    return AdapterBundleContractSchema.parse({
        version: 1,
        sha256: digestFiles(benchmarkRoot, JUDGE_BUNDLE_FILES),
    });
}

export type SubjectAdapterSnapshot = Readonly<{
    contract: AdapterBundleContract;
    cliFile: string;
}>;

export function createSubjectAdapterSnapshot(
    compiledSourceDirectory = __dirname,
    stateRoot = STATE_ROOT,
): SubjectAdapterSnapshot {
    const contract = currentSubjectAdapterContract(compiledSourceDirectory);
    const snapshotsRoot = path.join(stateRoot, 'adapter-snapshots');
    ensurePrivateDirectory(stateRoot);
    ensurePrivateDirectory(snapshotsRoot);
    const target = path.join(snapshotsRoot, contract.sha256);
    if (!fs.existsSync(target)) {
        const staging = path.join(snapshotsRoot, `.staging-${randomUUID()}`);
        fs.mkdirSync(staging, {mode: PRIVATE_DIRECTORY_MODE});
        try {
            copyRuntimeJavaScript(compiledSourceDirectory, path.join(staging, 'src'));
            const copied = currentSubjectAdapterContract(path.join(staging, 'src'));
            if (copied.sha256 !== contract.sha256) {
                throw new Error('Subject adapter changed while its immutable snapshot was being created');
            }
            try {
                fs.renameSync(staging, target);
            } catch (error) {
                if (!isFileSystemError(error, 'EEXIST') && !isFileSystemError(error, 'ENOTEMPTY')) {
                    throw error;
                }
            }
        } finally {
            fs.rmSync(staging, {recursive: true, force: true});
        }
    }
    assertSnapshot(target, contract);
    return Object.freeze({contract, cliFile: path.join(target, 'src', 'cli.js')});
}

export function assertCurrentSubjectAdapter(expectedSha256: string): AdapterBundleContract {
    const current = currentSubjectAdapterContract();
    if (current.sha256 !== expectedSha256) {
        throw new Error(
            `Campaign subject adapter changed after planning: ${current.sha256} != ${expectedSha256}`,
        );
    }
    return current;
}

function digestDirectory(root: string, extension: string): string {
    const files = listRealFiles(root)
        .filter((relative) => relative.endsWith(extension))
        .sort();
    if (files.length === 0) throw new Error(`Subject adapter bundle is empty: ${root}`);
    return digestFiles(root, files);
}

function digestFiles(root: string, relativeFiles: readonly string[]): string {
    const hash = createHash('sha256');
    for (const relative of relativeFiles) {
        const file = path.join(root, relative);
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
            throw new Error(`Adapter contract input must be a single-link regular file: ${file}`);
        }
        hash.update(relative.split(path.sep).join('/'));
        hash.update('\0');
        hash.update(fs.readFileSync(file));
        hash.update('\0');
    }
    return hash.digest('hex');
}

function listRealFiles(root: string, relative = ''): string[] {
    const directory = path.join(root, relative);
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new Error(`Adapter bundle path must be a real directory: ${directory}`);
    }
    const files: string[] = [];
    for (const entry of fs.readdirSync(directory, {withFileTypes: true})) {
        const child = path.join(relative, entry.name);
        if (entry.isSymbolicLink()) throw new Error(`Adapter bundle cannot contain links: ${child}`);
        if (entry.isDirectory()) files.push(...listRealFiles(root, child));
        else if (entry.isFile()) files.push(child);
        else throw new Error(`Adapter bundle contains a non-regular entry: ${child}`);
    }
    return files;
}

function copyRuntimeJavaScript(source: string, destination: string): void {
    fs.mkdirSync(destination, {recursive: true, mode: PRIVATE_DIRECTORY_MODE});
    for (const relative of listRealFiles(source).filter((file) => file.endsWith('.js'))) {
        const sourceFile = path.join(source, relative);
        const destinationFile = path.join(destination, relative);
        fs.mkdirSync(path.dirname(destinationFile), {recursive: true, mode: PRIVATE_DIRECTORY_MODE});
        fs.copyFileSync(sourceFile, destinationFile, fs.constants.COPYFILE_EXCL);
        fs.chmodSync(destinationFile, PRIVATE_FILE_MODE);
    }
}

function assertSnapshot(directory: string, contract: AdapterBundleContract): void {
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new Error(`Subject adapter snapshot is not a real directory: ${directory}`);
    }
    const sourceDirectory = path.join(directory, 'src');
    const files = listRealFiles(sourceDirectory);
    if (files.some((file) => !file.endsWith('.js'))) {
        throw new Error(`Subject adapter snapshot ${contract.sha256} contains unhashed files`);
    }
    const actual = currentSubjectAdapterContract(sourceDirectory);
    if (actual.sha256 !== contract.sha256) {
        throw new Error(`Subject adapter snapshot ${contract.sha256} failed content verification`);
    }
    const cli = path.join(directory, 'src', 'cli.js');
    if (!fs.existsSync(cli)) throw new Error(`Subject adapter snapshot has no CLI entry: ${cli}`);
}

function ensurePrivateDirectory(directory: string): void {
    fs.mkdirSync(directory, {recursive: true, mode: PRIVATE_DIRECTORY_MODE});
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new Error(`Adapter snapshot root must be a real directory: ${directory}`);
    }
    if (typeof process.geteuid === 'function' && stat.uid !== process.geteuid()) {
        throw new Error(`Adapter snapshot root must be owned by the current user: ${directory}`);
    }
    fs.chmodSync(directory, PRIVATE_DIRECTORY_MODE);
}

function isFileSystemError(error: unknown, code: string): boolean {
    return error instanceof Error
        && 'code' in error
        && (error as NodeJS.ErrnoException).code === code;
}
