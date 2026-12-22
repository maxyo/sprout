import type {ApprovalDecision, ApprovalLevel, InlineKeyboardSpec, OutgoingMessage} from '../../core/contracts/chat.types';
import {escapeTelegramHtml} from '../ui/telegram-formatting';

export const TELEGRAM_APPROVAL_PARAMS_MAX_CHARS = 900;
export const TELEGRAM_APPROVAL_COMMENT_MAX_CHARS = 700;
export const TELEGRAM_APPROVAL_DETAILS_MAX_MESSAGE_CHARS = 3_900;
const TELEGRAM_APPROVAL_DETAILS_PREFIX = '<b>Детали approval</b>\n<pre>';
const TELEGRAM_APPROVAL_DETAILS_SUFFIX = '</pre>';

export type TelegramApprovalRequestRenderParams = {
    approvalId: string;
    toolName: string;
    level: ApprovalLevel;
    paramsSummary: string;
};

export function renderTelegramApprovalRequest(params: TelegramApprovalRequestRenderParams): OutgoingMessage {
    const critical = params.level === 'critical';
    const statusLabel = critical ? 'Критическое действие' : 'Подтверждение действия';
    const paramsText = summarizeTelegramApprovalText(params.paramsSummary, TELEGRAM_APPROVAL_PARAMS_MAX_CHARS);
    const escapedParams = paramsText ? `<pre>${escapeTelegramHtml(paramsText)}</pre>` : 'нет';
    const criticalText = critical ? '\n\n<b>Критично:</b> да' : '\n\n<b>Критично:</b> нет';
    return {
        text: [
            `${critical ? '🔴' : '🔵'} <b>${statusLabel}</b>`,
            `<b>Действие:</b> <code>${escapeTelegramHtml(params.toolName)}</code>`,
            `<b>Уровень:</b> ${escapeTelegramHtml(params.level)}`,
            `<b>Параметры / контекст:</b>`,
            escapedParams,
        ].join('\n') + criticalText,
        parseMode: 'HTML',
        inlineKeyboard: buildTelegramApprovalKeyboard(params.approvalId),
    };
}

export function renderTelegramApprovalResolved(
    approvalId: string,
    toolName: string,
    decision: ApprovalDecision | {action: 'timeout'},
): OutgoingMessage {
    const status = decision.action === 'approved'
        ? '✅ <b>Подтверждено</b>'
        : decision.action === 'denied'
            ? '❌ <b>Отклонено</b>'
            : decision.action === 'commented'
                ? '💬 <b>Комментарий отправлен</b>'
                : '⏰ <b>Время ожидания истекло</b>';
    const suffix = decision.action === 'timeout' ? '\nДействие отклонено.' : '';
    const comment = decision.action === 'commented'
        ? summarizeTelegramApprovalText(decision.comment, TELEGRAM_APPROVAL_COMMENT_MAX_CHARS)
        : '';
    return {
        text: [
            status,
            `<b>Действие:</b> <code>${escapeTelegramHtml(toolName)}</code>`,
            ...(comment ? ['<b>Комментарий:</b>', `<blockquote>${escapeTelegramHtml(comment)}</blockquote>`] : []),
        ].join('\n') + suffix,
        parseMode: 'HTML',
        inlineKeyboard: [[{kind: 'callback', label: 'Подробнее', data: `approve:${approvalId}:details`}]],
    };
}

export function renderTelegramApprovalDetails(details: string): OutgoingMessage {
    const escapedDetails = truncateEscapedTelegramHtml(
        details,
        TELEGRAM_APPROVAL_DETAILS_MAX_MESSAGE_CHARS
            - TELEGRAM_APPROVAL_DETAILS_PREFIX.length
            - TELEGRAM_APPROVAL_DETAILS_SUFFIX.length,
    );
    return {
        text: `${TELEGRAM_APPROVAL_DETAILS_PREFIX}${escapedDetails}${TELEGRAM_APPROVAL_DETAILS_SUFFIX}`,
        parseMode: 'HTML',
    };
}

export function summarizeTelegramApprovalText(value: string, maxChars: number): string {
    const normalized = value.trim();
    if (normalized.length <= maxChars) return normalized;
    return `${normalized.slice(0, Math.max(0, maxChars - 1))}…`;
}

function buildTelegramApprovalKeyboard(approvalId: string): InlineKeyboardSpec {
    return [
        [
            {kind: 'callback', label: '✅ Подтвердить', data: `approve:${approvalId}:approved`},
            {kind: 'callback', label: '❌ Отклонить', data: `approve:${approvalId}:denied`},
        ],
        [
            {kind: 'callback', label: '💬 Комментарий', data: `approve:${approvalId}:comment`},
            {kind: 'callback', label: 'ℹ️ Подробнее', data: `approve:${approvalId}:details`},
        ],
    ];
}

function truncateEscapedTelegramHtml(value: string, maxChars: number): string {
    let out = '';
    for (const char of value.trim()) {
        const escaped = escapeTelegramHtml(char);
        if (out.length + escaped.length > maxChars) {
            return out.length < maxChars ? `${out.slice(0, Math.max(0, maxChars - 1))}…` : out;
        }
        out += escaped;
    }
    return out;
}

export const TELEGRAM_DIALOG_FINISH_CALLBACK_PREFIX = 'wfdf';

/** A dialog question is a plain message: the person answers with their next message here. */
export function renderTelegramDialogQuestion(message: string, workflowRunId: string): OutgoingMessage {
    return {
        text: `${escapeTelegramHtml(message)}\n\n<i>Ответьте следующим сообщением.</i>`,
        parseMode: 'HTML',
        inlineKeyboard: [[{
            kind: 'callback',
            label: 'Хватит, строй план',
            data: `${TELEGRAM_DIALOG_FINISH_CALLBACK_PREFIX}:${workflowRunId}`,
        }]],
    };
}
