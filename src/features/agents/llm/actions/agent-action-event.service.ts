import {Injectable, Logger, Optional} from '@nestjs/common';
import {InjectRepository} from '@nestjs/typeorm';
import {Repository} from 'typeorm';
import {
    AgentActionEventEntity,
    type AgentActionEventKind,
} from '../../../../platform/persistence/entities/agent-action-event.entity';
import type {RunTokenUsage} from '../../../../shared/contracts/app.types';
import type {LlmExecutionEvent} from '../executors/cli/stream-events';
import {CONTAINER_MCP_SERVER_NAME} from '../executors/runtime/constants';
import {redactWorkflowSensitive, redactWorkflowSensitiveString} from '../../../workflows/runtime/workflow-redaction';
import type {McpToolDefinition} from '../../../mcp/contracts/mcp-tool.types';
import {ToolRegistryService} from '../../../mcp/tools/tool-registry.service';
import {redactToolPayload} from '../../../mcp/tools/tool-redaction';
export type AgentActionEventRecordInput = {
    workflowRunId: string | null | undefined;
    runId: number | null;
    agentName: string;
    events: readonly LlmExecutionEvent[] | undefined;
    toolDefinitions?: readonly McpToolDefinition[];
    executionPhase?: string;
    rootWorkflowName?: string | null;
    executingWorkflowName?: string | null;
};
export type AgentActionEventListInput = {
    workflowRunId: string;
    agentRunId?: number;
    agentName?: string;
    kind?: AgentActionEventKind;
    limit?: number;
    offset?: number;
};
export type AgentActionEventListResult = {
    events: AgentActionEventSnapshot[];
    totalCount: number;
    limit: number;
    offset: number;
    hasNextPage: boolean;
};
export type AgentActionEventSnapshot = {
    id: number;
    workflowRunId: string;
    runId: number;
    agentName: string;
    provider: string | null;
    executionPhase: string;
    rootWorkflowName: string | null;
    executingWorkflowName: string | null;
    kind: AgentActionEventKind;
    sequence: number;
    toolKind: string | null;
    toolName: string | null;
    toolId: string | null;
    status: string | null;
    isError: boolean | null;
    exitCode: number | null;
    input: unknown;
    output: unknown;
    text: string | null;
    metadata: unknown;
    tokenUsage: RunTokenUsage | null;
    eventTimestamp: Date | null;
    createdAt: Date;
};
export type AgentActionEventKindCount = {
    kind: AgentActionEventKind;
    count: number;
};
const MAX_EVENT_BYTES = 65_536;
type ToolPayloadRedactionPolicy = Readonly<{
    inputRedaction: readonly string[];
    outputRedaction: readonly string[];
}>;
const EMPTY_TOOL_PAYLOAD_REDACTION_POLICY: ToolPayloadRedactionPolicy = Object.freeze({
    inputRedaction: Object.freeze([]),
    outputRedaction: Object.freeze([]),
});
@Injectable()
export class AgentActionEventService {
    private readonly logger = new Logger(AgentActionEventService.name);
    constructor(
        @InjectRepository(AgentActionEventEntity)
        private readonly events: Repository<AgentActionEventEntity>,
        @Optional()
        private readonly toolRegistry?: ToolRegistryService,
    ) {}
    async recordLlmEvents(input: AgentActionEventRecordInput): Promise<void> {
        const workflowRunId = normalizeString(input.workflowRunId);
        if (!workflowRunId || input.runId === null || !input.events || input.events.length === 0) return;
        const runId = input.runId;
        const agentName = normalizeString(input.agentName);
        if (!agentName) return;
        const mcpIdentityByToolId = new Map<string, {server: string; operation: string}>();
        const toolPolicyById = new Map<string, ToolPayloadRedactionPolicy>();
        const explicitTools = new Map(
            (input.toolDefinitions ?? []).map((tool) => [tool.name, tool]),
        );
        const rows = input.events
            .map((event, index) => {
                const enrichedEvent = pairPersistedMcpIdentity(event, mcpIdentityByToolId);
                const policy = this.resolveToolPolicy(enrichedEvent, explicitTools, toolPolicyById);
                return this.normalizeEvent(enrichedEvent, {
                    workflowRunId,
                    runId,
                    agentName,
                    sequence: index,
                    executionPhase: input.executionPhase,
                    rootWorkflowName: input.rootWorkflowName,
                    executingWorkflowName: input.executingWorkflowName,
                }, policy);
            })
            .filter((event): event is AgentActionEventEntity => event !== null);
        if (rows.length === 0) return;
        try {
            await this.events.save(rows);
        } catch (error) {
            this.logger.warn(
                `Failed to persist agent action events for workflowRunId="${workflowRunId}": `
                + redactWorkflowSensitiveString(toErrorMessage(error)),
            );
        }
    }
    async list(input: AgentActionEventListInput): Promise<AgentActionEventListResult> {
        const limit = clampInteger(input.limit ?? 100, 1, 200);
        const offset = clampInteger(input.offset ?? 0, 0, 100_000);
        const query = this.events.createQueryBuilder('event')
            .where('event.workflowRunId = :workflowRunId', {workflowRunId: input.workflowRunId});
        if (typeof input.agentRunId === 'number') {
            query.andWhere('event.runId = :runId', {runId: input.agentRunId});
        }
        const agentName = normalizeString(input.agentName);
        if (agentName) {
            query.andWhere('event.agentName = :agentName', {agentName});
        }
        if (input.kind) {
            query.andWhere('event.kind = :kind', {kind: input.kind});
        }
        const totalCount = await query.clone().getCount();
        const rows = await query
            .orderBy('event.createdAt', 'ASC')
            .addOrderBy('event.id', 'ASC')
            .skip(offset)
            .take(limit)
            .getMany();
        return {
            events: rows.map(snapshotFromEntity),
            totalCount,
            limit,
            offset,
            hasNextPage: offset + rows.length < totalCount,
        };
    }
    async countByKind(workflowRunId: string): Promise<AgentActionEventKindCount[]> {
        const rows = await this.events.createQueryBuilder('event')
            .select('event.kind', 'kind')
            .addSelect('COUNT(*)', 'count')
            .where('event.workflowRunId = :workflowRunId', {workflowRunId})
            .groupBy('event.kind')
            .getRawMany<{kind: AgentActionEventKind; count: string | number}>();
        return rows.map((row) => ({
            kind: row.kind,
            count: Number(row.count),
        }));
    }
    private normalizeEvent(
        event: LlmExecutionEvent,
        input: {workflowRunId: string; runId: number; agentName: string; sequence: number; executionPhase?: string; rootWorkflowName?: string | null; executingWorkflowName?: string | null},
        toolPolicy: ToolPayloadRedactionPolicy | null,
    ): AgentActionEventEntity | null {
        switch (event.kind) {
            case 'session_started':
                return this.createEvent(event.kind, event, input);
            case 'turn_started':
                return this.createEvent(event.kind, event, input);
            case 'turn_completed':
                return this.createEvent(event.kind, event, input, tokenUsageColumns(event.tokenUsage));
            case 'agent_message':
                return this.createEvent(event.kind, event, input, {
                    text: truncateText(redactWorkflowSensitiveString(event.text), MAX_EVENT_BYTES),
                });
            case 'tool_call_started':
                return this.createEvent(event.kind, event, input, {
                    toolKind: event.toolKind,
                    toolName: event.toolName,
                    toolId: event.toolId,
                    inputJson: serializeToolPayload(event.input, toolPolicy, 'request'),
                    metadataJson: serializeMcpIdentity(event.mcpIdentity),
                });
            case 'tool_call_completed':
                return this.createEvent(event.kind, event, input, {
                    toolKind: event.toolKind,
                    toolName: event.toolName,
                    toolId: event.toolId,
                    outputJson: serializeToolPayload(event.output, toolPolicy, 'response'),
                    exitCode: event.exitCode,
                    status: event.status,
                    isError: event.isError ?? null,
                    metadataJson: serializeMcpIdentity(event.mcpIdentity),
                });
            case 'tool_result':
                return this.createEvent(event.kind, event, input, {
                    toolId: event.toolId,
                    outputJson: serializeToolPayload(event.output, toolPolicy, 'response'),
                    isError: event.isError,
                    metadataJson: serializeMcpIdentity(event.mcpIdentity),
                });
            case 'result_envelope':
                return this.createEvent(event.kind, event, input, {
                    text: event.finalText ? truncateText(redactWorkflowSensitiveString(event.finalText), MAX_EVENT_BYTES) : null,
                    isError: event.isError,
                    ...tokenUsageColumns(event.tokenUsage),
                });
            default:
                return null;
        }
    }
    private resolveToolPolicy(
        event: LlmExecutionEvent,
        explicitTools: ReadonlyMap<string, McpToolDefinition>,
        policyByToolId: Map<string, ToolPayloadRedactionPolicy>,
    ): ToolPayloadRedactionPolicy | null {
        if (event.kind === 'tool_call_started') {
            const policy = this.resolveStartedToolPolicy(event, explicitTools);
            if (event.toolId) policyByToolId.set(event.toolId, policy);
            return policy;
        }
        if (event.kind === 'tool_call_completed') {
            const policy = this.resolveCompletedToolPolicy(event, explicitTools, policyByToolId);
            if (event.toolId) policyByToolId.delete(event.toolId);
            return policy;
        }
        if (event.kind !== 'tool_result') return null;
        const directPolicy = resolveDefinition(event, explicitTools, this.toolRegistry);
        const policy = directPolicy === null
            ? (event.toolId ? policyByToolId.get(event.toolId) : undefined)
            : toolPayloadRedactionPolicy(directPolicy);
        if (event.toolId) policyByToolId.delete(event.toolId);
        return policy ?? EMPTY_TOOL_PAYLOAD_REDACTION_POLICY;
    }
    private resolveStartedToolPolicy(
        event: Extract<LlmExecutionEvent, {kind: 'tool_call_started'}>,
        explicitTools: ReadonlyMap<string, McpToolDefinition>,
    ): ToolPayloadRedactionPolicy {
        if (event.toolKind === 'command_execution') return EMPTY_TOOL_PAYLOAD_REDACTION_POLICY;
        if (event.toolKind === 'unknown') return EMPTY_TOOL_PAYLOAD_REDACTION_POLICY;
        const definition = resolveDefinition(event, explicitTools, this.toolRegistry);
        if (definition !== null) return toolPayloadRedactionPolicy(definition);
        return EMPTY_TOOL_PAYLOAD_REDACTION_POLICY;
    }
    private resolveCompletedToolPolicy(
        event: Extract<LlmExecutionEvent, {kind: 'tool_call_completed'}>,
        explicitTools: ReadonlyMap<string, McpToolDefinition>,
        policyByToolId: ReadonlyMap<string, ToolPayloadRedactionPolicy>,
    ): ToolPayloadRedactionPolicy {
        if (event.toolKind === 'command_execution') return EMPTY_TOOL_PAYLOAD_REDACTION_POLICY;
        if (event.toolKind === 'unknown') return EMPTY_TOOL_PAYLOAD_REDACTION_POLICY;
        const definition = resolveDefinition(event, explicitTools, this.toolRegistry);
        if (definition !== null) return toolPayloadRedactionPolicy(definition);
        const paired = event.toolId ? policyByToolId.get(event.toolId) : undefined;
        if (paired !== undefined) return paired;
        return EMPTY_TOOL_PAYLOAD_REDACTION_POLICY;
    }
    private createEvent(
        kind: AgentActionEventKind,
        event: LlmExecutionEvent,
        input: {workflowRunId: string; runId: number; agentName: string; sequence: number; executionPhase?: string; rootWorkflowName?: string | null; executingWorkflowName?: string | null},
        fields: Partial<AgentActionEventEntity> = {},
    ): AgentActionEventEntity {
        return this.events.create({
            workflowRunId: input.workflowRunId,
            runId: input.runId,
            agentName: input.agentName,
            executionPhase: input.executionPhase ?? 'source',
            rootWorkflowName: input.rootWorkflowName ?? null,
            executingWorkflowName: input.executingWorkflowName ?? null,
            provider: event.provider,
            kind,
            sequence: input.sequence,
            toolKind: null,
            toolName: null,
            toolId: null,
            status: null,
            isError: null,
            exitCode: null,
            inputJson: null,
            outputJson: null,
            text: null,
            metadataJson: null,
            inputTokens: null,
            cachedInputTokens: null,
            outputTokens: null,
            eventTimestamp: parseTimestamp(event.timestamp),
            ...fields,
        });
    }
}
function resolveDefinition(
    event: Extract<LlmExecutionEvent, {
        kind: 'tool_call_started' | 'tool_call_completed' | 'tool_result';
    }>,
    explicitTools: ReadonlyMap<string, McpToolDefinition>,
    registry: ToolRegistryService | undefined,
): McpToolDefinition | null {
    if (
        event.mcpIdentity !== undefined
        && event.mcpIdentity !== null
        && event.mcpIdentity.server !== CONTAINER_MCP_SERVER_NAME
    ) {
        return null;
    }
    const names = event.mcpIdentity?.operation
        ? [event.mcpIdentity.operation]
        : ('toolName' in event ? [event.toolName] : []);
    for (const name of names) {
        const explicit = explicitTools.get(name);
        if (explicit !== undefined) return explicit;
        const registered = registry?.byName(name);
        if (registered !== undefined) return registered;
    }
    return null;
}
function snapshotFromEntity(row: AgentActionEventEntity): AgentActionEventSnapshot {
    return {
        id: row.id,
        workflowRunId: row.workflowRunId,
        runId: row.runId,
        agentName: row.agentName,
        provider: row.provider,
        executionPhase: row.executionPhase,
        rootWorkflowName: row.rootWorkflowName,
        executingWorkflowName: row.executingWorkflowName,
        kind: row.kind,
        sequence: row.sequence,
        toolKind: row.toolKind,
        toolName: row.toolName,
        toolId: row.toolId,
        status: row.status,
        isError: row.isError,
        exitCode: row.exitCode,
        input: decodeJson(row.inputJson),
        output: decodeJson(row.outputJson),
        text: row.text,
        metadata: decodeJson(row.metadataJson),
        tokenUsage: tokenUsageFromEntity(row),
        eventTimestamp: row.eventTimestamp,
        createdAt: row.createdAt,
    };
}
function serializeToolPayload(
    value: unknown,
    policy: ToolPayloadRedactionPolicy | null,
    direction: 'request' | 'response',
): string {
    if (policy === null) return serializeJson(value);
    const redactionPaths = direction === 'request'
        ? policy.inputRedaction
        : policy.outputRedaction;
    return serializeJson(toolPayloadValueForPersistence(value, redactionPaths));
}
function toolPayloadValueForPersistence(
    value: unknown,
    redactionPaths: readonly string[],
): unknown {
    if (typeof value !== 'string' || redactionPaths.length === 0) {
        return redactToolPayload(value, redactionPaths);
    }
    try {
        const parsed = JSON.parse(value) as unknown;
        return typeof parsed === 'object' && parsed !== null
            ? redactToolPayload(parsed, redactionPaths)
            : redactToolPayload(value, redactionPaths);
    } catch {
        return redactToolPayload(value, redactionPaths);
    }
}
function toolPayloadRedactionPolicy(tool: McpToolDefinition): ToolPayloadRedactionPolicy {
    return {
        inputRedaction: tool.redaction?.input ?? [],
        outputRedaction: tool.redaction?.output ?? [],
    };
}
function serializeJson(value: unknown): string {
    try {
        return truncateText(JSON.stringify(redactWorkflowSensitive(value)), MAX_EVENT_BYTES);
    } catch {
        return JSON.stringify({unserializable: true});
    }
}
function serializeMcpIdentity(identity: {server: string; operation: string} | null | undefined): string | null {
    return identity ? serializeJson(identity) : null;
}
function pairPersistedMcpIdentity(
    event: LlmExecutionEvent,
    identities: Map<string, {server: string; operation: string}>,
): LlmExecutionEvent {
    if (event.kind === 'tool_call_started' && event.toolId) {
        if (event.mcpIdentity) identities.set(event.toolId, event.mcpIdentity);
        else identities.delete(event.toolId);
        return event;
    }
    if (event.kind === 'tool_call_completed' && event.toolId) {
        identities.delete(event.toolId);
        return event;
    }
    if (event.kind !== 'tool_result' || !event.toolId) return event;
    const pairedIdentity = event.mcpIdentity ?? identities.get(event.toolId);
    identities.delete(event.toolId);
    return pairedIdentity && !event.mcpIdentity
        ? {...event, mcpIdentity: pairedIdentity}
        : event;
}
function decodeJson(value: string | null): unknown {
    if (value === null) return null;
    try {
        return JSON.parse(value) as unknown;
    } catch {
        return null;
    }
}
function tokenUsageColumns(tokenUsage: RunTokenUsage | null): Pick<AgentActionEventEntity, 'inputTokens' | 'cachedInputTokens' | 'outputTokens'> {
    return {
        inputTokens: tokenUsage?.inputTokens ?? null,
        cachedInputTokens: tokenUsage?.cachedInputTokens ?? null,
        outputTokens: tokenUsage?.outputTokens ?? null,
    };
}
function tokenUsageFromEntity(row: AgentActionEventEntity): RunTokenUsage | null {
    if (row.inputTokens === null && row.cachedInputTokens === null && row.outputTokens === null) return null;
    return {
        inputTokens: row.inputTokens,
        cachedInputTokens: row.cachedInputTokens,
        outputTokens: row.outputTokens,
    };
}
function truncateText(value: string, maxBytes: number): string {
    const buffer = Buffer.from(value, 'utf8');
    if (buffer.byteLength <= maxBytes) return value;
    return `${buffer.subarray(0, maxBytes).toString('utf8')}...[truncated ${buffer.byteLength - maxBytes}B]`;
}
function parseTimestamp(value: string | null): Date | null {
    if (!value) return null;
    const timestamp = Date.parse(value);
    return Number.isFinite(timestamp) ? new Date(timestamp) : null;
}
function normalizeString(value: string | null | undefined): string | null {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
}
function clampInteger(value: number, min: number, max: number): number {
    if (!Number.isFinite(value)) return min;
    return Math.min(max, Math.max(min, Math.trunc(value)));
}
function toErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
