import {Injectable, type OnModuleInit} from '@nestjs/common';
import {InjectRepository} from '@nestjs/typeorm';
import {In, Repository} from 'typeorm';
import {z} from 'zod';
import {
    AgentActionEventEntity,
} from '../../../platform/persistence/entities/agent-action-event.entity';
import {ToolCallLogService} from '../../../platform/persistence/tool-call-log.service';
import {
    PackageHostCapabilityError,
    PackageHostCapabilityRegistry,
    type PackageHostCapabilityAdapter,
    type PackageHostCapabilityInvocation,
} from './package-host-capability-registry.service';

export const TRACE_TOOL_CALLS_CAPABILITY = 'trace.toolCalls';

/**
 * Page size the tool-call repository actually honours: `listByWorkflowRunId`
 * clamps `limit` to this, so asking for more silently returns less.
 */
const REPOSITORY_PAGE_SIZE = 200;

const MAX_SERIALIZED_BYTES = 4 * 1024 * 1024;

/** Bounded head of a record whose stored JSON could not be parsed. */
const RAW_SAMPLE_MAX_CHARS = 4_096;

const SETTLE_ATTEMPTS = 3;

const ToolCallStatusSchema = z.enum([
    'success',
    'failure',
    'denied',
    'commented',
    'unavailable',
]);

const ListToolCallsInputSchema = z.object({
    toolNames: z.array(z.string().trim().min(1).max(128)).max(16).default([]),
    agentNames: z.array(z.string().trim().min(1).max(128)).max(8).default([]),
    limit: z.number().int().min(1).max(1_000).default(500),
    settleMs: z.number().int().min(0).max(5_000).default(750),
}).strict();

const ToolCallEntrySchema = z.object({
    sequence: z.number().int().nonnegative(),
    id: z.number().int().positive(),
    createdAt: z.string(),
    agentName: z.string(),
    executingWorkflowName: z.string().nullable(),
    executionPhase: z.string(),
    toolName: z.string(),
    status: ToolCallStatusSchema,
    errorType: z.string().nullable(),
    durationMs: z.number().int().nullable(),
    params: z.unknown(),
    parsedParams: z.boolean(),
    rawParams: z.string().nullable(),
    response: z.unknown(),
    parsedResponse: z.boolean(),
    rawResponse: z.string().nullable(),
}).strict();

const ListToolCallsOutputSchema = z.object({
    workflowRunId: z.string(),
    entries: z.array(ToolCallEntrySchema),
    totalCount: z.number().int().nonnegative(),
    returnedCount: z.number().int().nonnegative(),
    truncated: z.boolean(),
    settled: z.boolean(),
}).strict();

const ListAgentActionsInputSchema = z.object({
    agentNames: z.array(z.string().trim().min(1).max(128)).max(8).default([]),
    limit: z.number().int().min(1).max(2_000).default(1_000),
    settleMs: z.number().int().min(0).max(5_000).default(750),
}).strict();

const AgentActionEntrySchema = z.object({
    id: z.number().int().positive(),
    createdAt: z.string(),
    agentName: z.string(),
    executingWorkflowName: z.string().nullable(),
    provider: z.string().nullable(),
    kind: z.string(),
    sequence: z.number().int(),
    toolKind: z.string().nullable(),
    toolName: z.string().nullable(),
    toolId: z.string().nullable(),
    status: z.string().nullable(),
    isError: z.boolean().nullable(),
    exitCode: z.number().int().nullable(),
}).strict();

const ListAgentActionsOutputSchema = z.object({
    workflowRunId: z.string(),
    entries: z.array(AgentActionEntrySchema),
    totalCount: z.number().int().nonnegative(),
    returnedCount: z.number().int().nonnegative(),
    truncated: z.boolean(),
    settled: z.boolean(),
}).strict();

/**
 * Lets a package read back what the agents of its *own* run actually did.
 *
 * The run is taken from the engine-supplied execution context and is never part
 * of the input, so a model cannot ask for another run's journal. The key is
 * `rootWorkflowRunId`, which is byte-identical to the key `dispatchTool` writes
 * under — a nested child therefore reports under its root, and a
 * `persistedChild` (its own run) is invisible here by construction.
 *
 * Everything this returns was already redacted when it was written. Nothing is
 * un-redacted, repaired or reconstructed on the way out: a record whose stored
 * JSON does not parse is reported as unparsed with a bounded raw sample, so a
 * caller can never mistake a guess for a fact.
 */
@Injectable()
export class TraceToolCallsHostCapabilityService
implements PackageHostCapabilityAdapter, OnModuleInit {
    readonly capability = TRACE_TOOL_CALLS_CAPABILITY;
    readonly contextAccess = {execution: true} as const;

    constructor(
        private readonly registry: PackageHostCapabilityRegistry,
        private readonly toolCallLogs: ToolCallLogService,
        @InjectRepository(AgentActionEventEntity)
        private readonly agentActions: Repository<AgentActionEventEntity>,
    ) {}

    onModuleInit(): void {
        this.registry.register(this);
    }

    async invoke(invocation: PackageHostCapabilityInvocation): Promise<unknown> {
        const workflowRunId = requireWorkflowRunId(invocation);
        if (invocation.operation === 'listToolCalls') {
            return this.listToolCalls(workflowRunId, invocation);
        }
        if (invocation.operation === 'listAgentActions') {
            return this.listAgentActions(workflowRunId, invocation);
        }
        throw new PackageHostCapabilityError(
            'operation_unsupported',
            `Package host capability "${this.capability}" does not support `
            + `operation "${invocation.operation}".`,
        );
    }

    private async listToolCalls(
        workflowRunId: string,
        invocation: PackageHostCapabilityInvocation,
    ): Promise<unknown> {
        const input = parseInput(ListToolCallsInputSchema, invocation.input);
        const toolNames = new Set(input.toolNames);
        const agentNames = new Set(input.agentNames);

        const settlement = await this.settle(
            input.settleMs,
            invocation.signal,
            async () => (await this.toolCallLogs.listByWorkflowRunId({
                workflowRunId,
                limit: 1,
            })).totalCount,
        );

        const entries: z.infer<typeof ToolCallEntrySchema>[] = [];
        let serializedBytes = 0;
        let truncated = false;
        let sequence = 0;
        let offset = 0;

        while (entries.length < input.limit) {
            invocation.signal.throwIfAborted();
            const page = await this.toolCallLogs.listByWorkflowRunId({
                workflowRunId,
                limit: Math.min(REPOSITORY_PAGE_SIZE, input.limit - entries.length + offset),
                offset,
            });
            if (page.toolCalls.length === 0) break;
            for (const row of page.toolCalls) {
                // `sequence` counts every recorded call, filtered or not, so a
                // caller can tell that something it did not ask for happened
                // between two entries it did.
                const current = sequence;
                sequence += 1;
                if (toolNames.size > 0 && !toolNames.has(row.toolName)) continue;
                if (agentNames.size > 0 && !agentNames.has(row.agentName)) continue;
                const params = decodeStoredJson(row.params);
                const response = decodeStoredJson(row.response);
                const entry = ToolCallEntrySchema.parse({
                    sequence: current,
                    id: row.id,
                    createdAt: row.createdAt.toISOString(),
                    agentName: row.agentName,
                    executingWorkflowName: row.executingWorkflowName,
                    executionPhase: row.executionPhase,
                    toolName: row.toolName,
                    status: normalizeStatus(row.status),
                    errorType: row.errorType,
                    durationMs: row.durationMs,
                    params: params.value,
                    parsedParams: params.parsed,
                    rawParams: params.raw,
                    response: response.value,
                    parsedResponse: response.parsed,
                    rawResponse: response.raw,
                });
                serializedBytes += Buffer.byteLength(JSON.stringify(entry), 'utf8');
                if (serializedBytes > MAX_SERIALIZED_BYTES) {
                    truncated = true;
                    break;
                }
                entries.push(entry);
                if (entries.length >= input.limit) break;
            }
            if (truncated) break;
            if (!page.hasNextPage) break;
            offset += page.toolCalls.length;
        }

        return ListToolCallsOutputSchema.parse({
            workflowRunId,
            entries,
            totalCount: settlement.count,
            returnedCount: entries.length,
            truncated: truncated || sequence < settlement.count,
            settled: settlement.settled,
        });
    }

    /**
     * The tool-call journal only sees MCP tools. An agent's in-container work —
     * shell commands, file reads, semantic navigation — exists only here, so
     * this is what makes "every tool the agent ran" an honest claim rather than
     * a claim about the subset that happened to cross the MCP boundary.
     */
    private async listAgentActions(
        workflowRunId: string,
        invocation: PackageHostCapabilityInvocation,
    ): Promise<unknown> {
        const input = parseInput(ListAgentActionsInputSchema, invocation.input);
        const settlement = await this.settle(
            input.settleMs,
            invocation.signal,
            () => this.countAgentActions(workflowRunId, input.agentNames),
        );

        const rows = await this.agentActions.find({
            where: agentActionWhere(workflowRunId, input.agentNames),
            order: {createdAt: 'ASC', id: 'ASC'},
            take: input.limit,
        });

        const entries = rows.map((row) => AgentActionEntrySchema.parse({
            id: row.id,
            createdAt: row.createdAt.toISOString(),
            agentName: row.agentName,
            executingWorkflowName: row.executingWorkflowName,
            provider: row.provider,
            kind: row.kind,
            sequence: row.sequence,
            toolKind: row.toolKind,
            toolName: row.toolName,
            toolId: row.toolId,
            status: row.status,
            isError: row.isError,
            exitCode: row.exitCode,
        }));

        return ListAgentActionsOutputSchema.parse({
            workflowRunId,
            entries,
            totalCount: settlement.count,
            returnedCount: entries.length,
            truncated: entries.length < settlement.count,
            settled: settlement.settled,
        });
    }

    private async countAgentActions(
        workflowRunId: string,
        agentNames: readonly string[],
    ): Promise<number> {
        return this.agentActions.count({
            where: agentActionWhere(workflowRunId, agentNames),
        });
    }

    /**
     * Journal writes are fire-and-forget, so a read taken the instant a step
     * ends can miss rows that are still in flight. Re-reading until two counts
     * agree narrows that race; it cannot close it, and `settled: false` says so
     * rather than presenting an unsettled count as final.
     */
    private async settle(
        settleMs: number,
        signal: AbortSignal,
        count: () => Promise<number>,
    ): Promise<{count: number; settled: boolean}> {
        let previous = await count();
        if (settleMs === 0) return {count: previous, settled: true};
        const interval = Math.max(1, Math.trunc(settleMs / SETTLE_ATTEMPTS));
        for (let attempt = 0; attempt < SETTLE_ATTEMPTS; attempt += 1) {
            await delay(interval, signal);
            const current = await count();
            if (current === previous) return {count: current, settled: true};
            previous = current;
        }
        return {count: previous, settled: false};
    }
}

function requireWorkflowRunId(invocation: PackageHostCapabilityInvocation): string {
    const execution = invocation.execution;
    if (execution === undefined) {
        throw new PackageHostCapabilityError(
            'invocation_invalid',
            'Tool-call trace requires exact workflow execution context.',
        );
    }
    // The same key `dispatchTool` persists under. Taking it from the engine
    // rather than from the input is what stops a caller reading another run.
    const workflowRunId = execution.rootWorkflowRunId.trim();
    if (workflowRunId.length === 0) {
        throw new PackageHostCapabilityError(
            'invocation_invalid',
            'Tool-call trace requires a non-empty workflow run id.',
        );
    }
    return workflowRunId;
}

function parseInput<TSchema extends z.ZodType>(
    schema: TSchema,
    value: unknown,
): z.infer<TSchema> {
    const parsed = schema.safeParse(value ?? {});
    if (!parsed.success) {
        throw new PackageHostCapabilityError(
            'invocation_invalid',
            `Tool-call trace invocation is invalid: ${parsed.error.issues
                .map((issue) => `${issue.path.join('.') || '$'} ${issue.message}`)
                .join('; ')}`,
        );
    }
    return parsed.data as z.infer<TSchema>;
}

function agentActionWhere(
    workflowRunId: string,
    agentNames: readonly string[],
): Record<string, unknown> {
    return agentNames.length === 0
        ? {workflowRunId}
        : {workflowRunId, agentName: In([...agentNames])};
}

/**
 * A stored payload is bounded at write time and gets a truncation marker
 * appended when it overflows, which makes it invalid JSON. Such a record is
 * reported as unparsed with a bounded sample — never repaired by guessing.
 */
function decodeStoredJson(
    stored: string | null,
): {value: unknown; parsed: boolean; raw: string | null} {
    if (stored === null) return {value: null, parsed: true, raw: null};
    try {
        return {value: JSON.parse(stored) as unknown, parsed: true, raw: null};
    } catch {
        return {value: null, parsed: false, raw: stored.slice(0, RAW_SAMPLE_MAX_CHARS)};
    }
}

function normalizeStatus(status: string): z.infer<typeof ToolCallStatusSchema> {
    const parsed = ToolCallStatusSchema.safeParse(status);
    return parsed.success ? parsed.data : 'unavailable';
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
            reject(signal.reason as Error);
            return;
        }
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = (): void => {
            clearTimeout(timer);
            reject(signal.reason as Error);
        };
        signal.addEventListener('abort', onAbort, {once: true});
    });
}
