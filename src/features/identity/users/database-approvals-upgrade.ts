import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {IntegrationConnectionReferenceSchema, type IntegrationConnectionPackageBinding} from '@sprout/sdk';
import {In, type DataSource, type EntityManager} from 'typeorm';
import {z} from 'zod';
import {WorkflowRunEntity} from '../../workflows/entities/workflow-run.entity';
import type {TokenCipherService} from '../auth/token-cipher.service';
import {IntegrationConnectionEntity} from './entities/integration-connection.entity';
import {IntegrationConnectionConfigSchema} from './integration-connection.repository';
import {TeamAccessService} from './team-access.service';

export class DatabaseApprovalsUpgradeError extends Error {
    constructor(readonly code: string) { super(code); }
}

export type DatabaseApprovalsUpgrade = {
    actorUserId: string;
    sourceRevision: string;
    derivedSourceRevision: string;
    targetBinding: IntegrationConnectionPackageBinding;
    sourceConfig: z.ZodType;
    targetConfig: z.ZodType;
    normalTarget?: {teamId: string; connectionRef: string};
};

const BINDING_TRIGGER = 'TRG_integration_connections_immutable_package_binding';
const BINDING_TRIGGER_SQL = `CREATE TRIGGER "TRG_integration_connections_immutable_package_binding"
BEFORE UPDATE OF "packageName", "packageVersion", "credentialSchemaVersion", "configRevision"
ON "integration_connections"
WHEN NEW."packageName" <> OLD."packageName" OR NEW."packageVersion" <> OLD."packageVersion"
    OR NEW."credentialSchemaVersion" <> OLD."credentialSchemaVersion"
    OR NEW."configRevision" <> OLD."configRevision"
BEGIN SELECT RAISE(ABORT, 'integration connection package binding is immutable'); END`;
const TriggerSchema = z.array(z.object({name: z.literal(BINDING_TRIGGER), tbl_name: z.literal('integration_connections'), sql: z.string()})).length(1);

export async function upgradeDatabaseApprovals(
    dataSource: DataSource,
    manager: EntityManager,
    cipher: TokenCipherService,
    upgrade: DatabaseApprovalsUpgrade,
): Promise<number> {
    if (!manager.queryRunner?.isTransactionActive) throw new DatabaseApprovalsUpgradeError('database_approvals_upgrade_transaction_required');
    if (!upgrade.actorUserId || !/^sha256:[a-f0-9]{64}$/u.test(upgrade.sourceRevision)
        || upgrade.sourceRevision !== upgrade.derivedSourceRevision
        || upgrade.sourceRevision === upgrade.targetBinding.configRevision
        || upgrade.targetBinding.packageName !== '@sprout/database') throw new DatabaseApprovalsUpgradeError('database_approvals_upgrade_source_mismatch');
    await new TeamAccessService(dataSource).requireAdmin(upgrade.actorUserId, manager);
    const trigger = await readTrigger(manager);
    const repository = manager.getRepository(IntegrationConnectionEntity);
    const rows = await repository.find({where: {provider: 'database'}, order: {connectionRef: 'ASC'}});
    const pending: Array<{row: IntegrationConnectionEntity; config: z.infer<typeof IntegrationConnectionConfigSchema>; updatedAt: Date}> = [];
    let normalMatches = 0;
    for (const row of rows) {
        const target = upgrade.targetBinding;
        if (row.packageName !== target.packageName || row.packageVersion !== target.packageVersion
            || row.credentialSchemaVersion !== target.credentialSchemaVersion
            || ![upgrade.sourceRevision, target.configRevision].includes(row.configRevision)) throw new DatabaseApprovalsUpgradeError('database_approvals_upgrade_binding_mismatch');
        const normal = row.connectionRef === upgrade.normalTarget?.connectionRef
            && row.ownerKind === 'team' && row.ownerId === upgrade.normalTarget.teamId;
        normalMatches += Number(normal);
        let config: z.infer<typeof IntegrationConnectionConfigSchema>;
        try { config = IntegrationConnectionConfigSchema.parse(JSON.parse(cipher.decrypt(row.configCiphertext)) as unknown); }
        catch { throw new DatabaseApprovalsUpgradeError('database_approvals_upgrade_invalid_config'); }
        if (row.configRevision === target.configRevision) {
            if (!upgrade.targetConfig.safeParse(config).success || (normal && config.approvesMode !== 'normal')) throw new DatabaseApprovalsUpgradeError('database_approvals_upgrade_target_mismatch');
            continue;
        }
        if ('approvesMode' in config || !upgrade.sourceConfig.safeParse(config).success) throw new DatabaseApprovalsUpgradeError('database_approvals_upgrade_invalid_config');
        const next = {...config, approvesMode: normal ? 'normal' : 'critical'};
        if (!upgrade.targetConfig.safeParse(next).success) throw new DatabaseApprovalsUpgradeError('database_approvals_upgrade_invalid_config');
        pending.push({row, config: next, updatedAt: new Date(Math.max(Date.now(), row.updatedAt.getTime() + 1))});
    }
    if (upgrade.normalTarget && normalMatches !== 1) throw new DatabaseApprovalsUpgradeError('database_approvals_upgrade_normal_target_mismatch');
    if (pending.length === 0) return 0;
    if (!dataSource.hasMetadata(WorkflowRunEntity)) throw new DatabaseApprovalsUpgradeError('database_approvals_upgrade_workflow_metadata_missing');
    const refs = new Set(pending.map(({row}) => row.connectionRef));
    const runs = await manager.getRepository(WorkflowRunEntity).find({
        select: {connectionBindingsJson: true},
        where: {status: In(['queued', 'running', 'waiting', 'cancelling', 'recovery_required'])},
    });
    for (const run of runs) {
        try {
            const bindings = z.object({integrations: z.array(z.object({connectionReference: IntegrationConnectionReferenceSchema}))}).parse(JSON.parse(run.connectionBindingsJson) as unknown);
            if (bindings.integrations.some(binding => refs.has(binding.connectionReference.connectionRef))) throw new DatabaseApprovalsUpgradeError('database_approvals_upgrade_bound_workflows');
        } catch (error) {
            if (error instanceof DatabaseApprovalsUpgradeError) throw error;
            throw new DatabaseApprovalsUpgradeError('database_approvals_upgrade_workflow_binding_invalid');
        }
    }
    await manager.query(`DROP TRIGGER "${BINDING_TRIGGER}"`);
    for (const {row, config, updatedAt} of pending) {
        const configCiphertext = cipher.encrypt(JSON.stringify(config));
        await manager.query(`UPDATE integration_connections SET configCiphertext = ?, configRevision = ?, updatedAt = ?
            WHERE id = ? AND configRevision = ? AND configCiphertext = ? AND credentialCiphertext = ?
            AND strftime('%Y-%m-%d %H:%M:%f', updatedAt) = strftime('%Y-%m-%d %H:%M:%f', ?)`,
        [configCiphertext, upgrade.targetBinding.configRevision, updatedAt.toISOString(), row.id, row.configRevision, row.configCiphertext, row.credentialCiphertext, row.updatedAt.toISOString()]);
        const changes = z.array(z.object({count: z.literal(1)})).length(1).safeParse(await manager.query('SELECT changes() AS count'));
        if (!changes.success) throw new DatabaseApprovalsUpgradeError('database_approvals_upgrade_conflict');
        const stored = await repository.findOneByOrFail({id: row.id});
        const expected = Object.assign(new IntegrationConnectionEntity(), row, {configCiphertext, configRevision: upgrade.targetBinding.configRevision, updatedAt});
        if (!isDeepStrictEqual(stored, expected)) throw new DatabaseApprovalsUpgradeError('database_approvals_upgrade_readback_failed');
        await manager.query(`INSERT INTO integration_connection_changes
            (id, createdAt, actorUserId, teamId, connectionRef, provider, operation, changedFieldsJson, version)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [randomUUID(), new Date().toISOString(), upgrade.actorUserId, row.ownerKind === 'team' ? row.ownerId : null,
            row.connectionRef, row.provider, 'database.approvals.upgrade', JSON.stringify(['config.approvesMode', 'configRevision']), updatedAt.toISOString()]);
    }
    await manager.query(trigger.sql);
    if (!isDeepStrictEqual(await readTrigger(manager), trigger)) throw new DatabaseApprovalsUpgradeError('database_approvals_upgrade_trigger_mismatch');
    return pending.length;
}

async function readTrigger(manager: EntityManager) {
    const parsed = TriggerSchema.safeParse(await manager.query('SELECT name, tbl_name, sql FROM sqlite_master WHERE type = ? AND name = ?', ['trigger', BINDING_TRIGGER]));
    if (!parsed.success || normalizeSql(parsed.data[0].sql) !== normalizeSql(BINDING_TRIGGER_SQL)) throw new DatabaseApprovalsUpgradeError('database_approvals_upgrade_trigger_mismatch');
    return parsed.data[0];
}

function normalizeSql(sql: string): string { return sql.trim().replace(/;$/u, '').replace(/\s+/gu, ' '); }
