import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {
    runWorkflowSchemaDescriptionAuditCli,
} from '../../../src/features/workflows/workflow-schema-description-audit.cli';
import {writeSproutPackageFixture} from '../../helpers/sprout-package-fixture';

type CapturedCliRun = {
    exitCode: number;
    stdout: string;
    stderr: string;
};

const PRIMARY_CONTRACT = 'sprout://contracts/audit-primary';
const REFERENCED_CONTRACT = 'sprout://contracts/audit-referenced';

void test('schema description audit CLI defaults to workflow packages under packages', {
    concurrency: false,
}, () => {
    const audit = captureCli(['--summary-only']);

    assert.equal(audit.exitCode, 0, audit.stderr);
    assert.equal(audit.stderr, '');
    const summary = /^Summary: (\d+) packages, (\d+) workflows, (\d+) contract schemas loaded;/u
        .exec(audit.stdout);
    assert.ok(summary !== null, `unexpected audit summary: ${audit.stdout}`);
    const packageCount = Number(summary?.[1]);
    const workflowCount = Number(summary?.[2]);
    const contractCount = Number(summary?.[3]);
    const requiredPackages = [
        'analysis', 'calendar', 'confluence', 'core', 'jira', 'qa', 'scm',
    ];
    const requiredWorkflows = [
        'core/workflows/shared/classify-task/workflow.yaml',
        'jira/workflows/jira-develop/workflow.yaml',
        'jira/workflows/jira-plan-task/workflow.yaml',
        'qa/workflows/manual-test/workflow.yaml',
        'scm/workflows/audit/workflow.yaml',
        'scm/workflows/develop/workflow.yaml',
        'scm/workflows/patch/workflow.yaml',
        'scm/workflows/plan/workflow.yaml',
        'scm/workflows/research/workflow.yaml',
        'scm/workflows/review/workflow.yaml',
    ];
    const requiredContracts = [
        'core/src/contracts/index.ts',
        'jira/src/contracts/index.ts',
        'qa/src/contracts/http-call.ts',
        'scm/src/contracts/index.ts',
    ];
    for (const packageName of requiredPackages) {
        assert.equal(existsSync(path.resolve('packages', packageName, 'package.json')), true);
    }
    for (const workflowPath of requiredWorkflows) {
        assert.equal(existsSync(path.resolve('packages', workflowPath)), true);
    }
    for (const contractPath of requiredContracts) {
        assert.equal(existsSync(path.resolve('packages', contractPath)), true);
    }
    assert.equal(packageCount, 9, `catalog package baseline regressed: ${packageCount}`);
    assert.equal(workflowCount, 41, `catalog workflow baseline regressed: ${workflowCount}`);
    // A drop below this baseline means a contract was lost; additive contracts are valid.
    assert.ok(contractCount >= 607, `catalog contract baseline regressed: ${contractCount}`);
    assert.doesNotMatch(audit.stdout, /@sprout\/sdk/u);
});

void test('schema description audit CLI audits package-owned Zod contracts', {
    concurrency: false,
}, () => {
    const baseDir = mkdtempSync(path.join(os.tmpdir(), 'workflow-schema-audit-cli-'));
    try {
        const packageRoot = path.join(baseDir, 'package');
        writeAuditPackage(packageRoot);

        const audit = captureCli(['--root', packageRoot]);
        assert.equal(audit.exitCode, 0, audit.stderr);
        assert.equal(audit.stderr, '');
        assert.match(
            audit.stdout,
            /audit-primary \(dist\/main\.cjs#contracts\/sprout%3A%2F%2Fcontracts%2Faudit-primary\) \$\.properties\.missing: Property schema is missing/u,
        );
        assert.doesNotMatch(audit.stdout, /\$\.properties\.viaExternal: Property schema is missing/u);
        assert.match(
            audit.stdout,
            /Summary: 1 packages, 0 workflows, 2 contract schemas loaded; 1\/4 property schemas lack descriptions; 1\/4 descriptions are template-like; catalog sha256:[a-f0-9]{64}\./u,
        );
        assert.doesNotMatch(audit.stdout, /\[recorded-for-this\]/u);

        const strictSemantic = captureCli([
            '--root',
            packageRoot,
            '--strict-semantic',
        ]);
        assert.equal(strictSemantic.exitCode, 1);
        assert.equal(strictSemantic.stderr, '');
        assert.match(strictSemantic.stdout, /\[recorded-for-this\]/u);

        const emptyPackageRoot = path.join(baseDir, 'empty');
        writePackage(emptyPackageRoot, '@sprout/workflows-empty');
        const empty = captureCli(['--root', emptyPackageRoot, '--summary-only']);
        assert.equal(empty.exitCode, 0);
        assert.equal(empty.stderr, '');
        assert.match(
            empty.stdout,
            /^Summary: 1 packages, 0 workflows, 0 contract schemas loaded; 0\/0 property schemas lack descriptions; 0\/0 descriptions are template-like; catalog sha256:[a-f0-9]{64}\.\nAudit mode is read-only; --strict-semantic fails on template-like descriptions\.\n$/u,
        );

        const legacyRoot = path.join(baseDir, 'legacy');
        mkdirSync(legacyRoot, {recursive: true});
        writeFileSync(
            path.join(legacyRoot, 'workflow.yaml'),
            'schemaVersion: 2\nkind: Workflow\nname: legacy\n',
            'utf8',
        );
        const noLegacyFallback = captureCli(['--root', legacyRoot]);
        assert.equal(noLegacyFallback.exitCode, 1);
        assert.equal(noLegacyFallback.stdout, '');
        assert.match(noLegacyFallback.stderr, /No package\.json package transports found/u);
    } finally {
        rmSync(baseDir, {recursive: true, force: true});
    }
});

function captureCli(args: string[]): CapturedCliRun {
    const originalStdoutWrite = process.stdout.write;
    const originalStderrWrite = process.stderr.write;
    let stdout = '';
    let stderr = '';
    process.stdout.write = ((chunk: string | Uint8Array): boolean => {
        stdout += chunkText(chunk);
        return true;
    }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string | Uint8Array): boolean => {
        stderr += chunkText(chunk);
        return true;
    }) as typeof process.stderr.write;
    try {
        return {
            exitCode: runWorkflowSchemaDescriptionAuditCli(args),
            stdout,
            stderr,
        };
    } finally {
        process.stdout.write = originalStdoutWrite;
        process.stderr.write = originalStderrWrite;
    }
}

function writeAuditPackage(packageRoot: string): void {
    const contractDirectory = path.join(packageRoot, 'src', 'contracts');
    mkdirSync(contractDirectory, {recursive: true});
    writeFileSync(
        path.join(contractDirectory, 'index.ts'),
        [
            `import {contractRef, defineContract, z} from '@sprout/sdk/package';`,
            `export const ReferencedContract = defineContract(`,
            `    '${REFERENCED_CONTRACT}',`,
            `    z.string().describe(`,
            `        'Validated identifier inherited through the external contract reference.',`,
            '    ),',
            ');',
            `export const PrimaryContract = defineContract(`,
            `    '${PRIMARY_CONTRACT}',`,
            '    z.object({',
            `        meaningful: z.string().describe(`,
            `            'Repository slug used to scope the generated report.',`,
            '        ),',
            '        missing: z.string(),',
            `        generic: z.string().describe('Repository recorded for this request.'),`,
            `        viaExternal: contractRef('${REFERENCED_CONTRACT}'),`,
            '    }).strict(),',
            ');',
            '',
        ].join('\n'),
        'utf8',
    );
    writePackage(
        packageRoot,
        '@sprout/workflows-audit',
        `{
          contracts: getSchemas({
            ReferencedContract: defineContract(
              ${JSON.stringify(REFERENCED_CONTRACT)},
              z.string().describe(
                'Validated identifier inherited through the external contract reference.',
              ),
            ),
            PrimaryContract: defineContract(
              ${JSON.stringify(PRIMARY_CONTRACT)},
              z.object({
                meaningful: z.string().describe(
                  'Repository slug used to scope the generated report.',
                ),
                missing: z.string(),
                generic: z.string().describe('Repository recorded for this request.'),
                viaExternal: contractRef(${JSON.stringify(REFERENCED_CONTRACT)}),
              }).strict(),
            ),
          }),
        }`,
    );
}

function writePackage(
    packageRoot: string,
    packageName: string,
    contributionExpression?: string,
): void {
    writeSproutPackageFixture({
        packageRoot,
        name: packageName,
        contributionExpression,
    });
}

function chunkText(chunk: string | Uint8Array): string {
    return typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
}
