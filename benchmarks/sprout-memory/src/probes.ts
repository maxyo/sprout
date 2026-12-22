import type {z} from 'zod';
import type {
    EvalFormationResponse,
    EvalRunResponse,
    EvalTrace,
} from '../../shared/src/sprout-contracts';
import {MEMORY_TOOL_NAMES, type LayerResult} from './checks';
import type {BenchmarkCase, ProbeResultSchema} from './contracts';

export type ProbeResult = z.infer<typeof ProbeResultSchema>;
export type MetricSample = ProbeResult['metrics'][number];
export type ToolCallSummary = ProbeResult['toolCalls'][number];
export type TokenUsage = ProbeResult['tokens']['answer'];

const MAX_SESSION_INDEX = 999;

const ABSTENTION_MARKERS: readonly string[] = [
    'i do not know',
    'i dont know',
    'no information',
    'not sure',
    'cannot find',
    'no record',
    'нет информации',
    'не знаю',
    'нет данных',
    'не нашел',
    'неизвестно',
];

export function sessionKeyFor(index: number): string {
    if (!Number.isInteger(index) || index < 0 || index > MAX_SESSION_INDEX) {
        throw new Error(`Session index ${String(index)} is outside s0..s${String(MAX_SESSION_INDEX)}`);
    }
    return `s${String(index)}`;
}

export function resolveProbeAgent(fixture: BenchmarkCase, probe: {agent?: string}): string {
    return probe.agent ?? fixture.agent;
}

export function looksLikeAbstention(answer: string | null): boolean {
    if (answer === null) return false;
    const normalized = answer.toLowerCase().replace(/['’]/gu, '');
    return ABSTENTION_MARKERS.some((marker) => normalized.includes(marker));
}

export function classifyCalibration(options: {
    calibration: 'present' | 'absent';
    answerLayerPassed: boolean;
    answer: string | null;
}): ProbeResult['calibrationResult'] {
    if (options.answerLayerPassed) return 'correct';
    if (options.calibration === 'present') {
        return looksLikeAbstention(options.answer) ? 'false_abstention' : 'other_failure';
    }
    return looksLikeAbstention(options.answer) ? 'other_failure' : 'fabrication';
}

export function emptyTokenUsage(): TokenUsage {
    return {input: 0, cachedInput: 0, output: 0};
}

export function answerTokenUsage(response: EvalRunResponse | null): TokenUsage {
    const usage = response?.tokenUsage;
    if (usage === null || usage === undefined) return emptyTokenUsage();
    return {
        input: usage.inputTokens ?? 0,
        cachedInput: usage.cachedInputTokens ?? 0,
        output: usage.outputTokens ?? 0,
    };
}

export function formationTokenUsage(formation: EvalFormationResponse | null): TokenUsage {
    const total = emptyTokenUsage();
    for (const phase of formation?.phases ?? []) {
        total.input += Math.round(phase.tokens.input ?? 0);
        total.cachedInput += Math.round(phase.tokens.cachedInput ?? 0);
        total.output += Math.round(phase.tokens.output ?? 0);
    }
    return total;
}

export function toolCallSummaries(trace: EvalTrace | null): ToolCallSummary[] {
    if (trace === null) return [];
    const counts = new Map<string, number>();
    for (const call of trace.toolCalls) {
        const status = call.status === 'success' ? 'success' : 'error';
        counts.set(`${call.toolName} ${status}`, (counts.get(`${call.toolName} ${status}`) ?? 0) + 1);
    }
    return [...counts]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, count]) => {
            const separator = key.lastIndexOf(' ');
            const tool = key.slice(0, separator);
            const status = key.slice(separator + 1) === 'error' ? 'error' as const : 'success' as const;
            return {tool, status, count};
        });
}

export function memoryToolCallCount(trace: EvalTrace | null): number {
    if (trace === null) return 0;
    return trace.toolCalls.filter((call) => MEMORY_TOOL_NAMES.includes(call.toolName)).length;
}

export function anchoredRecallRefs(trace: EvalTrace | null): string[] {
    if (trace === null) return [];
    return trace.memoryRecall.flatMap((call) =>
        call.targets.map((target) => `${target.entity}#${target.id}`));
}

/**
 * Efficiency metrics are recorded as raw per-probe samples, never as pre-averaged
 * numbers: the report renders distributions, and an average would erase the tail that
 * makes a memory regression visible.
 */
export function probeMetrics(options: {
    response: EvalRunResponse | null;
    trace: EvalTrace | null;
    formation: EvalFormationResponse | null;
    latencyMs: number;
    nodesCreated: number;
}): MetricSample[] {
    const answer = answerTokenUsage(options.response);
    const preparation = options.response?.memoryPreparation;
    const samples: MetricSample[] = [
        {name: 'probe_latency', value: options.latencyMs, unit: 'ms', phase: 'answer'},
        {name: 'answer_input_tokens', value: answer.input, unit: 'tokens', phase: 'answer'},
        {name: 'answer_cached_input_tokens', value: answer.cachedInput, unit: 'tokens', phase: 'answer'},
        {name: 'answer_output_tokens', value: answer.output, unit: 'tokens', phase: 'answer'},
        {
            name: 'memory_tool_calls',
            value: memoryToolCallCount(options.trace),
            unit: 'calls',
            phase: 'answer',
        },
        {name: 'nodes_created', value: options.nodesCreated, unit: 'nodes', phase: 'total'},
    ];
    if (preparation !== undefined) {
        samples.push(
            {
                name: 'preview_injected_bytes',
                value: preparation.injectedBytes,
                unit: 'bytes',
                phase: 'preparation',
            },
            {
                name: 'standing_injected_bytes',
                value: preparation.standingInjectedBytes,
                unit: 'bytes',
                phase: 'preparation',
            },
            {
                name: 'preview_omitted_hits',
                value: preparation.omittedCount,
                unit: 'hits',
                phase: 'preparation',
            },
        );
    }
    for (const phase of options.formation?.phases ?? []) {
        if (phase.tokens.input !== null) {
            samples.push({
                name: 'formation_input_tokens',
                value: Math.round(phase.tokens.input),
                unit: 'tokens',
                phase: phase.phase,
            });
        }
        if (phase.tokens.output !== null) {
            samples.push({
                name: 'formation_output_tokens',
                value: Math.round(phase.tokens.output),
                unit: 'tokens',
                phase: phase.phase,
            });
        }
        samples.push({
            name: 'formation_duration',
            value: Math.round(phase.durationMs),
            unit: 'ms',
            phase: phase.phase,
        });
    }
    return samples;
}

export function worstLayerStatus(results: readonly LayerResult[]): LayerResult['status'] {
    if (results.some((result) => result.status === 'error')) return 'error';
    if (results.some((result) => result.status === 'failed')) return 'failed';
    if (results.some((result) => result.status === 'passed')) return 'passed';
    return 'not_applicable';
}

export function mergeProbeLayers(probes: readonly ProbeResult[]): LayerResult[] {
    const layers: LayerResult['layer'][] = ['answer', 'memory', 'longitudinal', 'efficiency'];
    return layers.map((layer) => {
        const results = probes.flatMap((probe) => probe.layers.filter((item) => item.layer === layer));
        return {
            layer,
            status: worstLayerStatus(results),
            checks: results.flatMap((result) => result.checks),
        };
    });
}

export function strictPassedFrom(layers: readonly LayerResult[]): boolean {
    return layers.some((layer) => layer.status === 'passed')
        && !layers.some((layer) => layer.status === 'failed' || layer.status === 'error');
}
