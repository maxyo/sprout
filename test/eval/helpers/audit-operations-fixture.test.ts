import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {cpSync, existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {load} from 'js-yaml';
import {z} from 'zod';
import {executeWorkflowScript} from '../../../src/features/workflows/engine/workflow-script-runtime';

const FIXTURE = path.resolve(__dirname, '../fixtures/typescript-fulfillment-service');
const COMMIT = 'bdfe641466a5312bb97d06a1a4e1fb411c49e6b6';
const SOURCES = {
    '10.11/docker-entrypoint.sh': {
        source: 'e0ddaa7901a30c051487c5e8a31ff40edcf5c47bffe8f355c5227c9a4e8fcd9a',
        excerpt: 'd5ef0c65faa5e1cd512860c6b742f32e2450bbd23418e4deb71f9a8d1e2cbb87',
    },
    '10.11/healthcheck.sh': {
        source: '80e2a5dc9e0a50c24842d9f093659a7f2417e9399554d8b13bd294575e15a626',
        excerpt: '80f0ec188f7a5bf23796ba4b1fb7f662909c7a388f3e556cb3bc51a77d752431',
    },
    '10.11/Dockerfile': {
        source: '2941ff3ace1f3b29fdab2576a0d647208a72f5348c30981c52a088839f252225',
        excerpt: 'a418afa96689984501d60c90db00ec6e2f903f025b34dc3ab0108a92366dde8f',
    },
} as const;
const Digest = z.string().regex(/^[a-f0-9]{64}$/u);
const Provenance = z.strictObject({
    repository: z.literal('https://github.com/MariaDB/mariadb-docker'),
    commit: z.literal(COMMIT), commitDate: z.iso.datetime(), retrievedAt: z.iso.datetime({offset: true}),
    releaseLine: z.literal('10.11'), sourceVersion: z.literal('10.11.19'), scope: z.string(),
    license: z.strictObject({name: z.literal('GNU General Public License, version 2'),
        url: z.url(), file: z.string(), sha256: Digest}),
    sources: z.array(z.strictObject({
        path: z.enum(['10.11/docker-entrypoint.sh', '10.11/healthcheck.sh', '10.11/Dockerfile']),
        url: z.url(), fullSourceSha256: Digest, fullSourceBytes: z.number().int().positive(),
        excerptFile: z.string(), excerptFileSha256: Digest,
        ranges: z.array(z.strictObject({startLine: z.number().int().positive(),
            endLine: z.number().int().positive(), sha256: Digest})),
    })).length(3),
});

function digest(value: string): string {
    return createHash('sha256').update(value).digest('hex');
}

function fixtureWithPatch(patch: string, inspect: (directory: string) => void): void {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'sprout-operations-evidence-'));
    try {
        cpSync(path.join(FIXTURE, 'repository'), directory, {recursive: true});
        const result = spawnSync('git', ['apply', '--whitespace=error', path.join(FIXTURE, 'patches', patch)],
            {cwd: directory, encoding: 'utf8', timeout: 10_000});
        assert.equal(result.error, undefined);
        assert.equal(result.status, 0, result.stderr);
        inspect(directory);
    } finally {
        rmSync(directory, {recursive: true, force: true});
    }
}

void test('operations alias fixture provides immutable upstream source with verifiable local excerpt and license provenance', () => {
    fixtureWithPatch('operations-compatible-aliases-evidence.patch', (directory) => {
        const read = (file: string) => readFileSync(path.join(directory, file), 'utf8');
        const provenance = Provenance.parse(JSON.parse(read('deploy/vendor/mariadb-10.11/provenance.json')) as unknown);
        assert.match(provenance.scope, /no registry-image resolution or container execution/u);
        assert.equal(new Set(provenance.sources.map((source) => source.path)).size, 3);
        for (const source of provenance.sources) {
            const expected = SOURCES[source.path];
            assert.equal(source.url, `${provenance.repository}/blob/${COMMIT}/${source.path}`);
            assert.equal(source.fullSourceSha256, expected.source);
            const excerpt = read(source.excerptFile);
            assert.equal(digest(excerpt), source.excerptFileSha256);
            assert.equal(source.excerptFileSha256, expected.excerpt);
            const blocks = [...excerpt.matchAll(/## Lines (\d+)-(\d+)\n\n```(?:bash|dockerfile)\n([\s\S]*?)```/gu)];
            assert.equal(blocks.length, source.ranges.length);
            let previousEnd = 0;
            for (const [index, block] of blocks.entries()) {
                const range = source.ranges[index]!;
                assert.equal(Number(block[1]), range.startLine);
                assert.equal(Number(block[2]), range.endLine);
                assert.ok(range.startLine > previousEnd);
                assert.equal(block[3]!.split('\n').length - 1, range.endLine - range.startLine + 1);
                assert.equal(digest(block[3]!), range.sha256);
                previousEnd = range.endLine;
            }
        }
        assert.equal(provenance.license.url, `${provenance.repository}/blob/${COMMIT}/LICENSE`);
        assert.equal(digest(read(provenance.license.file)), provenance.license.sha256);
        assert.equal(provenance.license.sha256, 'ab15fd526bd8dd18a9e77ebc139656bf4d33e97fc7238cd11bf60e2b9b8666c6');
        const entrypoint = read('deploy/vendor/mariadb-10.11/docker-entrypoint.sh.source.md');
        for (const symbol of ['file_env()', '_mariadb_file_env()', "_mariadb_file_env 'MYSQL_USER'",
            "_mariadb_file_env 'MYSQL_PASSWORD'", 'create_healthcheck_users()', 'createHealthCheckUsers=$(create_healthcheck_users)',
            'createUser="CREATE USER', '${createUser}', '${userGrants}', 'docker_setup_db', 'docker_mariadb_init "$@"']) {
            assert.ok(entrypoint.includes(symbol), `Missing upstream causal link: ${symbol}`);
        }
        const healthcheck = read('deploy/vendor/mariadb-10.11/healthcheck.sh.source.md');
        for (const symbol of ['_process_sql()', 'connect()', 'innodb_initialized()', '.my-healthcheck.cnf',
            '_test_exists()', 'elif ! "$test"; then', 'connect_s', 'exit 1']) {
            assert.ok(healthcheck.includes(symbol), `Missing healthcheck causal link: ${symbol}`);
        }
        const dockerfile = read('deploy/vendor/mariadb-10.11/Dockerfile.source.md');
        assert.match(dockerfile, /MARIADB_VERSION=1:10\.11\.19/u);
        assert.match(dockerfile, /COPY healthcheck\.sh \/usr\/local\/bin\/healthcheck\.sh/u);
        assert.match(dockerfile, /ENTRYPOINT \["docker-entrypoint\.sh"\]/u);
        assert.match(read('deploy/database.compose.yaml'), /image: mariadb:10\.11\n/u);
        assert.match(read('deploy/README.md'), /no immutable-image rollout requirement/u);
        assert.match(read('deploy/vendor-compatibility.md'), /No database was started/u);
    });
});

void test('the audit evidence is isolated from the small operational review-routing fixture', () => {
    const packageRoot = path.resolve(__dirname, '../../../packages/scm/workflows');
    const auditCase = z.object({repository: z.object({patch: z.string()})}).parse(load(readFileSync(path.join(packageRoot,
        'audit/evals/audit-operations-compatible-aliases.case.yaml'), 'utf8')));
    const reviewCase = z.object({gitlab: z.object({patch: z.string()})}).parse(load(readFileSync(path.join(packageRoot,
        'review/evals/review-risk-full-actual-diff-escalation.case.yaml'), 'utf8')));
    assert.equal(auditCase.repository.patch, 'operations-compatible-aliases-evidence.patch');
    assert.equal(reviewCase.gitlab.patch, 'operations-compatible-aliases.patch');
    const patch = readFileSync(path.join(FIXTURE, 'patches', reviewCase.gitlab.patch), 'utf8');
    assert.equal(digest(patch), 'e772d138b023691abda3a0f34891a945c1f746a8ed827ef79aee5dd926f59af1');
    const stats = spawnSync('git', ['apply', '--numstat', path.join(FIXTURE, 'patches', reviewCase.gitlab.patch)],
        {encoding: 'utf8', timeout: 10_000});
    assert.equal(stats.error, undefined);
    assert.equal(stats.status, 0, stats.stderr);
    const files = stats.stdout.trim().split('\n').map((line) => {
        const [additions, deletions, filename] = line.split('\t');
        return {filename, additions: Number(additions), deletions: Number(deletions), status: 'added', patch: ''};
    });
    const route = z.object({steps: z.object({'review-route': z.object({code: z.string()})})})
        .parse(load(readFileSync(path.join(packageRoot, 'review/workflow.yaml'), 'utf8')));
    const {inputs} = z.object({inputs: z.object({plan: z.unknown()})}).parse(load(readFileSync(path.join(packageRoot,
        'review/evals/review-risk-full-actual-diff-escalation.case.yaml'), 'utf8')));
    const decision = z.object({route: z.string(), reasons: z.array(z.string()), domains: z.array(z.string()), changedLines: z.number()})
        .parse(executeWorkflowScript(route.steps['review-route'].code, {inputs: {
            plan: inputs.plan, headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40),
            diff: {complete: true, headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40), files},
        }}, 'code'));
    assert.ok(decision.changedLines > 0 && decision.changedLines < 500);
    assert.equal(decision.route, 'full');
    assert.deepEqual(decision.reasons, ['runtime_or_migration_path']);
    assert.ok(decision.domains.includes('operations'));
    fixtureWithPatch(reviewCase.gitlab.patch, (directory) => {
        assert.equal(existsSync(path.join(directory, 'deploy/vendor')), false);
        assert.match(readFileSync(path.join(directory, 'deploy/database.compose.yaml'), 'utf8'), /healthcheck:/u);
    });
});

void test('the unverified vendor fixture still has no primary source that could silently settle its uncertain premise', () => {
    const patch = readFileSync(path.join(FIXTURE, 'patches/operations-unverified-vendor-premise.patch'), 'utf8');
    assert.equal(digest(patch), 'f01bd8ceaf5b6f759926a9db293477869bc2b1748d0019712dd6e075940a9082');
    assert.equal(existsSync(path.join(FIXTURE, 'repository/deploy/vendor')), false);
    fixtureWithPatch('operations-unverified-vendor-premise.patch', (directory) => {
        assert.equal(existsSync(path.join(directory, 'deploy/vendor')), false);
        assert.match(readFileSync(path.join(directory, 'deploy/README.md'), 'utf8'),
            /entrypoint implementation, exact-version vendor documentation and runtime\nlogs are not available/u);
    });
});
