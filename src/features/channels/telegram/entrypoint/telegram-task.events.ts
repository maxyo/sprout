import type {ChatContext} from '../../core/contracts/chat.types';

/**
 * Emitted by the Telegram entrypoint for work that must not block the update handler.
 *
 * The entrypoint stays a transport translator: it validates access, builds the chat context and
 * emits. Everything long-running — workflow calls, schedule dialogs, approval comment flows —
 * belongs to the listener, which owns the typing indicator, the reply and the error notice.
 */
export const TELEGRAM_TASK_REQUESTED_EVENT = 'telegram.task.requested' as const;

export type TelegramTask =
    | {readonly kind: 'workflow_run'; readonly name: string; readonly extra: string}
    | {readonly kind: 'workflow_status'; readonly workflowRunId: string}
    | {readonly kind: 'workflow_cancel'; readonly workflowRunId: string}
    | {
        readonly kind: 'workflow_answer';
        readonly workflowRunId: string;
        readonly questionSetId: string;
        readonly questionSetRevision: string;
        readonly waitRequestId: string;
        readonly rawResponse: string;
    }
    | {readonly kind: 'schedule_create'}
    | {readonly kind: 'trace_export'}
    | {readonly kind: 'approval_comment'; readonly approvalId: string};

export type TelegramTaskRequestedEvent = {
    readonly chat: ChatContext;
    readonly task: TelegramTask;
};
