import {Injectable, Optional} from '@nestjs/common';
import {z} from 'zod';
import {UserService} from '../../identity/users/user.service';
import {TeamModulePolicyService} from '../../modules/team-module-policy.service';
import {WorkflowCatalogRegistryService} from '../../workflows/catalog/workflow-catalog-registry.service';
import {WorkflowEngineLaunchService} from '../../workflows/engine/workflow-engine-launch.service';
import {WorkflowEngineStateNotFoundError} from '../../workflows/engine/state/state-common';
import {WorkflowQuestionSetService, type WorkflowQuestionSetState} from '../../workflows/engine/state/workflow-question-set.service';
import {WorkflowValueSchema, stableSha256, type WorkflowValue} from '../../workflows/engine/common';
import {WORKFLOW_DIALOG_FINISH_SENTINEL} from '../../workflows/engine/workflow-dialog';
import type {WorkflowResultEnvelope} from '../../workflows/engine/result-envelope';
import {WorkflowRunService, type WorkflowRunSummary} from '../../workflows/runtime/workflow-run.service';
import type {ChatContext, OutgoingMessage} from './contracts/chat.types';
import {
    isRateableWorkflowRunReportStatus,
    type WorkflowRunReportView,
    type WorkflowRunStepDetails,
} from './workflow-run-report';
import {WorkflowRunReportViewService} from './workflow-run-report-view.service';
import {WorkflowRunFeedbackService} from '../../workflows/runtime/workflow-run-feedback.service';
import type {WorkflowRunFeedbackRating} from '../../workflows/entities/workflow-run-feedback.entity';

export type PendingQuestionSetTuple = {
    workflowRunId: string;
    questionSetId: string;
    questionSetRevision: number;
};

export type PendingQuestion = {
    id: string;
    prompt: string;
    required: boolean;
};

@Injectable()
export class WorkflowInteractionService {
    constructor(
        private readonly users: UserService,
        private readonly workflowRuns: WorkflowRunService,
        private readonly catalog: WorkflowCatalogRegistryService,
        private readonly engineLauncher: WorkflowEngineLaunchService,
        private readonly modulePolicies: TeamModulePolicyService,
        private readonly questionSets: WorkflowQuestionSetService,
        @Optional() private readonly runReports?: WorkflowRunReportViewService,
        @Optional() private readonly runFeedback?: WorkflowRunFeedbackService,
    ) {}

    async list(userId: string): Promise<OutgoingMessage> {
        const user = await this.users.getOrCreateCanonical(userId);
        const workflows = (await this.catalog.listActiveWorkflows())
            .filter((workflow) => this.canAccessWorkflow(
                workflow.packageName,
                workflow.name,
                user.teamId,
            ));
        if (workflows.length === 0) return {text: 'Сценарии пока не зарегистрированы.'};
        return {
            text: [
                '*Доступные сценарии:*',
                ...workflows.map((workflow) => `• \`${workflow.name}\` — ${workflow.packageName}@${workflow.packageVersion}`),
                '',
                'Запуск: `/workflow <имя> [JSON inputs или key=value]`',
                'Статус: `/workflow status <runId>`; отмена: `/workflow cancel <runId>`',
            ].join('\n'),
        };
    }

    async launch(input: {
        userId: string;
        workflowName: string;
        rawInputs: string;
        chat: ChatContext;
        idempotency?: {scope: string; key: string};
    }): Promise<OutgoingMessage> {
        const workflowName = input.workflowName.trim();
        if (!workflowName) return {text: 'Использование: `/workflow <имя> [параметры]`. Список — `/workflows`.'};
        const user = await this.users.getOrCreateCanonical(input.userId);
        const workflow = await this.catalog.getActiveWorkflow(workflowName);
        if (!workflow || !this.canAccessWorkflow(workflow.packageName, workflow.name, user.teamId)) {
            return {text: `Workflow \`${workflowName}\` не найден. Список — \`/workflows\`.`};
        }
        try {
            const launch = await this.engineLauncher.launch({
                workflowName: workflow.name,
                userId: input.userId,
                teamId: user.teamId,
                inputs: parseWorkflowInputs(workflow.inputSchema, input.rawInputs),
                context: {},
                destination: {
                    channel: input.chat.channel,
                    context: input.chat,
                },
                resultDelivery: 'channel',
                // Launched by a human standing in the channel: a live report is the point.
                realtimeReport: true,
                ...(input.idempotency ? {
                    idempotencyScope: input.idempotency.scope,
                    idempotencyKey: input.idempotency.key,
                } : {}),
            });
            return {text: renderLaunch(launch.envelope.runId, launch.envelope.status)};
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return {text: `Workflow \`${workflowName}\` не принят:\n${message}`};
        }
    }

    async status(userId: string, workflowRunId: string): Promise<OutgoingMessage> {
        const runId = workflowRunId.trim();
        if (!runId) return {text: 'Использование: `/workflow status <runId>`.'};
        const user = await this.users.getOrCreateCanonical(userId);
        const run = await this.workflowRuns.getAccessibleRun(user, runId);
        return run ? {text: renderStatus(run)} : {text: 'Workflow run не найден.'};
    }

    async cancel(userId: string, workflowRunId: string): Promise<OutgoingMessage> {
        const runId = workflowRunId.trim();
        if (!runId) return {text: 'Использование: `/workflow cancel <runId>`.'};
        const user = await this.users.getOrCreateCanonical(userId);
        const result = await this.workflowRuns.cancelAccessibleRun(user, runId);
        if (!result.ok) {
            return {text: result.error === 'not_found'
                ? 'Workflow run не найден.'
                : 'Workflow run уже завершён и не может быть отменён.'};
        }
        return {text: `Workflow run \`${result.run.id}\` отменён.\nStatus: \`${result.run.status}\``};
    }

    async answer(input: {
        userId: string;
        workflowRunId: string;
        questionSetId: string;
        questionSetRevision: string;
        questionId: string;
        rawResponse: string;
    }): Promise<OutgoingMessage> {
        const workflowRunId = input.workflowRunId.trim();
        const questionSetId = input.questionSetId.trim();
        const questionId = input.questionId.trim();
        const revision = Number(input.questionSetRevision);
        if (!workflowRunId || !questionSetId || !questionId || !Number.isInteger(revision) || revision < 1 || !input.rawResponse.trim()) {
            return {text: 'Использование: `/workflow answer <runId> <questionSetId> <revision> <questionId> <JSON answer>`.'};
        }

        const user = await this.users.getOrCreateCanonical(input.userId);
        let state: WorkflowQuestionSetState;
        try {
            state = await this.questionSets.get({
                questionSetId,
                ownerUserId: input.userId,
                teamId: user.teamId,
            });
        } catch (error) {
            if (error instanceof WorkflowEngineStateNotFoundError) {
                return {text: 'Workflow run не ожидает ответа на вопрос.'};
            }
            throw error;
        }
        if (state.workflowRunId !== workflowRunId
            || state.revision !== revision
            || state.status !== 'open'
            || !state.waitRequestIds.includes(questionId)) {
            return {text: 'Question tuple устарел или не относится к этому workflow run.'};
        }
        let response: WorkflowValue;
        try {
            response = WorkflowValueSchema.parse(JSON.parse(input.rawResponse));
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return {text: `Некорректный JSON-ответ: ${message}`};
        }
        state = await this.questionSets.submitAnswer({
            answerId: stableSha256({
                actorUserId: input.userId,
                questionSetId,
                questionSetRevision: revision,
                waitRequestId: questionId,
                response,
            }),
            questionSetId,
            questionSetRevision: revision,
            waitRequestId: questionId,
            ownerUserId: input.userId,
            teamId: user.teamId,
            actorUserId: input.userId,
            response,
        });
        return {text: state.status === 'answered'
            ? `Ответ принят. Workflow run \`${state.workflowRunId}\` поставлен на продолжение.`
            : `Ответ сохранён. Question set: \`${state.status}\`.`};
    }

    /**
     * Live report view for one run, scoped to the requesting user.
     *
     * The user id must be the *clicking* actor, not the run owner: access is enforced by the run's
     * own read fence inside the view service.
     */
    async getRunReport(
        userId: string,
        workflowRunId: string,
    ): Promise<WorkflowRunReportView | null> {
        const runId = workflowRunId.trim();
        if (!runId || this.runReports === undefined) return null;
        const user = await this.users.getOrCreateCanonical(userId);
        return this.runReports.build({workflowRunId: runId, requesterUserId: user.userId});
    }

    async getRunStepDetails(
        userId: string,
        input: {workflowRunId: string; stateScope: string; stepId: string},
    ): Promise<WorkflowRunStepDetails | null> {
        if (this.runReports === undefined) return null;
        const user = await this.users.getOrCreateCanonical(userId);
        return this.runReports.buildStepDetails({
            ...input,
            requesterUserId: user.userId,
        });
    }

    async submitRunFeedback(
        userId: string,
        input: {workflowRunId: string; rating: WorkflowRunFeedbackRating},
    ): Promise<'saved' | 'not_accessible' | 'not_terminal' | 'unavailable'> {
        const workflowRunId = input.workflowRunId.trim();
        if (!workflowRunId || this.runReports === undefined || this.runFeedback === undefined) {
            return 'unavailable';
        }
        const user = await this.users.getOrCreateCanonical(userId);
        const view = await this.runReports.build({
            workflowRunId,
            requesterUserId: user.userId,
        });
        if (view === null) return 'not_accessible';
        if (!isRateableWorkflowRunReportStatus(view.status)) return 'not_terminal';
        await this.runFeedback.save({
            workflowRunId,
            actorUserId: user.userId,
            rating: input.rating,
        });
        return 'saved';
    }

    /**
     * The question set a waiting run expects this user to answer, or a typed reason why not.
     */
    async getPendingQuestionSet(
        userId: string,
        workflowRunId: string,
    ): Promise<
        | {
            status: 'ok';
            tuple: PendingQuestionSetTuple;
            questions: PendingQuestion[];
            inThread: boolean;
        }
        | {status: 'not_waiting' | 'not_responder'}
    > {
        const runId = workflowRunId.trim();
        if (!runId) return {status: 'not_waiting'};
        const user = await this.users.getOrCreateCanonical(userId);
        const view = await this.runReports?.build({
            workflowRunId: runId,
            requesterUserId: user.userId,
        });
        const pending = view?.pendingPrompt;
        if (pending === undefined || pending === null || pending.kind !== 'questions') {
            return {status: 'not_waiting'};
        }
        let waiter: Awaited<ReturnType<WorkflowQuestionSetService['resolveWaiterForActor']>>;
        try {
            waiter = await this.questionSets.resolveWaiterForActor({
                questionSetId: pending.questionSetId,
                ownerUserId: user.userId,
                teamId: user.teamId,
                actorUserId: user.userId,
            });
        } catch (error) {
            if (error instanceof WorkflowEngineStateNotFoundError) return {status: 'not_responder'};
            throw error;
        }
        if (waiter === null) return {status: 'not_responder'};
        return {
            status: 'ok',
            tuple: {
                workflowRunId: waiter.workflowRunId,
                questionSetId: pending.questionSetId,
                questionSetRevision: waiter.revision,
            },
            questions: waiter.questions.map(parsePendingQuestion)
                .filter((question): question is PendingQuestion => question !== null),
            inThread: pending.inThread,
        };
    }

    /**
     * Submits form answers for a question set.
     *
     * The only place the `{questionId: answer}` response shape is constructed. The engine treats
     * `response` as an opaque value, so if each channel built its own shape the same question set
     * would answer differently depending on where it was answered from.
     */
    async submitQuestionSetAnswers(input: {
        userId: string;
        workflowRunId: string;
        questionSetId: string;
        questionSetRevision: number;
        answers: Record<string, string>;
    }): Promise<{ok: true; message: string} | {ok: false; error: string}> {
        const user = await this.users.getOrCreateCanonical(input.userId);
        let waiter: Awaited<ReturnType<WorkflowQuestionSetService['resolveWaiterForActor']>>;
        try {
            waiter = await this.questionSets.resolveWaiterForActor({
                questionSetId: input.questionSetId,
                ownerUserId: user.userId,
                teamId: user.teamId,
                actorUserId: user.userId,
            });
        } catch (error) {
            if (error instanceof WorkflowEngineStateNotFoundError) {
                return {ok: false, error: 'Workflow run не ожидает ответа на вопрос.'};
            }
            throw error;
        }
        if (waiter === null) {
            return {ok: false, error: 'Вы не входите в список отвечающих по этому набору вопросов.'};
        }
        if (
            waiter.workflowRunId !== input.workflowRunId.trim()
            || waiter.revision !== input.questionSetRevision
        ) {
            return {ok: false, error: 'Набор вопросов устарел — откройте статус запуска заново.'};
        }
        const response = WorkflowValueSchema.parse(input.answers);
        const state = await this.questionSets.submitAnswer({
            answerId: stableSha256({
                actorUserId: user.userId,
                questionSetId: input.questionSetId,
                questionSetRevision: waiter.revision,
                waitRequestId: waiter.waitRequestId,
                response,
            }),
            questionSetId: input.questionSetId,
            questionSetRevision: waiter.revision,
            waitRequestId: waiter.waitRequestId,
            ownerUserId: user.userId,
            teamId: user.teamId,
            actorUserId: user.userId,
            response,
        });
        return {
            ok: true,
            message: state.status === 'answered'
                ? `Ответ принят. Workflow run \`${state.workflowRunId}\` продолжается.`
                : `Ответ сохранён. Question set: \`${state.status}\`.`,
        };
    }

    /**
     * Ends a thread dialog from its "finish" button by answering the open
     * reply-mode question with the finish sentinel; the dialog fold records it
     * as `endedBy: user_finish`.
     */
    async finishDialog(
        userId: string,
        workflowRunId: string,
    ): Promise<{ok: true; message: string} | {ok: false; error: string}> {
        const pending = await this.getPendingQuestionSet(userId, workflowRunId);
        if (pending.status !== 'ok') {
            return {
                ok: false,
                error: pending.status === 'not_waiting'
                    ? 'Этот диалог уже не ждёт ответа.'
                    : 'Завершить диалог может только назначенный отвечающий.',
            };
        }
        const question = pending.questions.at(0);
        if (!pending.inThread || question === undefined || pending.questions.length !== 1) {
            return {ok: false, error: 'Этот вопрос не является диалогом в треде.'};
        }
        const result = await this.submitQuestionSetAnswers({
            userId,
            ...pending.tuple,
            answers: {[question.id]: WORKFLOW_DIALOG_FINISH_SENTINEL},
        });
        return result.ok
            ? {ok: true, message: 'Диалог завершён, продолжаю с тем, что уже известно.'}
            : result;
    }

    private canAccessWorkflow(packageName: string, workflowName: string, teamId: string | null): boolean {
        return this.modulePolicies.checkAccess({
            moduleId: packageName,
            kind: 'workflow',
            capability: workflowName,
            teamId,
        }).ok;
    }
}

/** Matches the DSL `questionSet.questions[]` shape; anything else is skipped, not guessed at. */
const PendingQuestionSchema = z.object({
    id: z.string().min(1).max(128),
    prompt: z.string().min(1).max(10_000),
    required: z.boolean().default(true),
}).loose();

function parsePendingQuestion(value: unknown): PendingQuestion | null {
    const parsed = PendingQuestionSchema.safeParse(value);
    return parsed.success
        ? {id: parsed.data.id, prompt: parsed.data.prompt, required: parsed.data.required}
        : null;
}

function parseWorkflowInputs(inputSchema: Readonly<Record<string, unknown>>, rawInputs: string): Record<string, unknown> {
    const trimmed = rawInputs.trim();
    if (!trimmed) return {};
    if (trimmed.startsWith('{')) {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('Workflow inputs must be a JSON object.');
        }
        return parsed as Record<string, unknown>;
    }
    const properties = readSchemaProperties(inputSchema);
    const inputs: Record<string, unknown> = {};
    const freeParts: string[] = [];
    for (const token of trimmed.split(/\s+/u)) {
        const match = token.match(/^([A-Za-z][\w-]*)=(.*)$/u);
        if (!match || !(match[1] in properties)) {
            freeParts.push(token);
            continue;
        }
        inputs[match[1]] = coerceInput(properties[match[1]], stripQuotes(match[2]));
    }
    const freeText = freeParts.join(' ');
    if ('userMessage' in properties && inputs.userMessage === undefined) inputs.userMessage = freeText;
    if ('prompt' in properties && inputs.prompt === undefined) inputs.prompt = freeText;
    return inputs;
}

function readSchemaProperties(schema: Readonly<Record<string, unknown>>): Record<string, Record<string, unknown>> {
    const properties = schema.properties;
    if (properties === null || typeof properties !== 'object' || Array.isArray(properties)) return {};
    return Object.fromEntries(Object.entries(properties).flatMap(([key, value]) => (
        value !== null && typeof value === 'object' && !Array.isArray(value)
            ? [[key, value as Record<string, unknown>]]
            : []
    )));
}

function coerceInput(schema: Record<string, unknown>, value: string): unknown {
    const declared = schema.type;
    const type = Array.isArray(declared)
        ? declared.find((candidate): candidate is string => typeof candidate === 'string' && candidate !== 'null')
        : typeof declared === 'string' ? declared : undefined;
    if (type === 'integer' || type === 'number') {
        const number = Number(value);
        return Number.isFinite(number) ? number : value;
    }
    if (type === 'boolean') return value === '1' || value.toLowerCase() === 'true';
    if (type === 'array' || type === 'object') {
        try {
            return JSON.parse(value) as unknown;
        } catch {
            return value;
        }
    }
    return value;
}

function stripQuotes(value: string): string {
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
        return value.slice(1, -1);
    }
    return value;
}

function renderLaunch(workflowRunId: string, status: WorkflowResultEnvelope<unknown>['status'] = 'running'): string {
    const runId = workflowRunId.trim();
    return `Workflow принят.\nStatus: \`${status}\`\n\nWorkflow run ID: \`${runId}\`\nStatus: \`/workflow status ${runId}\`\nCancel: \`/workflow cancel ${runId}\``;
}

function renderStatus(run: WorkflowRunSummary): string {
    const lines = [`Workflow run \`${run.id}\``, `Workflow: \`${run.workflowName}\``, `Status: \`${run.status}\``];
    if (run.finishedAt) lines.push(`Finished: ${run.finishedAt.toISOString()}`);
    if (run.error) lines.push(`Error: ${run.error}`);
    if (run.status === 'completed' && run.output !== null) {
        lines.push(`Output:\n\`\`\`\n${truncateStatusValue(run.output)}\n\`\`\``);
    }
    return lines.join('\n');
}

function truncateStatusValue(value: unknown): string {
    const rendered = typeof value === 'string' ? value : JSON.stringify(value, null, 2) || String(value);
    return rendered.length > 2800 ? `${rendered.slice(0, 2800)}...` : rendered;
}
