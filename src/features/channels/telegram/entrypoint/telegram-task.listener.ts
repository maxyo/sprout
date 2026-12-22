import {
    Injectable,
    Logger,
    Optional,
    type OnApplicationShutdown,
} from '@nestjs/common';
import {OnEvent} from '@nestjs/event-emitter';
import {AppConfig} from '../../../../platform/config/app.config';
import {toErrorMessage} from '../../../../shared/utils/error-format';
import {formatLlmUserFacingError} from '../../../agents/llm/user-facing-errors';
import type {ChatContext, OutgoingMessage} from '../../core/contracts/chat.types';
import {CONVERSATION_TURN_FAILURE_TEXT} from '../../core/queue/conversation-turn-queue.contracts';
import {ConversationTraceExportService} from '../../core/trace/conversation-trace-export.service';
import {TelegramApprovalGateway} from '../approvals/telegram-approval.gateway';
import {TelegramClientService} from '../client/telegram-client.service';
import {TelegramInteractionGateway} from '../interaction/telegram-interaction.gateway';
import {TelegramScheduleService} from '../schedules/telegram-schedule.service';
import {TelegramWorkflowService} from '../workflows/telegram-workflow.service';
import {
    TELEGRAM_TASK_REQUESTED_EVENT,
    type TelegramTask,
    type TelegramTaskRequestedEvent,
} from './telegram-task.events';

const TYPING_PULSE_MS = 4_500;
const INTERACTION_POLL_MS = 250;


/**
 * Executes Telegram background tasks announced by the entrypoint.
 *
 * One place owns the typing indicator, the single reply and the single error notice, so every task
 * behaves the same way and no handler has to hand-roll another `void promise.catch(...)` chain.
 */
@Injectable()
export class TelegramTaskListener implements OnApplicationShutdown {
    private readonly logger = new Logger(TelegramTaskListener.name);
    private readonly active = new Set<Promise<void>>();

    constructor(
        private readonly configService: AppConfig,
        private readonly client: TelegramClientService,
        private readonly interaction: TelegramInteractionGateway,
        private readonly approval: TelegramApprovalGateway,
        private readonly workflows: TelegramWorkflowService,
        @Optional() private readonly schedules?: TelegramScheduleService,
        @Optional() private readonly traceExporter?: ConversationTraceExportService,
    ) {}

    async onApplicationShutdown(): Promise<void> {
        await Promise.all([...this.active]);
    }

    @OnEvent(TELEGRAM_TASK_REQUESTED_EVENT)
    onTelegramTaskRequested(event: TelegramTaskRequestedEvent): void {
        const task = this.run(event)
            .finally(() => {
                this.active.delete(task);
            });
        this.active.add(task);
    }

    /** Runs one task to completion. Exposed so tests can await a task without racing the emitter. */
    async run(event: TelegramTaskRequestedEvent): Promise<void> {
        try {
            // The comment flow drives its own dialog and must not paint a typing indicator over it.
            if (event.task.kind === 'approval_comment') {
                await this.runApprovalCommentFlow(event.chat, event.task.approvalId);
                return;
            }
            await this.withTyping(event.chat.channelId, async () => {
                const message = await this.execute(event.chat, event.task);
                if (message !== null) await this.client.postReply(event.chat, message);
            });
        } catch (error) {
            await this.reportFailure(event.chat, event.task.kind, error);
        }
    }

    private async execute(chat: ChatContext, task: TelegramTask): Promise<OutgoingMessage | null> {
        switch (task.kind) {
            case 'workflow_run':
                return this.workflows.run(chat.userId, task.name, task.extra, chat);
            case 'workflow_status':
                return this.workflows.status(chat.userId, task.workflowRunId);
            case 'workflow_cancel':
                return this.workflows.cancel(chat.userId, task.workflowRunId);
            case 'workflow_answer':
                return this.workflows.answer(
                    chat.userId,
                    task.workflowRunId,
                    task.questionSetId,
                    task.questionSetRevision,
                    task.waitRequestId,
                    task.rawResponse,
                );
            case 'schedule_create': {
                if (!this.schedules) {
                    return {text: 'Расписания не подключены в этой сборке.'};
                }
                return this.schedules.createWithForm(chat);
            }
            case 'trace_export': {
                if (!this.traceExporter) {
                    return {text: 'Trace export не подключён в этой сборке.'};
                }
                const result = await this.traceExporter.exportToPrivate(chat);
                return {
                    text: `Trace archive отправлен вам приватно: ${result.sessionRunCount} agent runs, `
                        + `${result.workflowCount} workflow runs.`,
                };
            }
            default:
                return null;
        }
    }

    private async runApprovalCommentFlow(chat: ChatContext, approvalId: string): Promise<void> {
        const ready = await this.waitForNoActiveInteraction(chat);
        if (!ready) return;
        if (await this.approval.checkApprovalActor(approvalId, chat.externalUserId) !== 'ok') return;
        const toolName = await this.approval.getApprovalToolName(approvalId) ?? 'действие';
        const answer = await this.interaction.askText({
            ctx: chat,
            question: `💬 Комментарий к approval для "${toolName}"`,
        });
        if (!answer || 'cancelled' in answer) return;
        const comment = answer.value.trim();
        if (!comment) return;
        const result = await this.approval.resolveComment(approvalId, chat.externalUserId, comment);
        if (result === 'not_found') {
            await this.client.postReply(chat, {
                text: 'Approval уже завершён или время ожидания истекло.',
            });
        }
    }

    private async waitForNoActiveInteraction(chat: ChatContext): Promise<boolean> {
        const startedAt = Date.now();
        const timeoutMs = this.configService.mcpApprovalTimeoutMs;
        while (
            this.interaction.findActiveTextListener(chat)
            || this.interaction.findActiveFormListener(chat)
        ) {
            if (Number.isFinite(timeoutMs) && Date.now() - startedAt > timeoutMs) return false;
            await delay(INTERACTION_POLL_MS);
        }
        return true;
    }

    // Telegram clears the typing action after ~5s, so re-send it until the work resolves.
    private async withTyping<T>(channelId: string, action: () => Promise<T>): Promise<T> {
        const pulse = (): void => {
            void this.client.sendTyping(channelId);
        };
        pulse();
        const interval = setInterval(pulse, TYPING_PULSE_MS);
        try {
            return await action();
        } finally {
            clearInterval(interval);
        }
    }

    private async reportFailure(
        chat: ChatContext,
        kind: TelegramTask['kind'],
        error: unknown,
    ): Promise<void> {
        this.logger.warn(`Telegram ${kind} task failed: ${toErrorMessage(error)}`);
        try {
            await this.client.postReply(chat, {
                text: formatLlmUserFacingError(error) ?? CONVERSATION_TURN_FAILURE_TEXT,
            });
        } catch (replyError) {
            this.logger.warn(
                `Failed to report Telegram ${kind} task error: ${toErrorMessage(replyError)}`,
            );
        }
    }
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        if (typeof timer.unref === 'function') timer.unref();
    });
}
