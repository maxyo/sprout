import {redactWorkflowSensitive, redactWorkflowSensitiveString} from '../../../src/features/workflows/runtime/workflow-redaction';
import type {EvalRunResponse, EvalTraceContinuation, EvalTraceToolCall} from '../helpers/eval-client';
import {extractContextCompact, redactValue} from './checks';

export const MAX_AGENT_STEP_EVIDENCE_BYTES = 64 * 1024;
const MAX_STEPS = 32;
const MAX_CALLS = 32;
const MAX_VALUE_BYTES = 8 * 1024;
const TRUNCATED = '[TRUNCATED]';

export type AgentStepEvidence = {
    version: 1;
    truncated: boolean;
    steps: Array<{
        step: number;
        runId: number | null;
        traceCaptured: boolean;
        toolCallsTotal: number | null;
        truncated: boolean;
        reply: {success: boolean; result: unknown; truncated: boolean};
        toolCalls: Array<{
            id: number | null;
            toolName: string;
            status: string;
            errorType: string | null;
            params: unknown;
            response: unknown;
            truncated: boolean;
        }>;
        continuationCompact: {
            captured: boolean;
            continueTask: boolean | null;
            value: unknown;
            truncated: boolean;
        };
        runtimeDiagnostics: {captured: boolean; value: unknown; truncated: boolean};
    }>;
};

export function captureAgentStepEvidence(
    previous: AgentStepEvidence | undefined,
    input: {
        step: number;
        response: EvalRunResponse;
        traceCaptured: boolean;
        toolCalls: readonly EvalTraceToolCall[];
        continuation: EvalTraceContinuation | null;
        runtimeDiagnostics?: unknown;
    },
    secrets: readonly string[],
): AgentStepEvidence {
    const evidence: AgentStepEvidence = previous ?? {version: 1, truncated: false, steps: []};
    if (evidence.steps.length >= MAX_STEPS) {
        evidence.truncated = true;
        return evidence;
    }
    const bound = (value: unknown): {value: unknown; truncated: boolean} => {
        let truncated = false;
        const text = (source: string): string => {
            const redacted = redactWorkflowSensitiveString(String(redactValue(source, secrets)));
            if (Buffer.byteLength(redacted, 'utf8') <= 4096) return redacted;
            truncated = true;
            return Buffer.from(redacted).subarray(0, 4000).toString('utf8') + TRUNCATED;
        };
        const visit = (source: unknown, depth = 0): unknown => {
            if (typeof source === 'string') return text(source);
            if (source === null || typeof source === 'boolean' || typeof source === 'number') return source;
            if (depth >= 8) { truncated = true; return TRUNCATED; }
            if (Array.isArray(source)) {
                if (source.length > 64) truncated = true;
                return source.slice(0, 64).map((item) => visit(item, depth + 1));
            }
            if (typeof source !== 'object' || source === null) return null;
            const entries = Object.entries(source);
            if (entries.length > 64) truncated = true;
            return Object.fromEntries(entries.slice(0, 64).map(([key, nested]) => [
                text(key), visit(nested, depth + 1),
            ]));
        };
        const redacted = redactWorkflowSensitive(visit(value));
        if (Buffer.byteLength(JSON.stringify(redacted), 'utf8') > MAX_VALUE_BYTES) {
            return {value: TRUNCATED, truncated: true};
        }
        return {value: redacted, truncated};
    };
    const safeText = (value: string): string => String(bound(value).value);
    const reply = bound(input.response.result);
    const compact = extractContextCompact(input.continuation?.decodedText ?? '');
    const boundedCompact = bound(compact?.value ?? null);
    const boundedRuntime = bound(input.runtimeDiagnostics ?? null);
    const step: AgentStepEvidence['steps'][number] = {
        step: input.step,
        runId: input.response.runId,
        traceCaptured: input.traceCaptured,
        toolCallsTotal: input.traceCaptured ? input.toolCalls.length : null,
        truncated: reply.truncated || boundedCompact.truncated || boundedRuntime.truncated
            || input.toolCalls.length > MAX_CALLS,
        reply: {success: input.response.success, result: reply.value, truncated: reply.truncated},
        toolCalls: [],
        continuationCompact: {
            captured: compact !== null,
            continueTask: compact?.continueTask ?? null,
            value: boundedCompact.value,
            truncated: boundedCompact.truncated,
        },
        runtimeDiagnostics: {captured: input.runtimeDiagnostics !== undefined,
            value: boundedRuntime.value, truncated: boundedRuntime.truncated},
    };
    evidence.steps.push(step);
    const fits = (): boolean => Buffer.byteLength(JSON.stringify(evidence), 'utf8')
        <= MAX_AGENT_STEP_EVIDENCE_BYTES;
    if (!fits()) {
        evidence.steps.pop();
        evidence.truncated = true;
        return evidence;
    }
    for (const call of input.toolCalls.slice(0, MAX_CALLS)) {
        const params = bound(call.params);
        const response = bound(call.response);
        const item: (typeof step.toolCalls)[number] = {
            id: call.id ?? null,
            toolName: safeText(call.toolName),
            status: safeText(call.status),
            errorType: call.errorType === null ? null : safeText(call.errorType),
            params: params.value,
            response: response.value,
            truncated: params.truncated || response.truncated,
        };
        step.toolCalls.push(item);
        if (!fits()) {
            item.params = TRUNCATED;
            item.response = TRUNCATED;
            item.truncated = true;
            if (!fits()) {
                step.toolCalls.pop();
                step.truncated = true;
                break;
            }
        }
        if (item.truncated) step.truncated = true;
    }
    if (step.truncated) evidence.truncated = true;
    return evidence;
}
