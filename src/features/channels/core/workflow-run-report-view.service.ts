import {boundedJsonText} from '../../../shared/contracts/json-text-page';
import {Injectable, Optional} from '@nestjs/common';
import {InjectRepository} from '@nestjs/typeorm';
import type {Repository} from 'typeorm';
import {z} from 'zod';
import {WorkflowRunEntity} from '../../workflows/entities/workflow-run.entity';
import {WorkflowEngineLaunchService} from '../../workflows/engine/workflow-engine-launch.service';
import type {WorkflowEngineRunInspection} from '../../workflows/engine/workflow-engine-launch.service';
import {
    workflowNestedStateScope,
    workflowRuntimeStepId,
} from '../../workflows/engine/common';
import {WorkflowRunRelationService} from '../../workflows/engine/state/workflow-run-relation.service';
import {WorkflowQuestionSetService} from '../../workflows/engine/state/workflow-question-set.service';
import {WorkflowRecoveryDescriptorSchema} from '../../workflows/engine/result-envelope';
import {redactWorkflowSensitiveString} from '../../workflows/runtime/workflow-redaction';
import {
    WorkflowStepStateService,
    type WorkflowRunScopeStepState,
    type WorkflowRunScopeStepStates,
} from '../../workflows/runtime/workflow-step-state.service';
import {
    WORKFLOW_RUN_REPORT_MAX_STEPS,
    WorkflowRunReportViewSchema,
    WorkflowRunStepDetailsSchema,
    type WorkflowRunReportPendingPrompt,
    type WorkflowRunReportStep,
    type WorkflowRunReportView,
    type WorkflowRunStepDetails,
} from './workflow-run-report';
import {RunEntity} from '../../../platform/persistence/entities/run.entity';
import {WaitRequestEntity} from '../../workflows/entities/wait-request.entity';
import {ResumeEventEntity} from '../../workflows/entities/resume-event.entity';
import {WorkflowActionApprovalDeliveryPayloadSchema} from './workflow-question-delivery';
import {
    formatApprovalParamsSummary,
    redactApprovalSensitive,
    truncateSummary,
} from './approval-params-summary.util';

const MAX_ERROR_SUMMARY_CHARS = 300;
const MAX_STEP_ROWS = 2_000;
const MAX_APPROVALS = 100;
const MAX_APPROVAL_SUMMARY_CHARS = 1_500;
const MAX_RECOVERY_REASON_CHARS = 2_000;
const MAX_RECOVERY_LOOKUP_CHARS = 1_000;

/**
 * Only the discriminator and the question tuple are read out of the persisted wait prompt.
 * Wait prompts carry question text and action-set requests; the report must not render them.
 */
const PendingPromptShapeSchema = z.object({
    kind: z.string().min(1),
    questionSetId: z.string().min(1).optional(),
    questionSetRevision: z.number().int().positive().optional(),
    questions: z.array(z.unknown()).optional(),
    mode: z.string().optional(),
}).loose();

type ReportInspection = Pick<WorkflowEngineRunInspection, 'definitions' | 'runId' | 'workflowName'
    | 'workflowDisplayName' | 'workflowDescription' | 'finishedAt'> & {graphUnavailable: boolean};

type InspectionStep = WorkflowEngineRunInspection['definitions'][number]['steps'][number];
type StaticStep = Omit<InspectionStep, 'kind'> & {kind: string};
type StepPresentation = WorkflowRunStepDetails['presentation'];
type StepIntegration = Extract<StepPresentation, {kind: 'tool'}>['integrations'][number];

@Injectable()
export class WorkflowRunReportViewService {
    public constructor(
        @InjectRepository(WorkflowRunEntity)
        private readonly runs: Repository<WorkflowRunEntity>,
        @InjectRepository(RunEntity)
        private readonly agentRuns: Repository<RunEntity>,
        @InjectRepository(WaitRequestEntity)
        private readonly waitRequests: Repository<WaitRequestEntity>,
        private readonly stepStates: WorkflowStepStateService,
        private readonly engineLauncher: WorkflowEngineLaunchService,
        private readonly runRelations: WorkflowRunRelationService,
        @Optional() private readonly questionSets?: WorkflowQuestionSetService,
    ) {}

    /**
     * Projects live run state into a channel-renderable report.
     *
     * Static inspection and its stored-envelope fallback both apply the run's read fence.
     * Unreadable graph metadata never grants access to observed steps or payloads.
     */
    async build(input: {
        workflowRunId: string;
        requesterUserId: string;
    }): Promise<WorkflowRunReportView | null> {
        const run = await this.runs.findOne({where: {id: input.workflowRunId}, select: {id: true, workflowName: true, status: true, completionSequence: true, startedAt: true, finishedAt: true, error: true, recoveryJson: true, pendingPromptJson: true}});
        if (run === null) return null;

        const graph = await this.loadStaticGraph(input.workflowRunId, input.requesterUserId);
        if (graph === null) return null;

        const executionPage = await this.stepStates.listExecutionPageForRunScopes(input.workflowRunId, {
            maxRows: MAX_STEP_ROWS,
            elapsedAt: run.finishedAt ?? new Date(),
        });
        const observed = executionPage.scopes;
        const rootScope = observed.find((scope) => scope.stateScope === run.workflowName) ?? {
            stateScope: run.workflowName,
            steps: [],
        };
        const scopes = [
            rootScope,
            ...observed.filter((scope) => scope.stateScope !== run.workflowName),
        ];

        const steps: WorkflowRunReportStep[] = [];
        let truncated = executionPage.truncated;
        scopeLoop: for (const scope of scopes) {
            const definitionName = definitionNameFromScope(scope.stateScope);
            const staticSteps = graph.definitions.get(definitionName) ?? [];
            const observedSteps = new Map(scope.steps.map((step) => [step.stepId, step]));
            const rows = staticSteps.length > 0
                ? staticSteps.filter(staticStep => !executionPage.truncated || observedSteps.has(staticStep.stepId)).map((staticStep) => reportStep(
                    scope.stateScope,
                    definitionName,
                    staticStep,
                    observedSteps.get(staticStep.stepId) ?? null,
                ))
                // No static definition for this scope: fall back to what actually ran, which is
                // strictly less than the full checklist. Flagged so the renderer can say so.
                : scope.steps.map((step) => reportStep(
                    scope.stateScope,
                    definitionName,
                    {
                        workflowName: definitionName,
                        stepId: step.stepId,
                        ordinal: 0,
                        kind: step.stepType,
                        dependencies: [],
                        effectKinds: [],
                        report: 'visible',
                        presentation: {kind: 'other'},
                    },
                    step,
                ));
            for (const row of rows.filter((row) => row !== null)) {
                if (steps.length >= WORKFLOW_RUN_REPORT_MAX_STEPS) {
                    truncated = true;
                    break scopeLoop;
                }
                steps.push(row);
            }
        }

        const approvals = await this.loadApprovals(run.id);
        const classifiedPrompt = classifyPendingPrompt(run.pendingPromptJson);
        const pendingPrompt = classifiedPrompt?.kind === 'children'
            && await this.questionSets?.isWaitingForThreadReply(run.id) === true
            ? {kind: 'thread_reply' as const}
            : classifiedPrompt;
        return WorkflowRunReportViewSchema.parse({
            workflowRunId: run.id,
            workflowName: graph.workflowDisplayName ?? run.workflowName,
            rootStateScope: rootScope.stateScope,
            workflowDescription: graph.workflowDescription,
            status: run.status,
            completionSequence: run.completionSequence,
            revision: 0,
            startedAt: run.startedAt?.toISOString() ?? null,
            finishedAt: run.finishedAt?.toISOString() ?? null,
            errorSummary: summarizeError(run.error),
            recovery: parseRecoveryDescriptor(run.status, run.recoveryJson),
            pendingPrompt,
            totals: totalsFrom(steps),
            approvals,
            steps,
            truncated,
            graphUnavailable: graph.unavailable,
        } satisfies z.input<typeof WorkflowRunReportViewSchema>);
    }

    private async loadApprovals(workflowRunId: string): Promise<Array<{
        approvalId: string;
        actionName: string;
        level: 'normal' | 'critical';
        paramsSummary: string;
        status: 'active' | 'approved' | 'denied' | 'commented' | 'expired' | 'cancelled';
        resolvedAt: string | null;
        comment: string | null;
    }>> {
        const rows = await this.waitRequests.createQueryBuilder('wait')
            .where('wait.type = :type', {type: 'approval'})
            .andWhere('(wait.rootWorkflowRunId = :workflowRunId OR wait.workflowRunId = :workflowRunId)', {
                workflowRunId,
            })
            .orderBy("CASE WHEN wait.status = 'active' THEN 0 ELSE 1 END", 'ASC')
            .addOrderBy('wait.createdAt', 'DESC')
            .addOrderBy('wait.id', 'ASC')
            .take(MAX_APPROVALS)
            .getMany();
        const resolutionEvents = await this.loadApprovalResolutionEvents(rows.map(({id}) => id));
        return rows.flatMap((row) => {
            let display: {actionName: string; args: unknown};
            try {
                const raw = JSON.parse(row.promptJson) as unknown;
                const parsed = WorkflowActionApprovalDeliveryPayloadSchema.safeParse(raw);
                if (parsed.success) {
                    display = {
                        actionName: parsed.data.actionName,
                        args: parsed.data.args,
                    };
                } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
                    const record = raw as Record<string, unknown>;
                    const actionName = typeof record.actionName === 'string'
                        ? record.actionName
                        : typeof record.toolName === 'string'
                            ? record.toolName
                            : null;
                    if (actionName === null) return [];
                    display = {actionName, args: record.args};
                } else {
                    return [];
                }
            } catch {
                return [];
            }
            const level = row.approvalLevel === 'critical' ? 'critical' : 'normal';
            const resolution = resolutionEvents.get(row.id) ?? null;
            if (row.status === 'resumed' && isPolicyApproval(resolution?.payloadJson ?? null)) {
                return [];
            }
            return [{
                approvalId: row.id,
                actionName: display.actionName,
                level,
                paramsSummary: truncateSummary(
                    formatApprovalParamsSummary(redactApprovalSensitive(display.args)),
                    MAX_APPROVAL_SUMMARY_CHARS,
                ),
                status: approvalReportStatus(row.status, resolution?.action ?? null, resolution?.payloadJson ?? null),
                resolvedAt: row.status === 'active' ? null : (resolution?.createdAt ?? row.updatedAt).toISOString(),
                comment: approvalComment(resolution?.action ?? null, resolution?.payloadJson ?? null),
            }];
        });
    }

    private async loadApprovalResolutionEvents(
        approvalIds: readonly string[],
    ): Promise<Map<string, ResumeEventEntity>> {
        if (approvalIds.length === 0) return new Map();
        const rows = await this.waitRequests.manager.getRepository(ResumeEventEntity)
            .createQueryBuilder('event')
            .where('event.waitRequestId IN (:...approvalIds)', {approvalIds})
            .andWhere('event.type IN (:...types)', {
                types: [
                    'wait_request.resumed',
                    'wait_request.rejected',
                    'wait_request.expired',
                    'wait_request.cancelled',
                ],
            })
            .orderBy('event.sequence', 'DESC')
            .getMany();
        const byApproval = new Map<string, ResumeEventEntity>();
        for (const row of rows) {
            if (!byApproval.has(row.waitRequestId)) byApproval.set(row.waitRequestId, row);
        }
        return byApproval;
    }

    private async inspectForReport(runId: string, requesterUserId: string): Promise<ReportInspection | null> {
        try {
            const inspection = await this.engineLauncher.getRunInspection(runId, requesterUserId);
            return inspection === null ? null : {...inspection, graphUnavailable: false};
        } catch {
            const authorized = await this.engineLauncher.getResultEnvelope(runId, requesterUserId);
            if (authorized === null) return null;
            const run = await this.runs.findOne({where: {id: runId}, select: {
                id: true, workflowName: true, workflowDisplayName: true, workflowDescription: true, finishedAt: true,
            }});
            if (run === null) return null;
            return {runId: run.id, workflowName: run.workflowName,
                workflowDisplayName: run.workflowDisplayName ?? null, workflowDescription: run.workflowDescription ?? null,
                finishedAt: run.finishedAt?.toISOString() ?? null, definitions: [], graphUnavailable: true};
        }
    }

    async buildStepPayload(input: {workflowRunId: string; requesterUserId: string; stateScope: string; stepId: string; field: 'input' | 'output'}) {
        const inspection = await this.inspectForReport(input.workflowRunId, input.requesterUserId);
        if (inspection === null) return null;
        return this.stepStates.getPayloadForStep(input.workflowRunId, input.stateScope, input.stepId, input.field);
    }

    async buildStepDetails(input: {
        workflowRunId: string;
        requesterUserId: string;
        stateScope: string;
        stepId: string;
    }): Promise<WorkflowRunStepDetails | null> {
        const inspection = await this.inspectForReport(
            input.workflowRunId,
            input.requesterUserId,
        );
        if (inspection === null) return null;
        const definitionName = definitionNameFromScope(input.stateScope);
        const definition = inspection.definitions.find((candidate) =>
            candidate.workflowName === definitionName
        );
        const staticStep = definition?.steps.find((candidate) =>
            candidate.stepId === input.stepId
        );
        const observed = await this.stepStates.getExecutionForStep(
            input.workflowRunId,
            input.stateScope,
            input.stepId,
            {
                includeInput: true,
                includeOutput: true,
                elapsedAt: inspection.finishedAt
                    ? new Date(inspection.finishedAt)
                    : new Date(),
            },
        );
        if (staticStep === undefined && observed === null) return null;
        const presentation = staticStep?.presentation ?? {kind: 'other' as const};
        return WorkflowRunStepDetailsSchema.parse({
            workflowRunId: inspection.runId,
            workflowName: inspection.workflowDisplayName ?? inspection.workflowName,
            workflowDescription: inspection.workflowDescription,
            stateScope: input.stateScope,
            definitionName,
            stepId: input.stepId,
            ordinal: staticStep?.ordinal ?? 0,
            kind: observed?.stepType ?? staticStep?.kind ?? 'unknown',
            status: observed?.status ?? 'pending',
            outcome: observed?.outcome ?? null,
            attempt: observed?.attempt ?? 0,
            startedAt: observed?.startedAt.toISOString() ?? null,
            finishedAt: observed?.finishedAt?.toISOString() ?? null,
            durationMs: observed?.durationMs ?? null,
            errorSummary: summarizeError(observed?.error ?? null),
            inputJson: stringifyDetails(observed?.input),
            outputJson: stringifyDetails(observed?.output),
            presentation: await this.enrichStepPresentation({
                workflowRunId: input.workflowRunId,
                requesterUserId: input.requesterUserId,
                stateScope: input.stateScope,
                stepId: input.stepId,
                stepAttemptIds: observed?.stepAttemptIds ?? [],
                stepOutput: observed?.output,
                presentation,
            }),
        });
    }

    private async enrichStepPresentation(input: {
        workflowRunId: string;
        requesterUserId: string;
        stateScope: string;
        stepId: string;
        stepAttemptIds: readonly number[];
        stepOutput: unknown;
        presentation: StaticStep['presentation'];
    }): Promise<StepPresentation> {
        const presentation = input.presentation;
        if (presentation.kind === 'tool') {
            return {
                kind: 'tool',
                toolName: presentation.toolName,
                integrations: projectIntegrations(presentation.integrations),
            };
        }
        if (presentation.kind === 'agent') {
            return {
                kind: 'agent',
                agentName: presentation.agentName,
                provider: presentation.provider,
                model: presentation.model,
                reasoningEffort: presentation.reasoningEffort,
                systemPrompt: presentation.systemPrompt,
                tools: [...presentation.tools],
                integrations: projectIntegrations(presentation.integrations),
                storages: presentation.storages.map((storage) => ({
                    name: storage.name,
                    target: storage.target,
                    access: storage.access,
                })),
                tokens: await this.agentTokenUsage(
                    input.stepAttemptIds,
                ),
            };
        }
        if (presentation.kind !== 'subworkflow') return {kind: 'other'};
        const collection = presentation.collection;
        const nestedTargets = presentation.targets.filter((target) =>
            target.execution === 'nested'
        );
        const targetNames = new Set(presentation.targets.map((target) => target.workflowName));
        const [scopes, relations] = await Promise.all([
            this.stepStates.listExecutionsForRunScopes(input.workflowRunId, {
                maxRows: MAX_STEP_ROWS,
            }),
            this.runRelations.listChildren(input.workflowRunId),
        ]);
        const exactInlineScopes = new Set(nestedTargets.flatMap((target) =>
            subworkflowItemKeys(collection, input.stepOutput).map((itemKey) =>
                workflowNestedStateScope(
                    input.stateScope,
                    input.stepId,
                    itemKey,
                    target.workflowName,
                )
            )
        ));
        const inlineInstances = scopes
            .filter((scope) => exactInlineScopes.has(scope.stateScope))
            .map((scope) => ({
                workflowRunId: input.workflowRunId,
                stateScope: scope.stateScope,
                workflowName: definitionNameFromScope(scope.stateScope),
                itemKey: null,
                status: scopeStatus(scope),
            }));
        const runtimeStepId = workflowRuntimeStepId(input.stateScope, input.stepId);
        const persistedInstances = (await Promise.all(relations
            .filter((relation) => relation.stepId === runtimeStepId)
            .map(async (relation) => {
                const child = await this.engineLauncher.getRunInspection(
                    relation.childWorkflowRunId,
                    input.requesterUserId,
                );
                if (child === null || !targetNames.has(child.workflowName)) return null;
                return {
                    workflowRunId: child.runId,
                    stateScope: null,
                    workflowName: child.workflowDisplayName ?? child.workflowName,
                    itemKey: relation.itemKey,
                    status: child.status,
                };
            })))
            .filter((instance): instance is NonNullable<typeof instance> => instance !== null);
        return {
            kind: 'subworkflow',
            targets: presentation.targets.map((target) => ({
                workflowName: target.workflowName,
                execution: target.execution,
            })),
            collection: presentation.collection,
            instances: [...inlineInstances, ...persistedInstances],
        };
    }

    private async agentTokenUsage(
        stepAttemptIds: readonly number[],
    ): Promise<{
        input: number | null;
        cachedInput: number | null;
        output: number | null;
        total: number | null;
    }> {
        if (stepAttemptIds.length === 0) {
            return {input: null, cachedInput: null, output: null, total: null};
        }
        const rows = await this.agentRuns.find({
            where: stepAttemptIds.map((workflowStepAttemptId) => ({workflowStepAttemptId})),
            order: {id: 'ASC'},
        });
        return {
            input: completeTokenSum(rows.map((row) => row.inputTokens)),
            cachedInput: completeTokenSum(rows.map((row) => row.cachedInputTokens)),
            output: completeTokenSum(rows.map((row) => row.outputTokens)),
            total: completeTokenSum(rows.map((row) => runTotalTokens(row))),
        };
    }

    private async loadStaticGraph(
        workflowRunId: string,
        requesterUserId: string,
    ): Promise<{
        definitions: Map<string, StaticStep[]>;
        workflowDisplayName: string | null;
        workflowDescription: string | null;
        unavailable: boolean;
    } | null> {
        const inspection = await this.inspectForReport(workflowRunId, requesterUserId);
        if (inspection === null) return null;
        const definitions = new Map<string, StaticStep[]>();
        for (const definition of inspection.definitions) {
            definitions.set(
                definition.workflowName,
                [...definition.steps]
                    .map((step) => ({
                        workflowName: step.workflowName,
                        stepId: step.stepId,
                        ordinal: step.ordinal,
                        kind: step.kind,
                        dependencies: step.dependencies,
                        effectKinds: step.effectKinds,
                        report: step.report,
                        presentation: step.presentation,
                    }))
                    .sort((left, right) => left.ordinal - right.ordinal),
            );
        }
        return {
            definitions,
            workflowDisplayName: inspection.workflowDisplayName,
            workflowDescription: inspection.workflowDescription,
            unavailable: inspection.graphUnavailable,
        };
    }
}

/**
 * Recovers the definition name from a state scope.
 *
 * Root scope is the bare definition name; inline children use `<definitionName>@<hash>`, one scope
 * per nested invocation (and per `forEach` item), so the same definition legitimately appears more
 * than once in a single run.
 */
export function definitionNameFromScope(stateScope: string): string {
    const separator = stateScope.indexOf('@');
    return separator === -1 ? stateScope : stateScope.slice(0, separator);
}

function reportStep(
    stateScope: string,
    definitionName: string,
    staticStep: StaticStep,
    observed: WorkflowRunScopeStepState | null,
): WorkflowRunReportStep | null {
    if (staticStep.report === 'internal' && observed?.status !== 'failed') return null;
    return {
        stateScope,
        definitionName,
        stepId: staticStep.stepId,
        ordinal: staticStep.ordinal,
        kind: observed?.stepType ?? staticStep.kind,
        status: observed?.status ?? 'pending',
        outcome: observed?.outcome ?? null,
        attempt: observed?.attempt ?? 0,
        durationMs: observed?.durationMs ?? null,
        errorSummary: summarizeError(observed?.error ?? null),
    };
}

function totalsFrom(steps: readonly WorkflowRunReportStep[]): WorkflowRunReportView['totals'] {
    let completed = 0;
    let failed = 0;
    let active = 0;
    let pending = 0;
    for (const step of steps) {
        if (step.status === 'completed') completed += 1;
        else if (step.status === 'failed') failed += 1;
        else if (step.status === 'pending') pending += 1;
        else active += 1;
    }
    return {total: steps.length, completed, failed, active, pending};
}

function classifyPendingPrompt(
    pendingPromptJson: string | null,
): WorkflowRunReportPendingPrompt | null {
    if (pendingPromptJson === null) return null;
    let parsed: z.infer<typeof PendingPromptShapeSchema>;
    try {
        parsed = PendingPromptShapeSchema.parse(JSON.parse(pendingPromptJson) as unknown);
    } catch {
        return {kind: 'unknown'};
    }
    if (parsed.kind === 'question_set') {
        return parsed.questionSetId === undefined || parsed.questionSetRevision === undefined
            ? {kind: 'unknown'}
            : {
                kind: 'questions',
                questionSetId: parsed.questionSetId,
                questionSetRevision: parsed.questionSetRevision,
                questionCount: parsed.questions?.length ?? 0,
                inThread: parsed.mode === 'reply',
            };
    }
    if (
        parsed.kind === 'action_set_approval'
        || parsed.kind === 'package_action_approval'
        || parsed.kind === 'dynamic_workflow_launch_approval'
    ) {
        return {kind: 'approval'};
    }
    if (parsed.kind === 'action_set_pending' || parsed.kind === 'package_action_pending') {
        return {kind: 'external'};
    }
    if (parsed.kind === 'persisted_child' || parsed.kind === 'persisted_children') {
        return {kind: 'children'};
    }
    return {kind: 'unknown'};
}

function isPolicyApproval(payloadJson: string | null): boolean {
    if (payloadJson === null) return false;
    try {
        const payload = JSON.parse(payloadJson) as unknown;
        return payload !== null
            && typeof payload === 'object'
            && !Array.isArray(payload)
            && (payload as Record<string, unknown>).source === 'policy';
    } catch {
        return false;
    }
}

function approvalReportStatus(
    waitStatus: WaitRequestEntity['status'],
    action: ResumeEventEntity['action'],
    payloadJson: string | null,
): 'active' | 'approved' | 'denied' | 'commented' | 'expired' | 'cancelled' {
    if (waitStatus === 'active') return 'active';
    if (waitStatus === 'expired') return 'expired';
    if (waitStatus === 'cancelled') return 'cancelled';
    if (waitStatus === 'resumed') return 'approved';
    if (action === 'reject' && approvalComment(action, payloadJson) !== null) return 'commented';
    return 'denied';
}

function approvalComment(
    action: ResumeEventEntity['action'],
    payloadJson: string | null,
): string | null {
    if (action !== 'reject' || payloadJson === null) return null;
    try {
        const payload = JSON.parse(payloadJson) as unknown;
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
        const comment = (payload as Record<string, unknown>).comment;
        if (typeof comment !== 'string' || comment.trim() === '') return null;
        return truncateSummary(redactWorkflowSensitiveString(comment), MAX_APPROVAL_SUMMARY_CHARS);
    } catch {
        return null;
    }
}

function summarizeError(error: string | null): string | null {
    if (error === null) return null;
    const redacted = redactWorkflowSensitiveString(error);
    return redacted.length <= MAX_ERROR_SUMMARY_CHARS
        ? redacted
        : `${redacted.slice(0, MAX_ERROR_SUMMARY_CHARS - 1)}…`;
}

function parseRecoveryDescriptor(
    status: WorkflowRunEntity['status'],
    recoveryJson: string | null,
): WorkflowRunReportView['recovery'] {
    if (status !== 'recovery_required' || recoveryJson === null) return null;
    try {
        const parsed = WorkflowRecoveryDescriptorSchema.safeParse(JSON.parse(recoveryJson) as unknown);
        if (!parsed.success) return null;
        return {
            reason: redactWorkflowSensitiveString(parsed.data.reason).slice(0, MAX_RECOVERY_REASON_CHARS),
            actionId: parsed.data.actionId === null
                ? null
                : redactWorkflowSensitiveString(parsed.data.actionId),
            reconciliationRequired: true,
            authoritativeLookup: parsed.data.authoritativeLookup === null
                ? null
                : redactWorkflowSensitiveString(parsed.data.authoritativeLookup)
                    .slice(0, MAX_RECOVERY_LOOKUP_CHARS),
        };
    } catch {
        return null;
    }
}

function projectIntegrations(integrations: readonly StepIntegration[]): StepIntegration[] {
    return integrations.map((integration) => ({
        workflowAlias: integration.workflowAlias,
        provider: integration.provider,
        ownerKind: integration.ownerKind,
        alias: integration.alias,
        accountId: integration.accountId,
        credentialOwnerUserId: integration.credentialOwnerUserId,
    }));
}

function stringifyDetails(value: unknown): string | null {
    if (value === undefined || value === null) return null;
    try {
        return boundedJsonText(value);
    } catch {
        return null;
    }
}

function completeTokenSum(values: readonly (number | null)[]): number | null {
    if (values.length === 0 || values.some((value) => value === null)) return null;
    return values.reduce<number>((sum, value) => sum + (value ?? 0), 0);
}

function runTotalTokens(
    run: Pick<RunEntity, 'inputTokens' | 'outputTokens' | 'totalTokens'>,
): number | null {
    if (run.totalTokens !== null) return run.totalTokens;
    if (run.inputTokens === null || run.outputTokens === null) return null;
    return run.inputTokens + run.outputTokens;
}

function scopeStatus(scope: WorkflowRunScopeStepStates): string {
    if (scope.steps.some((step) => step.status === 'failed')) return 'failed';
    if (scope.steps.some((step) => step.status === 'started')) return 'running';
    if (scope.steps.some((step) => step.status === 'waiting')) return 'waiting';
    if (scope.steps.length > 0 && scope.steps.every((step) => step.status === 'completed')) {
        return 'completed';
    }
    return 'pending';
}

function subworkflowItemKeys(collection: boolean, output: unknown): string[] {
    if (!collection) return ['single'];
    if (!output || typeof output !== 'object' || Array.isArray(output)) return [];
    const record = output as Record<string, unknown>;
    const keys = new Set<string>();
    if (Array.isArray(record.completed)) {
        for (const value of record.completed) {
            if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
            const key = (value as Record<string, unknown>).key;
            if (typeof key === 'string' && key.length > 0) keys.add(key);
        }
    }
    if (Array.isArray(record.missingKeys)) {
        for (const key of record.missingKeys) {
            if (typeof key === 'string' && key.length > 0) keys.add(key);
        }
    }
    return [...keys];
}
