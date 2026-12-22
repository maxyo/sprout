export type ExternalMcpFailureCode =
    | 'external_mcp_invalid_schema'
    | 'external_mcp_transport_failure';

abstract class ExternalMcpFailure extends Error {
    abstract readonly code: ExternalMcpFailureCode;

    protected constructor(message: string) {
        super(message);
        this.name = this.constructor.name;
    }
}

export class ExternalMcpInvalidSchemaError extends ExternalMcpFailure {
    readonly code = 'external_mcp_invalid_schema' as const;

    constructor(serverId: string, toolName: string) {
        super(`External MCP server "${serverId}" tool "${toolName}" supplied an invalid input schema.`);
    }
}

export class ExternalMcpTransportError extends ExternalMcpFailure {
    readonly code = 'external_mcp_transport_failure' as const;

    constructor(serverId: string, operation: 'discovery' | 'invocation') {
        super(`External MCP server "${serverId}" ${operation} failed.`);
    }
}
