import 'reflect-metadata';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {dump} from 'js-yaml';
import {DataSource} from 'typeorm';
import {TeamEntity} from '../../../src/features/identity/users/team.entity';
import {TeamService} from '../../../src/features/identity/users/team.service';
import {PanelWorkflowEditingService, parseWorkflowSource} from '../../../src/features/panel/editing/panel-workflow-editing.service';
import {PanelEditAuditEntity, PanelWorkflowDraftEntity, PanelWorkflowVersionEntity} from '../../../src/features/panel/editing/panel-editing.entities';
import {WorkflowCatalogRegistryService} from '../../../src/features/workflows/catalog/workflow-catalog-registry.service';
import {PackageRuntimeRegistryService} from '../../../src/features/workflows/catalog/package-runtime-registry.service';
import {DynamicWorkflowCompilerService} from '../../../src/features/workflows/dynamic/dynamic-workflow-compiler.service';
import {stableSha256} from '../../../src/features/workflows/engine/common';
import {PanelStoredSnapshotSchema, managedPackageContracts} from '../../../src/features/panel/editing/panel-workflow-snapshot';
import {ZodContractRegistry} from '../../../src/features/workflows/engine/zod-contract-registry';
import {AddPanelEditing1789000200000} from '../../../src/platform/persistence/migrations/1789000200000-add-panel-editing';
import {AddPanelAuditDetails1789000500000} from '../../../src/platform/persistence/migrations/1789000500000-add-panel-audit-details';

void test('managed workflow versions compile with catalog authority, persist, and restore exact revisions', async (t) => {
    const db = await new DataSource({type: 'better-sqlite3', database: ':memory:',
        entities: [TeamEntity, PanelWorkflowDraftEntity, PanelWorkflowVersionEntity, PanelEditAuditEntity], synchronize: false}).initialize();
    t.after(() => db.destroy());
    const runner = db.createQueryRunner();
    await new AddPanelEditing1789000200000().up(runner);
    await new AddPanelAuditDetails1789000500000().up(runner);
    await runner.query(`CREATE TABLE "teams" ("teamId" varchar PRIMARY KEY, "name" varchar,
        "settingsJson" text NOT NULL DEFAULT '{}', "revision" integer NOT NULL DEFAULT 1,
        "createdAt" datetime, "updatedAt" datetime)`);
    await db.getRepository(TeamEntity).save({teamId: 'T1', name: 'Team'});
    const teams = new TeamService(db.getRepository(TeamEntity));
    const build = () => {
        const catalog = new WorkflowCatalogRegistryService();
        catalog.getActiveSnapshot = async () => ({id: 'live', catalogSnapshotHash: stableSha256('catalog'), status: 'active',
            engineVersion: '5.0.0', sourceConfigDigest: stableSha256('config'), builtAt: new Date(), activatedAt: new Date()});
        const packages = new PackageRuntimeRegistryService();
        packages.activate({modules: [], contracts: new Map(), entities: new Map(), relations: new Map(),
            validators: new Map(), integrations: new Map(), tools: new Map(), webhooks: new Map(), triggers: new Map(),
            zodContracts: new ZodContractRegistry(), activationDigest: stableSha256('packages')});
        const compiler = new DynamicWorkflowCompilerService(catalog, packages, {listAll: () => []} as never, {} as never);
        const service = new PanelWorkflowEditingService(db, catalog, compiler, teams, {} as never, {} as never);
        return {catalog, service};
    };
    const first = build();
    const yaml = dump({dslVersion: 3, name: 'local-test', entrypoint: true, agents: {},
        inputSchema: {type: 'object', additionalProperties: false, properties: {}},
        outputSchema: {type: 'object', additionalProperties: false, properties: {status: {type: 'string'}}, required: ['status']},
        steps: {result: {value: {status: 'first'}}}, returns: {status: '${steps.result.output.status}'}});
    const draft = await first.service.create({teamId: 'T1', name: 'local-test', yaml, origin: {type: 'managed'}}, 'admin');
    assert.equal((await first.service.validate(draft.id, 'admin')).valid, true);
    const version1 = await first.service.publish(draft.id, 1, 'admin');
    assert.equal(version1.available, true);
    const compiled = await first.catalog.getActiveWorkflow(version1.executionName);
    assert.ok(compiled);
    assert.equal(compiled.managedTeamId, 'T1');
    assert.equal(compiled.displayName, 'local-test');
    assert.equal(compiled.compiledGraph.dynamicApproval, undefined);
    assert.equal((await first.catalog.listActiveWorkflows()).length, 0);
    assert.equal((await first.catalog.listActiveWorkflows({managedTeamId: 'T2'})).length, 0);
    assert.equal((await first.catalog.listActiveWorkflows({managedTeamId: 'T1'})).length, 1);
    await assert.rejects(first.service.update(draft.id, {expectedRevision: 1, name: 'local-test', yaml}, 'admin'), /Draft changed/);
    const saved = await first.service.update(draft.id, {expectedRevision: 2, name: 'local-test', yaml: yaml.replace('first', 'second')}, 'admin');
    const version2 = await first.service.publish(draft.id, saved.revision, 'admin');
    assert.notEqual(version1.graphDigest, version2.graphDigest);
    const versionRow = await db.getRepository(PanelWorkflowVersionEntity).findOneByOrFail({workflowId: draft.id, version: 1});
    const snapshot = PanelStoredSnapshotSchema.parse(JSON.parse(versionRow.snapshotJson));
    const engineContract = snapshot.definitions[0]?.engineContracts[0];
    assert.ok(engineContract);
    snapshot.contracts.push({contractId: engineContract.contractId,
        schemaDigest: engineContract.schemaDigest, effectiveSchemaId: engineContract.effectiveSchemaId,
        schema: engineContract.jsonSchema});
    assert.throws(() => managedPackageContracts({...snapshot, contracts: snapshot.contracts.map((contract) =>
        contract.contractId === engineContract.contractId ? {...contract, schema: {type: 'null'}} : contract)}),
    /does not match its immutable definition/);
    versionRow.snapshotJson = JSON.stringify(snapshot);
    await db.getRepository(PanelWorkflowVersionEntity).save(versionRow);
    const restarted = build();
    await restarted.service.onApplicationBootstrap();
    assert.equal((await restarted.catalog.getActiveWorkflow(version1.executionName))?.graphDigest, version1.graphDigest);
    assert.equal((await restarted.catalog.getActiveWorkflow(version1.executionName))?.displayName, 'local-test');
    const restoredContracts = await restarted.catalog.getContractsFromSnapshot(compiled.catalogSnapshotId);
    assert.equal(restoredContracts.some((contract) => contract.contractId === engineContract.contractId), false);
    assert.equal((await restarted.service.resolvePublished(draft.id)).executionName, version2.executionName);
    await restarted.service.activate(draft.id, 1, 4, 'admin');
    assert.equal((await restarted.service.resolvePublished(draft.id)).executionName, version1.executionName);
    assert.equal((await restarted.catalog.getWorkflowFromSnapshot(compiled.catalogSnapshotId, compiled.name))?.graphDigest, version1.graphDigest);

    const incompatible = JSON.parse(versionRow.snapshotJson) as {definitions: Array<{compiledGraph: {compiledVersion: number}}>};
    incompatible.definitions[0]!.compiledGraph.compiledVersion = -1;
    await db.getRepository(PanelWorkflowVersionEntity).update(versionRow.id, {snapshotJson: JSON.stringify(incompatible)});
    const upgraded = build();
    await upgraded.service.onApplicationBootstrap();
    assert.equal(await upgraded.catalog.getActiveWorkflow(version1.executionName), null);
    assert.ok(await upgraded.catalog.getActiveWorkflow(version2.executionName));
    const current = await upgraded.service.get(draft.id);
    const republished = await upgraded.service.publish(draft.id, current.revision, 'admin');
    assert.equal(republished.available, true);
    assert.ok(await upgraded.catalog.getActiveWorkflow(republished.executionName));
    const history = await upgraded.service.versions(draft.id);
    assert.equal(history.items.find(row => row.ref.version === 1)?.available, false);
});

void test('workflow YAML parsing rejects non-object documents and byte overflow', () => {
    assert.throws(() => parseWorkflowSource('- one\n- two'));
    assert.throws(() => parseWorkflowSource('name: '.padEnd(270_000, 'x')), /256 KiB/);
});
