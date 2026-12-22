import type {ResponseSchemaType} from '../../../../shared/schemas/response-schema';
import type {RunMode} from '../../../../shared/contracts/app.types';
import {getResponseContract, STRUCTURED_RESPONSE_DELIVERY_CONTRACT} from '../../../../shared/schemas/response-schema';
import {CONTAINER_MCP_SERVER_NAME} from '../executors/runtime/constants';

const CODEX_CLI_MCP_DISCOVERY_INSTRUCTIONS = [
  'MCP tool discovery:',
  `Sprout MCP tools use the server name "${CONTAINER_MCP_SERVER_NAME}" and may appear under the namespace "mcp__${CONTAINER_MCP_SERVER_NAME}".`,
  'MCP tools can be deferred and absent from the initial callable tool list.',
  `If a tool required for the task is not currently callable and tool_search is available, search using "${CONTAINER_MCP_SERVER_NAME}" plus the exact tool name, then call the exact function returned by discovery with its declared argument schema.`,
  'For tools from another MCP server, use that server name instead.',
  'Use an already callable tool directly; discovery is unnecessary in that case.',
  'Use tool_search for MCP tool discovery, never list_mcp_resources or list_mcp_resource_templates.',
  'Do not infer that a tool is unavailable merely because its definition was not included upfront. If discovery fails, report the actual discovery failure honestly; do not claim a tool call or action occurred.',
].join('\n');
export type LlmResponseContractSource =
  | 'explicit'
  | 'generated-schema'
  | 'default-conversation'
  | 'default-worker';
export type LlmInstructionBundle = {
  systemPrompt: string | null;
  responseContract: string;
  responseContractSource: LlmResponseContractSource;
  compiledInstructions: string;
};
export function resolveLlmInstructionBundle(input: {
  systemPrompt?: string | null;
  responseContract?: string | null;
  responseSchema?: Record<string, unknown> | null;
  responseSchemaType: ResponseSchemaType;
  runtime?: {provider?: string; mode: RunMode};
}): LlmInstructionBundle {
  const identity = normalizeOptionalInstruction(input.systemPrompt);
  const systemPrompt = input.runtime?.provider === 'codex' && input.runtime.mode === 'agent'
    ? [identity, CODEX_CLI_MCP_DISCOVERY_INSTRUCTIONS].filter((part) => part !== null).join('\n\n')
    : identity;
  const explicitResponseContract = normalizeOptionalInstruction(input.responseContract);
  const generatedSchemaContract = explicitResponseContract
    ? null
    : buildResponseSchemaContract(input.responseSchema);
  const responseContract = explicitResponseContract
    ?? generatedSchemaContract
    ?? getResponseContract(input.responseSchemaType);
  const responseContractSource: LlmResponseContractSource = explicitResponseContract
    ? 'explicit'
    : generatedSchemaContract
      ? 'generated-schema'
      : input.responseSchemaType === 'conversation'
        ? 'default-conversation'
        : 'default-worker';
  const responseContractBlock = `Response contract:\n${responseContract}`;
  return {
    systemPrompt,
    responseContract,
    responseContractSource,
    compiledInstructions: systemPrompt
      ? `${systemPrompt}\n\n${responseContractBlock}`
      : responseContractBlock,
  };
}
function normalizeOptionalInstruction(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : null;
}

function buildResponseSchemaContract(
  responseSchema: Record<string, unknown> | null | undefined,
): string | null {
  if (!responseSchema) return null;
  return [
    STRUCTURED_RESPONSE_DELIVERY_CONTRACT,
    'The object must match this JSON Schema:',
    stableJson(responseSchema),
  ].join('\n');
}

function stableJson(value: unknown): string {
  const normalized = normalizeJsonValue(value, new Set());
  return JSON.stringify(normalized);
}

function normalizeJsonValue(value: unknown, ancestors: Set<object>): unknown {
  if (
    value === null
    || typeof value === 'string'
    || typeof value === 'boolean'
  ) {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError('Response schema cannot contain non-finite numbers.');
    }
    return value;
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value)) {
      throw new TypeError('Response schema cannot contain cyclic values.');
    }
    const nestedAncestors = new Set(ancestors).add(value);
    return value.map((entry) => normalizeJsonValue(entry, nestedAncestors));
  }
  if (typeof value === 'object') {
    if (ancestors.has(value)) {
      throw new TypeError('Response schema cannot contain cyclic values.');
    }
    const nestedAncestors = new Set(ancestors).add(value);
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
        .map(([key, entry]) => [key, normalizeJsonValue(entry, nestedAncestors)]),
    );
  }
  throw new TypeError(`Response schema cannot contain values of type ${typeof value}.`);
}
