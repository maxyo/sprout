const EXTERNAL_MCP_RAW_RESULT = Symbol('externalMcpRawResult');
const EXTERNAL_MCP_RAW_ERROR = Symbol('externalMcpRawError');

export type ExternalMcpRawResult = Readonly<{
    rawResult: unknown;
    secrets: readonly string[];
}>;

export type ExternalMcpRawError = Readonly<{
    rawError: unknown;
    secrets: readonly string[];
}>;

type ExternalMcpResultCarrier = {
    [EXTERNAL_MCP_RAW_RESULT]?: ExternalMcpRawResult;
};

type ExternalMcpErrorCarrier = {
    [EXTERNAL_MCP_RAW_ERROR]?: ExternalMcpRawError;
};

export function attachExternalMcpRawResult(
    providerResult: unknown,
    rawResult: unknown,
    secrets: readonly string[],
): unknown {
    if (providerResult === null || typeof providerResult !== 'object') return providerResult;
    Object.defineProperty(providerResult, EXTERNAL_MCP_RAW_RESULT, {
        value: {rawResult, secrets: [...secrets]},
        configurable: false,
        enumerable: false,
        writable: false,
    });
    return providerResult;
}

export function extractExternalMcpRawResult(value: unknown): ExternalMcpRawResult | undefined {
    if (value === null || typeof value !== 'object') return undefined;
    return (value as ExternalMcpResultCarrier)[EXTERNAL_MCP_RAW_RESULT];
}

export function attachExternalMcpRawError(
    providerError: Error,
    rawError: unknown,
    secrets: readonly string[],
): Error {
    Object.defineProperty(providerError, EXTERNAL_MCP_RAW_ERROR, {
        value: {rawError, secrets: [...secrets]},
        configurable: false,
        enumerable: false,
        writable: false,
    });
    return providerError;
}

export function extractExternalMcpRawError(value: unknown): ExternalMcpRawError | undefined {
    if (value === null || typeof value !== 'object') return undefined;
    return (value as ExternalMcpErrorCarrier)[EXTERNAL_MCP_RAW_ERROR];
}
