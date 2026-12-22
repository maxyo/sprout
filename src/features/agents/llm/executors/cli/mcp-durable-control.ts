import type {McpSocketHandler} from '../../../../mcp/contracts/mcp-tool.types';
import type {WorkflowDurableActionOutcomeError} from '../../../../workflows/runtime/workflow-recovery-required.error';

export class CliMcpDurableControl {
    private readonly controller = new AbortController();
    private active = true;
    private error: WorkflowDurableActionOutcomeError | null = null;
    private listener: ((error: WorkflowDurableActionOutcomeError) => void) | null = null;

    wrap(handler: McpSocketHandler): McpSocketHandler {
        return (socket) => handler(socket, {
            signal: this.controller.signal,
            onDurableActionOutcome: (error) => {
                if (!this.active || this.error !== null) return;
                this.error = error;
                this.listener?.(error);
                this.controller.abort(error);
            },
        });
    }

    observe(listener: (error: WorkflowDurableActionOutcomeError) => void): void {
        if (!this.active) return;
        this.listener = listener;
        if (this.error !== null) listener(this.error);
    }

    close(): void {
        this.active = false;
        this.listener = null;
        this.controller.abort(new Error('CLI MCP invocation closed.'));
    }
}
