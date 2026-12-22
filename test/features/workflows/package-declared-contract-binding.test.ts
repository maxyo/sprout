import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {
    materializePackageModuleRegistries,
} from '../../../src/features/workflows/catalog/package-module-loader';
import {
    loadWorkflowPackage,
} from '../../../src/features/workflows/catalog/workflow-package-discovery';
import {writeSproutPackageFixture} from '../../helpers/sprout-package-fixture';

const ORPHAN_CONTRACT = 'sprout://contracts/declared-but-uncollected';
const COLLECTED_CONTRACT = 'sprout://contracts/declared-and-collected';

function writePackage(
    packageRoot: string,
    contributionExpression: string,
    modulePrelude = '',
): void {
    writeSproutPackageFixture({
        packageRoot,
        name: '@sprout/declared-contract-fixture',
        contributionExpression,
        modulePrelude,
    });
}

function temporaryRoot(): string {
    return mkdtempSync(path.join(os.tmpdir(), 'declared-contract-'));
}

void test('a tool bound to a declared contract the package never registers fails closed', () => {
    // The realistic cause is a schema dropped from the contracts barrel, so
    // getSchemas() no longer sees it. Before the declared-id branch existed this
    // silently minted a synthetic per-tool schema id, changing a persisted
    // identity without any signal.
    const packageRoot = temporaryRoot();
    writePackage(packageRoot, `{
      contracts: [],
      tools: [defineTool({
        id: 'orphan_tool',
        description: 'Binds a contract schema that the package never registers.',
        effect: 'read',
        idempotent: true,
        surfaces: ['workflow'],
        input: defineContract(${JSON.stringify(ORPHAN_CONTRACT)}, z.object({}).strict()),
        output: z.object({ok: z.literal(true)}).strict(),
        handler: () => ({ok: true}),
      })],
    }`);

    assert.throws(
        () => materializePackageModuleRegistries([loadWorkflowPackage(packageRoot)]),
        (error: unknown) => {
            assert.ok(error instanceof Error);
            assert.match(error.message, /orphan_tool/u);
            assert.match(error.message, /input/u);
            assert.match(
                error.message,
                new RegExp(`declared as contract "${ORPHAN_CONTRACT}"`, 'u'),
            );
            // The message has to name the fix, not just the symptom.
            assert.match(error.message, /contracts barrel/u);
            return true;
        },
    );
});

void test('a tool bound to a collected contract resolves to that contract identity', () => {
    // Passing the schema — not the id — is the whole point: the tool and the
    // catalog agree because they are the same object carrying the same tag.
    const packageRoot = temporaryRoot();
    writePackage(packageRoot, `{
      contracts: getSchemas({CollectedContract}),
      tools: [defineTool({
        id: 'bound_tool',
        description: 'Binds a contract schema the package registers.',
        effect: 'read',
        idempotent: true,
        surfaces: ['workflow'],
        input: CollectedContract,
        output: z.object({ok: z.literal(true)}).strict(),
        handler: () => ({ok: true}),
      })],
    }`, `const CollectedContract = defineContract(
      ${JSON.stringify(COLLECTED_CONTRACT)},
      z.object({value: z.string()}).strict(),
    );`);

    const registries = materializePackageModuleRegistries([
        loadWorkflowPackage(packageRoot),
    ]);
    const tool = registries.tools.get('bound_tool');
    assert.ok(tool);
    assert.equal(tool.schemas.input?.contractId, COLLECTED_CONTRACT);
    assert.equal(tool.schemas.input?.source, 'contract');
});
