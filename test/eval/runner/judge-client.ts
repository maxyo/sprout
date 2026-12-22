import {createHash} from 'node:crypto';
import {getEvalTrace, postEvalRun} from '../helpers/eval-client';
import type {EvalRunRequest} from '../helpers/eval-client';
import type {EvalCredentialKind, EvalRuntimeMode} from '../helpers/eval-client';
import {
    JudgeExecutionError,
    JudgeVerdictSchema,
    type JudgeClient,
    type JudgeWorkspace,
} from './checks';
import type {EvalProvider} from './case-schema';
import {EvalTimeoutBudget} from '../helpers/timeout-budget';

export const MAX_EVAL_JUDGE_REQUEST_BYTES = 96 * 1024;

export function createJudgeClient(params: {
    baseUrl: string;
    timeoutMs: number;
    provider: EvalProvider;
    credentialKind: EvalCredentialKind;
    runtimeMode: EvalRuntimeMode;
}): JudgeClient {
    return {
        async judge(
            rubric: string,
            materials: string,
            requestedTimeoutMs?: number,
            workspace?: JudgeWorkspace,
            requireCompleteMaterials?: boolean,
        ) {
            const budget = new EvalTimeoutBudget(requestedTimeoutMs ?? params.timeoutMs, 'eval judge');
            const request = buildEvalJudgeRequest({
                rubric,
                materials,
                provider: params.provider,
                credentialKind: params.credentialKind,
                runtimeMode: params.runtimeMode,
                workspace,
                requireCompleteMaterials,
            });
            const response = await postEvalRun(params.baseUrl, request, budget.remaining('judge run'));
            if (response.requestedRuntimeMode !== params.runtimeMode) {
                throw new Error(
                    `Eval judge response reported requestedRuntimeMode=${response.requestedRuntimeMode}; `
                    + `expected ${params.runtimeMode}.`,
                );
            }
            const trace = response.runId === null
                ? null
                : await getEvalTrace(params.baseUrl, response.runId, budget.remaining('judge trace'));
            const tokens = trace
                ? {
                    input: trace.run.inputTokens,
                    cachedInput: trace.run.cachedInputTokens,
                    output: trace.run.outputTokens,
                }
                : {input: null, cachedInput: null, output: null};
            if (!response.success) {
                throw new JudgeExecutionError(
                    `judge run failed: ${response.result.slice(0, 300)}`,
                    response.runId,
                    tokens,
                    params.provider,
                    response.requestedRuntimeMode,
                    response.actualRuntimeMode,
                );
            }
            const verdict = parseJudgeVerdictText(response.result);
            if (!verdict) {
                throw new JudgeExecutionError(
                    `judge returned invalid strict JSON: ${response.result.slice(0, 300)}`,
                    response.runId,
                    tokens,
                    params.provider,
                    response.requestedRuntimeMode,
                    response.actualRuntimeMode,
                );
            }
            return {
                ...verdict,
                runId: response.runId,
                tokens,
                provider: params.provider,
                requestedRuntimeMode: response.requestedRuntimeMode,
                actualRuntimeMode: response.actualRuntimeMode,
            };
        },
    };
}

export function buildEvalJudgeRequest(params: {
    rubric: string;
    materials: string;
    provider: EvalProvider;
    credentialKind: EvalCredentialKind;
    runtimeMode: EvalRuntimeMode;
    workspace?: JudgeWorkspace;
    requireCompleteMaterials?: boolean;
}): EvalRunRequest {
    const promptPrefix = `RUBRIC:\n${params.rubric}\n\nMATERIALS:\n`;
    const buildRequest = (boundedMaterials: string): EvalRunRequest => {
        const workspace = params.workspace === undefined
            ? undefined
            : {
                userId: params.workspace.userId,
                workflowRunId: params.workspace.workflowRunId,
                workflowName: params.workspace.workflowName,
                storage: params.workspace.storage,
                path: params.workspace.path,
            };
        return {
            agentName: 'eval-judge',
            prompt: `${promptPrefix}${boundedMaterials}`,
            provider: params.provider,
            runtimeMode: params.runtimeMode,
            credentialKind: params.credentialKind,
            workspace,
            ...(params.workspace === undefined ? {} : {principal: {
                userId: params.workspace.userId,
                teamId: params.workspace.teamId,
            }}),
        };
    };
    const complete = buildRequest(params.materials);
    if (serializedRequestBytes(complete) <= MAX_EVAL_JUDGE_REQUEST_BYTES) return complete;
    if (params.requireCompleteMaterials === true) {
        throw new Error('Required judge evidence exceeds the HTTP request limit; narrow the evidence selectors.');
    }

    const originalSizeBytes = Buffer.byteLength(params.materials, 'utf8');
    const originalSha256 = createHash('sha256').update(params.materials).digest('hex');
    const suffix = `\n<judge materials truncated for HTTP request; originalSizeBytes=${originalSizeBytes}; originalSha256=${originalSha256}>`;
    const smallest = buildRequest(suffix);
    const smallestSizeBytes = serializedRequestBytes(smallest);
    if (smallestSizeBytes > MAX_EVAL_JUDGE_REQUEST_BYTES) {
        throw new Error(
            `Eval judge request fixed fields require ${smallestSizeBytes} bytes, exceeding the ${MAX_EVAL_JUDGE_REQUEST_BYTES}-byte limit.`,
        );
    }

    let low = 0;
    let high = originalSizeBytes;
    let best = smallest;
    while (low <= high) {
        const candidateBytes = Math.floor((low + high) / 2);
        const candidate = buildRequest(`${truncateUtf8(params.materials, candidateBytes)}${suffix}`);
        if (serializedRequestBytes(candidate) <= MAX_EVAL_JUDGE_REQUEST_BYTES) {
            best = candidate;
            low = candidateBytes + 1;
        } else {
            high = candidateBytes - 1;
        }
    }
    return best;
}

function serializedRequestBytes(request: EvalRunRequest): number {
    return Buffer.byteLength(JSON.stringify(request), 'utf8');
}

function truncateUtf8(value: string, maxBytes: number): string {
    const buffer = Buffer.from(value, 'utf8');
    if (buffer.byteLength <= maxBytes) return value;
    let end = maxBytes;
    while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1;
    return buffer.subarray(0, end).toString('utf8');
}

export function parseJudgeVerdictText(text: string): {pass: boolean; reason: string} | null {
    let parsed: unknown;
    try {
        parsed = JSON.parse(text.trim()) as unknown;
    } catch {
        return null;
    }
    const verdict = JudgeVerdictSchema.safeParse(parsed);
    return verdict.success ? verdict.data : null;
}
