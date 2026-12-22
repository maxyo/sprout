import {integrationInvocationContext, mcpInvocationAttribution, type InvocationAttribution} from '../../integrations/audit/integration-invocation-context';
import type {IntegrationInvocationService} from '../../integrations/audit/integration-invocation.service';
import type {MemoryHistoryService} from '../../memory/history/memory-history.service';
import type {Logger} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import type {
    ApprovalLevel,
    McpAgentConfig,
    McpToolArgRule,
    McpToolContext,
    McpToolDefinition,
    McpRuntimeToolBudgetHooks,
    ToolApproval,
    ToolApprovalFloor,
} from '../contracts/mcp-tool.types';
import type {McpApprovalService} from '../approvals/mcp-approval.service';
import type {AgentMetricsService} from '../../../platform/metrics/agent-metrics.service';
import type {ToolCallLogService} from '../../../platform/persistence/tool-call-log.service';
import type {ToolCallLogStatus} from '../../../platform/persistence/repositories/tool-call-log.repository';
import {userContext} from '../../identity/auth/user-context';
import {errorType, extractErrorMessage} from '../../../shared/utils/error-format';
import {normalizeRepository} from '../../../shared/utils/repository-normalizer';
import {
    REDACTED_VALUE,
    isSensitiveToolPayloadKey,
    redactToolPayload,
} from '../tools/tool-redaction';
import {asRecord, toStringValue} from '../../../shared/utils/unknown.utils';
import {
    requiresApprovalForAction,
    type ApprovalPolicyConfig,
} from '../../approvals/approval-policy';
import type {TeamModulePolicyService} from '../../modules';
import {evaluateToolModuleAccess} from './mcp-tool-module-policy';
import {
    WorkflowDurableActionOutcomeError,
    WorkflowRecoveryRequiredError,
    WorkflowSuspendedError,
} from '../../workflows/runtime/workflow-recovery-required.error';
import type {BoundIntegrationCredentials} from '../../identity/auth/user-context';
import type {
    PackageMcpMutationDispatcher,
} from './package-mcp-mutation-dispatcher.service';
import {createAuditErrorMetadata} from '../../../platform/persistence/audit-error-metadata';
import type {
    LlmRawTraceEventService,
    LlmRawTraceJsonValue,
} from '../../agents/llm/raw-trace';
import {
    extractExternalMcpRawError,
    extractExternalMcpRawResult,
} from '../external/external-mcp-result-carrier';
import {isWorkflowCommunicationTool} from '../contracts/workflow-communication-tools';
import {isReadOnlyModeTool} from '../tools/tool-mode';
import {readToolTurnDirective, type ToolTurnDirective} from './tool-turn-directive';
import {toolSupportsSurface} from '../tools/tool-surfaces';

export type ToolCallLogConfig = {
    logToolCalls: boolean;
    maxBytes: number;
    service: ToolCallLogService;
};

export type ToolDispatchDeps = {
    logger: Logger;
    approvalService: McpApprovalService;
    metrics: AgentMetricsService;
    resolveTeamId: (context: McpToolContext) => Promise<string | null>;
    toolResultMaxBytes: number;
    callLog: ToolCallLogConfig;
    approvalPolicy: ApprovalPolicyConfig;
    modules: TeamModulePolicyService;
    rawTraceEvents: LlmRawTraceEventService;
    runtimeToolBudget?: McpRuntimeToolBudgetHooks;
    boundIntegrationCredentials?: BoundIntegrationCredentials;
    packageMutationDispatcher?: PackageMcpMutationDispatcher;
    integrationInvocations?: IntegrationInvocationService;
    memoryHistory?: MemoryHistoryService;
};

export type ToolDispatchResult = {
    content: string;
    isError: boolean;
    denied?: boolean;
    status: ToolCallLogStatus;
    executionMetadata?: ToolExecutionMetadata;
    turnDirective?: ToolTurnDirective;
};

type RawTraceValue = Readonly<{
    value: unknown;
}>;

type RawTraceResult = RawTraceValue & Readonly<{
    captureAvailability?: 'complete' | 'unavailable';
    captureReason?: string | null;
}>;

export type ToolSideEffectRisk = 'read_only' | 'mutating' | 'unknown';

export type ToolExecutionMetadata = {
    sideEffectRisk: ToolSideEffectRisk;
};

export type ToolApprovalOverride = ApprovalLevel | 'none';

const TOOL_RESULT_TOO_LARGE_ERROR_TYPE = 'ToolResultTooLarge';
const REDACTED_TOOL_FAILURE_ERROR_TYPE = 'ToolCallFailed';
const TOOL_RESULT_EXACT_OVERSIZE_WINDOW_BYTES = 64 * 1024;

export async function dispatchTool(params: {
    agentName: string;
    config: McpAgentConfig;
    toolName: string;
    args: unknown;
    context: McpToolContext;
    deps: ToolDispatchDeps;
    approvalOverride?: ToolApprovalOverride;
}): Promise<ToolDispatchResult> {
    const {agentName, config, toolName, args, context, deps, approvalOverride} = params;
    const tool: McpToolDefinition | undefined = config.tools.find((candidate) => (
        candidate.name === toolName
    ));
    const handlerContext = config.workflowCatalog
        ? {...context, workflowCatalog: config.workflowCatalog}
        : context;
    let effectiveArgs = args;
    let workflowRisk: ToolSideEffectRisk = 'unknown';
    let handlerStarted = false;
    let rawHandlerResult: RawTraceResult | null = null;
    const startedAt = Date.now();
    const rawTrace = createRawToolTraceRecorder({
        agentName,
        toolName,
        modelArgs: args,
        context,
        deps,
        effectiveArgs: () => effectiveArgs,
    });
    const teamIdPromise = context.teamId
        ? Promise.resolve(context.teamId)
        : deps.resolveTeamId(handlerContext).catch((error: unknown) => {
            deps.logger.warn(
                `[${agentName}] Failed to resolve metrics team for tool ${toolName}: ${extractErrorMessage(error)}`,
            );
            return null;
        });

    const persist = async (
        status: ToolCallLogStatus,
        response: unknown,
        errorType?: string,
        serializedResponse?: string,
        failure?: unknown,
    ): Promise<void> => {
        const workflowRunId = context.workflowRun?.rootWorkflowRunId
            ?? context.workflowRun?.id
            ?? null;
        const requiresAudit = (
            context.parentRunId !== null
            && context.parentRunId !== undefined
        ) || workflowRunId !== null;
        if (!deps.callLog.logToolCalls && !requiresAudit) return;
        const failed = status !== 'success';
        const persistedErrorMessage = failed && failure === undefined
            ? toolErrorMessage(response)
            : null;
        await deps.callLog.service.record({
            runId: context.parentRunId ?? null,
            workflowRunId,
            executionPhase: context.workflowRun?.executionPhase ?? 'source',
            rootWorkflowName: context.workflowRun?.rootWorkflowName ?? context.workflowRun?.workflowName ?? null,
            executingWorkflowName: context.workflowRun?.executingWorkflowName ?? context.workflowRun?.workflowName ?? null,
            agentName,
            toolName,
            params: stringifyForLog(
                redactToolPayload(effectiveArgs, tool?.redaction?.input ?? []),
                deps.callLog.maxBytes,
            ),
            response: stringifyForLog(
                redactToolPayload(
                    response !== null && (typeof response === 'object' || typeof response === 'function')
                        ? serializedResponse ?? response
                        : response,
                    tool?.redaction?.output ?? [],
                ),
                deps.callLog.maxBytes,
            ),
            status,
            errorType: errorType ?? null,
            failure: failed
                ? createAuditErrorMetadata(failure ?? response, {
                    ...(errorType !== undefined
                        ? {code: errorType}
                        : {}),
                    ...(persistedErrorMessage === null
                        ? {}
                        : {message: persistedErrorMessage}),
                    fallbackCode: 'tool_call_failed',
                    fallbackMessage: 'Tool call failed.',
                })
                : null,
            durationMs: Date.now() - startedAt,
        });
    };

    const recordToolCall = async (
        status: ToolCallLogStatus,
        response: unknown,
        errorType?: string,
        serializedResponse?: string,
        failure?: unknown,
    ): Promise<void> => {
        deps.metrics.recordToolCall({
            agentName,
            toolName,
            status,
            teamId: await teamIdPromise,
            slackTeamId: context.chat?.tenantId ?? undefined,
            errorType,
        });
        if (context.workflowRun?.id) {
            deps.metrics.recordWorkflowOperational(
                'workflow.tool.call',
                context.workflowRun.rootWorkflowName ?? context.workflowRun.workflowName,
                {
                    execution_phase: context.workflowRun.executionPhase ?? 'source',
                    status,
                    risk: workflowRisk,
                },
                1,
                {workflowSource: context.workflowRun.rootWorkflowSource},
            );
        }
        await persist(status, response, errorType, serializedResponse, failure);
    };

    const finishDispatch = async (input: {
        status: ToolCallLogStatus;
        response: unknown;
        isError: boolean;
        operationCompleted: boolean | null;
        errorType?: string;
        denied?: boolean;
        executionMetadata?: ToolExecutionMetadata;
        redactOutput?: boolean;
        bounded?: BoundedToolResponse;
        failure?: unknown;
        rawResult?: RawTraceResult;
        rawError?: RawTraceValue;
        turnDirective?: ToolTurnDirective;
    }): Promise<ToolDispatchResult> => {
        const bounded = input.bounded ?? boundToolResponse(
            input.response,
            deps.toolResultMaxBytes,
            input.operationCompleted,
            input.redactOutput && tool ? toolResponseRedactionPaths(tool) : [],
        );
        const dispatchContent = bounded.serializedResponse;
        if (!input.isError && toolName.startsWith('memory_') && deps.memoryHistory) {
            await deps.memoryHistory.recordToolDelivery(context, toolName, dispatchContent,
                context.idempotencyKey ?? context.actionInstanceId ?? randomUUID());
        }
        await rawTrace.recordTerminal({
            kind: input.isError ? 'tool_error' : 'tool_response',
            rawResult: input.rawResult === undefined
                ? input.response
                : input.rawResult.value,
            rawCaptureAvailability: input.rawResult?.captureAvailability ?? 'complete',
            rawCaptureReason: input.rawResult?.captureReason ?? null,
            ...(input.rawError === undefined ? {} : {rawError: input.rawError}),
            content: dispatchContent,
            status: input.status,
            operationCompleted: input.operationCompleted,
        });
        await recordToolCall(
            input.status,
            bounded.limitExceeded ? bounded.response : input.response,
            bounded.limitExceeded ? TOOL_RESULT_TOO_LARGE_ERROR_TYPE : input.errorType,
            undefined,
            bounded.limitExceeded ? undefined : input.failure,
        );
        return {
            content: dispatchContent,
            isError: input.isError,
            ...(input.denied ? {denied: true} : {}),
            status: input.status,
            ...(input.executionMetadata === undefined
                ? {}
                : {executionMetadata: input.executionMetadata}),
            ...(input.turnDirective === undefined ? {} : {turnDirective: input.turnDirective}),
        };
    };

    if (!tool) {
        deps.logger.warn(`[${agentName}] Blocked call to unknown tool "${toolName}"`);
        const response = {error: `Tool "${toolName}" not available.`};
        return finishDispatch({
            status: 'unavailable',
            response,
            isError: true,
            operationCompleted: false,
            errorType: 'UnknownTool',
        });
    }
    if (!toolSupportsSurface(tool, 'agent')) {
        deps.logger.warn(`[${agentName}] Blocked non-agent tool "${toolName}"`);
        return finishDispatch({
            status: 'unavailable',
            response: {error: `Tool "${toolName}" not available.`},
            isError: true,
            operationCompleted: false,
            errorType: 'ToolSurfaceUnavailable',
        });
    }
    workflowRisk = buildToolExecutionMetadata(tool, undefined, approvalOverride).sideEffectRisk;

    const policy = config.toolPolicies?.find((item) => item.name === toolName);
    const grant = config.toolGrants?.find((item) => item.name === toolName);
    const agentApprovalOverride = config.approvalOverrides?.[toolName];
    const skipToolApproval = grant?.approval === 'none';
    if (tool.module) {
        const moduleDecision = evaluateToolModuleAccess({
            tool,
            modules: deps.modules,
            teamId: context.teamId ?? null,
            approvalOverride,
            skipToolApproval,
        });
        if (!moduleDecision.ok) {
            const response = {error: moduleDecision.message};
            return await finishDispatch({
                status: 'unavailable',
                response,
                isError: true,
                operationCompleted: false,
                errorType: `ModuleAccessDenied:${moduleDecision.code}`,
            });
        }
    }
    const effectiveHandlerContext = handlerContext;
    if (grant) {
        const locked = applyLockedArgs(effectiveArgs, grant.lockedArgs);
        if (!locked.ok) {
            const response = {error: locked.error};
            return finishDispatch({
                status: 'failure',
                response,
                isError: true,
                operationCompleted: false,
                errorType: 'WorkflowToolGrantViolation',
            });
        }
        const forbidden = rejectForbiddenArgs(locked.args, grant.forbiddenArgs ?? {});
        if (!forbidden.ok) {
            const response = {error: forbidden.error};
            return finishDispatch({
                status: 'failure',
                response,
                isError: true,
                operationCompleted: false,
                errorType: 'WorkflowToolGrantViolation',
            });
        }
        effectiveArgs = locked.args;
    }
    if (policy) {
        const policyResult = applyToolArgPolicies(effectiveArgs, policy.args, context);
        if (!policyResult.ok) {
            const response = {error: policyResult.error};
            return await finishDispatch({
                status: 'failure',
                response,
                isError: true,
                operationCompleted: false,
                errorType: 'ToolArgPolicyViolation',
            });
        }
        const locked = validateLockedArgs(policyResult.args, grant?.lockedArgs ?? {});
        if (!locked.ok) {
            const response = {error: locked.error};
            return await finishDispatch({
                status: 'failure',
                response,
                isError: true,
                operationCompleted: false,
                errorType: 'ToolArgPolicyViolation',
            });
        }
        effectiveArgs = policyResult.args;
    }

    const rootWorkflowSource = handlerContext.workflowRun?.rootWorkflowSource;
    const isDurableWorkflowRuntimeTool = rootWorkflowSource === 'catalog-v1'
        || rootWorkflowSource === 'dynamic-v1';
    if (isDurableWorkflowRuntimeTool && deps.runtimeToolBudget === undefined) {
        const error = new Error('Durable workflow tool dispatch has no runtime budget.');
        await rawTrace.recordThrown(error, false);
        throw error;
    }
    const isPackageMutationTool = toolEffect(tool) === 'mutation'
        && tool.packageRuntime?.mutation !== undefined;
    const isWorkflowBoundPackageMutation = isPackageMutationTool
        && isDurableWorkflowRuntimeTool;
    const isWorkflowCommunicationMutation = isWorkflowCommunicationTool(toolName)
        && handlerContext.workflowRun?.communication !== undefined;
    const isReadOnlyModeGrant = handlerContext.toolMode === 'read_only'
        && isReadOnlyModeTool(toolName);
    if (
        isDurableWorkflowRuntimeTool
        && toolEffect(tool) !== 'read'
        && !isPackageMutationTool
        && !isWorkflowCommunicationMutation
        && !isReadOnlyModeGrant
    ) {
        const error = new Error(
            `Durable workflow tool "${toolName}" is not explicitly read-only; `
            + 'mutations require actionSet.',
        );
        await rawTrace.recordThrown(error, false);
        throw error;
    }
    const inheritedLaunchApproval = skipToolApproval || approvalOverride === 'none';
    const runtimeBypassValid = isDurableWorkflowRuntimeTool
        && deps.runtimeToolBudget !== undefined;
    if (inheritedLaunchApproval && !runtimeBypassValid) {
        const executionMetadata = buildToolExecutionMetadata(tool, undefined, approvalOverride);
        workflowRisk = executionMetadata.sideEffectRisk;
        const response = {
            error: 'Workflow tool approval bypass requires durable runtime admission and a runtime budget.',
        };
        return await finishDispatch({
            status: 'failure',
            response,
            isError: true,
            operationCompleted: false,
            errorType: 'WorkflowToolGrantViolation',
            executionMetadata,
        });
    }

    await rawTrace.recordRequest();

    const approvalArgs = redactToolPayload(effectiveArgs, tool.redaction?.input);
    const paramsSummary = summarizeParams(approvalArgs);
    deps.logger.log(`[${agentName}] Tool call: ${toolName}(${paramsSummary})`);

    const resolveDeclaredApproval = () => userContext.run(
        {
            userId: handlerContext.userId ?? null,
            credentials: handlerContext.credentials,
            workflowName: handlerContext.workflowRun?.workflowName ?? handlerContext.workflowName ?? null,
            ...(deps.boundIntegrationCredentials === undefined
                ? {}
                : {boundIntegrationCredentials: deps.boundIntegrationCredentials}),
        },
        () => resolveToolApproval(tool.approval, effectiveArgs, handlerContext),
    );
    let declaredApproval: ApprovalLevel | undefined;
    let executionMetadata: ToolExecutionMetadata;
    let effectiveApproval: ApprovalLevel | undefined;
    const invocationAttribution: InvocationAttribution = {...mcpInvocationAttribution(context), agentName, teamId: await teamIdPromise};
    try {
        declaredApproval = await resolveDeclaredApproval();
        effectiveApproval = inheritedLaunchApproval && !(tool.packageRuntime !== undefined && declaredApproval !== undefined)
            ? undefined
            : highestApproval(
                tool.approvalFloor,
                declaredApproval,
                approvalOverride === 'none' ? undefined : approvalOverride,
                agentApprovalOverride,
            );
        invocationAttribution.approvalMode = inheritedLaunchApproval ? 'inherited' : 'not_required';
        invocationAttribution.approvalGrantId = context.approvalId ?? null;
        const approvalDecision = requiresApprovalForAction(deps.approvalPolicy, effectiveApproval);
        deps.logger.log(
            `[${agentName}] Approval policy tool=${toolName} mode=${approvalDecision.mode} `
            + `actionLevel=${approvalDecision.actionLevel} requiresApproval=${String(approvalDecision.requiresApproval)} `
            + `reason="${approvalDecision.reason}"`,
        );
        executionMetadata = buildToolExecutionMetadata(tool, effectiveApproval, approvalOverride);
        workflowRisk = executionMetadata.sideEffectRisk;
        const capabilityEnvelope = {
            toolName,
            module: tool.module ?? null,
            annotations: tool.annotations ?? null,
            approvalOverride: approvalOverride ?? null,
            workflowGrant: grant ?? null,
        };
        if (effectiveApproval && !isWorkflowBoundPackageMutation) {
            const decision = await deps.approvalService.requestApproval({
                toolName,
                args: effectiveArgs,
                displayArgs: approvalArgs,
                level: effectiveApproval,
                context: handlerContext,
                policy: deps.approvalPolicy,
                capabilityEnvelope,
            });
            if (decision.action === 'denied') {
                deps.logger.log(`[${agentName}] Tool ${toolName} → denied by user`);
                const response = {
                    error: 'Пользователь отклонил выполнение инструмента.',
                    denied: true,
                    approvalOutcome: decision.reason ?? 'approval_rejected',
                };
                return await finishDispatch({
                    status: 'denied',
                    response,
                    isError: true,
                    denied: true,
                    operationCompleted: false,
                    executionMetadata,
                });
            }
            if (decision.action === 'commented') {
                deps.logger.log(`[${agentName}] Tool ${toolName} → user comment: ${decision.comment}`);
                const response = {
                    error: `Пользователь отклонил выполнение и оставил комментарий: ${decision.comment}`,
                    userComment: decision.comment,
                    denied: true,
                    approvalOutcome: 'commented',
                };
                return await finishDispatch({
                    status: 'commented',
                    response,
                    isError: true,
                    denied: true,
                    operationCompleted: false,
                    executionMetadata,
                });
            }
            invocationAttribution.approvalGrantId = decision.grantId ?? null;
            invocationAttribution.approvalMode = decision.grantId ? 'human' : 'unavailable';
            deps.logger.log(`[${agentName}] Tool ${toolName} → approved`);
        }
    } catch (error) {
        await rawTrace.recordThrown(error, false);
        throw error;
    }

    let runtimeBudgetReservationId: string | null = null;
    const recordBudgetFailure = (operation: string, error: unknown): void => {
        deps.logger.warn(
            `[${agentName}] Failed to ${operation} runtime tool budget for ${toolName}: ${errorType(error)}`,
        );
    };
    try {
        if (deps.runtimeToolBudget !== undefined) {
            const reservation = await deps.runtimeToolBudget.reserve({
                toolName,
                input: effectiveArgs ?? {},
            });
            runtimeBudgetReservationId = reservation.reservationId;
        }
        if (tool.packageRuntime !== undefined && typeof tool.approval === 'function') {
            const currentApproval = await resolveDeclaredApproval();
            if (highestApproval(effectiveApproval, currentApproval) !== effectiveApproval) {
                throw new Error(`Package tool "${toolName}" approval changed before dispatch.`);
            }
        }
        handlerStarted = true;
        const executeHandler = async () => isWorkflowBoundPackageMutation
            ? await dispatchPackageMutationTool({
                tool,
                input: effectiveArgs ?? {},
                context: effectiveHandlerContext,
                deps,
                effectiveApproval,
            })
            : await userContext.run(
                {
                    userId: handlerContext.userId ?? null,
                    credentials: handlerContext.credentials,
                    workflowName: handlerContext.workflowRun?.workflowName ?? handlerContext.workflowName ?? null,
                    ...(deps.boundIntegrationCredentials === undefined
                        ? {}
                        : {boundIntegrationCredentials: deps.boundIntegrationCredentials}),
                },
                () => tool.handler(effectiveArgs ?? {}, effectiveHandlerContext),
            );
        const rawResult = await integrationInvocationContext.run(invocationAttribution, () => {
            if (deps.integrationInvocations === undefined || tool.packageRuntime !== undefined) return executeHandler();
            const providers = new Set(tool.requiredIntegrations ?? (tool.requiredIntegration ? [tool.requiredIntegration] : []));
            const connections = [...(deps.boundIntegrationCredentials?.values() ?? [])]
                .filter(binding => providers.has(binding.provider))
                .map(binding => ({...binding.connectionReference, packageBinding: binding.packageBinding}));
            return deps.integrationInvocations.invoke({operation: toolName, source: toolName.startsWith('storage_') ? 'storage' : 'mcp',
                attribution: invocationAttribution, connections, mutating: workflowRisk !== 'read_only'}, executeHandler);
        });
        const turnDirective = readToolTurnDirective(rawResult);
        const carriedRawResult = extractExternalMcpRawResult(rawResult);
        rawHandlerResult = {
            value: carriedRawResult === undefined ? rawResult : carriedRawResult.rawResult,
        };
        if (runtimeBudgetReservationId !== null) {
            const reservationId = runtimeBudgetReservationId;
            runtimeBudgetReservationId = null;
            await deps.runtimeToolBudget?.settle(reservationId, rawResult);
        }
        const bounded = boundToolResponse(
            rawResult,
            deps.toolResultMaxBytes,
            true,
            toolResponseRedactionPaths(tool),
        );
        if (bounded.limitExceeded) {
            deps.logger.warn(
                `[${agentName}] Tool ${toolName} → result too large: ${formatMeasuredBytes(bounded)} > ${deps.toolResultMaxBytes}B`,
            );
            return await finishDispatch({
                status: 'failure',
                response: rawResult,
                isError: true,
                operationCompleted: true,
                errorType: TOOL_RESULT_TOO_LARGE_ERROR_TYPE,
                executionMetadata,
                redactOutput: true,
                bounded,
                ...(bounded.byteMeasurement === 'lower_bound'
                    ? {
                        rawResult: {
                            value: {
                                unavailable: true,
                                reason: 'serialization_aborted_before_snapshot',
                            },
                            captureAvailability: 'unavailable',
                            captureReason: 'serialization_aborted_before_snapshot',
                        } satisfies RawTraceResult,
                    }
                    : {rawResult: rawHandlerResult}),
            });
        }
        deps.logger.log(`[${agentName}] Tool ${toolName} → ok`);
        return await finishDispatch({
            status: 'success',
            response: rawResult,
            isError: false,
            operationCompleted: true,
            executionMetadata,
            redactOutput: true,
            rawResult: rawHandlerResult,
            turnDirective,
        });
    } catch (error) {
        const carriedRawError = extractExternalMcpRawError(error);
        const rawError: RawTraceValue = {
            value: carriedRawError === undefined ? error : carriedRawError.rawError,
        };
        if (runtimeBudgetReservationId !== null) {
            const reservationId = runtimeBudgetReservationId;
            runtimeBudgetReservationId = null;
            try {
                if (error instanceof WorkflowDurableActionOutcomeError) {
                    await deps.runtimeToolBudget?.settle(reservationId, {
                        durableActionOutcome: error.outcome,
                    });
                } else {
                    await deps.runtimeToolBudget?.chargeUnknown(reservationId, error);
                }
            } catch (budgetError) {
                recordBudgetFailure(
                    error instanceof WorkflowDurableActionOutcomeError ? 'settle' : 'charge unknown',
                    budgetError,
                );
            }
        }
        const operationCompleted = rawHandlerResult !== null
            ? true
            : handlerStarted
                ? null
                : false;
        if (
            error instanceof WorkflowSuspendedError
            || error instanceof WorkflowRecoveryRequiredError
            || error instanceof WorkflowDurableActionOutcomeError
        ) {
            await rawTrace.recordThrown(
                error,
                operationCompleted,
                rawHandlerResult ?? undefined,
            );
            throw error;
        }
        const response = buildToolErrorResponse(error);
        const bounded = boundToolResponse(response, deps.toolResultMaxBytes, operationCompleted);
        const redactedBounded = boundToolResponse(
            response,
            deps.toolResultMaxBytes,
            operationCompleted,
            toolResponseRedactionPaths(tool),
        );
        const redactedFailure = bounded.serializedResponse !== redactedBounded.serializedResponse;
        const message = bounded.limitExceeded
            ? `error response too large: ${formatMeasuredBytes(bounded)} > ${deps.toolResultMaxBytes}B`
            : toolErrorMessage(bounded.response);
        deps.logger.warn(`[${agentName}] Tool ${toolName} → error: ${message}`);
        return finishDispatch({
            status: 'failure',
            response,
            isError: true,
            operationCompleted,
            errorType: redactedFailure
                ? REDACTED_TOOL_FAILURE_ERROR_TYPE
                : operationalErrorType(error),
            executionMetadata,
            bounded,
            ...(redactedFailure ? {} : {failure: error}),
            ...(rawHandlerResult === null ? {} : {rawResult: rawHandlerResult}),
            rawError,
        });
    }
}

type RawToolTraceTerminal = Readonly<{
    kind: 'tool_response' | 'tool_error';
    rawResult: unknown;
    rawError?: RawTraceValue;
    content: string | null;
    status: ToolCallLogStatus;
    operationCompleted: boolean | null;
    rawCaptureAvailability?: 'complete' | 'unavailable';
    rawCaptureReason?: string | null;
}>;

type RawToolTraceRecorder = Readonly<{
    recordRequest(): Promise<void>;
    recordTerminal(input: RawToolTraceTerminal): Promise<void>;
    recordThrown(
        error: unknown,
        operationCompleted: boolean | null,
        rawResult?: RawTraceResult,
    ): Promise<void>;
}>;

function createRawToolTraceRecorder(input: {
    agentName: string;
    toolName: string;
    modelArgs: unknown;
    context: McpToolContext;
    deps: ToolDispatchDeps;
    effectiveArgs: () => unknown;
}): RawToolTraceRecorder {
    const workflowRunId = input.context.workflowRun?.rootWorkflowRunId
        ?? input.context.workflowRun?.id
        ?? null;
    const runId = input.context.parentRunId ?? null;
    const tracked = runId !== null || workflowRunId !== null;
    const exchangeId = tracked ? randomUUID() : null;
    let requestRecorded = false;
    let terminalAttempted = false;

    const append = async (
        kind: 'tool_request' | 'tool_response' | 'tool_error',
        payload: unknown,
        failureMode: 'fail_closed' | 'best_effort',
    ): Promise<void> => {
        if (!tracked || exchangeId === null) return;
        try {
            await input.deps.rawTraceEvents.append({
                runId,
                workflowRunId,
                exchangeId,
                kind,
                sessionId: null,
                provider: null,
                model: null,
                runtime: null,
                payload: toRawTraceJsonValue(payload),
            });
        } catch (error) {
            input.deps.logger.warn(
                `[${input.agentName}] Failed to record raw trace ${kind} `
                + `for tool ${input.toolName}: ${errorType(error)}`,
            );
            if (failureMode === 'fail_closed') throw error;
        }
    };

    const recordRequest = async (): Promise<void> => {
        if (!tracked || requestRecorded) return;
        await append('tool_request', {
            agentName: input.agentName,
            toolName: input.toolName,
            actionInstanceId: input.context.actionInstanceId ?? null,
            modelArgs: input.modelArgs,
            effectiveArgs: input.effectiveArgs(),
        }, 'fail_closed');
        requestRecorded = true;
    };

    const recordTerminal = async (terminal: RawToolTraceTerminal): Promise<void> => {
        if (!tracked || terminalAttempted) return;
        await recordRequest();
        terminalAttempted = true;
        await append(terminal.kind, {
            agentName: input.agentName,
            toolName: input.toolName,
            actionInstanceId: input.context.actionInstanceId ?? null,
            rawResult: terminal.rawResult,
            rawCaptureAvailability: terminal.rawCaptureAvailability ?? 'complete',
            rawCaptureReason: terminal.rawCaptureReason ?? null,
            ...(terminal.rawError === undefined
                ? {}
                : {rawError: terminal.rawError.value}),
            content: terminal.content,
            status: terminal.status,
            operationCompleted: terminal.operationCompleted,
        }, 'best_effort');
    };

    return {
        recordRequest,
        recordTerminal,
        async recordThrown(error, operationCompleted, rawResult) {
            await recordTerminal({
                kind: 'tool_error',
                rawResult: rawResult === undefined ? null : rawResult.value,
                rawError: {value: error},
                content: null,
                status: 'failure',
                operationCompleted,
                ...(rawResult?.captureAvailability === undefined
                    ? {}
                    : {rawCaptureAvailability: rawResult.captureAvailability}),
                ...(rawResult?.captureReason === undefined
                    ? {}
                    : {rawCaptureReason: rawResult.captureReason}),
            });
        },
    };
}

function toRawTraceJsonValue(value: unknown): LlmRawTraceJsonValue {
    return normalizeRawTraceValue(value, new Set<object>());
}

function normalizeRawTraceValue(
    value: unknown,
    ancestors: Set<object>,
): LlmRawTraceJsonValue {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') {
        return value;
    }
    if (typeof value === 'number') {
        return Number.isFinite(value)
            ? value
            : {type: 'non_finite_number', value: String(value)};
    }
    if (typeof value === 'undefined') return {type: 'undefined'};
    if (typeof value === 'bigint') return {type: 'bigint', value: value.toString()};
    if (typeof value === 'symbol') return {type: 'symbol', value: String(value)};
    if (typeof value === 'function') {
        return {type: 'function', name: value.name || null};
    }
    if (ancestors.has(value)) return {type: 'circular_reference'};

    ancestors.add(value);
    try {
        if (Array.isArray(value)) {
            return value.map((item) => normalizeRawTraceValue(item, ancestors));
        }
        if (value instanceof Date) {
            return Number.isNaN(value.getTime()) ? null : value.toISOString();
        }
        if (value instanceof Error) {
            return normalizeRawTraceRecord(serializeRawToolError(value), ancestors);
        }
        const output: Record<string, LlmRawTraceJsonValue> = {};
        for (const key of Object.keys(value)) {
            try {
                output[key] = normalizeRawTraceValue(
                    (value as Record<string, unknown>)[key],
                    ancestors,
                );
            } catch (error) {
                output[key] = {
                    type: 'property_access_error',
                    error: normalizeRawTraceValue(error, ancestors),
                };
            }
        }
        return output;
    } finally {
        ancestors.delete(value);
    }
}

function normalizeRawTraceRecord(
    value: Record<string, unknown>,
    ancestors: Set<object>,
): Record<string, LlmRawTraceJsonValue> {
    const output: Record<string, LlmRawTraceJsonValue> = {};
    for (const [key, item] of Object.entries(value)) {
        output[key] = normalizeRawTraceValue(item, ancestors);
    }
    return output;
}

function serializeRawToolError(error: unknown): Record<string, unknown> {
    if (!(error instanceof Error)) {
        return {value: error};
    }
    const record = error as Error & Record<string, unknown>;
    const serialized: Record<string, unknown> = {
        name: error.name,
        message: error.message,
        ...(error.stack === undefined ? {} : {stack: error.stack}),
        ...(record.cause === undefined ? {} : {cause: record.cause}),
    };
    for (const key of Object.getOwnPropertyNames(record)) {
        if (key in serialized) continue;
        const descriptor = Object.getOwnPropertyDescriptor(record, key);
        if (descriptor !== undefined && 'value' in descriptor) {
            serialized[key] = descriptor.value;
        }
    }
    const response = asRecord(record.response);
    const responseBody = record.responseBody ?? response?.data ?? response?.body;
    if (responseBody !== undefined) serialized.responseBody = responseBody;
    return serialized;
}

async function dispatchPackageMutationTool(input: {
    tool: McpToolDefinition;
    input: unknown;
    context: McpToolContext;
    deps: ToolDispatchDeps;
    effectiveApproval: ApprovalLevel | undefined;
}): Promise<unknown> {
    const runtime = input.tool.packageRuntime;
    if (
        toolEffect(input.tool) !== 'mutation'
        || runtime?.mutation === undefined
    ) {
        throw new Error(
            'Package mutation dispatch requires an exact tool binding.',
        );
    }
    if (input.deps.packageMutationDispatcher === undefined) {
        throw new Error('Package mutation dispatch service is unavailable.');
    }
    return input.deps.packageMutationDispatcher.dispatch({
        runtime,
        input: runtime.parseInput(input.input),
        context: input.context,
        policy: input.deps.approvalPolicy,
        requiredApproval: input.effectiveApproval ?? 'none',
        ...(input.context.signal === undefined ? {} : {signal: input.context.signal}),
        ...(input.deps.boundIntegrationCredentials === undefined
            ? {}
            : {boundIntegrationCredentials: input.deps.boundIntegrationCredentials}),
    });
}

function buildToolExecutionMetadata(
    tool: McpToolDefinition,
    effectiveApproval: ApprovalLevel | undefined,
    approvalOverride: ToolApprovalOverride | undefined,
): ToolExecutionMetadata {
    if (toolEffect(tool) === 'mutation'
        || typeof tool.approval === 'string'
        || (tool.approvalFloor !== undefined && tool.approvalFloor !== 'none')
        || effectiveApproval !== undefined
        || (approvalOverride !== undefined && approvalOverride !== 'none')) {
        return {sideEffectRisk: 'mutating'};
    }
    if (toolEffect(tool) !== 'read') return {sideEffectRisk: 'unknown'};
    if (
        approvalOverride === 'none'
        && tool.approval !== undefined
    ) {
        return {sideEffectRisk: 'unknown'};
    }
    return {sideEffectRisk: 'read_only'};
}

function toolEffect(tool: McpToolDefinition): 'read' | 'mutation' | undefined {
    if (tool.effect !== undefined) return tool.effect;
    if (tool.annotations?.readOnlyHint === true) return 'read';
    if (tool.annotations?.readOnlyHint === false) return 'mutation';
    return undefined;
}

function highestApproval(
    floor: ToolApprovalFloor | undefined,
    ...levels: Array<ApprovalLevel | undefined>
): ApprovalLevel | undefined {
    const rank = {none: 0, normal: 1, critical: 2} as const;
    let highest: ToolApprovalFloor = floor ?? 'none';
    for (const level of levels) {
        if (level !== undefined && rank[level] > rank[highest]) highest = level;
    }
    return highest === 'none' ? undefined : highest;
}

function serializeToolResponse(response: unknown): string {
    const serialized: unknown = JSON.stringify(response);
    return typeof serialized === 'string' ? serialized : 'null';
}

type BoundedToolResponse = {
    response: unknown;
    serializedResponse: string;
    limitExceeded: boolean;
    measuredBytes: number;
    byteMeasurement: 'exact' | 'lower_bound';
};

function boundToolResponse(
    response: unknown,
    maxBytes: number,
    operationCompleted: boolean | null,
    redactionPaths: readonly string[] = [],
): BoundedToolResponse {
    const serialization = serializeToolResponseBounded(response, maxBytes, redactionPaths);
    if (serialization.kind === 'complete' && serialization.actualBytes <= maxBytes) {
        return {
            response,
            serializedResponse: serialization.serializedResponse,
            limitExceeded: false,
            measuredBytes: serialization.actualBytes,
            byteMeasurement: 'exact',
        };
    }
    const byteMeasurement = serialization.kind === 'complete'
        ? {kind: 'exact' as const, bytes: serialization.actualBytes}
        : {kind: 'lower_bound' as const, bytes: serialization.actualBytesLowerBound};
    const boundedResponse = buildToolResultTooLargeResponse(byteMeasurement, maxBytes, operationCompleted);
    return {
        response: boundedResponse,
        serializedResponse: serializeToolResponse(boundedResponse),
        limitExceeded: true,
        measuredBytes: byteMeasurement.bytes,
        byteMeasurement: byteMeasurement.kind,
    };
}

function buildToolResultTooLargeResponse(
    byteMeasurement: {kind: 'exact' | 'lower_bound'; bytes: number},
    maxBytes: number,
    operationCompleted: boolean | null,
): Record<string, unknown> {
    const error = operationCompleted === true
        ? 'Tool execution completed, but its result was not returned because it exceeds the configured byte limit.'
        : operationCompleted === false
            ? 'Tool execution did not run, and its response was not returned because it exceeds the configured byte limit.'
            : 'The tool outcome is unknown, and its error response was not returned because it exceeds the configured byte limit.';
    return {
        error,
        code: 'tool_result_too_large',
        operationCompleted,
        ...(byteMeasurement.kind === 'exact'
            ? {actualBytes: byteMeasurement.bytes}
            : {actualBytesLowerBound: byteMeasurement.bytes}),
        maxBytes,
        retryable: false,
        remediationHint: 'Retry read-only tools with narrower filters, pagination, or field paths. Do not repeat mutating calls without first confirming their outcome.',
    };
}

type ToolResponseSerialization = {
    kind: 'complete';
    serializedResponse: string;
    actualBytes: number;
} | {
    kind: 'aborted';
    actualBytesLowerBound: number;
};

class ToolResponseSerializationLimitError extends Error {
    constructor(readonly actualBytesLowerBound: number) {
        super('Tool response serialization exceeded its bounded exact-measurement window.');
        this.name = 'ToolResponseSerializationLimitError';
    }
}

function serializeToolResponseBounded(
    response: unknown,
    maxBytes: number,
    redactionPaths: readonly string[],
): ToolResponseSerialization {
    const earlyAbortBytes = maxBytes + TOOL_RESULT_EXACT_OVERSIZE_WINDOW_BYTES;
    const compiledRedactionPaths = redactionPaths
        .map((path) => path.split('.').map((part) => part.trim()).filter(Boolean))
        .filter((parts) => parts.length > 0);
    const containerPaths = new WeakMap<object, readonly string[]>();
    const includedEntryCounts = new WeakMap<object, number>();
    let lowerBoundBytes = 0;
    let root = true;

    const addLowerBound = (bytes: number): void => {
        lowerBoundBytes += bytes;
        if (lowerBoundBytes > earlyAbortBytes) {
            throw new ToolResponseSerializationLimitError(lowerBoundBytes);
        }
    };

    try {
        const serialized: unknown = JSON.stringify(response, function (
            this: object,
            key: string,
            value: unknown,
        ): unknown {
            const isRoot = root;
            root = false;
            const holderPath = isRoot ? [] : containerPaths.get(this) ?? [];
            const valuePath = isRoot || Array.isArray(this) ? holderPath : [...holderPath, key];
            const redacted = !isRoot
                && !Array.isArray(this)
                && (isSensitiveToolPayloadKey(key) || matchesRedactionPath(valuePath, compiledRedactionPaths));
            const serializedValue = redacted ? REDACTED_VALUE : value;

            if (isRoot) {
                addLowerBound(jsonValueLowerBoundBytes(serializedValue, 'root'));
            } else if (Array.isArray(this)) {
                const included = includedEntryCounts.get(this) ?? 0;
                addLowerBound((included > 0 ? 1 : 0) + jsonValueLowerBoundBytes(serializedValue, 'array'));
                includedEntryCounts.set(this, included + 1);
            } else if (!isOmittedObjectProperty(serializedValue)) {
                const included = includedEntryCounts.get(this) ?? 0;
                addLowerBound(
                    (included > 0 ? 1 : 0)
                    + jsonStringLowerBoundBytes(key)
                    + 1
                    + jsonValueLowerBoundBytes(serializedValue, 'object'),
                );
                includedEntryCounts.set(this, included + 1);
            }

            if (serializedValue !== null && typeof serializedValue === 'object') {
                containerPaths.set(serializedValue, valuePath);
            }
            return serializedValue;
        });
        const serializedResponse = typeof serialized === 'string' ? serialized : 'null';
        return {
            kind: 'complete',
            serializedResponse,
            actualBytes: Buffer.byteLength(serializedResponse, 'utf8'),
        };
    } catch (error) {
        if (error instanceof ToolResponseSerializationLimitError) {
            return {kind: 'aborted', actualBytesLowerBound: error.actualBytesLowerBound};
        }
        throw error;
    }
}

function matchesRedactionPath(path: readonly string[], patterns: readonly (readonly string[])[]): boolean {
    return patterns.some((pattern) => pattern.length === path.length
        && pattern.every((part, index) => part === '*' || part === path[index]));
}

function isOmittedObjectProperty(value: unknown): boolean {
    return value === undefined || typeof value === 'function' || typeof value === 'symbol';
}

function jsonValueLowerBoundBytes(value: unknown, location: 'root' | 'array' | 'object'): number {
    if (value === null) return 4;
    if (typeof value === 'string') return jsonStringLowerBoundBytes(value);
    if (typeof value === 'number') return Number.isFinite(value) ? Buffer.byteLength(String(value), 'utf8') : 4;
    if (typeof value === 'boolean') return value ? 4 : 5;
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
        return location === 'object' ? 0 : 4;
    }
    if (typeof value === 'object' && Array.isArray(value)) return 2;
    return 0;
}

function jsonStringLowerBoundBytes(value: string): number {
    return Buffer.byteLength(value, 'utf8') + 2;
}

function formatMeasuredBytes(response: BoundedToolResponse): string {
    return response.byteMeasurement === 'exact'
        ? `${response.measuredBytes}B`
        : `>=${response.measuredBytes}B`;
}

function operationalErrorType(error: unknown): string {
    if (!(error instanceof Error)) return typeof error;
    const prototype = Object.getPrototypeOf(error) as {constructor?: unknown} | null;
    const constructorName = typeof prototype?.constructor === 'function'
        ? prototype.constructor.name
        : '';
    return /^[A-Za-z_$][A-Za-z0-9_$]{0,127}$/u.test(constructorName)
        ? constructorName
        : 'Error';
}

export function summarizeParams(args: unknown): string {
    if (!args || typeof args !== 'object') return '';
    const entries = Object.entries(args as Record<string, unknown>);
    if (entries.length === 0) return '';
    return entries
        .map(([key, value]) => {
            if (typeof value === 'string') {
                return value.length > 40 ? `${key}="${value.slice(0, 40)}…"` : `${key}="${value}"`;
            }
            if (typeof value === 'number' || typeof value === 'boolean') {
                return `${key}=${String(value)}`;
            }
            return key;
        })
        .join(', ');
}

export {extractErrorMessage};

function buildToolErrorResponse(error: unknown): Record<string, unknown> & {error: string} {
    const message = extractErrorMessage(error);
    const typedCode = toStringValue(asRecord(error)?.code);
    const http = extractHttpError(error);
    if (!http) return {error: message, ...(typedCode ? {code: typedCode} : {})};
    const providerDiagnostics = extractProviderHttpDiagnostics(error);
    return {
        error: message,
        ...(typedCode ? {code: typedCode} : {}),
        status: http.status,
        httpStatus: http.status,
        ...(http.statusText ? {statusText: http.statusText} : {}),
        retryable: http.status >= 500 || http.status === 429 || http.status === 408,
        diagnostics: {
            httpStatus: http.status,
            ...(http.statusText ? {statusText: http.statusText} : {}),
            ...(providerDiagnostics ?? {}),
            remediationHint: remediationHintForHttpError(http.status),
        },
    };
}

function extractProviderHttpDiagnostics(error: unknown): Record<string, unknown> | null {
    const record = asRecord(error);
    if (record?.name !== 'GitLabApiError') return null;
    const httpMethod = toStringValue(record.httpMethod);
    const apiPath = toStringValue(record.apiPath);
    const providerRequestId = toStringValue(record.providerRequestId);
    const providerMessage = toStringValue(record.providerMessage);
    const responseBodyBytes = typeof record.responseBodyBytes === 'number'
        && Number.isInteger(record.responseBodyBytes)
        && record.responseBodyBytes >= 0
        ? record.responseBodyBytes
        : null;
    return {
        provider: 'gitlab',
        ...(httpMethod === null ? {} : {httpMethod: httpMethod.slice(0, 16)}),
        ...(apiPath === null ? {} : {apiPath: apiPath.slice(0, 4_096)}),
        ...(providerRequestId === null
            ? {}
            : {providerRequestId: providerRequestId.slice(0, 512)}),
        ...(providerMessage === null
            ? {}
            : {providerMessage: providerMessage.slice(0, 1_000)}),
        ...(responseBodyBytes === null ? {} : {responseBodyBytes}),
    };
}

function toolErrorMessage(response: unknown): string {
    const message = toStringValue(asRecord(response)?.error)?.trim();
    return message && message.length > 0 ? message : 'Tool call failed.';
}

function remediationHintForHttpError(status: number): string {
    if (status === 400) {
        return 'The provider rejected the request as invalid. Inspect response details and correct the payload before retrying.';
    }
    return 'Inspect the provider response before retrying.';
}

function extractHttpError(error: unknown): {status: number; statusText?: string} | null {
    const record = asRecord(error);
    const response = asRecord(record?.response);
    const status = readStatus(record?.status) ?? readStatus(record?.statusCode) ?? readStatus(response?.status);
    if (status === null) return null;
    const statusText = toStringValue(record?.statusText) ?? toStringValue(response?.statusText);
    return {
        status,
        ...(statusText ? {statusText} : {}),
    };
}

function readStatus(value: unknown): number | null {
    if (typeof value === 'number' && Number.isInteger(value)) return value;
    if (typeof value !== 'string') return null;
    const parsed = Number(value);
    return Number.isInteger(parsed) ? parsed : null;
}

async function resolveToolApproval(
    approval: ToolApproval | undefined,
    args: unknown,
    context: McpToolContext,
): Promise<ApprovalLevel | undefined> {
    if (typeof approval !== 'function') return approval;
    return approval(args, context);
}

function toolResponseRedactionPaths(tool: McpToolDefinition): readonly string[] {
    const outputPaths = tool.redaction?.output ?? [];
    const inputPaths = (tool.redaction?.input ?? []).map((path) => `input.${path}`);
    return [...outputPaths, ...inputPaths];
}

function applyLockedArgs(
    args: unknown,
    lockedArgs: Record<string, string | number | boolean>,
): {ok: true; args: Record<string, unknown>} | {ok: false; error: string} {
    const base = normalizeArgsRecord(args);
    if (!base.ok) return base;
    const next = {...base.args};
    for (const [key, expected] of Object.entries(lockedArgs)) {
        if (!isSafeToolArgPath(key)) {
            return {ok: false, error: `Workflow locked arg path "${key}" is unsafe.`};
        }
        const actual = next[key];
        if (actual !== undefined && !deepEquals(actual, expected)) {
            return {ok: false, error: `Tool call violates workflow locked arg "${key}".`};
        }
        next[key] = expected;
    }
    return {ok: true, args: next};
}

function validateLockedArgs(
    args: Record<string, unknown>,
    lockedArgs: Record<string, string | number | boolean>,
): {ok: true} | {ok: false; error: string} {
    for (const [key, expected] of Object.entries(lockedArgs)) {
        if (!isSafeToolArgPath(key)) {
            return {ok: false, error: `Workflow locked arg path "${key}" is unsafe.`};
        }
        if (!deepEquals(args[key], expected)) {
            return {
                ok: false,
                error: `Tool arg policy conflicts with workflow locked arg "${key}".`,
            };
        }
    }
    return {ok: true};
}

function rejectForbiddenArgs(
    args: Record<string, unknown>,
    forbiddenArgs: Record<string, string | number | boolean>,
): {ok: true} | {ok: false; error: string} {
    for (const [key, forbidden] of Object.entries(forbiddenArgs)) {
        if (!isSafeToolArgPath(key)) {
            return {ok: false, error: `Workflow forbidden arg path "${key}" is unsafe.`};
        }
        const actual = args[key];
        if (actual !== undefined && forbiddenArgMatches(key, actual, forbidden)) {
            return {ok: false, error: `Tool call violates workflow forbidden arg "${key}".`};
        }
    }
    return {ok: true};
}

function forbiddenArgMatches(key: string, actual: unknown, forbidden: string | number | boolean): boolean {
    if (key === 'repository' && typeof actual === 'string' && typeof forbidden === 'string') {
        const normalizedActual = normalizeRepository(actual);
        const normalizedForbidden = normalizeRepository(forbidden);
        return normalizedActual.length > 0 && normalizedActual === normalizedForbidden;
    }
    return deepEquals(actual, forbidden);
}

function applyToolArgPolicies(
    args: unknown,
    policies: Record<string, McpToolArgRule>,
    context: McpToolContext,
): {ok: true; args: Record<string, unknown>} | {ok: false; error: string} {
    const base = normalizePolicyArgsRecord(args);
    if (!base.ok) return base;
    const sanitizedArgs = structuredClone(base.args);
    for (const [key, rule] of Object.entries(policies)) {
        if (!isSafeToolArgPath(key)) {
            return {ok: false, error: `Tool call arg policy path "${key}" is unsafe.`};
        }
        const actual = readArgPath(sanitizedArgs, key);
        if (rule.forbidden === true && actual !== undefined) {
            deleteArgPath(sanitizedArgs, key);
            continue;
        }
        if (rule.required === true && actual === undefined) {
            return {ok: false, error: `Tool call is missing the required argument "${key}".`};
        }
        const resolved = resolveRulePlaceholders(rule, context);
        if (!resolved.ok) {
            return {ok: false, error: `Tool call arg policy for "${key}" cannot be resolved.`};
        }
        // An array argument satisfies a rule only when every element does, so an
        // allowlist cannot be widened by adding one permitted element.
        const candidates = Array.isArray(actual) ? actual : [actual];
        if (Array.isArray(actual) && actual.length === 0 && rule.required === true) {
            return {ok: false, error: `Tool call is missing the required argument "${key}".`};
        }
        for (const candidate of candidates) {
            if (!validateConstRule(key, candidate, resolved.rule)) {
                return {ok: false, error: `Tool call violates configured arg policy for "${key}".`};
            }
            if (!validateRegexRule(key, candidate, resolved.rule)) {
                return {ok: false, error: `Tool call violates configured arg policy for "${key}".`};
            }
        }
    }
    return {ok: true, args: sanitizedArgs};
}

const UNSAFE_TOOL_ARG_PATH_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);

function isSafeToolArgPath(path: string): boolean {
    return path.length > 0
        && path.split('.').every((segment) =>
            segment.length > 0 && !UNSAFE_TOOL_ARG_PATH_SEGMENTS.has(segment)
        );
}

/** Reads a dotted argument path, stopping at any non-object segment. */
function readArgPath(args: Record<string, unknown>, path: string): unknown {
    const segments = path.split('.');
    let current: unknown = args;
    for (const segment of segments) {
        if (typeof current !== 'object' || current === null || Array.isArray(current)) {
            return undefined;
        }
        current = (current as Record<string, unknown>)[segment];
    }
    return current;
}

function deleteArgPath(args: Record<string, unknown>, path: string): void {
    const segments = path.split('.');
    deleteArgPathSegments(args, segments, 0);
}

function deleteArgPathSegments(
    current: Record<string, unknown>,
    segments: readonly string[],
    index: number,
): boolean {
    const segment = segments[index];
    if (index === segments.length - 1) {
        Reflect.deleteProperty(current, segment);
        return Object.keys(current).length === 0;
    }
    const nested = current[segment];
    if (typeof nested !== 'object' || nested === null || Array.isArray(nested)) {
        return false;
    }
    if (deleteArgPathSegments(nested as Record<string, unknown>, segments, index + 1)) {
        Reflect.deleteProperty(current, segment);
    }
    return Object.keys(current).length === 0;
}

const ARG_POLICY_PLACEHOLDER = /\$\{([A-Za-z][A-Za-z0-9]*)\}/gu;

/**
 * Substitutes `${...}` placeholders in a rule from the invocation context. A
 * placeholder the context cannot supply fails the rule closed rather than
 * matching an empty value.
 */
function resolveRulePlaceholders(
    rule: McpToolArgRule,
    context: McpToolContext,
): {ok: true; rule: McpToolArgRule} | {ok: false} {
    const patterns = [rule.const, rule.regex, rule.notRegex]
        .filter((value): value is string => typeof value === 'string');
    const resolved = new Map<string, string>();
    for (const pattern of patterns) {
        for (const match of pattern.matchAll(ARG_POLICY_PLACEHOLDER)) {
            const name = match[1];
            if (resolved.has(name)) continue;
            const value = argPolicyContextValue(name, context);
            if (value === null) return {ok: false};
            resolved.set(name, value);
        }
    }
    if (resolved.size === 0) return {ok: true, rule};

    const substitute = (pattern: string, escape: boolean): string =>
        pattern.replace(ARG_POLICY_PLACEHOLDER, (_match, name: string) => {
            const value = resolved.get(name) ?? '';
            return escape ? value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&') : value;
        });

    const next: Record<string, unknown> = {...rule};
    if (typeof rule.const === 'string') next.const = substitute(rule.const, false);
    if (rule.regex !== undefined) next.regex = substitute(rule.regex, true);
    if (rule.notRegex !== undefined) next.notRegex = substitute(rule.notRegex, true);
    return {ok: true, rule: next as McpToolArgRule};
}

function argPolicyContextValue(name: string, context: McpToolContext): string | null {
    const values: Readonly<Record<string, string | undefined>> = {
        userId: context.userId,
        teamId: context.teamId,
        sessionId: context.scopeId,
        agentName: context.agentName,
        workflowName: context.workflowName,
    };
    const value = values[name];
    return typeof value === 'string' && value.length > 0 ? value : null;
}


function validateConstRule(key: string, actual: unknown, rule: McpToolArgRule): boolean {
    if (rule.const === undefined) return true;
    if (actual === undefined) return false;
    if (key === 'repository' && typeof actual === 'string' && typeof rule.const === 'string') {
        const normalizedActual = normalizeRepository(actual);
        const normalizedExpected = normalizeRepository(rule.const);
        return normalizedActual.length > 0 && normalizedActual === normalizedExpected;
    }
    return deepEquals(actual, rule.const);
}

function validateRegexRule(key: string, actual: unknown, rule: McpToolArgRule): boolean {
    if (rule.regex !== undefined) {
        if (actual === undefined) return false;
        const candidates = policyArgStringCandidates(key, actual);
        if (!candidates.ok) return false;
        const pattern = rule.regex;
        const regex = compileRegex(pattern);
        if (!regex) return false;
        if (!candidates.values.some((value) => regex.test(value))) return false;
    }
    if (rule.notRegex !== undefined && actual !== undefined) {
        const candidates = policyArgStringCandidates(key, actual);
        if (!candidates.ok) return false;
        const pattern = rule.notRegex;
        const regex = compileRegex(pattern);
        if (!regex) return false;
        if (candidates.values.some((value) => regex.test(value))) return false;
    }
    return true;
}

function compileRegex(pattern: string): RegExp | null {
    try {
        return new RegExp(pattern);
    } catch {
        return null;
    }
}

function policyArgStringCandidates(
    key: string,
    actual: unknown,
): {ok: true; values: string[]} | {ok: false} {
    if (typeof actual !== 'string' && typeof actual !== 'number' && typeof actual !== 'boolean') {
        return {ok: false};
    }
    const values = [String(actual)];
    if (key === 'repository' && typeof actual === 'string') {
        const normalized = normalizeRepository(actual);
        if (normalized && !values.includes(normalized)) values.push(normalized);
    }
    return {ok: true, values};
}

function normalizePolicyArgsRecord(args: unknown): {ok: true; args: Record<string, unknown>} | {ok: false; error: string} {
    if (args === undefined || args === null) return {ok: true, args: {}};
    if (typeof args !== 'object' || Array.isArray(args)) {
        return {ok: false, error: 'Tool arguments must be an object for configured arg policies.'};
    }
    return {ok: true, args: args as Record<string, unknown>};
}

function normalizeArgsRecord(args: unknown): {ok: true; args: Record<string, unknown>} | {ok: false; error: string} {
    if (args === undefined || args === null) return {ok: true, args: {}};
    if (typeof args !== 'object' || Array.isArray(args)) {
        return {ok: false, error: 'Tool arguments must be an object for workflow grants.'};
    }
    return {ok: true, args: args as Record<string, unknown>};
}

function deepEquals(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    if (a === null || b === null || typeof a !== typeof b) return false;
    if (typeof a !== 'object') return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    const left = a as Record<string, unknown>;
    const right = b as Record<string, unknown>;
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every((key) => deepEquals(left[key], right[key]));
}

export function extractErrorType(error: unknown): string {
    return errorType(error);
}

export function stringifyForLog(value: unknown, maxBytes: number): string | null {
    if (value === undefined || value === null) return null;
    let serialized: string;
    if (typeof value === 'string') {
        serialized = value;
    } else {
        try {
            serialized = JSON.stringify(value);
        } catch {
            serialized = `[unserializable: ${typeof value}]`;
        }
    }
    if (maxBytes <= 0) return serialized;
    const buf = Buffer.from(serialized, 'utf8');
    if (buf.byteLength <= maxBytes) return serialized;
    const truncated = buf.subarray(0, maxBytes).toString('utf8');
    return `${truncated}…[truncated ${buf.byteLength - maxBytes}B]`;
}
