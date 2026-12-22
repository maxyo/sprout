import {Injectable} from '@nestjs/common';
import {InjectDataSource} from '@nestjs/typeorm';
import {DataSource} from 'typeorm';
import {z} from 'zod';
import {
    MAX_TRANSPORT_ERROR_CHARS, MAX_TRANSPORT_EVENTS, summarizeTransportPayload,
    TransportCursorSchema, TransportSnapshotSchema, type TransportSnapshot,
} from './eval-transport-diagnostics';

const CountSchema = z.number().int().nonnegative().safe();
const EventRowSchema = z.object({
    eventId: z.number().int().positive().safe(),
    runId: z.number().int().positive().safe().nullable(),
    physicalAttempt: z.unknown(),
    kind: z.enum(['provider_request', 'provider_response', 'provider_error']),
    payload: z.string().nullable(),
}).strict();
const CountsSchema = z.object({
    totalEvents: CountSchema, requestCount: CountSchema, responseCount: CountSchema, errorCount: CountSchema,
}).strict();
const PROVIDER_KINDS_SQL = "kind IN ('provider_request', 'provider_response', 'provider_error')";
const MAX_ERROR_DETAILS = 32;

@Injectable()
export class EvalTransportDiagnosticsService {
    constructor(@InjectDataSource() private readonly database: DataSource) {}

    async cursor(): Promise<{eventId: number}> {
        const rows: unknown = await this.database.query(
            `SELECT coalesce(max(id), 0) AS eventId FROM llm_raw_trace_events WHERE ${PROVIDER_KINDS_SQL}`,
        );
        return z.array(TransportCursorSchema).length(1).parse(rows)[0];
    }

    async snapshot(afterEventId: number): Promise<TransportSnapshot> {
        TransportCursorSchema.parse({eventId: afterEventId});
        const {eventId: throughEventId} = await this.cursor();
        if (throughEventId < afterEventId) throw new Error('Eval transport trace was reset before capture.');
        const rawCounts: unknown = await this.database.query(`
            SELECT count(*) AS totalEvents,
                coalesce(sum(kind = 'provider_request'), 0) AS requestCount,
                coalesce(sum(kind = 'provider_response'), 0) AS responseCount,
                coalesce(sum(kind = 'provider_error'), 0) AS errorCount
            FROM llm_raw_trace_events WHERE id > ? AND id <= ? AND ${PROVIDER_KINDS_SQL}
        `, [afterEventId, throughEventId]);
        const counts = z.array(CountsSchema).length(1).parse(rawCounts)[0];
        const rawRows: unknown = await this.database.query(`
            SELECT id AS eventId, runId, kind,
                json_extract(payloadJson, '$.physicalAttempt') AS physicalAttempt,
                CASE WHEN kind = 'provider_error' AND id IN (
                    SELECT id FROM llm_raw_trace_events WHERE id > ? AND id <= ? AND kind = 'provider_error'
                    ORDER BY id DESC LIMIT ?
                ) THEN substr(payloadJson, 1, ?) ELSE NULL END AS payload
            FROM llm_raw_trace_events WHERE id > ? AND id <= ? AND ${PROVIDER_KINDS_SQL}
            ORDER BY id DESC LIMIT ?
        `, [afterEventId, throughEventId, MAX_ERROR_DETAILS, MAX_TRANSPORT_ERROR_CHARS + 1,
            afterEventId, throughEventId, MAX_TRANSPORT_EVENTS]);
        const rows = z.array(EventRowSchema).max(MAX_TRANSPORT_EVENTS).parse(rawRows).reverse();
        const events = rows.map(({payload, physicalAttempt, ...row}) => {
            const attempt = z.number().int().positive().safe().safeParse(physicalAttempt);
            return {...row, physicalAttempt: attempt.success ? attempt.data : null,
                error: row.kind === 'provider_error' ? summarizeTransportPayload(payload ?? '') : null};
        });
        return TransportSnapshotSchema.parse({afterEventId, throughEventId, ...counts,
            truncated: counts.totalEvents > events.length || events.some((event) => event.error?.truncated), events});
    }
}
