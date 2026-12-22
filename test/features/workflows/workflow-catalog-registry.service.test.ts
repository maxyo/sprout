import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {dump as dumpYaml, JSON_SCHEMA} from 'js-yaml';
import {DataSource} from 'typeorm';
import {buildWorkflowCatalog} from '../../../src/features/workflows/catalog/workflow-catalog-builder';
import {materializePackageModules} from '../../../src/features/workflows/catalog/package-module-loader';
import {createWorkflowCatalogPackagePolicySnapshot} from '../../../src/features/workflows/catalog/workflow-catalog-package-policy';
import {WorkflowCatalogRegistryService} from '../../../src/features/workflows/catalog/workflow-catalog-registry.service';
import {discoverWorkflowPackage} from '../../../src/features/workflows/catalog/workflow-package-discovery';
import {FreshBaseline1786300000000} from '../../../src/platform/persistence/migrations/1786300000000-fresh-baseline';

void test('catalog registry publishes workflows, contracts, and modules only in memory', async () => {
    const dataSource = await createCatalogDatabase();
    const fixture = mkdtempSync(path.join(os.tmpdir(), 'workflow-live-catalog-'));
    try {
        writePackageFixture(fixture);
        const discovered = discoverWorkflowPackage(fixture, {
            name: '@sprout/workflows-example',
            version: '1.0.0',
            engineRange: '^5.0.0',
            workflows: './workflows',
            contracts: './schemas',
            dependencies: [],
        });
        const materialized = materializePackageModules([discovered]);
        const catalog = buildWorkflowCatalog(materialized.packages);
        const registry = new WorkflowCatalogRegistryService();
        const activated = await registry.activate({
            catalog,
            packagePolicies: [{
                packageName: discovered.manifest.name,
                ...createWorkflowCatalogPackagePolicySnapshot(),
            }],
            packageModules: materialized.registries.modules,
        });

        assert.equal(activated.id, 'live');
        assert.equal((await registry.listActiveWorkflows()).map(({name}) => name).join(','), 'example');
        assert.equal((await registry.getActiveWorkflow('example'))?.compiledGraph.name, 'example');
        assert.equal((await registry.getContractsFromSnapshot('ignored')).length, 2);
        assert.equal((await registry.listPackageModuleSnapshots('ignored')).length, 0);
        for (const table of [
            'workflow_catalog_snapshots',
            'workflow_catalog_packages',
            'workflow_catalog_package_modules',
            'workflow_catalog_contracts',
            'workflow_configs',
        ]) {
            assert.equal(await countRows(dataSource, table), 0, table);
        }
    } finally {
        rmSync(fixture, {recursive: true, force: true});
        await dataSource.destroy();
    }
});

void test('catalog registry replaces the live catalog without retaining history', async () => {
    const fixture = mkdtempSync(path.join(os.tmpdir(), 'workflow-live-catalog-replace-'));
    try {
        writePackageFixture(fixture);
        const discovered = discoverWorkflowPackage(fixture, {
            name: '@sprout/workflows-example',
            version: '1.0.0',
            engineRange: '^5.0.0',
            workflows: './workflows',
            contracts: './schemas',
            dependencies: [],
        });
        const materialized = materializePackageModules([discovered]);
        const catalog = buildWorkflowCatalog(materialized.packages);
        const registry = new WorkflowCatalogRegistryService();
        const policy = [{
            packageName: discovered.manifest.name,
            ...createWorkflowCatalogPackagePolicySnapshot(),
        }];
        const first = await registry.activate({catalog, packagePolicies: policy});
        const second = await registry.activate({catalog, packagePolicies: policy});
        assert.equal(first.catalogSnapshotHash, second.catalogSnapshotHash);
        assert.equal((await registry.getWorkflowFromSnapshot('stale-id', 'example'))?.name, 'example');
    } finally {
        rmSync(fixture, {recursive: true, force: true});
    }
});

async function createCatalogDatabase(): Promise<DataSource> {
    const dataSource = new DataSource({
        type: 'better-sqlite3',
        database: ':memory:',
        migrations: [FreshBaseline1786300000000],
        synchronize: false,
        migrationsRun: true,
    });
    await dataSource.initialize();
    return dataSource;
}

function writePackageFixture(root: string): void {
    mkdirSync(path.join(root, 'workflows', 'example'), {recursive: true});
    mkdirSync(path.join(root, 'schemas'), {recursive: true});
    writeFileSync(
        path.join(root, 'workflows', 'example', 'workflow.yaml'),
        [
            'dslVersion: 3',
            'name: example',
            'inputSchema: sprout://contracts/example-input',
            'outputSchema: sprout://contracts/example-output',
            'steps:',
            '  result:',
            '    value:',
            '      outcome: ok',
            'returns: {}',
            '',
        ].join('\n'),
        'utf8',
    );
    for (const name of ['input', 'output']) {
        writeFileSync(
            path.join(root, 'schemas', `example-${name}.schema.yaml`),
            dumpYaml({
                $schema: 'https://json-schema.org/draft/2020-12/schema',
                $id: `sprout://contracts/example-${name}`,
                type: 'object',
                additionalProperties: false,
            }, {
                schema: JSON_SCHEMA,
                noRefs: true,
                lineWidth: -1,
            }),
            'utf8',
        );
    }
}

async function countRows(dataSource: DataSource, table: string): Promise<number> {
    const rows = await dataSource.query(`SELECT COUNT(*) AS "count" FROM "${table}"`);
    return Number(rows[0]?.count ?? 0);
}
