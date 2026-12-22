import {ACTION_IDS} from './ids';

export function buildWorkflowResultMessage(
    output: Record<string, unknown>,
    metadata: {workflowRunId?: string} = {},
): {text: string; blocks: unknown[]} {
    const runId = metadata.workflowRunId?.trim();
    const text = runId ? `Workflow завершён. Run ID: ${runId}` : 'Workflow завершён.';
    const blocks: unknown[] = [
        {
            type: 'section',
            text: {type: 'mrkdwn', text: '✅ *Workflow завершён*'},
        },
    ];
    if (runId) {
        blocks.push({
            type: 'context',
            elements: [{type: 'mrkdwn', text: `Workflow run ID: \`${runId}\``}],
        });
    }
    const entries = Object.entries(output);
    if (entries.length === 0) {
        blocks.push({
            type: 'context',
            elements: [{type: 'mrkdwn', text: '_Workflow не вернул значений._'}],
        });
        return {text, blocks};
    }
    for (const [key, value] of entries) {
        blocks.push({
            type: 'section',
            text: {type: 'mrkdwn', text: `*${key}*\n${renderValue(value)}`},
        });
    }
    return {text, blocks};
}

export function buildWorkflowLaunchMessage(
    metadata: {workflowRunId: string; workflowName?: string},
): {text: string; blocks: unknown[]} {
    const workflowRunId = metadata.workflowRunId.trim();
    const workflowName = metadata.workflowName?.trim();
    const title = workflowName ? `Workflow \`${workflowName}\` запущен` : 'Workflow запущен';
    return {
        text: `Workflow запущен. Run ID: ${workflowRunId}`,
        blocks: [
            {
                type: 'section',
                text: {type: 'mrkdwn', text: `▶️ *${title}*`},
            },
            {
                type: 'context',
                elements: [{
                    type: 'mrkdwn',
                    text: `Status: \`queued\` • Workflow run ID: \`${workflowRunId}\``,
                }],
            },
            {
                type: 'actions',
                elements: [
                    {
                        type: 'button',
                        text: {type: 'plain_text', text: 'Status'},
                        action_id: ACTION_IDS.wfStatus,
                        value: workflowRunId,
                    },
                    {
                        type: 'button',
                        text: {type: 'plain_text', text: 'Cancel'},
                        style: 'danger',
                        action_id: ACTION_IDS.wfCancel,
                        value: workflowRunId,
                        confirm: {
                            title: {type: 'plain_text', text: 'Cancel workflow?'},
                            text: {
                                type: 'mrkdwn',
                                text: `Cancel workflow run \`${workflowRunId}\`?`,
                            },
                            confirm: {type: 'plain_text', text: 'Cancel run'},
                            deny: {type: 'plain_text', text: 'Keep running'},
                        },
                    },
                ],
            },
        ],
    };
}

function renderValue(value: unknown): string {
    if (value === null || value === undefined) return '_нет значения_';
    if (typeof value === 'string') {
        return value.trim().length > 0 ? truncate(value, 2_800) : '_пусто_';
    }
    if (typeof value === 'number' || typeof value === 'boolean') {
        return `\`${String(value)}\``;
    }
    return `\`\`\`\n${truncate(JSON.stringify(value, null, 2), 2_800)}\n\`\`\``;
}

function truncate(text: string, max: number): string {
    return text.length > max ? `${text.slice(0, max)}…` : text;
}
