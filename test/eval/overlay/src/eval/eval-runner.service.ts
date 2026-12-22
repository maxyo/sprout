import {Injectable, Logger} from '@nestjs/common';
import {z} from 'zod';
import {EvalAgentRunner, type EvalRunTokenUsage} from './eval-agent-runner';
import {ContinuationIdSchema} from '../features/agents/llm/continuations/continuation.contracts';
import {
    EvalApprovalScriptSchema as ApprovalScriptSchema,
    EvalApprovalScriptService,
} from './eval-approval.gateway';
import {EvalTraceRepository} from './eval-trace.repository';
import type {MemoryPreparationTrace} from '../features/agents/prompts/memory-context-block';
import {
    EvalCredentialReferenceFields,
    evalActualRuntimeModeMatchesRequest,
    type EvalRuntimeMode,
    validateEvalCredentialReferenceCompatibility,
} from './eval-request-contracts';

const EvalJudgeWorkspaceSchema = z.object({
    userId: z.string().min(1).max(256),
    workflowRunId: z.uuid(),
    workflowName: z.string().min(1).max(128),
    storage: z.object({
        name: z.string().trim().min(1).max(128),
        owner: z.object({
            kind: z.literal('workflow'),
            id: z.string().trim().min(1).max(255),
        }).strict(),
    }).strict(),
    path: z.string().min(1).max(512).refine(
        (value) => value === '.' || (
            !value.startsWith('/')
            && !value.includes('\\')
            && !value.includes('\0')
            && value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..')
        ),
        'must be "." or a normalized relative repository path',
    ),
}).strict().refine(
    (workspace) => workspace.storage.owner.kind === 'workflow'
        && workspace.storage.owner.id === workspace.workflowRunId,
    {
        message: 'judge storage must be owned by the exact workflow run',
        path: ['storage', 'owner'],
    },
);

/**
 * A case-declared principal. The `eval:` prefix is enforced here and again in every
 * eval-only read surface: it is what keeps this plumbing useless against real data.
 */
export const EvalPrincipalSchema = z.object({
    userId: z.string().trim().min(1).max(256)
        .regex(/^eval:/u, 'eval principals must be prefixed with "eval:"'),
    teamId: z.string().trim().min(1).max(256)
        .regex(/^eval(?::|$)/u, 'eval teams must be "eval" or prefixed with "eval:"')
        .optional(),
}).strict();

export const EvalRunRequestSchema = z.object({
    agentName: z.string().min(1),
    prompt: z.string().min(1),
    observedAt: z.iso.datetime({offset: true}).optional(),
    ...EvalCredentialReferenceFields,
    sourceContinuationId: ContinuationIdSchema.optional(),
    approvals: ApprovalScriptSchema.optional(),
    workspace: EvalJudgeWorkspaceSchema.optional(),
    principal: EvalPrincipalSchema.optional(),
    sessionKey: z.string().regex(/^s[0-9]{1,3}$/u, 'session keys look like s0, s1, s2')
        .optional(),
}).strict().superRefine(validateEvalCredentialReferenceCompatibility);

export type EvalRunRequest = z.infer<typeof EvalRunRequestSchema>;

export type EvalRunResponse = {
    success: boolean;
    result: string;
    continuationId: string | null;
    runId: number | null;
    tokenUsage: EvalRunTokenUsage | null;
    requestedRuntimeMode: EvalRuntimeMode;
    actualRuntimeMode: 'direct' | 'agent' | null;
    memoryPreparation: MemoryPreparationTrace;
};

@Injectable()
export class EvalRunnerService {
    private readonly logger = new Logger(EvalRunnerService.name);

    constructor(
        private readonly runner: EvalAgentRunner,
        private readonly approvalScripts: EvalApprovalScriptService,
        private readonly traces: EvalTraceRepository,
    ) {}

    async run(request: EvalRunRequest, signal?: AbortSignal): Promise<EvalRunResponse> {
        this.logger.log(`eval run agent="${request.agentName}" provider=${request.provider}`);
        if (request.workspace !== undefined && request.agentName !== 'eval-judge') {
            throw new Error('Eval workspace mounts are restricted to eval-judge.');
        }
        const approvalScriptId = request.approvals
            ? this.approvalScripts.register({
                default: request.approvals.default,
                sequence: request.approvals.sequence,
            })
            : null;
        const result = await this.runner.runEval({
            agentName: request.agentName,
            prompt: request.prompt,
            observedAt: request.observedAt,
            provider: request.provider,
            credentialKind: request.credentialKind,
            runtimeMode: request.runtimeMode,
            sourceContinuationId: request.sourceContinuationId ?? null,
            approvalScriptId,
            workspace: request.workspace,
            ...(request.principal === undefined ? {} : {
                userId: request.principal.userId,
                ...(request.principal.teamId === undefined
                    ? {}
                    : {teamId: request.principal.teamId}),
            }),
            ...(request.sessionKey === undefined ? {} : {sessionKey: request.sessionKey}),
            signal,
        });
        const trace = result.runId === null
            ? null
            : await this.traces.getTrace(result.runId);
        const actualRuntimeMode = trace?.run.mode ?? null;
        if (
            (result.runId !== null || result.success)
            && !evalActualRuntimeModeMatchesRequest(request.runtimeMode, actualRuntimeMode)
        ) {
            throw new Error(
                `Eval requested runtimeMode=${request.runtimeMode} but run ${result.runId ?? '(none)'} `
                + `persisted actualRuntimeMode=${actualRuntimeMode ?? '(missing)'}.`,
            );
        }
        return {
            // `runEval` already collapses the run status into this boolean; there is no
            // `status` on its return type, and reading one never compiled.
            success: result.success,
            result: result.result,
            continuationId: result.continuationId,
            runId: result.runId,
            tokenUsage: result.tokenUsage,
            requestedRuntimeMode: request.runtimeMode,
            actualRuntimeMode,
            memoryPreparation: result.memoryPreparation,
        };
    }
}
