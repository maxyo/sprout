import {redactToolPayload} from '@sprout/sdk';
import {redactWorkflowSensitive} from '../../runtime/workflow-redaction';

export function workflowActionApprovalPreview(actions: readonly {
    operation: string;
    requestBytes: Uint8Array;
    inputRedaction?: readonly string[];
}[]) {
    const budget = Math.max(64, Math.floor(6_000 / Math.max(1, actions.length)));
    return {
        actions: actions.map(({operation, requestBytes, inputRedaction}) => {
            const text = Buffer.from(requestBytes).toString('utf8');
            let request: unknown = text;
            try {
                request = JSON.parse(text) as unknown;
            } catch {
                // Built-in actions may use a non-JSON request representation.
            }
            const redacted = redactWorkflowSensitive(redactToolPayload(request, inputRedaction));
            const serialized = JSON.stringify(redacted);
            if (serialized.length <= budget) return {operation, request: redacted};
            return {
                operation,
                requestPreview: serialized.slice(0, budget),
                previewTruncated: true,
                note: 'Preview truncated. Inspect the full step input in the workflow run before approving.',
            };
        }),
    };
}
