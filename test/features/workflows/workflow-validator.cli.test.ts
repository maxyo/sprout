import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {runWorkflowValidatorCli} from '../../../src/features/workflows/workflow-validator.cli';
import {writeSproutPackageFixture} from '../../helpers/sprout-package-fixture';

type CapturedCliRun = {
    exitCode: number;
    stdout: string;
    stderr: string;
};

const INPUT_CONTRACT = 'sprout://contracts/validator-input';
const OUTPUT_CONTRACT = 'sprout://contracts/validator-output';

void test('workflow validator CLI defaults to the unified packages workspace', {
    concurrency: false,
}, () => {
    const result = captureCli(['--summary-only']);

    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stderr, '');
    const summary = /^Summary: 9 packages, 41 workflows, (\d+) contracts, 7 integrations validated; catalog sha256:[a-f0-9]{64}\.\n$/u
        .exec(result.stdout);
    assert.ok(summary, `unexpected catalog summary: ${result.stdout}`);
    assert.ok(Number(summary[1]) >= 626, `catalog contract baseline regressed: ${summary[1]}`);
});

void test('workflow validator CLI validates module-first source DSL v3 package catalogs', {
    concurrency: false,
}, () => {
    const baseDir = mkdtempSync(path.join(os.tmpdir(), 'workflow-validator-cli-'));
    try {
        const catalogRoot = path.join(baseDir, 'catalog');
        const validPackageRoot = path.join(catalogRoot, 'nested', 'core');
        writeValidPackage(validPackageRoot);

        const catalogSuccess = captureCli(['--root', catalogRoot]);
        assert.equal(catalogSuccess.exitCode, 0, catalogSuccess.stderr);
        assert.match(
            catalogSuccess.stdout,
            /^Summary: 1 packages, 1 workflows, 2 contracts, 0 integrations validated; catalog sha256:[a-f0-9]{64}\.\n$/u,
        );
        assert.equal(catalogSuccess.stderr, '');

        const sdkRoot = path.join(catalogRoot, 'sdk');
        mkdirSync(sdkRoot, {recursive: true});
        writeFileSync(
            path.join(sdkRoot, 'package.json'),
            JSON.stringify({name: '@sprout/sdk', version: '0.3.0'}),
            'utf8',
        );
        const catalogWithSdk = captureCli(['--root', catalogRoot]);
        assert.equal(catalogWithSdk.exitCode, 0);
        assert.equal(catalogWithSdk.stdout, catalogSuccess.stdout);
        assert.equal(catalogWithSdk.stderr, '');

        const malformedCatalogRoot = path.join(baseDir, 'malformed-catalog');
        const malformedPackageRoot = path.join(malformedCatalogRoot, 'broken');
        mkdirSync(malformedPackageRoot, {recursive: true});
        writeFileSync(
            path.join(malformedPackageRoot, 'package.json'),
            '{"name":',
            'utf8',
        );
        const malformedCatalog = captureCli(['--root', malformedCatalogRoot]);
        assert.equal(malformedCatalog.exitCode, 1);
        assert.equal(malformedCatalog.stdout, '');
        assert.match(
            malformedCatalog.stderr,
            /Cannot read workflow package transport/u,
        );

        const packageSuccess = captureCli([
            '--root',
            validPackageRoot,
            '--summary-only',
        ]);
        assert.equal(packageSuccess.exitCode, 0);
        assert.equal(packageSuccess.stdout, catalogSuccess.stdout);
        assert.equal(packageSuccess.stderr, '');

        const emptyPackageRoot = path.join(baseDir, 'empty-core');
        writePackage(emptyPackageRoot, {
            name: '@sprout/workflows-empty',
            workflowsDirectory: 'not-authoritative',
        });
        const empty = captureCli(['--root', emptyPackageRoot]);
        assert.equal(empty.exitCode, 1);
        assert.equal(empty.stdout, '');
        assert.match(empty.stderr, /Workflow path does not exist: not-authoritative/u);

        const legacyRoot = path.join(baseDir, 'legacy');
        mkdirSync(legacyRoot, {recursive: true});
        writeFileSync(
            path.join(legacyRoot, 'workflow.yaml'),
            legacyWorkflowYaml('legacy-workflow'),
            'utf8',
        );
        const noLegacyFallback = captureCli(['--root', legacyRoot]);
        assert.equal(noLegacyFallback.exitCode, 1);
        assert.equal(noLegacyFallback.stdout, '');
        assert.match(noLegacyFallback.stderr, /No package\.json package transports found/u);

        const legacyManifestRoot = path.join(baseDir, 'legacy-manifest');
        writePackage(legacyManifestRoot, {
            name: '@sprout/workflows-legacy-manifest',
        });
        writeFileSync(
            path.join(legacyManifestRoot, 'manifest.json'),
            JSON.stringify({
                name: '@sprout/workflows-legacy-manifest',
                version: '1.0.0',
                dependencies: [],
            }),
            'utf8',
        );
        const legacyManifest = captureCli(['--root', legacyManifestRoot]);
        assert.equal(legacyManifest.exitCode, 1);
        assert.equal(legacyManifest.stdout, '');
        assert.match(
            legacyManifest.stderr,
            /must not contain legacy manifest\.json.*SproutPackageModule metadata is authoritative/u,
        );

        const invalidDslPackage = path.join(baseDir, 'invalid-dsl');
        mkdirSync(path.join(invalidDslPackage, 'workflows'), {recursive: true});
        writeFileSync(
            path.join(invalidDslPackage, 'workflows', 'workflow.yaml'),
            legacyWorkflowYaml('manifest-selected-legacy'),
            'utf8',
        );
        writePackage(invalidDslPackage, {
            name: '@sprout/workflows-invalid-dsl',
            workflowsDirectory: 'workflows',
        });
        const invalidDsl = captureCli(['--root', invalidDslPackage]);
        assert.equal(invalidDsl.exitCode, 1);
        assert.equal(invalidDsl.stdout, '');
        assert.match(
            invalidDsl.stderr,
            /must declare dslVersion: 3; other source DSL versions are recovery-only/u,
        );

        const missingContractPackage = path.join(baseDir, 'missing-contract');
        const missingContractWorkflowDirectory = path.join(
            missingContractPackage,
            'workflows',
            'missing-contract',
        );
        mkdirSync(missingContractWorkflowDirectory, {recursive: true});
        writeFileSync(
            path.join(missingContractWorkflowDirectory, 'workflow.yaml'),
            `
dslVersion: 3
name: missing-contract
inputSchema: sprout://contracts/missing-input
outputSchema: sprout://contracts/missing-output
steps:
  done:
    value: {}
returns: \${steps.done.output}
`,
            'utf8',
        );
        writePackage(missingContractPackage, {
            name: '@sprout/workflows-missing-contract',
            workflowsDirectory: 'workflows',
        });
        const missingContract = captureCli(['--root', missingContractPackage]);
        assert.equal(missingContract.exitCode, 1);
        assert.equal(missingContract.stdout, '');
        assert.match(missingContract.stderr, /references missing contract/u);

        const agentsRoot = path.join(baseDir, 'agents');
        mkdirSync(agentsRoot, {recursive: true});
        writeFileSync(
            path.join(agentsRoot, 'validator-agent.yaml'),
            [
                'schemaVersion: 2',
                'name: validator-agent',
                'identity:',
                '  description: Validator fixture agent.',
                '  task: Return the requested structured result.',
                'runtime:',
                '  mode: direct',
                '',
            ].join('\n'),
            'utf8',
        );
        const agentPackage = path.join(baseDir, 'agent-package');
        writeValidPackage(agentPackage);
        writeAgentWorkflow(agentPackage, '');
        const missingSelection = captureCli([
            '--root',
            agentPackage,
            '--agents-root',
            agentsRoot,
        ]);
        assert.equal(missingSelection.exitCode, 1);
        assert.match(missingSelection.stderr, /both omit an LLM selection/u);

        writeAgentWorkflow(agentPackage, [
            '    llm:',
            '      profile: missing-profile',
        ].join('\n'));
        const unknownProfile = captureCli([
            '--root',
            agentPackage,
            '--agents-root',
            agentsRoot,
        ]);
        assert.equal(unknownProfile.exitCode, 1);
        assert.match(unknownProfile.stderr, /profile "missing-profile".*not registered/u);

        writeAgentWorkflow(agentPackage, [
            '    llm:',
            '      provider: openai',
            '      model: gpt-5.6',
        ].join('\n'));
        const validAgent = captureCli([
            '--root',
            agentPackage,
            '--agents-root',
            agentsRoot,
        ]);
        assert.equal(validAgent.exitCode, 0);
        assert.match(validAgent.stdout, /^Summary: 1 packages, 1 workflows/u);

        const incompatiblePackage = path.join(baseDir, 'incompatible');
        writePackage(incompatiblePackage, {
            name: '@sprout/workflows-incompatible',
            engineRange: '>=4.0.0',
        });
        const incompatible = captureCli(['--root', incompatiblePackage]);
        assert.equal(incompatible.exitCode, 0);
        assert.equal(incompatible.stderr, '');
        assert.match(
            incompatible.stdout,
            /^Summary: 1 packages, 0 workflows, 0 contracts, 0 integrations validated; catalog sha256:[a-f0-9]{64}\.\n$/u,
        );

        const removedLegacyOption = captureCli(['--allow-function', 'external.echo']);
        assert.equal(removedLegacyOption.exitCode, 1);
        assert.equal(removedLegacyOption.stdout, '');
        assert.equal(removedLegacyOption.stderr, 'Unknown argument: --allow-function\n');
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
        return {exitCode: runWorkflowValidatorCli(args), stdout, stderr};
    } finally {
        process.stdout.write = originalStdoutWrite;
        process.stderr.write = originalStderrWrite;
    }
}

function writeAgentWorkflow(packageRoot: string, llmBlock: string): void {
    writeFileSync(
        path.join(packageRoot, 'workflows', 'example', 'workflow.yaml'),
        `
dslVersion: 3
name: validator-example
inputSchema: ${INPUT_CONTRACT}
outputSchema: ${OUTPUT_CONTRACT}
steps:
  run:
    agent: validator-agent
${llmBlock.length === 0 ? '' : `${llmBlock}\n`}    outputSchema: ${OUTPUT_CONTRACT}
returns: \${steps.run.output}
`,
        'utf8',
    );
}

function writeValidPackage(packageRoot: string): void {
    const workflowDirectory = path.join(packageRoot, 'workflows', 'example');
    const contractDirectory = path.join(packageRoot, 'src', 'contracts');
    mkdirSync(workflowDirectory, {recursive: true});
    mkdirSync(contractDirectory, {recursive: true});
    writeFileSync(
        path.join(workflowDirectory, 'workflow.yaml'),
        `
dslVersion: 3
name: validator-example
inputSchema: ${INPUT_CONTRACT}
outputSchema: ${OUTPUT_CONTRACT}
steps:
  done:
    value:
      ok: true
returns: \${steps.done.output}
`,
        'utf8',
    );
    writeFileSync(
        path.join(contractDirectory, 'index.ts'),
        [
            `import {defineContract, z} from '@sprout/sdk/package';`,
            `export const ValidatorInputContract = defineContract(`,
            `    '${INPUT_CONTRACT}',`,
            '    z.object({}).strict(),',
            ');',
            `export const ValidatorOutputContract = defineContract(`,
            `    '${OUTPUT_CONTRACT}',`,
            '    z.object({ok: z.literal(true)}).strict(),',
            ');',
            '',
        ].join('\n'),
        'utf8',
    );
    writePackage(packageRoot, {
        name: '@sprout/workflows-validator',
        workflowsDirectory: 'workflows',
        contributionExpression: `{
          contracts: getSchemas({
            ValidatorInputContract: defineContract(
              ${JSON.stringify(INPUT_CONTRACT)},
              z.object({}).strict(),
            ),
            ValidatorOutputContract: defineContract(
              ${JSON.stringify(OUTPUT_CONTRACT)},
              z.object({ok: z.literal(true)}).strict(),
            ),
          }),
        }`,
    });
}

function writePackage(
    packageRoot: string,
    input: {
        name: string;
        engineRange?: string;
        workflowsDirectory?: string;
        contributionExpression?: string;
        packageJson?: Readonly<Record<string, unknown>>;
    },
): void {
    writeSproutPackageFixture({
        packageRoot,
        name: input.name,
        ...(input.engineRange === undefined
            ? {}
            : {engineRange: input.engineRange}),
        workflowsDirectory: input.workflowsDirectory,
        contributionExpression: input.contributionExpression,
        packageJson: input.packageJson,
    });
}

function legacyWorkflowYaml(name: string): string {
    return `
schemaVersion: 2
kind: Workflow
launchApproval: normal
name: ${name}
steps:
  - id: done
    value: {}
`;
}

function chunkText(chunk: string | Uint8Array): string {
    return typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
}
