import 'reflect-metadata';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {DataSource} from 'typeorm';
import {z} from 'zod';
import {AppConfig, validateAppConfig} from '../../../platform/config/app.config';
import {loadConfigFile, populateConfig} from '../../../platform/config/config-loader';
import {initDataSource} from '../../../platform/persistence/data-source';
import {loadConfiguredSproutPackageImports} from '../../integrations/packages/configured-sprout-packages';
import {materializePackageModules} from '../../workflows/catalog/package-module-loader';
import {materializePackageZodSchema} from '../../workflows/catalog/package-schema-materialization';
import {loadWorkflowPackage} from '../../workflows/catalog/workflow-package-discovery';
import {TokenCipherService} from '../auth/token-cipher.service';
import {importLegacyTeamPlan, LegacyTeamImportError, prepareLegacyTeamImport, type LegacyImportProvider} from './legacy-team-import';
import {DatabaseApprovalsUpgradeError, upgradeDatabaseApprovals, type DatabaseApprovalsUpgrade} from './database-approvals-upgrade';

export async function runLegacyTeamImportCli(argv: readonly string[]): Promise<void> {
    const options = parseArguments(argv);
    const sourcePath = options.get('--legacy-config');
    if (!sourcePath || !fs.existsSync(sourcePath)) throw new LegacyTeamImportError('legacy_import_source_missing');
    const config = validateAppConfig(populateConfig(new AppConfig(), loadConfigFile(process.env.CONFIG_FILE)));
    const packages = materializePackageModules(loadConfiguredSproutPackageImports().map(({packageRoot}) => loadWorkflowPackage(packageRoot)));
    const providers = new Map<string, LegacyImportProvider>();
    let upgrade: DatabaseApprovalsUpgrade | undefined;
    for (const [id, loaded] of packages.registries.integrations) {
        if (!loaded.connectionPackageBinding) throw new LegacyTeamImportError('legacy_import_target_binding_missing');
        const descriptor = loaded.descriptor;
        let legacyConfigRevision: string | undefined;
        if (id === 'database') {
            if (!(descriptor.config instanceof z.ZodObject) || !('approvesMode' in descriptor.config.shape)) throw new LegacyTeamImportError('legacy_import_database_target_schema_missing');
            legacyConfigRevision = materializePackageZodSchema(descriptor.config.omit({approvesMode: true}), loaded.schemas.config.contractId, 'input').schemaDigest;
            if (options.has('--upgrade-database-approvals')) {
                const actorUserId = options.get('--actor-user-id');
                const sourceRevision = options.get('--database-source-revision');
                if (!actorUserId || !sourceRevision) throw new DatabaseApprovalsUpgradeError('database_approvals_upgrade_options_required');
                const teamId = options.get('--normal-team-id');
                const connectionRef = options.get('--normal-connection-ref');
                upgrade = {actorUserId, sourceRevision, derivedSourceRevision: legacyConfigRevision,
                    targetBinding: loaded.connectionPackageBinding, sourceConfig: descriptor.config.omit({approvesMode: true}), targetConfig: descriptor.config,
                    ...(teamId && connectionRef ? {normalTarget: {teamId, connectionRef}} : {})};
            }
        }
        providers.set(id, {binding: loaded.connectionPackageBinding, config: descriptor.config, credential: descriptor.credential, legacyConfigRevision});
    }
    if (options.has('--upgrade-database-approvals') && !upgrade) throw new DatabaseApprovalsUpgradeError('database_approvals_upgrade_provider_missing');
    const sourceConfig = loadConfigFile(sourcePath);
    if (sourceConfig['sprout/integration.encryptionKey'] !== config.integrationEncryptionKey.reveal()) throw new LegacyTeamImportError('legacy_import_encryption_key_mismatch');
    const plan = prepareLegacyTeamImport(sourceConfig, providers, {
        actorUserId: options.get('--actor-user-id'), normalTeamId: options.get('--normal-team-id'),
        normalConnectionRef: options.get('--normal-connection-ref'), databaseSourceRevision: options.get('--database-source-revision'),
    });
    const cipher = new TokenCipherService(config);
    const runPlan = (source: DataSource) => source.transaction(async manager => {
        const upgradedDatabases = upgrade ? await upgradeDatabaseApprovals(source, manager, cipher, upgrade) : 0;
        const imported = await importLegacyTeamPlan(source, cipher, plan, true);
        return {...imported, upgradedDatabases};
    });
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'sprout-legacy-import-'));
    try {
        const copy = path.join(temporary, 'tasks.sqlite');
        if (fs.existsSync(config.storagePath)) {
            const snapshot = options.get('--database-snapshot');
            if (!snapshot || !fs.existsSync(snapshot) || path.resolve(snapshot) === path.resolve(config.storagePath)) throw new LegacyTeamImportError('legacy_import_snapshot_required');
            if (fs.existsSync(`${snapshot}-wal`)) throw new LegacyTeamImportError('legacy_import_snapshot_has_wal');
            fs.copyFileSync(snapshot, copy);
        }
        const rehearsal = await initDataSource(copy);
        try {
            const result = await runPlan(rehearsal);
            process.stdout.write(`${JSON.stringify({phase: 'preflight', ...result})}\n`);
        } finally { await rehearsal.destroy(); }
        if (options.has('--apply')) {
            const actual = await initDataSource(config.storagePath);
            try {
                const result = await runPlan(actual);
                process.stdout.write(`${JSON.stringify({phase: 'applied', ...result})}\n`);
            } finally { await actual.destroy(); }
        }
    } finally { fs.rmSync(temporary, {recursive: true, force: true}); }
}

function parseArguments(argv: readonly string[]): Map<string, string> {
    const flags = new Set(['--database-snapshot', '--legacy-config', '--actor-user-id', '--normal-team-id', '--normal-connection-ref', '--database-source-revision']);
    const result = new Map<string, string>();
    for (let index = 0; index < argv.length; index++) {
        const flag = argv[index];
        if (result.has(flag)) throw new LegacyTeamImportError('legacy_import_invalid_arguments');
        if (flag === '--apply' || flag === '--dry-run' || flag === '--upgrade-database-approvals') { result.set(flag, 'true'); continue; }
        const value = argv.at(index + 1);
        if (!flags.has(flag) || value === undefined || value.startsWith('--')) throw new LegacyTeamImportError('legacy_import_invalid_arguments');
        index++;
        if (value) result.set(flag, value);
    }
    if (result.has('--apply') && result.has('--dry-run')) throw new LegacyTeamImportError('legacy_import_invalid_arguments');
    return result;
}

if (require.main === module) {
    runLegacyTeamImportCli(process.argv.slice(2)).catch((error: unknown) => {
        process.stderr.write(`${error instanceof LegacyTeamImportError || error instanceof DatabaseApprovalsUpgradeError ? error.code : 'legacy_import_failed'}\n`);
        process.exitCode = 1;
    });
}
