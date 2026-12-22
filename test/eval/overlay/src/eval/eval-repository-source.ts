import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import {z} from 'zod';

const execFileAsync = promisify(execFile);
const SOURCE_FILE = 'repository-source.json';
const BUNDLE_FILE = 'repository.bundle';
const BUNDLE_REF = 'refs/heads/eval-base';
const ObjectIdSchema = z.string().regex(/^[a-f0-9]{40}$/u);
const RepositoryUrlSchema = z.string().url().refine((value) => {
    const url = new URL(value);
    return ['https:', 'ssh:'].includes(url.protocol)
        && url.username === '' && url.password === '' && url.search === '' && url.hash === '';
}, 'Repository provenance must be an HTTPS or SSH URL without credentials or query parameters.');
const ISOLATED_GIT_ENV = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
};

export const EvalRepositorySourceSchema = z.object({
    version: z.literal(1),
    kind: z.literal('git-bundle'),
    repository: RepositoryUrlSchema,
    baseCommit: ObjectIdSchema,
    baseTree: ObjectIdSchema,
    bundleFile: z.literal(BUNDLE_FILE),
    bundleSha256: z.string().regex(/^[a-f0-9]{64}$/u),
}).strict();

export type EvalRepositorySource = z.infer<typeof EvalRepositorySourceSchema>;

export async function seedPinnedEvalRepository(
    fixtureDirectory: string,
    workDirectory: string,
    defaultBranch: string,
): Promise<boolean> {
    const manifestPath = path.join(fixtureDirectory, SOURCE_FILE);
    if (!existsSync(manifestPath)) {
        if (existsSync(path.join(fixtureDirectory, BUNDLE_FILE))) {
            throw new Error(`Eval repository setup requires ${manifestPath}.`);
        }
        return false;
    }
    const manifest = EvalRepositorySourceSchema.parse(JSON.parse(readFileSync(manifestPath, 'utf8')));
    const bundlePath = path.join(fixtureDirectory, manifest.bundleFile);
    if (!existsSync(bundlePath)) {
        throw new Error(`Eval repository bundle is missing: ${bundlePath}. Run scripts/prepare-eval-repository.ts to import the pinned source.`);
    }
    if (digest(bundlePath) !== manifest.bundleSha256) {
        throw new Error(`Eval repository bundle SHA-256 mismatch: ${bundlePath}.`);
    }
    await checkoutBundle(bundlePath, workDirectory, defaultBranch, manifest);
    return true;
}

const PrepareInputSchema = z.object({
    fixtureDirectory: z.string().min(1),
    repository: RepositoryUrlSchema,
    baseCommit: ObjectIdSchema,
    sourceBundle: z.string().min(1).optional(),
    sourceRepository: z.string().min(1).optional(),
}).strict().refine(
    (input) => (input.sourceBundle === undefined) !== (input.sourceRepository === undefined),
    'Provide exactly one sourceBundle or sourceRepository.',
);

export async function prepareEvalRepositoryFixture(
    input: z.input<typeof PrepareInputSchema>,
): Promise<EvalRepositorySource> {
    const parsed = PrepareInputSchema.parse(input);
    const temporary = mkdtempSync(path.join(os.tmpdir(), 'sprout-eval-source-'));
    try {
        const bundlePath = path.join(temporary, BUNDLE_FILE);
        if (parsed.sourceBundle !== undefined) {
            copyFileSync(path.resolve(parsed.sourceBundle), bundlePath);
        } else {
            const source = parsed.sourceRepository;
            if (source === undefined) throw new Error('A repository source is required.');
            if (!path.isAbsolute(source)) RepositoryUrlSchema.parse(source);
            const exportDirectory = path.join(temporary, 'export.git');
            await git(temporary, 'init', '--bare', exportDirectory);
            await execFileAsync('git', ['-C', exportDirectory, 'fetch', '--no-tags', source, parsed.baseCommit], {
                env: {...process.env, GIT_TERMINAL_PROMPT: '0'},
                timeout: 120_000,
            }).catch(() => {
                throw new Error('Could not fetch the pinned eval revision; check ordinary Git read access and source availability.');
            });
            await git(exportDirectory, 'update-ref', BUNDLE_REF, parsed.baseCommit);
            await git(exportDirectory, 'bundle', 'create', bundlePath, BUNDLE_REF);
        }
        const inspection = path.join(temporary, 'inspection');
        await checkoutBundle(bundlePath, inspection, 'eval-base', {baseCommit: parsed.baseCommit});
        const manifest = EvalRepositorySourceSchema.parse({
            version: 1,
            kind: 'git-bundle',
            repository: parsed.repository,
            baseCommit: parsed.baseCommit,
            baseTree: await git(inspection, 'rev-parse', 'HEAD^{tree}'),
            bundleFile: BUNDLE_FILE,
            bundleSha256: digest(bundlePath),
        });
        const manifestPath = path.join(parsed.fixtureDirectory, SOURCE_FILE);
        if (existsSync(manifestPath)) {
            const existing = EvalRepositorySourceSchema.parse(JSON.parse(readFileSync(manifestPath, 'utf8')));
            if (JSON.stringify(existing) !== JSON.stringify(manifest)) {
                throw new Error('Imported source does not match the existing pinned eval repository manifest.');
            }
        }
        mkdirSync(parsed.fixtureDirectory, {recursive: true});
        copyFileSync(bundlePath, path.join(parsed.fixtureDirectory, BUNDLE_FILE));
        writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
        return manifest;
    } finally {
        rmSync(temporary, {recursive: true, force: true});
    }
}

async function checkoutBundle(
    bundlePath: string,
    workDirectory: string,
    defaultBranch: string,
    expected: {baseCommit: string; baseTree?: string},
): Promise<void> {
    const heads = await git(path.dirname(bundlePath), 'bundle', 'list-heads', bundlePath);
    if (heads !== `${expected.baseCommit} ${BUNDLE_REF}`) {
        throw new Error('Eval bundle must contain exactly the pinned base commit at refs/heads/eval-base.');
    }
    mkdirSync(workDirectory, {recursive: true});
    await git(workDirectory, 'init', '--initial-branch', defaultBranch, '.');
    await git(workDirectory, 'bundle', 'verify', bundlePath);
    await git(workDirectory, 'fetch', '--no-tags', bundlePath, BUNDLE_REF);
    await git(workDirectory, 'checkout', '-B', defaultBranch, expected.baseCommit);
    if (await git(workDirectory, 'rev-parse', 'HEAD') !== expected.baseCommit) {
        throw new Error('Eval repository checkout does not match the pinned commit.');
    }
    if (expected.baseTree !== undefined && await git(workDirectory, 'rev-parse', 'HEAD^{tree}') !== expected.baseTree) {
        throw new Error('Eval repository checkout does not match the pinned tree.');
    }
}

function digest(filePath: string): string {
    return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

async function git(cwd: string, ...args: string[]): Promise<string> {
    const result = await execFileAsync('git', args, {cwd, env: ISOLATED_GIT_ENV, timeout: 120_000});
    return result.stdout.trim();
}
