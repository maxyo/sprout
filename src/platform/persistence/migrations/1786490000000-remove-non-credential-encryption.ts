import {TableCheck, type MigrationInterface, type QueryRunner} from 'typeorm';

const PURGE_ROOTS = new Set([
    'agent_action_events',
    'agent_conversation_bindings',
    'agent_run_completion_outbox',
    'conversation_turn_queue',
    'dynamic_workflow_definitions',
    'integration_oauth_states',
    'llm_continuations',
    'llm_raw_trace_events',
    'memory_formation_jobs',
    'runs',
    'tool_call_logs',
    'workflow_communication_messages',
    'workflow_runs',
]);

const COLUMN_RENAMES: ReadonlyArray<Readonly<{
    table: string;
    from: string;
    to: string;
}>> = [
    {table: 'integration_oauth_states', from: 'configCiphertext', to: 'configJson'},
    {table: 'llm_continuations', from: 'stateCiphertext', to: 'stateJson'},
    {table: 'llm_raw_trace_events', from: 'payloadCiphertext', to: 'payloadJson'},
    {table: 'agent_run_completion_outbox', from: 'payloadCiphertext', to: 'payloadJson'},
    {table: 'conversation_turn_queue', from: 'payloadCiphertext', to: 'payloadJson'},
    {table: 'conversation_turn_queue', from: 'executionCiphertext', to: 'executionJson'},
    {table: 'conversation_turn_queue', from: 'resultCiphertext', to: 'resultJson'},
    {table: 'dynamic_workflow_definitions', from: 'encryptedSource', to: 'sourceJson'},
    {table: 'workflow_runs', from: 'executableSnapshotEncrypted', to: 'executableSnapshotJson'},
    {table: 'workflow_runs', from: 'connectionBindingsEncrypted', to: 'connectionBindingsJson'},
    {table: 'workflow_action_sets', from: 'requestBytesEncrypted', to: 'requestBytesJson'},
    {table: 'workflow_session_checkpoints', from: 'encryptedDescriptor', to: 'descriptorJson'},
    {table: 'workflow_communication_messages', from: 'bodyCiphertext', to: 'body'},
    {table: 'memory_formation_jobs', from: 'sourceMaterialCiphertext', to: 'sourceMaterialJson'},
];

export class RemoveNonCredentialEncryption1786490000000 implements MigrationInterface {
    name = 'RemoveNonCredentialEncryption1786490000000';

    async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query('PRAGMA defer_foreign_keys = ON');
        await purgeExecutionData(queryRunner);
        const triggers = await suspendTriggers(queryRunner);

        await dropChecksReferencing(queryRunner, 'workflow_communication_messages', ['bodyCiphertext']);
        await dropChecksReferencing(queryRunner, 'conversation_turn_queue', [
            'payloadCiphertext',
            'executionCiphertext',
            'resultCiphertext',
        ]);
        await dropChecksReferencing(queryRunner, 'llm_raw_trace_events', ['payloadCiphertext']);
        await dropChecksReferencing(queryRunner, 'agent_run_completion_outbox', ['payloadCiphertext']);
        await dropChecksReferencing(queryRunner, 'memory_formation_jobs', [
            'sourceMaterialCiphertext',
            'evidenceRegistryCiphertext',
            'evidenceRegistryJson',
        ]);

        for (const rename of COLUMN_RENAMES) {
            await renameColumnIfNeeded(queryRunner, rename.table, rename.from, rename.to);
        }
        await dropColumnIfPresent(queryRunner, 'workflow_action_journal', 'resultEncrypted');
        await dropColumnIfPresent(queryRunner, 'memory_formation_jobs', 'evidenceRegistryCiphertext');

        await addChecks(queryRunner);
        await restoreTriggers(queryRunner, triggers);
    }

    down(): Promise<void> {
        return Promise.reject(new Error('Non-credential encryption removal cannot be reverted.'));
    }
}

type StoredTrigger = Readonly<{name: string; sql: string}>;

async function suspendTriggers(queryRunner: QueryRunner): Promise<StoredTrigger[]> {
    const triggers = await queryRunner.query(
        `SELECT "name", "sql" FROM "sqlite_master"
         WHERE "type" = 'trigger' AND "sql" IS NOT NULL ORDER BY "name"`,
    ) as StoredTrigger[];
    for (const trigger of triggers) {
        assertIdentifier(trigger.name);
        await queryRunner.query(`DROP TRIGGER "${trigger.name}"`);
    }
    return triggers;
}

async function restoreTriggers(
    queryRunner: QueryRunner,
    triggers: readonly StoredTrigger[],
): Promise<void> {
    for (const trigger of triggers) {
        let sql = trigger.sql;
        for (const rename of COLUMN_RENAMES) {
            sql = sql.split(`"${rename.from}"`).join(`"${rename.to}"`);
        }
        sql = sql.split('"resultEncrypted"').join('"resultJson"');
        sql = sql.split('"evidenceRegistryCiphertext"').join('"evidenceRegistryJson"');
        await queryRunner.query(sql);
    }
}

async function purgeExecutionData(queryRunner: QueryRunner): Promise<void> {
    const tableRows = await queryRunner.query(
        `SELECT "name" FROM "sqlite_master"
         WHERE "type" = 'table' AND "name" NOT LIKE 'sqlite_%'`,
    ) as Array<{name: string}>;
    const existing = new Set(tableRows.map(({name}) => name));
    const selected = new Set([...PURGE_ROOTS].filter((table) => existing.has(table)));
    const referencing = new Map<string, string[]>();

    for (const table of existing) {
        assertIdentifier(table);
        const foreignKeys = await queryRunner.query(`PRAGMA foreign_key_list("${table}")`) as Array<{
            table: string;
        }>;
        for (const foreignKey of foreignKeys) {
            const dependants = referencing.get(foreignKey.table) ?? [];
            dependants.push(table);
            referencing.set(foreignKey.table, dependants);
        }
    }

    const pending = [...selected];
    for (let index = 0; index < pending.length; index += 1) {
        for (const dependant of referencing.get(pending[index] ?? '') ?? []) {
            if (selected.has(dependant)) continue;
            selected.add(dependant);
            pending.push(dependant);
        }
    }

    const ordered: string[] = [];
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const visit = (table: string): void => {
        if (visited.has(table) || visiting.has(table)) return;
        visiting.add(table);
        for (const dependant of referencing.get(table) ?? []) {
            if (selected.has(dependant)) visit(dependant);
        }
        visiting.delete(table);
        visited.add(table);
        ordered.push(table);
    };
    for (const table of selected) visit(table);
    for (const table of ordered) await queryRunner.query(`DELETE FROM "${table}"`);
}

async function dropChecksReferencing(
    queryRunner: QueryRunner,
    tableName: string,
    columns: readonly string[],
): Promise<void> {
    const table = await queryRunner.getTable(tableName);
    if (table === undefined) return;
    const checks = table.checks.filter((check) =>
        columns.some((column) => check.expression?.includes(`"${column}"`) === true)
    );
    for (const check of checks) await queryRunner.dropCheckConstraint(tableName, check);
}

async function renameColumnIfNeeded(
    queryRunner: QueryRunner,
    table: string,
    from: string,
    to: string,
): Promise<void> {
    if (!await queryRunner.hasTable(table)) return;
    if (await queryRunner.hasColumn(table, to)) return;
    if (!await queryRunner.hasColumn(table, from)) return;
    await queryRunner.renameColumn(table, from, to);
}

async function dropColumnIfPresent(
    queryRunner: QueryRunner,
    table: string,
    column: string,
): Promise<void> {
    if (!await queryRunner.hasTable(table) || !await queryRunner.hasColumn(table, column)) return;
    await queryRunner.dropColumn(table, column);
}

async function addChecks(queryRunner: QueryRunner): Promise<void> {
    await addCheckIfPossible(queryRunner, 'workflow_communication_messages', new TableCheck({
        name: 'CHK_workflow_communication_messages_body',
        expression: 'length("body") BETWEEN 1 AND 8000',
    }));
    await addCheckIfPossible(queryRunner, 'conversation_turn_queue', new TableCheck({
        name: 'CHK_conversation_turn_queue_payload_json',
        expression: 'json_valid("payloadJson")',
    }));
    await addCheckIfPossible(queryRunner, 'conversation_turn_queue', new TableCheck({
        name: 'CHK_conversation_turn_queue_result_json',
        expression: '"resultJson" IS NULL OR "status" = \'completed\'',
    }));
    await addCheckIfPossible(queryRunner, 'conversation_turn_queue', new TableCheck({
        name: 'CHK_conversation_turn_queue_execution_json',
        expression: '(("executedAt" IS NULL AND "executionJson" IS NULL) '
            + 'OR ("executedAt" IS NOT NULL AND "executionJson" IS NOT NULL))',
    }));
    await addCheckIfPossible(queryRunner, 'llm_raw_trace_events', new TableCheck({
        name: 'CHK_llm_raw_trace_events_payload_json',
        expression: 'json_valid("payloadJson")',
    }));
    await addCheckIfPossible(queryRunner, 'agent_run_completion_outbox', new TableCheck({
        name: 'CHK_agent_run_completion_outbox_payload_json',
        expression: 'json_valid("payloadJson")',
    }));
    await addCheckIfPossible(queryRunner, 'memory_formation_jobs', new TableCheck({
        name: 'CHK_memory_formation_jobs_evidence_registry_json',
        expression: '"evidenceRegistryJson" IS NOT NULL AND json_valid("evidenceRegistryJson")',
    }));
    await addCheckIfPossible(queryRunner, 'memory_formation_jobs', new TableCheck({
        name: 'CHK_memory_formation_jobs_source_material_json',
        expression: '"status" IN (\'completed\', \'failed\') OR "sourceMaterialJson" IS NOT NULL',
    }));
}

async function addCheckIfPossible(
    queryRunner: QueryRunner,
    tableName: string,
    check: TableCheck,
): Promise<void> {
    const table = await queryRunner.getTable(tableName);
    if (table === undefined || table.checks.some(({name}) => name === check.name)) return;
    await queryRunner.createCheckConstraint(tableName, check);
}

function assertIdentifier(value: string): void {
    if (!/^[A-Za-z0-9_]+$/u.test(value)) throw new Error('Invalid SQLite table name.');
}
