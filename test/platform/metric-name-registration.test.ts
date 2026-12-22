import assert from 'node:assert/strict';
import {readdirSync, readFileSync} from 'node:fs';
import {join, relative, resolve} from 'node:path';
import {test} from 'node:test';
import {ConversationTurnQueueMetricsService} from '../../src/features/channels/core/queue/conversation-turn-queue.metrics';
import {MemoryFormationMetricsService} from '../../src/features/memory/formation/memory-formation-metrics.service';
import {
    MemoryProjectionMetricsService,
} from '../../src/features/memory/projection/memory-projection.metrics';
import {
    MEMORY_PROJECTION_LISTENERS,
    MEMORY_PROJECTION_SKIP_REASONS,
} from '../../src/features/memory/projection/memory-projection.contracts';
import {EMPTY_MEMORY_ENTRY_SYSTEM} from '../../src/features/memory/memory.contracts';
import {AgentMetricsService} from '../../src/platform/metrics/agent-metrics.service';
import {isRegisteredMetricName} from '../../src/platform/metrics/local-metrics-registry.service';
import type {
    MetricMeasurementEvent,
    MetricOperationEvent,
    MetricsSink,
} from '../../src/platform/metrics/metrics-sink';

const REPO_ROOT = resolve(__dirname, '../..');
const SRC_ROOT = join(REPO_ROOT, 'src');

class RecordingMetricsSink implements MetricsSink {
    readonly names: string[] = [];

    recordOperation(event: MetricOperationEvent): void {
        this.names.push(event.name);
    }

    recordMeasurement(event: MetricMeasurementEvent): void {
        this.names.push(event.name);
    }
}

void test('every metric name emitted by the metric-recording services is registered in the local Prometheus registry', () => {
    const emitters: ReadonlyArray<{file: string; emit: (sink: MetricsSink) => void}> = [
        {
            file: 'src/features/memory/formation/memory-formation-metrics.service.ts',
            emit: (sink) => {
                const service = new MemoryFormationMetricsService(sink);
                for (const status of ['queued', 'duplicate', 'skipped', 'failure'] as const) {
                    service.recordEnqueue({status, provider: 'anthropic', reason: 'reason'});
                }
                for (const status of ['completed', 'retry', 'failed', 'fenced'] as const) {
                    service.recordAttempt({
                        status,
                        provider: 'anthropic',
                        errorCode: 'timeout',
                        durationMs: 1_500,
                        candidateCount: 3,
                        droppedCandidateCount: 1,
                    });
                }
                service.recordAttempt({status: 'completed', provider: 'anthropic', durationMs: 0});
                service.recordTokenUsage({
                    provider: 'anthropic',
                    phase: 'extraction',
                    tokenUsage: {
                        inputTokens: 100,
                        cachedInputTokens: 20,
                        outputTokens: 10,
                    },
                    tokenUsageComplete: false,
                });
                service.recordAdmissionRejection({provider: 'anthropic', reason: 'short_turn'});
                service.recordDecision({provider: 'anthropic', action: 'ADD', outcome: 'added', count: 2});
                service.recordPublication({provider: 'anthropic', entries: 2, invalidated: 1, blocked: 0});
                service.recordCleanup(4);
            },
        },
        {
            file: 'src/features/memory/projection/memory-projection.metrics.ts',
            emit: (sink) => {
                const service = new MemoryProjectionMetricsService(sink);
                for (const listener of MEMORY_PROJECTION_LISTENERS) {
                    for (const outcome of ['success', 'failure'] as const) {
                        service.recordWrite({listener, outcome});
                    }
                    for (const reason of MEMORY_PROJECTION_SKIP_REASONS) {
                        service.recordSkipped(listener, reason);
                    }
                    service.recordEntries(listener, [{
                        entity: 'Episode',
                        id: 'node-1',
                        action: 'created',
                        version: 1,
                        system: EMPTY_MEMORY_ENTRY_SYSTEM,
                        data: {},
                        createdAt: '2026-01-01T00:00:00.000Z',
                        updatedAt: '2026-01-01T00:00:00.000Z',
                    }]);
                }
            },
        },
        {
            file: 'src/features/channels/core/queue/conversation-turn-queue.metrics.ts',
            emit: (sink) => {
                const service = new ConversationTurnQueueMetricsService(sink);
                for (const status of ['queued', 'duplicate', 'failure'] as const) {
                    service.recordEnqueue({status, channel: 'slack', kind: 'user_messages', errorCode: 'boom'});
                }
                for (const status of ['completed', 'failed', 'fenced', 'abandoned'] as const) {
                    service.recordAttempt({
                        status,
                        channel: 'slack',
                        kind: 'workflow_completion',
                        batchSize: 3,
                        durationMs: 2_500,
                        recovered: status === 'completed',
                        errorCode: 'boom',
                    });
                }
                service.recordBacklog({pending: 5, processing: 1, oldestPendingAgeMs: 90_000});
                service.recordCleanup(7);
            },
        },
        {
            file: 'src/platform/metrics/agent-metrics.service.ts',
            emit: (sink) => {
                const service = new AgentMetricsService(sink);
                service.configureWorkflowNames(['alpha'], 4);
                service.recordLlmRequest({agentName: 'assistant', provider: 'anthropic', status: 'success'});
                service.recordLlmRequest({agentName: 'assistant', provider: 'anthropic', status: 'failure', errorType: 'timeout'});
                service.recordLlmTokenUsage({
                    agentName: 'assistant',
                    tokenUsage: {inputTokens: 10, cachedInputTokens: 2, outputTokens: 5, cachedInputStatus: 'actual'},
                });
                service.recordLlmTokenUsage({agentName: 'assistant', tokenUsage: null});
                service.recordToolCall({agentName: 'assistant', toolName: 'ask_jira', status: 'success'});
                service.recordWorkflowRun({workflowName: 'alpha', status: 'success'});
                service.recordWorkflowStep({workflowName: 'alpha', stepType: 'agent', status: 'success'});
                service.recordTriggerDispatch({provider: 'jira', type: 'issue', status: 'ok'});
                service.recordScheduleRun({scheduleKind: 'cron', status: 'success'});
                service.recordChannelDelivery({channel: 'slack', deliveryType: 'message', status: 'success'});
                service.recordRuntimeError({area: 'db', errorType: 'busy'});
                service.recordRuntimeError({area: 'worker', errorType: 'crash'});
                service.recordWorkflowOperational('workflow.tool.call', 'alpha', {execution_phase: 'source', status: 'success', risk: 'read_only'});
                service.recordWorkflowOperational('workflow.recovery.duration', 'alpha', {outcome: 'completed'}, 1.5);
                service.recordWorkflowOperational('approval.request', 'alpha', {origin: 'workflow', status: 'approved', level: 'normal'});
            },
        },
    ];

    for (const emitter of emitters) {
        const sink = new RecordingMetricsSink();
        emitter.emit(sink);
        assert.ok(sink.names.length > 0, `${emitter.file} emitted no metric names; the guard would pass vacuously.`);
        for (const name of new Set(sink.names)) {
            assert.ok(
                isRegisteredMetricName(name),
                `Metric "${name}" emitted by ${emitter.file} is not registered in src/platform/metrics/local-metrics-registry.service.ts and would be dropped before Prometheus.`,
            );
        }
    }
});

void test('every recordOperation/recordMeasurement call site in src uses a registered string-literal metric name', () => {
    const findings = collectCallSiteNames();
    assert.ok(findings.length > 0, 'Static scan found no recordOperation/recordMeasurement call sites; the scanner is broken.');
    for (const finding of findings) {
        assert.ok(
            finding.names !== null,
            `${finding.file}:${finding.line} passes a non-literal "name:" to ${finding.method}(). Use a string literal so the static metric-name guard can verify it is registered.`,
        );
        for (const name of finding.names) {
            assert.ok(
                isRegisteredMetricName(name),
                `Metric "${name}" recorded at ${finding.file}:${finding.line} is not registered in src/platform/metrics/local-metrics-registry.service.ts and would be dropped before Prometheus.`,
            );
        }
    }
});

type CallSiteName = {file: string; line: number; method: string; names: readonly string[] | null};

// Dependency-free text scan. Limits, accepted deliberately:
// - it only sees a `name:` property written inline in the call argument, so shorthand
//   (`{name, value}`) and variable arguments (`sink.recordOperation(event)`) — the generic
//   forwarders in agent-metrics.service.ts — are invisible here and are covered by the dynamic
//   guard above instead;
// - a `name:` whose value is a bare identifier is resolved only against `const X = '...'`
//   declarations in the same file, and a ternary is resolved only when both of its branches
//   resolve that way; anything else counts as non-literal and fails;
// - it does not parse strings or comments, so a `name:` inside a string literal within one of
//   these call arguments would be reported.
function collectCallSiteNames(): CallSiteName[] {
    const findings: CallSiteName[] = [];
    for (const file of typescriptFiles(SRC_ROOT)) {
        const text = readFileSync(file, 'utf8');
        const relativePath = relative(REPO_ROOT, file);
        const constants = stringConstants(text);
        const callPattern = /\.(recordOperation|recordMeasurement)\s*\(/gu;
        let call = callPattern.exec(text);
        while (call !== null) {
            const method = call[1] ?? '';
            const argument = argumentSlice(text, call.index + call[0].length - 1);
            const namePattern = /(?:^|[{,\s])name:\s*([^\n,]*)/gu;
            let nameMatch = namePattern.exec(argument);
            while (nameMatch !== null) {
                findings.push({
                    file: relativePath,
                    line: lineNumber(text, call.index),
                    method,
                    names: resolveNames((nameMatch[1] ?? '').trim(), constants),
                });
                nameMatch = namePattern.exec(argument);
            }
            call = callPattern.exec(text);
        }
    }
    return findings;
}

function argumentSlice(text: string, openParenIndex: number): string {
    let depth = 0;
    for (let index = openParenIndex; index < text.length; index += 1) {
        const character = text[index];
        if (character === '(' || character === '{' || character === '[') depth += 1;
        else if (character === ')' || character === '}' || character === ']') {
            depth -= 1;
            if (depth === 0) return text.slice(openParenIndex + 1, index);
        }
    }
    return text.slice(openParenIndex + 1);
}

function resolveNames(source: string, constants: ReadonlyMap<string, string>): readonly string[] | null {
    const trimmed = source.replace(/[,;)\s]+$/u, '').trim();
    const direct = resolveName(trimmed, constants);
    if (direct !== null) return [direct];
    const question = trimmed.lastIndexOf('?');
    if (question < 0) return null;
    const branches = trimmed.slice(question + 1).split(':');
    if (branches.length !== 2) return null;
    const resolved = branches.map((branch) => resolveName(branch.trim(), constants));
    return resolved.every((value): value is string => value !== null) ? resolved : null;
}

function resolveName(source: string, constants: ReadonlyMap<string, string>): string | null {
    const quoted = /^'([^'\\]*)'$|^"([^"\\]*)"$|^`([^`\\$]*)`$/u.exec(source);
    if (quoted !== null) return quoted[1] ?? quoted[2] ?? quoted[3] ?? null;
    return constants.get(source) ?? null;
}

function stringConstants(text: string): Map<string, string> {
    const constants = new Map<string, string>();
    const pattern = /^const\s+([A-Za-z_$][\w$]*)\s*(?::\s*string\s*)?=\s*'([^'\\]*)'\s*;/gmu;
    let match = pattern.exec(text);
    while (match !== null) {
        const [, identifier, value] = match;
        if (identifier !== undefined && value !== undefined) constants.set(identifier, value);
        match = pattern.exec(text);
    }
    return constants;
}

function lineNumber(text: string, index: number): number {
    let line = 1;
    for (let position = 0; position < index; position += 1) {
        if (text[position] === '\n') line += 1;
    }
    return line;
}

function typescriptFiles(root: string): string[] {
    const files: string[] = [];
    for (const entry of readdirSync(root, {withFileTypes: true})) {
        if (entry.name === 'node_modules' || entry.name === 'dist') continue;
        const path = join(root, entry.name);
        if (entry.isDirectory()) files.push(...typescriptFiles(path));
        else if (entry.isFile() && entry.name.endsWith('.ts')) files.push(path);
    }
    return files;
}
