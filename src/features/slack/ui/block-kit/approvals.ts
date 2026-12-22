import {ACTION_IDS, VIEW_CALLBACK_IDS} from './ids';

export const SLACK_SECTION_TEXT_MAX_CHARS = 3_000;
const SLACK_CODE_BLOCK_OVERHEAD_CHARS = 8;
const SLACK_APPROVAL_DETAILS_CHUNK_CHARS = SLACK_SECTION_TEXT_MAX_CHARS - SLACK_CODE_BLOCK_OVERHEAD_CHARS;

export type ApprovalBlocksParams = {
    approvalId: string;
    toolName: string;
    paramsSummary: string;
    level: 'normal' | 'critical';
};

export function buildApprovalRequestBlocks(params: ApprovalBlocksParams): unknown[] {
    const {approvalId, toolName, paramsSummary, level} = params;
    const isCritical = level === 'critical';
    const emoji = isCritical ? ':red_circle:' : ':large_blue_circle:';
    const label = isCritical ? 'КРИТИЧЕСКОЕ ДЕЙСТВИЕ' : 'Подтверждение действия';

    const blocks: unknown[] = [
        {
            type: 'section',
            text: {type: 'mrkdwn', text: `${emoji} *${label}*\n\nИнструмент: \`${toolName}\``},
        },
    ];

    if (paramsSummary) {
        blocks.push(...buildParamsBlocks(paramsSummary));
    }

    if (isCritical) {
        blocks.push({
            type: 'context',
            elements: [{type: 'mrkdwn', text: ':warning: _Это действие может изменить код, создать PR или изменить статус задачи._'}],
        });
    }

    blocks.push({
        type: 'actions',
        elements: [
            {
                type: 'button',
                text: {type: 'plain_text', text: 'Подтвердить'},
                style: 'primary',
                action_id: ACTION_IDS.approvalApprove,
                value: approvalId,
            },
            {
                type: 'button',
                text: {type: 'plain_text', text: 'Запретить'},
                style: 'danger',
                action_id: ACTION_IDS.approvalDeny,
                value: approvalId,
            },
            {
                type: 'button',
                text: {type: 'plain_text', text: 'Комментарий'},
                action_id: ACTION_IDS.approvalComment,
                value: approvalId,
            },
            {
                type: 'button',
                text: {type: 'plain_text', text: 'Подробнее'},
                action_id: ACTION_IDS.approvalDetails,
                value: approvalId,
            },
        ],
    });

    return blocks;
}

function buildParamsBlocks(paramsSummary: string): unknown[] {
    const chunks = chunkText(paramsSummary, 2600);
    return chunks.map((chunk, index) => ({
        type: 'section',
        text: {
            type: 'mrkdwn',
            text: `${index === 0 ? '*Параметры:*\n' : ''}\`\`\`\n${chunk}\n\`\`\``,
        },
    }));
}

function chunkText(text: string, max: number): string[] {
    const chunks: string[] = [];
    for (let start = 0; start < text.length; start += max) {
        chunks.push(text.slice(start, start + max));
    }
    return chunks.length > 0 ? chunks : [''];
}

export function buildApprovalCommentModal(approvalId: string, toolName: string): unknown {
    return {
        type: 'modal',
        callback_id: VIEW_CALLBACK_IDS.approvalCommentSubmit,
        private_metadata: JSON.stringify({approvalId}),
        title: {type: 'plain_text', text: 'Комментарий'},
        submit: {type: 'plain_text', text: 'Отправить'},
        close: {type: 'plain_text', text: 'Отмена'},
        blocks: [
            {
                type: 'section',
                text: {type: 'mrkdwn', text: `Инструмент \`${toolName}\` не будет выполнен.\nВаш комментарий будет передан ассистенту.`},
            },
            {
                type: 'input',
                block_id: 'approval_comment_block',
                label: {type: 'plain_text', text: 'Комментарий'},
                element: {
                    type: 'plain_text_input',
                    action_id: 'approval_comment_input',
                    multiline: true,
                    placeholder: {type: 'plain_text', text: 'Напишите, что хотите передать ассистенту...'},
                },
            },
        ],
    };
}

export function buildApprovalResolvedBlocks(
    approvalId: string,
    toolName: string,
    decision: {action: 'approved' | 'denied' | 'commented'; comment?: string},
): unknown[] {
    const statusMap = {
        approved: `*${toolName}* — подтверждён`,
        denied: `*${toolName}* — отклонён`,
        commented: `*${toolName}* — отклонён с комментарием`,
    };
    const blocks: unknown[] = [
        {type: 'section', text: {type: 'mrkdwn', text: statusMap[decision.action]}},
    ];
    if (decision.action === 'commented' && decision.comment) {
        blocks.push({
            type: 'context',
            elements: [{type: 'mrkdwn', text: `> ${decision.comment}`}],
        });
    }
    blocks.push({
        type: 'actions',
        elements: [{
            type: 'button',
            text: {type: 'plain_text', text: 'Подробнее'},
            action_id: ACTION_IDS.approvalDetails,
            value: approvalId,
        }],
    });
    return blocks;
}

export function buildApprovalDetailsModal(details: string): unknown {
    return {
        type: 'modal',
        callback_id: VIEW_CALLBACK_IDS.approvalDetailsView,
        title: {type: 'plain_text', text: 'Детали approval'},
        close: {type: 'plain_text', text: 'Закрыть'},
        blocks: chunkText(details, SLACK_APPROVAL_DETAILS_CHUNK_CHARS).map((chunk) => ({
            type: 'section',
            text: {type: 'mrkdwn', text: `\`\`\`\n${chunk}\n\`\`\``},
        })),
    };
}
