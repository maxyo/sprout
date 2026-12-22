import {calendarDays} from './panel-calendar';
import {BadRequestException, Injectable, NotFoundException} from '@nestjs/common';
import {InjectDataSource} from '@nestjs/typeorm';
import {DataSource} from 'typeorm';
import {z} from 'zod';
import {readPanelFormationDiagnostics} from './panel-formation-diagnostics';
import {redactWorkflowSensitiveString} from '../../workflows/runtime/workflow-redaction';
import {
    PanelWorkflowDailySchema, PanelAnalyticsSummarySchema, PanelAnalyticsTimeseriesSchema, PanelAnalyticsBreakdownSchema,
    PanelUsageListSchema, PanelUsageTotalsSchema, PanelWorkflowStepAnalyticsSchema,
    PanelWorkflowErrorsSchema, PanelThreadSchema, PanelThreadListSchema, PanelThreadDetailSchema,
    PanelSessionSchema, PanelSessionListSchema, PanelSessionDetailSchema,
    type PanelAnalyticsQuery, type PanelUsageTotals, type PanelConversationMessage,
} from './panel-analytics.contracts';

const COUNT_SCHEMA = z.object({count: z.number().int().nonnegative()});
const RETENTION_DAYS = 365;
const DATABASE_TIMESTAMP_SCHEMA = z.string().transform(value =>
    /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/u.test(value)
        ? value.replace(' ', 'T') + 'Z' : value,
).pipe(z.iso.datetime({offset: true})).transform(value => new Date(value).toISOString());
const DIMENSIONS = {
    workflow: 'workflowName', executingWorkflow: 'executingWorkflowName', step: 'stepId',
    user: 'userId', team: 'teamId', payer: 'payerId', agent: 'agent', provider: 'provider',
    model: 'model', session: 'sessionId', thread: 'conversationId', kind: 'kind', status: 'status',
} as const;
const FILTERS = {
    userId: 'userId', teamId: 'teamId', payerId: 'payerId', workflowName: 'workflowName',
    workflowRunId: 'workflowRunId', definitionDigest: 'definitionDigest', stepId: 'stepId',
    agent: 'agent', provider: 'provider', model: 'model', sessionId: 'sessionId',
    conversationId: 'conversationId', kind: 'kind',
} as const;

const USAGE_AGGREGATE = `
    COUNT(*) AS records,
    COALESCE(SUM("calls"), 0) AS calls,
    COALESCE(SUM(CASE WHEN "calls" > 0 THEN "inputTokens" END), 0) AS inputTokens,
    COALESCE(SUM(CASE WHEN "calls" > 0 THEN "cachedInputTokens" END), 0) AS cachedInputTokens,
    COALESCE(SUM(CASE WHEN "calls" > 0 THEN "outputTokens" END), 0) AS outputTokens,
    COALESCE(SUM(CASE WHEN "calls" > 0 THEN "totalTokens" END), 0) AS totalTokens,
    CASE WHEN COALESCE(SUM("calls"), 0) = 0 THEN 0
        ELSE SUM(CASE WHEN "calls" > 0 THEN "estimatedCostNanoUsd" END) / 1000000000.0 END AS estimatedCostUsd,
    COALESCE(SUM(CASE WHEN "complete" = 1 AND "calls" > 0 THEN 1 ELSE 0 END), 0) AS completeRecords,
    COALESCE(SUM(CASE WHEN "complete" = 0 AND "calls" > 0 THEN 1 ELSE 0 END), 0) AS unknownRecords,
    COALESCE(SUM(CASE WHEN "estimatedCostNanoUsd" IS NULL AND "calls" > 0 THEN 1 ELSE 0 END), 0) AS unpricedRecords,
    COALESCE(SUM(CASE WHEN "userId" IS NULL AND "calls" > 0 THEN 1 ELSE 0 END), 0) AS unattributedRecords,
    COALESCE(SUM(CASE WHEN "status" IN ('running','reserved','started') THEN 1 ELSE 0 END), 0) AS pendingRecords`;

@Injectable()
export class PanelAnalyticsService {
    constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

    async summary(query: PanelAnalyticsQuery) {
        return PanelAnalyticsSummarySchema.parse({
            usage: await this.totals(query),
            workflows: await this.workflowCounts(query),
            coverage: await this.coverage(query),
        });
    }

    async totals(query: PanelAnalyticsQuery): Promise<PanelUsageTotals> {
        const filter = usageWhere(query);
        const rows = await this.rows(`SELECT ${USAGE_AGGREGATE} FROM panel_usage_facts WHERE ${filter.sql}`, filter.parameters);
        return PanelUsageTotalsSchema.parse(rows[0]);
    }

    async timeseries(query: PanelAnalyticsQuery & {bucket: 'hour' | 'day' | 'week'; timezone: string}) {
        try { new Intl.DateTimeFormat('en', {timeZone: query.timezone}).format(); }
        catch { throw new BadRequestException('Неизвестный часовой пояс.'); }
        const filter = usageWhere(query);
        const rows = await this.rows(
            `SELECT strftime('%Y-%m-%dT%H:00:00Z', "occurredAt") AS hour, ${USAGE_AGGREGATE}
             FROM panel_usage_facts WHERE ${filter.sql}
             GROUP BY hour ORDER BY hour LIMIT 8800`, filter.parameters,
        );
        const grouped = new Map<string, PanelUsageTotals>();
        const rowSchema = PanelUsageTotalsSchema.extend({hour: z.string()});
        for (const raw of rows) {
            const row = rowSchema.parse(raw);
            const key = calendarBucket(row.hour, query.bucket, query.timezone);
            grouped.set(key, addUsage(grouped.get(key) ?? emptyUsage(), PanelUsageTotalsSchema.parse(row)));
        }
        return PanelAnalyticsTimeseriesSchema.parse({
            items: [...grouped].sort(([a], [b]) => a.localeCompare(b)).map(([bucket, usage]) => ({bucket, usage})),
            timezone: query.timezone, coverage: await this.coverage(query),
        });
    }

    async workflowDaily(query: PanelAnalyticsQuery & {timezone: string}) {
        const range = period(query);
        const days = calendarDays(range.from, range.to, query.timezone);
        const grouped = new Map(days.map(day => [day.day, {...day, total: 0, completed: 0, failed: 0,
            cancelled: 0, active: 0, waiting: 0, recoveryRequired: 0, failureRate: 0}]));
        const filter = workflowWhere(query);
        const rows = await this.rows(`SELECT strftime('%Y-%m-%dT%H:%M:00Z', workflow.createdAt) AS minute,
            workflow.status, COUNT(*) AS count FROM workflow_runs workflow WHERE ${filter.sql}
            GROUP BY minute, workflow.status`, filter.parameters);
        for (const raw of rows) {
            const row = z.object({minute: z.string(), status: z.string(), count: z.number().int()}).parse(raw);
            const day = grouped.get(calendarBucket(row.minute, 'day', query.timezone));
            if (day === undefined) continue;
            day.total += row.count;
            if (row.status === 'completed') day.completed += row.count;
            if (row.status === 'failed') day.failed += row.count;
            if (row.status === 'cancelled') day.cancelled += row.count;
            if (row.status === 'waiting') day.waiting += row.count;
            if (row.status === 'recovery_required') day.recoveryRequired += row.count;
            if (['queued', 'running', 'waiting', 'cancelling'].includes(row.status)) day.active += row.count;
            day.failureRate = (day.failed + day.recoveryRequired) / day.total;
        }
        return PanelWorkflowDailySchema.parse({timezone: query.timezone, includeChildren: query.includeChildren === 'true',
            basis: 'createdAt', items: [...grouped.values()]});
    }

    async breakdown(query: PanelAnalyticsQuery & {dimension: keyof typeof DIMENSIONS}) {
        const filter = usageWhere(query);
        const column = DIMENSIONS[query.dimension];
        const rows = await this.rows(
            `SELECT "${column}" AS key, ${USAGE_AGGREGATE}
             FROM panel_usage_facts WHERE ${filter.sql}
             GROUP BY "${column}" ORDER BY totalTokens DESC, key LIMIT ? OFFSET ?`,
            [...filter.parameters, query.limit, query.offset],
        );
        const count = await this.count(
            `SELECT COUNT(*) AS count FROM (SELECT 1 FROM panel_usage_facts
             WHERE ${filter.sql} GROUP BY "${column}")`, filter.parameters,
        );
        return PanelAnalyticsBreakdownSchema.parse({
            dimension: query.dimension,
            items: rows.map((row) => ({
                key: z.object({key: z.string().nullable()}).parse(row).key,
                usage: PanelUsageTotalsSchema.parse(row),
            })),
            total: count, coverage: await this.coverage(query),
        });
    }

    async usage(query: PanelAnalyticsQuery) {
        const filter = usageWhere(query);
        const items = await this.rows(
            `SELECT *, "complete" = 1 AS complete,
                "estimatedCostNanoUsd" / 1000000000.0 AS estimatedCostUsd
             FROM panel_usage_facts WHERE ${filter.sql}
             ORDER BY "occurredAt" DESC, id DESC LIMIT ? OFFSET ?`,
            [...filter.parameters, query.limit, query.offset],
        );
        const formationIds = items.flatMap((row) => {
            const record = asRecord(row);
            return record.sourceType === 'memory_formation_phase' && typeof record.sourceId === 'string' ? [record.sourceId] : [];
        });
        const diagnostics = await readPanelFormationDiagnostics(this.dataSource, formationIds);
        return PanelUsageListSchema.parse({
            items: items.map((row) => {
                const record = asRecord(row);
                return {...record, occurredAt: DATABASE_TIMESTAMP_SCHEMA.parse(record.occurredAt), complete: record.complete === 1,
                    ...(record.sourceType === 'memory_formation_phase' && typeof record.sourceId === 'string'
                        ? {formation: diagnostics.get(record.sourceId) ?? null} : {})};
            }),
            total: await this.count(`SELECT COUNT(*) AS count FROM panel_usage_facts WHERE ${filter.sql}`, filter.parameters),
            coverage: await this.coverage(query),
        });
    }

    async steps(query: PanelAnalyticsQuery) {
        const filter = workflowWhere(query);
        if (query.stepId !== undefined) {
            filter.sql += ' AND step."stepId" = ?';
            filter.parameters.push(query.stepId);
        }
        const rows = await this.rows(
            `SELECT step."workflowName" AS workflowName, step."stepId" AS stepId, step."stepType" AS stepType,
                COUNT(*) AS attempts,
                SUM(CASE WHEN step.status = 'completed' THEN 1 ELSE 0 END) AS completed,
                SUM(CASE WHEN step.status = 'failed' THEN 1 ELSE 0 END) AS failed,
                SUM(CASE WHEN step.status = 'waiting' THEN 1 ELSE 0 END) AS waiting,
                SUM(CASE WHEN step.attempt > 1 THEN 1 ELSE 0 END) AS retries,
                AVG(step."durationMs") AS averageDurationMs, MAX(step."durationMs") AS maxDurationMs
             FROM workflow_step_states step JOIN workflow_runs workflow ON workflow.id = step."workflowRunId"
             WHERE ${filter.sql} GROUP BY step."workflowName", step."stepId", step."stepType"
             ORDER BY failed DESC, averageDurationMs DESC LIMIT ? OFFSET ?`,
            [...filter.parameters, query.limit, query.offset],
        );
        const filterUsage = usageWhere(query);
        const usages = await this.rows(
            `SELECT stepId, ${USAGE_AGGREGATE} FROM panel_usage_facts WHERE ${filterUsage.sql} GROUP BY stepId`,
            filterUsage.parameters,
        );
        const byStep = new Map(usages.map((raw) => [
            z.object({stepId: z.string().nullable()}).parse(raw).stepId, PanelUsageTotalsSchema.parse(raw),
        ]));
        return PanelWorkflowStepAnalyticsSchema.parse({items: rows.map((raw) => {
            const row = asRecord(raw);
            const stepId = z.string().parse(row.stepId);
            return {...row, usage: byStep.get(stepId) ?? emptyUsage()};
        })});
    }

    async errors(query: PanelAnalyticsQuery) {
        const filter = workflowWhere(query);
        const rows = await this.rows(
            `SELECT COALESCE(agentRun."errorCode", 'workflow_failed') AS code,
                COUNT(DISTINCT workflow.id) AS count, MAX(COALESCE(workflow."finishedAt", workflow."updatedAt")) AS lastSeenAt,
                MIN(workflow.id) AS exampleRunId,
                substr(MIN(COALESCE(agentRun."errorMessage", workflow.error)), 1, 2000) AS message
             FROM workflow_runs workflow LEFT JOIN runs agentRun ON agentRun."workflowRunId" = workflow.id
                AND agentRun.status = 'failed'
             WHERE ${filter.sql} AND workflow.status IN ('failed', 'recovery_required')
             GROUP BY code ORDER BY count DESC LIMIT ? OFFSET ?`,
            [...filter.parameters, query.limit, query.offset],
        );
        return PanelWorkflowErrorsSchema.parse({items: rows.map((raw) => {
            const row = asRecord(raw);
            return {...row, lastSeenAt: DATABASE_TIMESTAMP_SCHEMA.parse(row.lastSeenAt),
                message: typeof row.message === 'string' ? redactWorkflowSensitiveString(row.message) : null};
        })});
    }

    async threads(query: PanelAnalyticsQuery) {
        const filter = archiveWhere(query, 'createdAt', {
            userId: 'userId', teamId: 'teamId', conversationId: 'conversationId',
        });
        return PanelThreadListSchema.parse({
            items: (await this.rows(`${THREAD_SELECT} WHERE ${filter.sql} GROUP BY conversationId
                ORDER BY lastSeenAt DESC LIMIT ? OFFSET ?`, [...filter.parameters, query.limit, query.offset])).map(threadRow),
            total: await this.count(`SELECT COUNT(DISTINCT conversationId) AS count
                FROM panel_conversation_turns WHERE ${filter.sql}`, filter.parameters),
        });
    }

    async thread(id: string, query: PanelAnalyticsQuery) {
        const filter = archiveWhere({...query, conversationId: id}, 'createdAt', {
            userId: 'userId', teamId: 'teamId', conversationId: 'conversationId',
        });
        const thread = await this.rows(`${THREAD_SELECT} WHERE ${filter.sql} GROUP BY conversationId`, filter.parameters);
        if (thread.length === 0) throw new NotFoundException('Тред не найден.');
        const turns = await this.rows(
            `SELECT * FROM panel_conversation_turns WHERE ${filter.sql}
             ORDER BY "createdAt", id LIMIT ? OFFSET ?`,
            [...filter.parameters, query.limit, query.offset],
        );
        const messages: PanelConversationMessage[] = [];
        const deliveredRuns = new Set<number>();
        for (const raw of turns) {
            const turn = TURN_ROW_SCHEMA.parse(raw);
            if (turn.messageText !== null) messages.push(message(
                turn.id, turn.kind === 'user_messages' ? 'user' : 'system', turn.messageText,
                turn.createdAt, turn.userId, turn.agentRunId, turn.status, turn.errorCode, turn.errorMessage,
            ));
            if (turn.responseText !== null && (turn.agentRunId === null || !deliveredRuns.has(turn.agentRunId))) {
                messages.push(message(
                    turn.id + ':reply', 'assistant', turn.responseText,
                    turn.finishedAt ?? turn.createdAt, null, turn.agentRunId, turn.status, turn.errorCode,
                ));
                if (turn.agentRunId !== null) deliveredRuns.add(turn.agentRunId);
            }
        }
        return PanelThreadDetailSchema.parse({
            thread: threadRow(thread[0]), messages,
            usage: await this.totals({...query, conversationId: id}),
            total: await this.count(`SELECT COUNT(*) AS count FROM panel_conversation_turns WHERE ${filter.sql}`, filter.parameters),
        });
    }

    async sessions(query: PanelAnalyticsQuery) {
        const filter = archiveWhere(query, 'session.createdAt', {
            userId: 'session.userId', teamId: 'session.teamId', payerId: 'session.payerId',
            provider: 'session.provider', model: 'session.model', agent: 'session.agent', sessionId: 'session.id',
        });
        const items = await this.rows(`${SESSION_SELECT} WHERE ${filter.sql}
            ORDER BY session."createdAt" DESC LIMIT ? OFFSET ?`, [...filter.parameters, query.limit, query.offset]);
        return PanelSessionListSchema.parse({
            items: items.map(sessionRow),
            total: await this.count(`SELECT COUNT(*) AS count FROM panel_session_records session WHERE ${filter.sql}`, filter.parameters),
        });
    }

    async session(id: string, query: PanelAnalyticsQuery) {
        const rows = await this.rows(`${SESSION_SELECT} WHERE session.id = ?${query.teamId === undefined ? '' : ' AND session.teamId = ?'}`, query.teamId === undefined ? [id] : [id, query.teamId]);
        if (rows.length === 0) throw new NotFoundException('Сессия не найдена.');
        const filter = archiveWhere(query, 'createdAt', {teamId: 'teamId'});
        const runs = await this.rows(
            `SELECT id, principalUserId AS userId, prompt, response, status, errorCode, errorMessage, createdAt, finishedAt
             FROM runs WHERE sessionId = ? AND ${filter.sql} ORDER BY createdAt, id LIMIT ? OFFSET ?`,
            [id, ...filter.parameters, query.limit, query.offset],
        );
        const messages = runs.flatMap((raw) => {
            const run = SESSION_RUN_ROW_SCHEMA.parse(raw);
            return [
                ...(run.prompt === null ? [] : [message(`run:${run.id}:prompt`, 'user', run.prompt, run.createdAt, run.userId, run.id, run.status, run.errorCode, run.errorMessage)]),
                ...(run.response === null ? [] : [message(`run:${run.id}:response`, 'assistant', run.response, run.finishedAt ?? run.createdAt, null, run.id, run.status, run.errorCode, run.errorMessage)]),
            ];
        });
        return PanelSessionDetailSchema.parse({
            session: sessionRow(rows[0]), messages, usage: await this.totals({...query, sessionId: id}),
            total: await this.count(`SELECT COUNT(*) AS count FROM runs WHERE sessionId = ? AND ${filter.sql}`, [id, ...filter.parameters]),
        });
    }

    private async workflowCounts(query: PanelAnalyticsQuery) {
        const filter = workflowWhere(query);
        const rows = await this.rows(
            `SELECT COUNT(*) AS total,
                COALESCE(SUM(status = 'completed'), 0) AS completed,
                COALESCE(SUM(status = 'failed'), 0) AS failed,
                COALESCE(SUM(status = 'cancelled'), 0) AS cancelled,
                COALESCE(SUM(status IN ('queued','running','waiting','cancelling')), 0) AS active,
                COALESCE(SUM(status = 'waiting'), 0) AS waiting,
                COALESCE(SUM(status = 'recovery_required'), 0) AS recoveryRequired
             FROM workflow_runs workflow WHERE ${filter.sql}`, filter.parameters,
        );
        const durationBase = `FROM workflow_runs workflow WHERE ${filter.sql}
            AND workflow."finishedAt" IS NOT NULL AND workflow."startedAt" IS NOT NULL`;
        const durations = await this.rows(`
            WITH durations AS (
                SELECT MAX(0, (julianday(workflow."finishedAt") - julianday(workflow."startedAt")) * 86400000) AS value
                ${durationBase}
            ), ranked AS (
                SELECT value, ROW_NUMBER() OVER (ORDER BY value) AS ordinal, COUNT(*) OVER () AS count FROM durations
            ) SELECT
                MIN(CASE WHEN ordinal >= MAX(1, CAST(count * 0.50 + 0.999999 AS integer)) THEN value END) AS durationP50Ms,
                MIN(CASE WHEN ordinal >= MAX(1, CAST(count * 0.95 + 0.999999 AS integer)) THEN value END) AS durationP95Ms
            FROM ranked`, filter.parameters);
        return {...asRecord(rows[0]), ...asRecord(durations[0])};
    }

    private async coverage(query: PanelAnalyticsQuery) {
        const rows = await this.rows('SELECT MIN(occurredAt) AS earliestRecordAt FROM panel_usage_facts' + (query.teamId === undefined ? '' : ' WHERE teamId = ?'), query.teamId === undefined ? [] : [query.teamId]);
        return {
            retainedDays: RETENTION_DAYS, earliestRecordAt: DATABASE_TIMESTAMP_SCHEMA.nullable().parse(asRecord(rows[0]).earliestRecordAt),
            generatedAt: new Date().toISOString(), historicalEmbeddingUsageAvailable: false,
            costBasis: 'estimated_api_equivalent',
            warnings: [
                'Неизвестный расход не равен нулю. Суммы содержат только сохранённые значения.',
                'До включения учёта эмбеддингов исторические токены недоступны; старые фазы памяти могли быть удалены.',
                'Стоимость — оценка по API-тарифам, а не счёт провайдера. Формирование памяти без тарифа показано отдельно.',
            ],
        };
    }

    private rows(sql: string, parameters: readonly (string | number)[] = []): Promise<unknown[]> {
        return this.dataSource.query<unknown[]>(sql, [...parameters]);
    }

    private async count(sql: string, parameters: readonly (string | number)[] = []): Promise<number> {
        return COUNT_SCHEMA.parse((await this.rows(sql, parameters))[0]).count;
    }
}

function period(query: PanelAnalyticsQuery): {from: string; to: string} {
    const to = query.to === undefined ? Date.now() : Date.parse(query.to);
    const from = query.from === undefined ? to - 30 * 86400000 : Date.parse(query.from);
    if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to || to - from > RETENTION_DAYS * 86400000) {
        throw new BadRequestException('Период должен быть от начала до конца и не превышать 365 дней.');
    }
    return {from: new Date(from).toISOString(), to: new Date(to).toISOString()};
}

export function usageWhere(query: PanelAnalyticsQuery): {sql: string; parameters: (string | number)[]} {
    return archiveWhere(query, 'occurredAt', FILTERS);
}

function archiveWhere(
    query: PanelAnalyticsQuery, timeColumn: string,
    columns: Partial<Record<keyof PanelAnalyticsQuery, string>>,
): {sql: string; parameters: (string | number)[]} {
    const range = period(query);
    const clauses = [`julianday(${quoteColumn(timeColumn)}) >= julianday(?)`, `julianday(${quoteColumn(timeColumn)}) < julianday(?)`];
    const parameters: (string | number)[] = [range.from, range.to];
    for (const [key, column] of Object.entries(columns)) {
        const value = query[key as keyof PanelAnalyticsQuery];
        if (value !== undefined) {
            clauses.push(`${quoteColumn(column)} = ?`);
            parameters.push(value);
        }
    }
    return {sql: clauses.join(' AND '), parameters};
}

function workflowWhere(query: PanelAnalyticsQuery): {sql: string; parameters: (string | number)[]} {
    const filter = archiveWhere(query, 'workflow.createdAt', {
        workflowName: 'workflow.workflowName', workflowRunId: 'workflow.id',
        userId: 'workflow.createdByUserId', conversationId: 'workflow.conversationTraceId',
        definitionDigest: 'workflow.launchExecutableDigest',
    });
    if (query.teamId !== undefined) {
        filter.sql += ` AND COALESCE(workflow.attributionTeamId, workflow.direction) = ?`;
        filter.parameters.push(query.teamId);
    }
    if (query.includeChildren !== 'true' && query.workflowRunId === undefined) {
        filter.sql += ` AND NOT EXISTS (SELECT 1 FROM workflow_run_relations relation
            WHERE relation."childWorkflowRunId" = workflow.id)`;
    }
    const usageDimensions = {payerId: 'fact.payerId', stepId: 'fact.stepId', agent: 'fact.agent',
        provider: 'fact.provider', model: 'fact.model', sessionId: 'fact.sessionId', kind: 'fact.kind'};
    if (Object.keys(usageDimensions).some((key) => query[key as keyof PanelAnalyticsQuery] !== undefined)) {
        const facts = archiveWhere(query, 'fact.occurredAt', usageDimensions);
        filter.sql += ` AND EXISTS (WITH RECURSIVE related(id) AS (
            SELECT workflow.id UNION SELECT relation.childWorkflowRunId
            FROM workflow_run_relations relation JOIN related ON relation.parentWorkflowRunId = related.id
        ) SELECT 1 FROM panel_usage_facts fact JOIN related ON fact.workflowRunId = related.id WHERE ${facts.sql})`;
        filter.parameters.push(...facts.parameters);
    }
    return filter;
}

function quoteColumn(column: string): string {
    return column.split('.').map((part) => `"${part}"`).join('.');
}

function asRecord(row: unknown): Record<string, unknown> {
    return z.record(z.string(), z.unknown()).parse(row);
}

export function emptyUsage(): PanelUsageTotals {
    return {records: 0, calls: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0,
        estimatedCostUsd: 0, completeRecords: 0, unknownRecords: 0, unpricedRecords: 0,
        unattributedRecords: 0, pendingRecords: 0};
}

export function addUsage(left: PanelUsageTotals, right: PanelUsageTotals): PanelUsageTotals {
    const result = {...left};
    for (const key of Object.keys(result) as (keyof PanelUsageTotals)[]) {
        if (key !== 'estimatedCostUsd') result[key] += right[key];
    }
    const hasPricedUsage = (left.calls > 0 && left.estimatedCostUsd !== null)
        || (right.calls > 0 && right.estimatedCostUsd !== null);
    result.estimatedCostUsd = result.calls === 0 ? 0 : hasPricedUsage
        ? (left.estimatedCostUsd ?? 0) + (right.estimatedCostUsd ?? 0) : null;
    return result;
}

export function calendarBucket(timestamp: string, bucket: 'hour' | 'day' | 'week', timezone: string): string {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit',
        hourCycle: 'h23', timeZoneName: 'shortOffset',
    }).formatToParts(new Date(timestamp));
    const value = (type: Intl.DateTimeFormatPartTypes): string => parts.find((part) => part.type === type)?.value ?? '';
    const day = `${value('year')}-${value('month')}-${value('day')}`;
    if (bucket === 'day') return day;
    if (bucket === 'hour') {
        const offset = value('timeZoneName').replace('GMT', '') || '+00:00';
        return `${day}T${value('hour')}:00:00${normalizeOffset(offset)}`;
    }
    const monday = new Date(day + 'T00:00:00Z');
    monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay() + 6) % 7);
    return monday.toISOString().slice(0, 10);
}

function normalizeOffset(offset: string): string {
    const match = /^([+-])(\d{1,2})(?::(\d{2}))?$/u.exec(offset);
    return match === null ? '+00:00' : `${match[1]}${match[2].padStart(2, '0')}:${match.at(3) ?? '00'}`;
}

function message(
    id: string, role: 'user' | 'assistant' | 'system', text: string,
    createdAt: string, userId: string | null, agentRunId: number | null, status: string, errorCode: string | null,
    errorMessage: string | null = null,
) {
    const redacted = redactConversationText(text);
    return {id, role, text: redacted.slice(0, 32000), createdAt: DATABASE_TIMESTAMP_SCHEMA.parse(createdAt), userId, agentRunId,
        status, errorCode, errorMessage: errorMessage === null ? null : redactConversationText(errorMessage).slice(0, 2000),
        truncated: text.length >= 32000};
}

function redactConversationText(text: string): string {
    return redactWorkflowSensitiveString(text)
        .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/giu, '$1 [REDACTED]')
        .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/gu, '[REDACTED]');
}

const THREAD_SELECT = `SELECT json_group_array(DISTINCT teamId) AS teamIdsJson, conversationId AS id, MIN(channel) AS channel, MIN(channelId) AS channelId,
    MIN(threadId) AS threadId, MIN(tenantId) AS tenantId, MIN(createdAt) AS firstSeenAt,
    MAX(COALESCE(finishedAt, createdAt)) AS lastSeenAt, COUNT(*) AS turns,
    COUNT(DISTINCT userId) AS users, SUM(status = 'failed') AS failures FROM panel_conversation_turns`;
const SESSION_SELECT = `SELECT session.*,
    EXISTS(SELECT 1 FROM llm_continuations live WHERE live.id = session.id
        AND julianday(live.expiresAt) > julianday('now')
        AND NOT EXISTS(SELECT 1 FROM llm_continuation_revocations revoked WHERE revoked.continuationId = live.id))
    AS available FROM panel_session_records session`;

function sessionRow(raw: unknown) {
    const row = asRecord(raw);
    return PanelSessionSchema.parse({...row, createdAt: DATABASE_TIMESTAMP_SCHEMA.parse(row.createdAt),
        expiresAt: DATABASE_TIMESTAMP_SCHEMA.parse(row.expiresAt), available: row.available === 1});
}
const TURN_ROW_SCHEMA = z.object({
    id: z.string(), kind: z.string(), messageText: z.string().nullable(), responseText: z.string().nullable(),
    createdAt: z.string(), finishedAt: z.string().nullable(), userId: z.string(),
    agentRunId: z.number().int().nullable(), status: z.string(), errorCode: z.string().nullable(),
    errorMessage: z.string().nullable(),
});
const SESSION_RUN_ROW_SCHEMA = z.object({
    id: z.number().int(), userId: z.string().nullable(), prompt: z.string().nullable(), response: z.string().nullable(),
    status: z.string(), errorCode: z.string().nullable(), errorMessage: z.string().nullable(), createdAt: z.string(), finishedAt: z.string().nullable(),
});

function threadRow(raw: unknown) {
    const row = asRecord(raw);
    const teams = z.array(z.string().nullable()).parse(JSON.parse(z.string().parse(row.teamIdsJson)) as unknown);
    return PanelThreadSchema.parse({...row, firstSeenAt: DATABASE_TIMESTAMP_SCHEMA.parse(row.firstSeenAt),
        lastSeenAt: DATABASE_TIMESTAMP_SCHEMA.parse(row.lastSeenAt), teamIds: teams.filter((team): team is string => team !== null)});
}
