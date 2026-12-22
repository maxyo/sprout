import {Injectable} from '@nestjs/common';
import {
    LlmRawTraceRepository,
    type LlmRawTraceRecord,
} from '../../../../platform/persistence/repositories/llm-raw-trace.repository';
import {
    LlmRawTraceAppendInputSchema,
    LlmRawTraceJsonValueSchema,
    LlmRawTraceListInputSchema,
    LlmRawTracePurgeInputSchema,
    type LlmRawTraceAppendInput,
    type LlmRawTraceEvent,
    type LlmRawTraceJsonValue,
    type LlmRawTraceListInput,
    type LlmRawTracePurgeInput,
} from './llm-raw-trace.contracts';

@Injectable()
export class LlmRawTraceEventService {
    constructor(
        private readonly repository: LlmRawTraceRepository,
    ) {}

    async append(input: LlmRawTraceAppendInput): Promise<LlmRawTraceEvent> {
        const parsed = LlmRawTraceAppendInputSchema.parse(input);
        const payloadJson = canonicalJson(parsed.payload);
        const row = await this.repository.append({
            runId: parsed.runId,
            workflowRunId: parsed.workflowRunId,
            exchangeId: parsed.exchangeId,
            kind: parsed.kind,
            sessionId: parsed.sessionId,
            provider: parsed.provider,
            model: parsed.model,
            runtime: parsed.runtime,
            payloadJson,
        });
        return toDecryptedEvent(row, parsed.payload);
    }

    async list(input: LlmRawTraceListInput): Promise<LlmRawTraceEvent[]> {
        const parsed = LlmRawTraceListInputSchema.parse({
            runIds: input.runIds === undefined ? undefined : [...input.runIds],
            workflowRunIds: input.workflowRunIds === undefined
                ? undefined
                : [...input.workflowRunIds],
        });
        const rows = await this.repository.listByOwners({
            runIds: unique(parsed.runIds ?? []),
            workflowRunIds: unique(parsed.workflowRunIds ?? []),
        });
        return rows.map((row) => {
            const payload = LlmRawTraceJsonValueSchema.parse(JSON.parse(row.payloadJson) as unknown);
            return toDecryptedEvent(row, payload);
        });
    }

    async purgeBefore(input: LlmRawTracePurgeInput): Promise<number> {
        const parsed = LlmRawTracePurgeInputSchema.parse(input);
        return this.repository.purgeBefore(parsed.cutoff, parsed.limit);
    }
}

function toDecryptedEvent(
    row: LlmRawTraceRecord,
    payload: LlmRawTraceJsonValue,
): LlmRawTraceEvent {
    return {
        id: row.id,
        runId: row.runId,
        workflowRunId: row.workflowRunId,
        exchangeId: row.exchangeId,
        kind: row.kind,
        sessionId: row.sessionId,
        provider: row.provider,
        model: row.model,
        runtime: row.runtime,
        payload,
        createdAt: row.createdAt,
    };
}

function unique<T extends string | number>(values: readonly T[]): T[] {
    return [...new Set(values)];
}

function canonicalJson(value: LlmRawTraceJsonValue): string {
    if (value === null || typeof value !== 'object') {
        return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
        return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
    }
    const entries = Object.keys(value)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${entries.join(',')}}`;
}
