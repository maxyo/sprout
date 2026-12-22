import type {LlmRunContext} from '../../contracts/executor.types';
import type {McpToolContext} from '../../../../mcp/contracts/mcp-tool.types';
import {appendAgentRunEvidence, reviewConfirmationEvidence} from '../../../runtime/agent-run-evidence';
import {
    parseConversationResult,
    parseWorkerResult,
    type ResponseSchemaType,
} from '../../../../../shared/schemas/response-schema';
import {validateJsonValueAgainstSchema} from '../../../../../shared/schemas/agent-response.schemas';
export const SCHEMA_RETRY_LIMIT = 2;
export function validateEnvelopeText(schemaType: ResponseSchemaType, candidate: string): string | null {
    return normalizeEnvelopeText(schemaType, candidate).error;
}
export function normalizeEnvelopeText(schemaType: ResponseSchemaType, candidate: string): {
    text: string | null;
    error: string | null;
} {
    const parsed = parseStructuredJsonCandidate(candidate);
    if (parsed.error) return {text: null, error: parsed.error};
    try {
        if (schemaType === 'conversation') {
            parseConversationResult(parsed.value);
        } else {
            parseWorkerResult(parsed.value);
        }
        return {text: parsed.text, error: null};
    } catch (error) {
        return {text: null, error: error instanceof Error ? error.message : String(error)};
    }
}
export function validateCustomResponseText(candidate: string, schema: Record<string, unknown> | undefined): string | null {
    return normalizeCustomResponseText(candidate, schema).error;
}
export function normalizeCustomResponseText(candidate: string, schema: Record<string, unknown> | undefined): {
    text: string | null;
    error: string | null;
} {
    const parsed = parseStrictStructuredJsonCandidate(candidate);
    if (parsed.error) return {text: null, error: parsed.error};
    if (parsed.value === null || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
        return {text: null, error: 'response must be a JSON object'};
    }
    if (!schema) return {text: parsed.text, error: null};
    const validationError = validateJsonValueAgainstSchema(parsed.value, schema);
    return validationError === null
        ? {text: parsed.text, error: null}
        : {text: null, error: validationError};
}
function parseStrictStructuredJsonCandidate(candidate: string): {
    value: unknown;
    text: string;
    error: string | null;
} {
    const trimmed = candidate.trim();
    if (!trimmed) return {value: null, text: '', error: 'empty response'};
    try {
        return {value: JSON.parse(trimmed) as unknown, text: trimmed, error: null};
    } catch (error) {
        return {
            value: null,
            text: '',
            error: `not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
        };
    }
}
function parseStructuredJsonCandidate(candidate: string): {
    value: unknown;
    text: string;
    error: string | null;
} {
    const trimmed = candidate.trim();
    if (!trimmed) return {value: null, text: '', error: 'empty response'};
    try {
        return {value: JSON.parse(trimmed) as unknown, text: trimmed, error: null};
    } catch (strictError) {
        const extracted = extractFirstJsonValueText(trimmed);
        if (extracted === null) {
            return {
                value: null,
                text: '',
                error: `not valid JSON: ${strictError instanceof Error ? strictError.message : String(strictError)}`,
            };
        }
        try {
            const parsed = JSON.parse(extracted) as unknown;
            return {value: parsed, text: JSON.stringify(parsed), error: null};
        } catch (extractError) {
            return {
                value: null,
                text: '',
                error: `not valid JSON: ${extractError instanceof Error ? extractError.message : String(extractError)}`,
            };
        }
    }
}
function extractFirstJsonValueText(text: string): string | null {
    const start = findFirstJsonStart(text);
    if (start < 0) return null;
    const opener = text[start];
    const closer = opener === '{' ? '}' : ']';
    const stack: string[] = [];
    let inString = false;
    let escaping = false;
    for (let index = start; index < text.length; index += 1) {
        const char = text[index];
        if (inString) {
            if (escaping) {
                escaping = false;
            } else if (char === '\\') {
                escaping = true;
            } else if (char === '"') {
                inString = false;
            }
            continue;
        }
        if (char === '"') {
            inString = true;
            continue;
        }
        if (char === '{' || char === '[') {
            stack.push(char === '{' ? '}' : ']');
            continue;
        }
        if (char !== '}' && char !== ']') continue;
        if (stack.pop() !== char) return null;
        if (stack.length === 0) {
            return char === closer ? text.slice(start, index + 1) : null;
        }
    }
    return null;
}
function findFirstJsonStart(text: string): number {
    const objectStart = text.indexOf('{');
    const arrayStart = text.indexOf('[');
    if (objectStart < 0) return arrayStart;
    if (arrayStart < 0) return objectStart;
    return Math.min(objectStart, arrayStart);
}
export function toMcpToolContext(context: LlmRunContext): McpToolContext {
    const chat = context.chatChannel && context.slackChannelId
        ? {
            channel: context.chatChannel,
            channelId: context.slackChannelId,
            threadId: context.slackThreadTs ?? null,
            externalUserId: context.chatExternalUserId ?? context.slackUserId ?? null,
            tenantId: context.slackTeamId ?? null,
            isDirectMessage: context.chatIsDirectMessage ?? false,
        }
        : undefined;
    return {
        origin: {kind: 'agent', agentName: context.agent},
        agentName: context.agent,
        signal: context.signal,
        scopeId: context.scopeId,
        scopeSource: context.scopeSource,
        userId: context.userId ?? context.slackUserId,
        chat,
        channelId: context.slackChannelId,
        threadTs: context.slackThreadTs,
        teamId: context.teamId ?? undefined,
        parentRunId: context.parentRunId ?? null,
        memoryEvidenceRegistry: context.parentRunId == null ? context.memoryEvidenceRegistry
            : appendAgentRunEvidence(context.memoryEvidenceRegistry, {
                runId: context.parentRunId, agentName: context.agent, model: context.model ?? 'unknown',
            }),
        memoryReviewConfirmations: reviewConfirmationEvidence(
            context.memoryEvidenceRegistry,
        ),
        workflowRun: context.mcpWorkflowRun,
        workflowName: context.mcpWorkflowName,
        ...(context.mcpToolMode === undefined ? {} : {toolMode: context.mcpToolMode}),
        ...(context.mcpDelegates === undefined ? {} : {delegates: context.mcpDelegates}),
        credentials: context.mcpIntegrationCredentials,
    };
}
