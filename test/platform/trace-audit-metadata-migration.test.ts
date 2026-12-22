import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {DataSource} from 'typeorm';
import {z} from 'zod';
import {
    FreshBaseline1786300000000,
} from '../../src/platform/persistence/migrations/1786300000000-fresh-baseline';
import {
    AddUserOnboardingCompletedAt1786380000000,
} from '../../src/platform/persistence/migrations/1786380000000-add-user-onboarding-completed-at';
import {
    AddWorkflowConversationTrace1786458260000,
} from '../../src/platform/persistence/migrations/1786458260000-add-workflow-conversation-trace';
import {
    AddTraceAuditMetadata1786464000000,
} from '../../src/platform/persistence/migrations/1786464000000-add-trace-audit-metadata';

const ColumnSchema = z.object({
    name: z.string(),
    notnull: z.union([z.literal(0), z.literal(1)]),
}).passthrough();

void test('trace audit metadata is added as nullable legacy-safe columns', async (t) => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'sprout-trace-audit-migration-'));
    t.after(() => rmSync(directory, {recursive: true, force: true}));

    const dataSource = new DataSource({
        type: 'better-sqlite3',
        database: path.join(directory, 'sprout.sqlite'),
        migrations: [
            FreshBaseline1786300000000,
            AddUserOnboardingCompletedAt1786380000000,
            AddWorkflowConversationTrace1786458260000,
            AddTraceAuditMetadata1786464000000,
        ],
        migrationsRun: true,
        synchronize: false,
    });
    await dataSource.initialize();
    t.after(() => dataSource.destroy());

    const expected = new Map<string, string[]>([
        ['runs', ['errorCode', 'errorMessage', 'errorAt']],
        ['tool_call_logs', ['errorCode', 'errorMessage', 'errorAt']],
        ['workflow_runs', ['workflowDisplayName', 'workflowDescription']],
    ]);
    for (const [table, names] of expected) {
        const columns = z.array(ColumnSchema).parse(await dataSource.query(
            `PRAGMA table_info("${table}")`,
        ));
        for (const name of names) {
            const column = columns.find((candidate) => candidate.name === name);
            assert.ok(column, `${table}.${name} must exist`);
            assert.equal(column.notnull, 0, `${table}.${name} must allow legacy NULL`);
        }
    }

    const triggers = await dataSource.query<Array<{name: string}>>(
        `SELECT "name" FROM "sqlite_master"
         WHERE "type" = 'trigger'
           AND "name" = 'TRG_workflow_runs_display_metadata_immutable'`,
    );
    assert.deepEqual(triggers, [{name: 'TRG_workflow_runs_display_metadata_immutable'}]);

    await dataSource.query('DROP TRIGGER "TRG_workflow_runs_display_metadata_immutable"');
    await dataSource.query('PRAGMA foreign_keys = OFF');
    await dataSource.query(
        `INSERT INTO "dynamic_workflow_definitions" (
            "id", "conversationBindingId", "ownerUserId", "ownerTeamId",
            "workflowName", "description", "sourceDigest", "definitionDigest",
            "graphDigest", "catalogSnapshotId", "catalogSnapshotHash",
            "packageActivationDigest", "capabilityDigest", "inputSchemaJson",
            "outputSchemaJson", "encryptedDefinition"
        ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', '{}', ?)`,
        [
            'definition-1',
            'binding-1',
            'owner-1',
            'Authored dynamic title',
            'Authored dynamic description',
            digest('source'),
            digest('definition'),
            digest('graph'),
            'snapshot-1',
            digest('snapshot'),
            digest('activation'),
            digest('capability'),
            'enc:v1:legacy',
        ],
    );
    await insertLegacyWorkflowRun(dataSource, {
        id: 'catalog-run',
        workflowName: 'catalog-technical-name',
        workflowSource: 'catalog',
    });
    await insertLegacyWorkflowRun(dataSource, {
        id: 'dynamic-run',
        workflowName: 'dynamic-technical-name',
        workflowSource: 'dynamic',
        definitionId: 'definition-1',
        definitionDigest: digest('definition'),
    });
    await dataSource.query('PRAGMA foreign_keys = ON');

    const queryRunner = dataSource.createQueryRunner();
    try {
        await new AddTraceAuditMetadata1786464000000().up(queryRunner);
        await new AddTraceAuditMetadata1786464000000().up(queryRunner);
    } finally {
        await queryRunner.release();
    }

    assert.deepEqual(
        await dataSource.query(
            `SELECT "id", "workflowDisplayName", "workflowDescription"
             FROM "workflow_runs" ORDER BY "id"`,
        ),
        [
            {
                id: 'catalog-run',
                workflowDisplayName: 'catalog-technical-name',
                workflowDescription: null,
            },
            {
                id: 'dynamic-run',
                workflowDisplayName: 'Authored dynamic title',
                workflowDescription: 'Authored dynamic description',
            },
        ],
    );
    await assert.rejects(
        dataSource.query(
            'UPDATE "workflow_runs" SET "workflowDisplayName" = ? WHERE "id" = ?',
            ['Changed title', 'catalog-run'],
        ),
        /workflow run display metadata is immutable/u,
    );

    assert.deepEqual(
        await dataSource.query('SELECT "name" FROM "migrations" ORDER BY "timestamp"'),
        [
            {name: 'FreshBaseline1786300000000'},
            {name: 'AddUserOnboardingCompletedAt1786380000000'},
            {name: 'AddWorkflowConversationTrace1786458260000'},
            {name: 'AddTraceAuditMetadata1786464000000'},
        ],
    );
});

async function insertLegacyWorkflowRun(
    dataSource: DataSource,
    input: Readonly<{
        id: string;
        workflowName: string;
        workflowSource: 'catalog' | 'dynamic';
        definitionId?: string;
        definitionDigest?: string;
    }>,
): Promise<void> {
    const dynamic = input.workflowSource === 'dynamic';
    await dataSource.query(
        `INSERT INTO "workflow_runs" (
            "id", "workflowName", "workflowDisplayName", "workflowDescription",
            "scope", "ownerUserId", "direction", "createdByUserId",
            "workflowConfigId", "dynamicWorkflowDefinitionId",
            "dynamicWorkflowDefinitionDigest", "catalogSnapshotId", "workflowSource",
            "launchIsDirectMessage", "leaseOwnerId", "executionEpoch", "leaseToken",
            "executionPhase", "executableSnapshotJson", "launchExecutableDigest",
            "launchInputDigest", "launchCapabilityDigest", "launchPolicyDigest",
            "dynamicLaunchApprovalAttestationJson", "heartbeatAt", "lockExpiresAt",
            "status", "workflowConfigJson", "inputsJson", "callerContextJson",
            "triggerAncestryJson", "connectionBindingsJson", "runtimePolicyJson",
            "resultEnvelopeJson", "completionSequence", "createdAt", "updatedAt"
        ) VALUES (
            ?, ?, NULL, NULL, 'personal', 'owner-1', NULL, 'owner-1',
            ?, ?, ?, 'snapshot-1', ?, 0, '', 0, '', 'source', 'enc:v1:legacy',
            ?, ?, ?, ?, ?, ?, ?, 'queued', '{}', '{}', '{}', '[]',
            'enc:v1:legacy', '{}', '{}', 0, ?, ?
        )`,
        [
            input.id,
            input.workflowName,
            dynamic ? null : 'config-1',
            dynamic ? input.definitionId ?? null : null,
            dynamic ? input.definitionDigest ?? null : null,
            input.workflowSource,
            digest(`${input.id}:executable`),
            digest(`${input.id}:input`),
            digest(`${input.id}:capability`),
            digest(`${input.id}:policy`),
            dynamic ? '{}' : null,
            '2026-08-11T00:00:00.000Z',
            '2026-08-11T00:00:00.000Z',
            '2026-08-11T00:00:00.000Z',
            '2026-08-11T00:00:00.000Z',
        ],
    );
}

function digest(seed: string): string {
    return `sha256:${seed.padEnd(64, '0').slice(0, 64)}`;
}
