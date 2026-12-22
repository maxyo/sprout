import type {ScheduledWorkflowEntity} from '../../../schedules/entities/scheduled-workflow.entity';
import type {ScheduledWorkflowRunEntity} from '../../../schedules/entities/scheduled-workflow-run.entity';
import {ACTION_IDS} from './ids';

type ScheduleDisplay = {
    schedule: ScheduledWorkflowEntity;
    lastRun: ScheduledWorkflowRunEntity | null;
};

export function buildSchedulesListMessage(rows: readonly ScheduleDisplay[]): {text: string; blocks: unknown[]} {
    const blocks: unknown[] = [
        {
            type: 'header',
            text: {type: 'plain_text', text: 'Расписание workflow'},
        },
        {
            type: 'actions',
            elements: [{
                type: 'button',
                text: {type: 'plain_text', text: '➕ Создать'},
                style: 'primary',
                action_id: ACTION_IDS.schedCreate,
            }],
        },
    ];
    if (rows.length === 0) {
        blocks.push({
            type: 'section',
            text: {type: 'mrkdwn', text: 'Записей пока нет.'},
        });
        return {text: 'Расписание workflow: записей нет.', blocks};
    }
    for (const row of rows) {
        blocks.push({type: 'divider'});
        blocks.push({
            type: 'section',
            text: {
                type: 'mrkdwn',
                text: renderScheduleSummary(row.schedule, row.lastRun),
            },
        });
        blocks.push({
            type: 'actions',
            elements: [
                row.schedule.status === 'paused'
                    ? {
                        type: 'button',
                        text: {type: 'plain_text', text: '▶️ Возобновить'},
                        action_id: ACTION_IDS.schedResume,
                        value: row.schedule.id,
                    }
                    : {
                        type: 'button',
                        text: {type: 'plain_text', text: '⏸ Пауза'},
                        action_id: ACTION_IDS.schedPause,
                        value: row.schedule.id,
                    },
                {
                    type: 'button',
                    text: {type: 'plain_text', text: '🗑 Удалить'},
                    style: 'danger',
                    action_id: ACTION_IDS.schedDelete,
                    value: row.schedule.id,
                    confirm: {
                        title: {type: 'plain_text', text: 'Удалить расписание?'},
                        text: {type: 'mrkdwn', text: `Удалить \`${row.schedule.name}\`?`},
                        confirm: {type: 'plain_text', text: 'Удалить'},
                        deny: {type: 'plain_text', text: 'Отмена'},
                    },
                },
            ],
        });
    }
    return {text: `Расписание workflow: ${rows.length}`, blocks};
}

function renderScheduleSummary(schedule: ScheduledWorkflowEntity, lastRun: ScheduledWorkflowRunEntity | null): string {
    const next = schedule.nextRunAt ? formatDateTime(schedule.nextRunAt) : 'нет';
    const last = lastRun ? `${lastRun.status}${lastRun.error ? `: ${lastRun.error}` : ''}` : 'нет запусков';
    const output = schedule.outputMode === 'channel'
        ? `${schedule.outputChannel ?? 'channel'}:${schedule.outputChannelId ?? '?'}`
        : 'без сообщения';
    return [
        `*${schedule.name}* · \`${schedule.workflowName}\``,
        `scope: \`${schedule.scope}\`${schedule.direction ? ` · team: \`${schedule.direction}\`` : ''}`,
        `${renderScheduleSource(schedule)} · status: \`${schedule.status}\``,
        `next: ${next} · last: ${last} · output: ${output}`,
    ].join('\n');
}

function renderScheduleSource(schedule: ScheduledWorkflowEntity): string {
    if (schedule.scheduleKind === 'cron') return `cron: \`${schedule.cronExpression}\` · tz: \`${schedule.timezone}\``;
    if (schedule.scheduleKind === 'once') return `once: \`${schedule.runAt?.toISOString() ?? 'нет'}\``;
    if (schedule.scheduleKind === 'interval') return `interval: \`${schedule.intervalSeconds ?? '?'}s\``;
    return `${schedule.scheduleKind}: \`${schedule.triggerProvider ?? '?'}:${schedule.triggerType ?? '?'}\``;
}

function formatDateTime(value: Date): string {
    return value.toISOString().replace('T', ' ').slice(0, 16);
}
