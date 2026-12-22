import {Injectable} from '@nestjs/common';
import {SlackInteractionService} from '../../slack/conversation/slack-interaction.service';
import type {FormField} from '../../slack/ui/block-kit';
import type {
    ChatContext,
    FormAnswer,
    FormValues,
    InteractionFormField,
    InteractionGateway,
    UserAnswer,
} from '../core/contracts/chat.types';

@Injectable()
export class SlackInteractionGatewayAdapter implements InteractionGateway {
    constructor(private readonly slack: SlackInteractionService) {}

    askChoice(params: {
        ctx: ChatContext;
        question: string;
        choices: Array<{label: string; value: string}>;
    }): Promise<UserAnswer | null> {
        return this.slack.askChoice({
            channelId: params.ctx.channelId,
            threadTs: params.ctx.threadId ?? undefined,
            requesterId: params.ctx.externalUserId,
            question: params.question,
            choices: params.choices,
        });
    }

    askText(params: {ctx: ChatContext; question: string}): Promise<UserAnswer | null> {
        return this.slack.askText({
            channelId: params.ctx.channelId,
            threadTs: params.ctx.threadId ?? undefined,
            requesterId: params.ctx.externalUserId,
            question: params.question,
        });
    }

    askForm(params: {
        ctx: ChatContext;
        title: string;
        description?: string;
        fields: InteractionFormField[];
    }): Promise<FormAnswer | null> {
        return this.slack.askForm({
            channelId: params.ctx.channelId,
            threadTs: params.ctx.threadId ?? undefined,
            requesterId: params.ctx.externalUserId,
            title: params.title,
            description: params.description,
            fields: params.fields.flatMap(toSlackFormFields),
        }).then((answer) => collapseCustomSelectValues(params.fields, answer));
    }
}

function toSlackFormFields(field: InteractionFormField): FormField[] {
    const slackType: FormField['type'] = field.type === 'multiselect' ? 'multi_select' : field.type;
    const main = {
        id: field.id,
        label: field.label,
        type: slackType,
        required: field.required,
        options: field.options,
    };
    if (field.type !== 'select' || !field.allowCustom) return [main];
    return [
        {...main, required: false},
        {
            id: `${field.id}_custom`,
            label: `Custom answer for: ${field.label}`,
            type: 'text',
            required: false,
        },
    ];
}

function collapseCustomSelectValues(fields: InteractionFormField[], answer: FormAnswer | null): FormAnswer | null {
    if (!answer || 'cancelled' in answer) return answer;
    let out: FormValues = {...answer};
    for (const field of fields) {
        if (field.type !== 'select' || !field.allowCustom) continue;
        const customKey = `${field.id}_custom`;
        const custom = out[customKey];
        if (typeof custom === 'string' && custom.trim().length > 0) {
            out[field.id] = custom.trim();
        }
        out = omitFormValue(out, customKey);
    }
    return out;
}

function omitFormValue(values: FormValues, key: string): FormValues {
    const out: FormValues = {};
    for (const [entryKey, value] of Object.entries(values)) {
        if (entryKey !== key) out[entryKey] = value;
    }
    return out;
}
