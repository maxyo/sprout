import type {MigrationInterface, QueryRunner} from 'typeorm';

export class AddPanelAnalytics1789000100000 implements MigrationInterface {
    name = 'AddPanelAnalytics1789000100000';

    async up(queryRunner: QueryRunner): Promise<void> {
        if (await queryRunner.hasTable('runs')) {
            for (const [name, type] of [
                ['principalUserId', 'varchar'], ['teamId', 'varchar'],
                ['conversationTraceId', 'varchar'], ['finishedAt', 'datetime'],
            ]) {
                if (!await queryRunner.hasColumn('runs', name)) {
                    await queryRunner.query(`ALTER TABLE "runs" ADD COLUMN "${name}" ${type}`);
                }
            }
        }
        for (const statement of TABLES_SQL.split(';').filter((part) => part.trim().length > 0)) {
            await queryRunner.query(statement);
        }
        for (const projection of PROJECTIONS) {
            if (!await queryRunner.hasTable(projection.source)) continue;
            for (const event of ['INSERT', 'UPDATE'] as const) {
                const name = `TRG_panel_${projection.source}_${event.toLowerCase()}`;
                await queryRunner.query(`DROP TRIGGER IF EXISTS "${name}"`);
                await queryRunner.query(
                    `CREATE TRIGGER "${name}" AFTER ${event} ON "${projection.source}"
                     BEGIN ${projection.sql('NEW', true)}; END`,
                );
            }
            await queryRunner.query(projection.sql('source', false));
        }
        if (await queryRunner.hasTable('runs')) {
            await queryRunner.query('DROP TRIGGER IF EXISTS TRG_panel_run_attribution');
            await queryRunner.query(`CREATE TRIGGER TRG_panel_run_attribution
                AFTER UPDATE OF sessionId, principalUserId, teamId, conversationTraceId ON runs
                BEGIN
                    UPDATE panel_usage_facts SET
                        sessionId = COALESCE(NEW.sessionId, sessionId),
                        userId = COALESCE(userId, NEW.principalUserId),
                        teamId = COALESCE(teamId, NEW.teamId),
                        conversationId = COALESCE(conversationId, NEW.conversationTraceId)
                    WHERE agentRunId = NEW.id;
                END`);
            await queryRunner.query(`DELETE FROM panel_usage_facts WHERE sourceType = 'agent_run'
                AND EXISTS (SELECT 1 FROM workflow_provider_attempts attempt
                    WHERE attempt.agentRunId = panel_usage_facts.agentRunId)`);
            await queryRunner.query('DROP TRIGGER IF EXISTS TRG_panel_provider_precedence');
            await queryRunner.query(`CREATE TRIGGER TRG_panel_provider_precedence
                AFTER INSERT ON workflow_provider_attempts BEGIN
                    DELETE FROM panel_usage_facts WHERE sourceType = 'agent_run' AND agentRunId = NEW.agentRunId;
                END`);
        }
    }

    down(): Promise<void> {
        return Promise.reject(new Error('AddPanelAnalytics1789000100000 is irreversible.'));
    }
}

const TABLES_SQL = `CREATE TABLE IF NOT EXISTS "panel_usage_facts" (
    "id" varchar PRIMARY KEY NOT NULL,
    "sourceType" varchar NOT NULL,
    "sourceId" varchar NOT NULL,
    "kind" varchar NOT NULL,
    "occurredAt" datetime NOT NULL,
    "status" varchar NOT NULL,
    "provider" varchar,
    "model" varchar,
    "userId" varchar,
    "teamId" varchar,
    "payerId" varchar,
    "credentialSource" varchar,
    "agent" varchar,
    "agentRunId" integer,
    "workflowRunId" varchar,
    "workflowName" varchar,
    "executingWorkflowName" varchar,
    "definitionDigest" varchar,
    "stepId" varchar,
    "sessionId" varchar,
    "conversationId" varchar,
    "inputTokens" integer,
    "cachedInputTokens" integer,
    "outputTokens" integer,
    "totalTokens" integer,
    "estimatedCostNanoUsd" integer,
    "complete" boolean NOT NULL,
    "pricingStatus" varchar NOT NULL,
    "calls" integer NOT NULL,
    "errorCode" varchar,
    "expiresAt" datetime NOT NULL
);
CREATE TABLE IF NOT EXISTS "panel_conversation_turns" (
    "id" varchar PRIMARY KEY NOT NULL,
    "conversationId" varchar NOT NULL,
    "channel" varchar NOT NULL,
    "channelId" varchar NOT NULL,
    "threadId" varchar,
    "tenantId" varchar,
    "userId" varchar NOT NULL,
    "teamId" varchar,
    "kind" varchar NOT NULL,
    "status" varchar NOT NULL,
    "stage" varchar NOT NULL,
    "attempts" integer NOT NULL,
    "agentRunId" integer,
    "sessionId" varchar,
    "messageText" text,
    "responseText" text,
    "errorCode" varchar,
    "errorMessage" text,
    "createdAt" datetime NOT NULL,
    "finishedAt" datetime,
    "expiresAt" datetime NOT NULL
);
CREATE TABLE IF NOT EXISTS "panel_session_records" (
    "id" varchar PRIMARY KEY NOT NULL,
    "parentId" varchar,
    "provider" varchar NOT NULL,
    "model" varchar NOT NULL,
    "runtimeMode" varchar NOT NULL,
    "usage" varchar NOT NULL,
    "agent" varchar NOT NULL,
    "userId" varchar,
    "teamId" varchar,
    "payerId" varchar,
    "scopeId" varchar,
    "createdAt" datetime NOT NULL,
    "expiresAt" datetime NOT NULL,
    "retainedUntil" datetime NOT NULL
);
CREATE INDEX IF NOT EXISTS "IDX_panel_usage_time" ON "panel_usage_facts" ("occurredAt");
CREATE INDEX IF NOT EXISTS "IDX_panel_usage_agent_source" ON "panel_usage_facts" ("agentRunId", "sourceType");
CREATE INDEX IF NOT EXISTS "IDX_panel_usage_event_time" ON "panel_usage_facts" (julianday("occurredAt"));
CREATE INDEX IF NOT EXISTS "IDX_panel_usage_workflow" ON "panel_usage_facts" ("workflowRunId", "occurredAt");
CREATE INDEX IF NOT EXISTS "IDX_panel_usage_user" ON "panel_usage_facts" ("userId", "occurredAt");
CREATE INDEX IF NOT EXISTS "IDX_panel_usage_team" ON "panel_usage_facts" ("teamId", "occurredAt");
CREATE INDEX IF NOT EXISTS "IDX_panel_usage_conversation" ON "panel_usage_facts" ("conversationId", "occurredAt");
CREATE INDEX IF NOT EXISTS "IDX_panel_usage_session" ON "panel_usage_facts" ("sessionId", "occurredAt");
CREATE INDEX IF NOT EXISTS "IDX_panel_turn_conversation" ON "panel_conversation_turns" ("conversationId", "createdAt");
CREATE INDEX IF NOT EXISTS "IDX_panel_turn_user" ON "panel_conversation_turns" ("userId", "createdAt");
CREATE INDEX IF NOT EXISTS "IDX_panel_session_created" ON "panel_session_records" ("createdAt");
CREATE INDEX IF NOT EXISTS "IDX_panel_session_user" ON "panel_session_records" ("userId", "createdAt");`;

function json(alias: string, column: string, path: string): string {
    return `json_extract(CASE WHEN json_valid(${alias}."${column}") THEN ${alias}."${column}" ELSE '{}' END, '${path}')`;
}

function upsert(table: string, fields: Readonly<Record<string, string>>, from: string): string {
    const names = Object.keys(fields);
    return `INSERT INTO "${table}" (${names.map((name) => `"${name}"`).join(', ')})
        SELECT ${Object.values(fields).join(', ')} ${from}
        ON CONFLICT("id") DO UPDATE SET
        ${names.filter((name) => name !== 'id').map((name) => {
            if (table === 'panel_usage_facts' && name === 'estimatedCostNanoUsd') {
                return `"${name}" = COALESCE(excluded."${name}", "${table}"."${name}")`;
            }
            if (table === 'panel_usage_facts' && name === 'pricingStatus') {
                return `"${name}" = CASE WHEN excluded."${name}" = 'unpriced'
                    THEN "${table}"."${name}" ELSE excluded."${name}" END`;
            }
            return `"${name}" = excluded."${name}"`;
        }).join(', ')}`;
}

function sourceFrom(table: string, alias: string, joins = '', where = '1'): string {
    return alias === 'NEW'
        ? `FROM (SELECT 1) ${joins} WHERE ${where}`
        : `FROM "${table}" source ${joins} WHERE ${where}`;
}

function usageDefaults(alias: string): Record<string, string> {
    return {
        id: `CAST(${alias}."id" AS text)`,
        sourceType: "'unknown'", sourceId: `CAST(${alias}."id" AS text)`,
        kind: "'agent'", occurredAt: `${alias}."createdAt"`,
        status: `${alias}."status"`, provider: 'NULL', model: 'NULL',
        userId: 'NULL', teamId: 'NULL', payerId: 'NULL', credentialSource: 'NULL',
        agent: 'NULL', agentRunId: 'NULL', workflowRunId: 'NULL', workflowName: 'NULL',
        executingWorkflowName: 'NULL', definitionDigest: 'NULL', stepId: 'NULL',
        sessionId: 'NULL', conversationId: 'NULL', inputTokens: 'NULL',
        cachedInputTokens: 'NULL', outputTokens: 'NULL', totalTokens: 'NULL',
        estimatedCostNanoUsd: 'NULL', complete: '0', pricingStatus: "'unpriced'",
        calls: '1', errorCode: 'NULL', expiresAt: `datetime(${alias}."createdAt", '+365 days')`,
    };
}

function agentFields(run: string): Record<string, string> {
    return {
        provider: `${run}."provider"`, model: `${run}."model"`,
        userId: `COALESCE(${run}."principalUserId", session."userId",
            (SELECT CASE WHEN COUNT(DISTINCT turn."userId") = 1 THEN MIN(turn."userId") END
             FROM panel_conversation_turns turn WHERE turn."agentRunId" = ${run}."id"))`,
        teamId: `COALESCE(${run}."teamId", session."teamId")`,
        payerId: `${run}."llmCredentialOwnerUserId"`,
        credentialSource: `${run}."llmCredentialSource"`,
        agent: `${run}."agent"`, agentRunId: `${run}."id"`,
        workflowRunId: `${run}."workflowRunId"`,
        workflowName: `${run}."rootWorkflowName"`,
        executingWorkflowName: `${run}."executingWorkflowName"`,
        stepId: `${run}."workflowNodeId"`, sessionId: `${run}."sessionId"`,
        conversationId: `COALESCE(${run}."conversationTraceId",
            CASE WHEN ${run}."scopeSource" IN ('slack', 'telegram') THEN ${run}."scopeId" END)`,
        errorCode: `${run}."errorCode"`,
    };
}

const PROJECTIONS: ReadonlyArray<{
    source: string;
    sql: (alias: string, live: boolean) => string;
}> = [
    {
        source: 'llm_continuations',
        sql: (a) => upsert('panel_session_records', {
            id: `${a}."id"`, parentId: `${a}."parentId"`,
            provider: `${a}."provider"`, model: `${a}."model"`,
            runtimeMode: `${a}."runtimeMode"`, usage: `${a}."usage"`,
            agent: `${a}."agentName"`, userId: `${a}."principalUserId"`,
            teamId: `${a}."teamId"`, payerId: `${a}."credentialOwnerUserId"`,
            scopeId: `${a}."scopeId"`, createdAt: `${a}."createdAt"`,
            expiresAt: `${a}."expiresAt"`,
            retainedUntil: `datetime(${a}."createdAt", '+365 days')`,
        }, sourceFrom('llm_continuations', a)),
    },
    {
        source: 'conversation_turn_queue',
        sql: (a, live) => upsert('panel_conversation_turns', {
            id: `${a}."id"`, conversationId: `${a}."conversationKey"`,
            channel: `${a}."channel"`, channelId: `${a}."channelId"`,
            threadId: `${a}."threadId"`, tenantId: `${a}."tenantId"`,
            userId: `${a}."userId"`,
            teamId: `COALESCE((SELECT "teamId" FROM panel_conversation_turns WHERE "id" = ${a}."id"),
                (SELECT "teamId" FROM runs WHERE "id" = ${a}."agentRunId")${live ? `,
                (SELECT "teamId" FROM users WHERE "userId" = ${a}."userId")` : ''})`,
            kind: `${a}."kind"`, status: `${a}."status"`, stage: `${a}."stage"`,
            attempts: `${a}."attempts"`, agentRunId: `${a}."agentRunId"`,
            sessionId: `COALESCE(${json(a, 'resultJson', '$.agentSessionId')},
                ${json(a, 'executionJson', '$.agentSessionId')})`,
            messageText: `substr(COALESCE(${json(a, 'payloadJson', '$.message.text')},
                ${json(a, 'payloadJson', '$.completion.brief')}), 1, 65536)`,
            responseText: `substr(COALESCE(${json(a, 'resultJson', '$.outputText')},
                ${json(a, 'executionJson', '$.replyText')}), 1, 65536)`,
            errorCode: `${a}."errorCode"`, errorMessage: `substr(${a}."errorMessage", 1, 2000)`,
            createdAt: `${a}."createdAt"`, finishedAt: `${a}."finishedAt"`,
            expiresAt: `datetime(${a}."createdAt", '+365 days')`,
        }, sourceFrom('conversation_turn_queue', a)),
    },
    {
        source: 'runs',
        sql: (a) => upsert('panel_usage_facts', {
            ...usageDefaults(a), ...agentFields(a),
            id: `'run:' || ${a}."id"`, sourceType: "'agent_run'",
            kind: `CASE WHEN ${a}."workflowRunId" IS NULL THEN 'agent' ELSE 'workflow' END`,
            inputTokens: `${a}."inputTokens"`, cachedInputTokens: `${a}."cachedInputTokens"`,
            outputTokens: `${a}."outputTokens"`, totalTokens: `${a}."totalTokens"`,
            estimatedCostNanoUsd: `CAST(ROUND(${json(a, 'pricingAttributionJson', '$.totalCost')} * 1000000000) AS integer)`,
            pricingStatus: `COALESCE(${json(a, 'pricingAttributionJson', '$.status')}, 'unpriced')`,
            complete: `(${a}."inputTokens" IS NOT NULL AND ${a}."cachedInputTokens" IS NOT NULL
                AND ${a}."outputTokens" IS NOT NULL AND ${a}."status" <> 'running')`,
        }, sourceFrom('runs', a,
            `LEFT JOIN panel_session_records session ON session."id" = ${a}."sessionId"`,
            `NOT EXISTS (SELECT 1 FROM workflow_provider_attempts attempt WHERE attempt.agentRunId = ${a}."id")
             AND NOT EXISTS (SELECT 1 FROM panel_usage_facts direct
                WHERE direct.sourceType IN ('direct_provider_attempt', 'workflow_provider_attempt')
                    AND direct.agentRunId = ${a}."id")`)),
    },
    {
        source: 'workflow_provider_attempts',
        sql: (a) => upsert('panel_usage_facts', {
            ...usageDefaults(a), ...agentFields('agentRun'),
            id: `'provider:' || ${a}."id"`, sourceType: "'workflow_provider_attempt'",
            kind: "'workflow'", workflowRunId: `${a}."workflowRunId"`,
            provider: `${a}."provider"`, model: `${a}."model"`,
            userId: 'COALESCE(agentRun."principalUserId", workflow."createdByUserId")',
            teamId: `COALESCE(agentRun."teamId", ${json('workflow', 'callerContextJson', '$.teamId')})`,
            conversationId: 'COALESCE(agentRun."conversationTraceId", workflow."conversationTraceId")',
            workflowName: 'COALESCE(agentRun."rootWorkflowName", workflow."workflowName")',
            executingWorkflowName: 'COALESCE(agentRun."executingWorkflowName", workflow."workflowName")',
            definitionDigest: 'workflow."launchExecutableDigest"',
            stepId: `${a}."stepId"`,
            inputTokens: `${a}."actualInputTokens"`,
            cachedInputTokens: `${a}."actualCachedInputTokens"`,
            outputTokens: `${a}."actualOutputTokens"`,
            totalTokens: `${a}."actualTokens"`,
            estimatedCostNanoUsd: `${a}."actualCostNanoUsd"`,
            pricingStatus: `${a}."pricingStatus"`,
            complete: `(${a}."status" = 'settled' AND ${a}."actualInputTokens" IS NOT NULL
                AND ${a}."actualCachedInputTokens" IS NOT NULL AND ${a}."actualOutputTokens" IS NOT NULL)`,
            calls: `CASE WHEN ${a}."status" IN ('released', 'denied') THEN 0 ELSE 1 END`,
        }, sourceFrom('workflow_provider_attempts', a,
            `LEFT JOIN runs agentRun ON agentRun."id" = ${a}."agentRunId"
             LEFT JOIN panel_session_records session ON session."id" = agentRun."sessionId"
             LEFT JOIN workflow_runs workflow ON workflow."id" = ${a}."workflowRunId"`)),
    },
    {
        source: 'memory_formation_jobs',
        sql: (a) => {
            const phase = (path: string): string => `json_extract(phase.value, '$.${path}')`;
            return upsert('panel_usage_facts', {
                ...usageDefaults(a),
                id: `'formation:' || ${a}."id" || ':' || ${phase('attempt')} || ':' || ${phase('leaseEpoch')} || ':' || ${phase('phase')}`,
                sourceType: "'memory_formation_phase'",
                sourceId: `${a}."id" || ':' || ${phase('attempt')} || ':' || ${phase('leaseEpoch')} || ':' || ${phase('phase')}`,
                kind: "'formation'", occurredAt: phase('startedAt'), status: phase('status'),
                provider: phase('provider'), model: phase('model'),
                userId: `${a}."requestingUserId"`, teamId: `${a}."teamId"`,
                payerId: `${a}."credentialOwnerUserId"`, credentialSource: `${a}."credentialSource"`,
                agent: `'memory-' || ${phase('phase')}`, agentRunId: `${a}."sourceRunId"`,
                workflowRunId: `${a}."sourceWorkflowRunId"`,
                workflowName: 'COALESCE(agentRun."rootWorkflowName", workflow."workflowName")',
                executingWorkflowName: 'agentRun."executingWorkflowName"',
                definitionDigest: 'workflow."launchExecutableDigest"',
                stepId: `${a}."sourceWorkflowNodeId"`, sessionId: 'agentRun."sessionId"',
                conversationId: `${a}."conversationKey"`,
                inputTokens: phase('tokens.input'), cachedInputTokens: phase('tokens.cachedInput'),
                outputTokens: phase('tokens.output'),
                totalTokens: `${phase('tokens.input')} + ${phase('tokens.output')}`,
                complete: `COALESCE(${phase('tokenUsageComplete')}, 0)`,
                calls: `COALESCE(${phase('modelCallCount')}, 0)`, errorCode: phase('errorCode'),
                expiresAt: `datetime(${phase('startedAt')}, '+365 days')`,
            }, sourceFrom('memory_formation_jobs', a,
                `JOIN json_each(CASE WHEN json_valid(${a}."phaseTelemetryJson")
                    THEN ${a}."phaseTelemetryJson" ELSE '{}' END, '$.phases') phase
                 LEFT JOIN runs agentRun ON agentRun."id" = ${a}."sourceRunId"
                 LEFT JOIN workflow_runs workflow ON workflow."id" = ${a}."sourceWorkflowRunId"`));
        },
    },
];
