import {createHash} from 'node:crypto';
import {z} from 'zod';
import {SproutHttpClient} from '../../shared/src/sprout-client';
import type {Check, EvaluationLayer, ModelBindings} from './contracts';
import {
    BenchmarkModelBindingError,
    assertRunModelBinding,
} from './model-verification';

const MAX_JUDGE_ATTEMPTS = 2;
const MAX_JUDGE_MATERIAL_BYTES = 64 * 1_024;

const JudgeVerdictSchema = z.object({
    pass: z.boolean(),
    reason: z.string().trim().min(1).max(2_000),
}).strict();

export type JudgeTokenUsage = Readonly<{
    input: number;
    cachedInput: number;
    output: number;
}>;

export type JudgeRun = Readonly<{
    layer: EvaluationLayer;
    checkIndex: number;
    runIds: number[];
    pass: boolean;
    reason: string;
    tokens: JudgeTokenUsage;
    requestedRuntimeMode: 'configured' | 'agent';
    actualRuntimeMode: 'direct' | 'agent' | null;
    model: string | null;
    reasoningEffort: string | null;
}>;

export async function runJudgeCheck(input: Readonly<{
    client: SproutHttpClient;
    runId: string;
    caseId: string | number;
    trial: number;
    probeId: string;
    layer: EvaluationLayer;
    checkIndex: number;
    check: Extract<Check, {kind: 'llm_judge'}>;
    modelBinding: ModelBindings['judge'];
    probePrompt: string;
    answer: string | null;
}>): Promise<JudgeRun> {
    const digest = createHash('sha256')
        .update([
            input.runId,
            String(input.caseId),
            String(input.trial),
            input.probeId,
            input.layer,
            String(input.checkIndex),
        ].join('\u0000'))
        .digest('hex')
        .slice(0, 24);
    const principal = {
        userId: `eval:bench:memory-judge:${digest}`,
        teamId: `eval:team:bench:memory-judge:${digest}`,
    };
    const prompt = buildJudgePrompt({
        pass: input.check.pass,
        fail: input.check.fail,
        probePrompt: input.probePrompt,
        answer: input.answer,
    });
    const runIds: number[] = [];
    const tokens: JudgeTokenUsage = {input: 0, cachedInput: 0, output: 0};
    let lastError: unknown;
    for (let attempt = 1; attempt <= MAX_JUDGE_ATTEMPTS; attempt += 1) {
        try {
            const response = await input.client.run({
                agentName: 'bench-memory-judge',
                prompt: attempt === 1
                    ? prompt
                    : `${prompt}\n\nFORMAT RETRY: return only the required JSON object.`,
                provider: 'codex',
                runtimeMode: 'configured',
                credentialKind: 'openai_api_key',
                principal,
                sessionKey: `judge-${digest}-${String(attempt)}`,
            });
            addTokenUsage(tokens, response.tokenUsage);
            if (response.runId === null) throw new Error('judge returned no persisted run id');
            runIds.push(response.runId);
            const trace = await input.client.trace(response.runId);
            if (trace.run.status !== 'completed') {
                throw new Error(
                    `judge run ${String(response.runId)} ended with status=${trace.run.status}`,
                );
            }
            const actualModel = assertRunModelBinding({
                role: 'judge',
                trace,
                expected: input.modelBinding,
            });
            const verdict = parseJudgeVerdict(response.result);
            return Object.freeze({
                layer: input.layer,
                checkIndex: input.checkIndex,
                runIds: [...runIds],
                pass: verdict.pass,
                reason: verdict.reason,
                tokens: Object.freeze({...tokens}),
                requestedRuntimeMode: response.requestedRuntimeMode,
                actualRuntimeMode: response.actualRuntimeMode,
                model: actualModel.model,
                reasoningEffort: actualModel.reasoningEffort,
            });
        } catch (error) {
            if (error instanceof BenchmarkModelBindingError) throw error;
            lastError = error;
        }
    }
    const detail = lastError instanceof Error ? lastError.message : String(lastError);
    throw new Error(
        `Memory benchmark judge failed after ${String(MAX_JUDGE_ATTEMPTS)} attempts: ${detail}`,
    );
}

export function buildJudgePrompt(input: Readonly<{
    pass: readonly string[];
    fail: readonly string[];
    probePrompt: string;
    answer: string | null;
}>): string {
    const materials = JSON.stringify({
        probe: input.probePrompt,
        answer: input.answer,
    }, null, 2);
    return [
        'RUBRIC:',
        'Pass only when every PASS condition is satisfied and no FAIL condition is triggered.',
        ...input.pass.map((condition) => `PASS: ${condition}`),
        ...input.fail.map((condition) => `FAIL: ${condition}`),
        '',
        'MATERIALS:',
        truncateUtf8(materials, MAX_JUDGE_MATERIAL_BYTES),
    ].join('\n');
}

export function parseJudgeVerdict(value: string): z.infer<typeof JudgeVerdictSchema> {
    let parsed: unknown;
    try {
        parsed = JSON.parse(value.trim()) as unknown;
    } catch {
        throw new Error(`judge returned non-JSON output: ${value.slice(0, 300)}`);
    }
    const verdict = JudgeVerdictSchema.safeParse(parsed);
    if (!verdict.success) {
        throw new Error(`judge returned an invalid verdict: ${value.slice(0, 300)}`);
    }
    return verdict.data;
}

function addTokenUsage(
    total: {input: number; cachedInput: number; output: number},
    usage: Readonly<{
        inputTokens: number | null;
        cachedInputTokens: number | null;
        outputTokens: number | null;
    }> | null,
): void {
    total.input += usage?.inputTokens ?? 0;
    total.cachedInput += usage?.cachedInputTokens ?? 0;
    total.output += usage?.outputTokens ?? 0;
}

function truncateUtf8(value: string, maxBytes: number): string {
    const encoded = Buffer.from(value, 'utf8');
    if (encoded.byteLength <= maxBytes) return value;
    let end = maxBytes;
    while (end > 0 && (encoded[end] & 0xc0) === 0x80) end -= 1;
    const digest = createHash('sha256').update(encoded).digest('hex');
    return `${encoded.subarray(0, end).toString('utf8')}\n`
        + `<materials truncated; originalBytes=${String(encoded.byteLength)}; sha256=${digest}>`;
}
