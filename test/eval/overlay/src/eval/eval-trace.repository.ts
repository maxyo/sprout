import {Injectable, Optional} from '@nestjs/common';
import {InjectRepository} from '@nestjs/typeorm';
import {Repository} from 'typeorm';
import {
    parseRunPromptMetadata,
    type RunPromptMetadataV1,
} from '../features/agents/llm/run-prompt-metadata';
import {RunEntity} from '../platform/persistence/entities/run.entity';
import {ToolCallLogEntity} from '../platform/persistence/entities/tool-call-log.entity';
import {LlmContinuationEntity} from '../platform/persistence/entities/llm-continuation.entity';
import {
    readMemoryRecallTelemetry,
    type MemoryRecallTelemetry,
} from '../features/memory/telemetry/memory-run-telemetry';
import {createAuditErrorMetadata} from '../platform/persistence/audit-error-metadata';
import type {EvalRuntimeMode} from './eval-request-contracts';
import {EvalRuntimeDiagnosticsService, type EvalRuntimeDiagnosticsSnapshot} from './eval-runtime-diagnostics.service';

export const MAX_EVAL_WORKFLOW_AGENT_RUNS = 100;
export const MAX_EVAL_DECODED_TEXT_BYTES = 256 * 1_024;

export type EvalWorkflowAgentRunTelemetry = {
    runId: number;
    agent: string;
    workflowNodeId: string | null;
    requestedRuntimeMode: EvalRuntimeMode;
    actualRuntimeMode: 'direct' | 'agent' | null;
    inputTokens: number | null;
    cachedInputTokens: number | null;
    outputTokens: number | null;
    cachedInputStatus: 'unavailable' | 'unsupported' | 'zero' | 'actual' | null;
    cachedInputSource: string | null;
    promptMetadata: RunPromptMetadataV1 | null;
    failure?: {
        code: string;
        message: string;
    } | null;
};

export type EvalTraceRun = {
    id: number;
    agent: string;
    provider: string | null;
    model: string | null;
    reasoningEffort: string | null;
    credentialSource: string | null;
    mode: 'direct' | 'agent' | null;
    status: string;
    continuationId: string | null;
    scopeSource: string | null;
    inputTokens: number | null;
    cachedInputTokens: number | null;
    outputTokens: number | null;
    createdAt: string;
    updatedAt: string;
};

export type EvalTraceToolCall = {
    id: number;
    runId: number | null;
    agentName: string;
    toolName: string;
    params: unknown;
    response: unknown;
    status: string;
    errorType: string | null;
    durationMs: number | null;
    createdAt: string;
};

export type EvalTraceContinuation = {
    continuationId: string;
    parentContinuationId: string | null;
    usage: string;
    provider: string;
    model: string;
    runtimeMode: string;
    agentName: string;
    scopeId: string | null;
    scopeSource: string | null;
    principalUserId: string | null;
    credentialOwnerUserId: string | null;
    teamId: string | null;
    credentialSource: string | null;
    stateKind: string | null;
    itemCount: number;
    itemKinds: string[];
    filePaths: string[];
    totalContentBytes: number;
    stateJson: string | null;
    decodedText: string;
    createdAt: string;
    expiresAt: string;
};

export type EvalTrace = {
    runtimeDiagnostics?: EvalRuntimeDiagnosticsSnapshot;
    run: EvalTraceRun;
    continuation: EvalTraceContinuation | null;
    toolCalls: EvalTraceToolCall[];
    memoryRecall: readonly MemoryRecallTelemetry[];
};

@Injectable()
export class EvalTraceRepository {
    constructor(
        @InjectRepository(RunEntity)
        private readonly runs: Repository<RunEntity>,
        @InjectRepository(ToolCallLogEntity)
        private readonly toolCalls: Repository<ToolCallLogEntity>,
        @InjectRepository(LlmContinuationEntity)
        private readonly continuations: Repository<LlmContinuationEntity>,
        @Optional() private readonly runtimeDiagnostics?: EvalRuntimeDiagnosticsService,
    ) {}

    async getTrace(runId: number): Promise<EvalTrace | null> {
        const run = await this.runs.findOne({where: {id: runId}});
        if (!run) return null;
        const calls = await this.toolCalls.find({where: {runId}, order: {id: 'ASC'}});
        const continuation = run.sessionId
            ? await this.continuations.findOne({where: {id: run.sessionId}})
            : null;
        return {
            run: toTraceRun(run),
            continuation: continuation
                ? toTraceContinuation(continuation, run)
                : null,
            toolCalls: calls.map(toTraceToolCall),
            memoryRecall: readMemoryRecallTelemetry(runId),
            ...(this.runtimeDiagnostics === undefined ? {} : {
                runtimeDiagnostics: this.runtimeDiagnostics.snapshot(runId),
            }),
        };
    }

    toTraceToolCall(call: ToolCallLogEntity): EvalTraceToolCall {
        return toTraceToolCall(call);
    }

    async getWorkflowAgentRuns(
        workflowRunId: string,
        requestedRuntimeMode: EvalRuntimeMode,
    ): Promise<{
        agentRuns: EvalWorkflowAgentRunTelemetry[];
        truncated: boolean;
    }> {
        const runs = await this.runs.find({
            select: {
                id: true,
                agent: true,
                workflowNodeId: true,
                mode: true,
                inputTokens: true,
                cachedInputTokens: true,
                outputTokens: true,
                cachedInputStatus: true,
                cachedInputSource: true,
                promptMetadataJson: true,
                status: true,
                errorCode: true,
                errorMessage: true,
            },
            where: {workflowRunId},
            order: {id: 'ASC'},
            take: MAX_EVAL_WORKFLOW_AGENT_RUNS + 1,
        });
        return {
            agentRuns: runs
                .slice(0, MAX_EVAL_WORKFLOW_AGENT_RUNS)
                .map((run) => toWorkflowAgentRunTelemetry(run, requestedRuntimeMode)),
            truncated: runs.length > MAX_EVAL_WORKFLOW_AGENT_RUNS,
        };
    }
}

function toWorkflowAgentRunTelemetry(
    run: RunEntity,
    requestedRuntimeMode: EvalRuntimeMode,
): EvalWorkflowAgentRunTelemetry {
    return {
        runId: run.id,
        agent: run.agent,
        workflowNodeId: run.workflowNodeId,
        requestedRuntimeMode,
        actualRuntimeMode: run.mode,
        inputTokens: run.inputTokens,
        cachedInputTokens: run.cachedInputTokens,
        outputTokens: run.outputTokens,
        cachedInputStatus: normalizeCachedInputStatus(run.cachedInputStatus),
        cachedInputSource: run.cachedInputSource,
        promptMetadata: parseRunPromptMetadata(run.promptMetadataJson),
        failure: run.status === 'failed'
            ? toAgentFailure(run)
            : null,
    };
}

function toAgentFailure(run: RunEntity): {code: string; message: string} {
    const metadata = createAuditErrorMetadata(null, {
        code: run.errorCode ?? 'agent_run_failed',
        message: run.errorMessage ?? 'Agent run failed.',
        fallbackCode: 'agent_run_failed',
        fallbackMessage: 'Agent run failed.',
    });
    return {code: metadata.errorCode, message: metadata.errorMessage};
}

function normalizeCachedInputStatus(
    value: string | null,
): EvalWorkflowAgentRunTelemetry['cachedInputStatus'] {
    return value === 'unavailable'
        || value === 'unsupported'
        || value === 'zero'
        || value === 'actual'
        ? value
        : null;
}

function toTraceRun(run: RunEntity): EvalTraceRun {
    return {
        id: run.id,
        agent: run.agent,
        provider: run.provider,
        model: run.model,
        reasoningEffort: run.reasoningEffort,
        credentialSource: run.llmCredentialSource,
        mode: run.mode,
        status: run.status,
        continuationId: run.sessionId,
        scopeSource: run.scopeSource,
        inputTokens: run.inputTokens,
        cachedInputTokens: run.cachedInputTokens,
        outputTokens: run.outputTokens,
        createdAt: run.createdAt.toISOString(),
        updatedAt: run.updatedAt.toISOString(),
    };
}

function toTraceToolCall(call: ToolCallLogEntity): EvalTraceToolCall {
    return {
        id: call.id,
        runId: call.runId,
        agentName: call.agentName,
        toolName: call.toolName,
        params: parseJsonOrRaw(call.params),
        response: parseJsonOrRaw(call.response),
        status: call.status,
        errorType: call.errorType,
        durationMs: call.durationMs,
        createdAt: call.createdAt.toISOString(),
    };
}

function toTraceContinuation(
    continuation: LlmContinuationEntity,
    run: RunEntity,
): EvalTraceContinuation {
    const parsed = parseContinuationState(
        continuation.stateJson,
        continuation.stateKind,
    );
    return {
        continuationId: continuation.id,
        parentContinuationId: continuation.parentId,
        usage: continuation.usage,
        provider: continuation.provider,
        model: continuation.model,
        runtimeMode: continuation.runtimeMode,
        agentName: continuation.agentName,
        scopeId: continuation.scopeId,
        scopeSource: run.scopeSource,
        principalUserId: continuation.principalUserId,
        credentialOwnerUserId: continuation.credentialOwnerUserId,
        teamId: continuation.teamId,
        credentialSource: continuation.credentialSource,
        stateKind: parsed.kind,
        itemCount: parsed.items.length,
        itemKinds: collectItemKinds(parsed.items),
        filePaths: collectFilePaths(parsed.items),
        totalContentBytes: collectTotalContentBytes(parsed.items),
        stateJson: parsed.stateJson,
        decodedText: collectDecodedText(parsed.items),
        createdAt: continuation.createdAt.toISOString(),
        expiresAt: continuation.expiresAt.toISOString(),
    };
}

function parseContinuationState(
    stateJson: string,
    fallbackKind: string,
): {kind: string | null; items: unknown[]; stateJson: string | null} {
    try {
        const envelope = JSON.parse(stateJson) as unknown;
        if (!isRecord(envelope) || !isRecord(envelope.state)) {
            return {kind: null, items: [], stateJson: null};
        }
        const state = envelope.state;
        const kind = typeof state.kind === 'string' ? state.kind : fallbackKind;
        const items = Array.isArray(state.input)
            ? state.input.slice()
            : Array.isArray(state.messages)
                ? state.messages.slice()
                : Array.isArray(state.files)
                    ? state.files.slice()
                    : [];
        return {kind, items, stateJson: JSON.stringify(state)};
    } catch {
        return {kind: null, items: [], stateJson: null};
    }
}

function collectItemKinds(items: unknown[]): string[] {
    const kinds = new Set<string>();
    for (const item of items) {
        if (!isRecord(item)) continue;
        if (typeof item.type === 'string' && item.type.trim()) kinds.add(item.type);
        if (typeof item.role === 'string' && item.role.trim()) kinds.add(item.role);
        if (typeof item.path === 'string' && typeof item.contentBase64 === 'string') kinds.add('file');
    }
    return Array.from(kinds).sort();
}

function collectFilePaths(items: unknown[]): string[] {
    return items
        .filter(isRecord)
        .map((item) => item.path)
        .filter((itemPath): itemPath is string => typeof itemPath === 'string' && itemPath.length > 0)
        .sort();
}

function collectTotalContentBytes(items: unknown[]): number {
    return items
        .filter(isRecord)
        .map((item) => item.contentBase64)
        .filter((content): content is string => typeof content === 'string' && content.length > 0)
        .reduce((sum, content) => sum + Buffer.from(content, 'base64').byteLength, 0);
}

export function collectDecodedText(items: unknown[]): string {
    const parts: string[] = [];
    let remainingBytes = MAX_EVAL_DECODED_TEXT_BYTES;
    const append = (text: string): void => {
        if (remainingBytes === 0 || text.length === 0) return;
        const bounded = truncateUtf8(text, remainingBytes);
        parts.push(bounded);
        remainingBytes -= Buffer.byteLength(bounded, 'utf8');
    };
    for (const item of items) {
        if (!isRecord(item)) continue;
        const itemPath = typeof item.path === 'string' ? item.path : '';
        const contentBase64 = typeof item.contentBase64 === 'string'
            ? item.contentBase64
            : '';
        if (itemPath && contentBase64) {
            append(`\n--- ${itemPath} ---\n${Buffer.from(contentBase64, 'base64').toString('utf8')}`);
            continue;
        }
        if (item.role !== 'user' && item.role !== 'assistant') continue;
        if (typeof item.content === 'string') {
            append(`\n--- ${item.role} ---\n${item.content}`);
            continue;
        }
        if (!Array.isArray(item.content)) continue;
        for (const block of item.content) {
            if (!isRecord(block) || block.type !== 'text' || typeof block.text !== 'string') {
                continue;
            }
            append(`\n--- ${item.role} ---\n${block.text}`);
        }
    }
    return parts.join('');
}

function truncateUtf8(value: string, maxBytes: number): string {
    const encoded = Buffer.from(value, 'utf8');
    if (encoded.byteLength <= maxBytes) return value;
    let end = maxBytes;
    while (end > 0 && (encoded[end] & 0xc0) === 0x80) end -= 1;
    return encoded.subarray(0, end).toString('utf8');
}

function parseJsonOrRaw(value: string | null): unknown {
    if (value === null) return null;
    try {
        return JSON.parse(value) as unknown;
    } catch {
        return value;
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
