import {Injectable} from '@nestjs/common';
import {ScheduledWorkflowService} from '../../../schedules/scheduled-workflow.service';
import type {ScheduledWorkflowEntity} from '../../../schedules/entities/scheduled-workflow.entity';
import type {ScheduledWorkflowRunEntity} from '../../../schedules/entities/scheduled-workflow-run.entity';
import type {ChatContext, FormAnswer, FormValues, InteractionCancelled, OutgoingMessage} from '../../core/contracts/chat.types';
import {TelegramInteractionGateway} from '../interaction/telegram-interaction.gateway';

export const SCHEDULE_CALLBACK_PREFIX = 'sched';

@Injectable()
export class TelegramScheduleService {
    constructor(
        private readonly schedules: ScheduledWorkflowService,
        private readonly interaction: TelegramInteractionGateway,
    ) {}

    async list(userId: string): Promise<OutgoingMessage> {
        const rows = await this.schedules.listForUser(userId);
        const text = rows.length === 0
            ? 'Расписаний пока нет.'
            : rows.map((row) => renderSchedule(row.schedule, row.lastRun)).join('\n\n');
        return {
            text,
            inlineKeyboard: [
                [{kind: 'callback', label: 'Создать', data: `${SCHEDULE_CALLBACK_PREFIX}:create`}],
                ...rows.map((row) => scheduleButtons(row.schedule)),
            ],
        };
    }

    async createWithForm(ctx: ChatContext): Promise<OutgoingMessage> {
        const answers = await this.interaction.askForm({
            ctx,
            title: 'Новое расписание',
            fields: [
                {id: 'name', label: 'Название (- если не нужно)', type: 'text'},
                {
                    id: 'scope',
                    label: 'Область',
                    type: 'select',
                    required: true,
                    options: [
                        {label: 'Командное', value: 'team'},
                        {label: 'Личное', value: 'personal'},
                    ],
                },
                {id: 'workflow', label: 'Workflow name', type: 'text', required: true},
                {id: 'cron', label: 'Cron', type: 'text', required: true},
                {id: 'timezone', label: 'Timezone (- для текущей)', type: 'text'},
                {id: 'inputs', label: 'JSON inputs (- если нет)', type: 'text'},
                {
                    id: 'output',
                    label: 'Результат',
                    type: 'select',
                    required: true,
                    options: [
                        {label: 'Сообщение в текущий чат', value: 'channel'},
                        {label: 'Без сообщения', value: 'none'},
                    ],
                },
            ],
        });
        if (!answers) return {text: 'Создание расписания отменено по таймауту.'};
        if (isCancelledFormAnswer(answers)) return {text: 'Создание расписания отменено.'};
        return this.createFromAnswers(ctx, answers);
    }

    async handleCallback(userId: string, value: string): Promise<OutgoingMessage | null> {
        if (value === 'menu') return this.list(userId);
        if (value.startsWith('pause:')) {
            return this.setStatus(userId, value.slice('pause:'.length), 'paused');
        }
        if (value.startsWith('resume:')) {
            return this.setStatus(userId, value.slice('resume:'.length), 'active');
        }
        if (value.startsWith('delete:')) {
            const result = await this.schedules.delete(userId, value.slice('delete:'.length));
            if (result.ok) return {text: 'Расписание удалено.'};
            return {text: result.error === 'forbidden' ? 'Недостаточно прав для удаления.' : 'Расписание не найдено.'};
        }
        return null;
    }

    private async createFromAnswers(ctx: ChatContext, answers: FormValues): Promise<OutgoingMessage> {
        const scopeValue = stringAnswer(answers.scope);
        const output = stringAnswer(answers.output) === 'none' ? 'none' : 'channel';
        const scope = scopeValue === 'personal' ? 'personal' : 'team';
        try {
            const schedule = await this.schedules.create(ctx.userId, {
                name: optionalAnswer(answers.name),
                scope,
                workflowName: stringAnswer(answers.workflow),
                cronExpression: stringAnswer(answers.cron),
                timezone: optionalAnswer(answers.timezone),
                inputs: parseWorkflowInputs(answers.inputs),
                output: output === 'channel' ? {mode: 'channel', chat: ctx} : {mode: 'none'},
            }, ctx);
            return {text: `Расписание \`${schedule.name}\` создано. Следующий запуск: ${schedule.nextRunAt?.toISOString() ?? 'нет'}.`};
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return {text: `Не удалось создать расписание:\n${message}`};
        }
    }

    private async setStatus(userId: string, scheduleId: string, status: 'active' | 'paused'): Promise<OutgoingMessage> {
        const result = await this.schedules.setStatus(userId, scheduleId, status);
        if (result.ok) return {text: status === 'active' ? 'Расписание возобновлено.' : 'Расписание поставлено на паузу.'};
        if (result.error === 'disabled') return {text: 'Расписание отключено из-за ошибки.'};
        return {text: result.error === 'forbidden' ? 'Недостаточно прав.' : 'Расписание не найдено.'};
    }
}

function parseWorkflowInputs(value: FormValues[string]): Record<string, unknown> | undefined {
    const raw = typeof value === 'string' ? value.trim() : '';
    if (raw.length === 0 || raw === '-') return undefined;
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Workflow inputs должны быть JSON-объектом.');
    }
    return parsed as Record<string, unknown>;
}

function isCancelledFormAnswer(result: FormAnswer): result is InteractionCancelled {
    return 'cancelled' in result && result.cancelled === true;
}

function renderSchedule(schedule: ScheduledWorkflowEntity, lastRun: ScheduledWorkflowRunEntity | null): string {
    const next = schedule.nextRunAt ? schedule.nextRunAt.toISOString().replace('T', ' ').slice(0, 16) : 'нет';
    const last = lastRun ? `${lastRun.status}${lastRun.error ? `: ${lastRun.error}` : ''}` : 'нет запусков';
    return [
        `*${schedule.name}* · \`${schedule.workflowName}\``,
        `scope: \`${schedule.scope}\`${schedule.direction ? ` · team: \`${schedule.direction}\`` : ''}`,
        renderScheduleSource(schedule),
        `status: \`${schedule.status}\` · next: ${next}`,
        `last: ${last}`,
    ].join('\n');
}

function renderScheduleSource(schedule: ScheduledWorkflowEntity): string {
    if (schedule.scheduleKind === 'cron') return `cron: \`${schedule.cronExpression}\` · tz: \`${schedule.timezone}\``;
    if (schedule.scheduleKind === 'once') return `once: \`${schedule.runAt?.toISOString() ?? 'нет'}\``;
    if (schedule.scheduleKind === 'interval') return `interval: \`${schedule.intervalSeconds ?? '?'}s\``;
    return `${schedule.scheduleKind}: \`${schedule.triggerProvider ?? '?'}:${schedule.triggerType ?? '?'}\``;
}

function scheduleButtons(schedule: ScheduledWorkflowEntity): Array<{kind: 'callback'; label: string; data: string}> {
    const statusButton = schedule.status === 'paused'
        ? {kind: 'callback' as const, label: 'Возобновить', data: `${SCHEDULE_CALLBACK_PREFIX}:resume:${schedule.id}`}
        : {kind: 'callback' as const, label: 'Пауза', data: `${SCHEDULE_CALLBACK_PREFIX}:pause:${schedule.id}`};
    return [
        statusButton,
        {kind: 'callback', label: 'Удалить', data: `${SCHEDULE_CALLBACK_PREFIX}:delete:${schedule.id}`},
    ];
}

function stringAnswer(value: string | string[] | null | undefined): string {
    if (Array.isArray(value)) return value.join(',').trim();
    return typeof value === 'string' ? value.trim() : '';
}

function optionalAnswer(value: string | string[] | null | undefined): string | undefined {
    const answer = stringAnswer(value);
    return answer && answer !== '-' ? answer : undefined;
}
