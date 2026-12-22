export type EvalContinuationRequest =
    | {kind: 'disabled'}
    | {kind: 'fresh'; policy: 'required'}
    | {kind: 'branch'; sourceContinuationId: string; policy: 'required'};

export function buildEvalContinuationRequest(
    agentName: string,
    sourceContinuationId: string | null,
): EvalContinuationRequest {
    if (sourceContinuationId !== null) {
        return {
            kind: 'branch',
            sourceContinuationId,
            policy: 'required',
        };
    }
    if (agentName === 'eval-judge') {
        return {kind: 'disabled'};
    }
    return {kind: 'fresh', policy: 'required'};
}
