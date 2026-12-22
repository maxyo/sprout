import {Injectable, Logger} from '@nestjs/common';
import {randomBytes, randomUUID} from 'node:crypto';
import {AppConfig} from '../../../../platform/config/app.config';
import type {
    ChatContext,
    FormAnswer,
    FormValues,
    InteractionFormField,
    InteractionGateway,
    InlineButton,
    UserAnswer,
} from '../../core/contracts/chat.types';
import {PendingStore} from '../../core/interaction/pending-store';
import {summarizeFormValues, summarizeUserAnswer} from '../../core/interaction/interaction-summary.util';
import {TelegramClientService} from '../client/telegram-client.service';

export const TELEGRAM_ASK_CALLBACK_PREFIX = 'ask';
export const TELEGRAM_FORM_CALLBACK_PREFIX = 'form';

type ChoiceMeta = {ctx: ChatContext; question: string; choices: Map<string, string>; messageId: string | null};
type TextMeta = {ctx: ChatContext; question: string; messageId: string | null};
type FormTrackedMessage = {messageId: string; text: string; hasKeyboard: boolean};
type FormMeta = {
    ctx: ChatContext;
    title: string;
    description?: string;
    fields: InteractionFormField[];
    cursor: number;
    answers: FormValues;
    messages: FormTrackedMessage[];
};
type ChoiceCallbackMeta = {kind: 'choice'; interactionId: string; value: string};
type FormCallbackMeta = {kind: 'form'; interactionId: string; fieldId: string; value: string};
type CallbackMeta = ChoiceCallbackMeta | FormCallbackMeta;
export type TelegramInteractionResolveResult = 'ok' | 'not_found' | 'wrong_user' | 'wrong_chat';

type FormValidationResult =
    | {valid: true; value: string | string[] | null}
    | {valid: false; message: string};

@Injectable()
export class TelegramInteractionGateway implements InteractionGateway {
    private readonly logger = new Logger(TelegramInteractionGateway.name);
    private readonly timeoutMs: number;

    private readonly choices = new PendingStore<UserAnswer, ChoiceMeta>('telegram-choice');
    private readonly texts = new PendingStore<UserAnswer, TextMeta>('telegram-text');
    private readonly forms = new PendingStore<FormAnswer, FormMeta>('telegram-form');

    private readonly choiceListenersByUser = new Map<string, string>();
    private readonly textListenersByUser = new Map<string, string>();
    private readonly formListenersByUser = new Map<string, string>();
    private readonly callbackTokens = new Map<string, CallbackMeta>();
    private readonly callbackTokensByInteraction = new Map<string, Set<string>>();

    constructor(
        configService: AppConfig,
        private readonly client: TelegramClientService,
    ) {
        this.timeoutMs = configService.mcpInteractionTimeoutMs;
    }

    async askChoice(params: {
        ctx: ChatContext;
        question: string;
        choices: Array<{label: string; value: string}>;
    }): Promise<UserAnswer | null> {
        const interactionId = randomUUID();
        const choiceMap = new Map(params.choices.map((c) => [c.value, c.label]));
        this.activateChoiceListener(interactionId, params.ctx);
        const promise = this.choices.waitFor(
            interactionId,
            {ctx: params.ctx, question: params.question, choices: choiceMap, messageId: null},
            this.timeoutMs,
            (meta) => {
                this.deleteChoiceListener(interactionId, meta.ctx);
                this.deleteInteractionCallbacks(interactionId);
                this.updateTrackedMessage(meta.ctx, meta.messageId, renderChoiceResolvedText(meta.question, 'Время ожидания истекло.'));
                this.logger.log(`Telegram askChoice ${interactionId.slice(0, 8)} timed out: "${meta.question.slice(0, 40)}"`);
            },
        );
        try {
            const posted = await this.client.postReply(params.ctx, {
                text: [
                    compactPromptText(params.question, 1200),
                    '',
                    'Выберите один из вариантов кнопкой ниже.',
                    'Чтобы отменить запрос, отправьте /cancel.',
                ].join('\n'),
                inlineKeyboard: chunkButtons(params.choices.map((c) => ({
                    kind: 'callback' as const,
                    label: c.label,
                    data: this.registerChoiceCallback(interactionId, c.value),
                })), 2),
            });
            const meta = this.choices.getMeta(interactionId);
            if (meta) meta.messageId = posted.messageId;
        } catch (error) {
            this.cancelChoiceInteraction(interactionId, params.ctx);
            throw error;
        }
        return promise;
    }

    resolveChoiceCallback(data: string, ctx: ChatContext): TelegramInteractionResolveResult {
        const token = parseCallbackData(data, TELEGRAM_ASK_CALLBACK_PREFIX);
        if (!token) return 'not_found';
        const callback = this.callbackTokens.get(token);
        if (!callback || callback.kind !== 'choice') return 'not_found';
        const meta = this.choices.getMeta(callback.interactionId);
        if (!meta) {
            this.deleteInteractionCallbacks(callback.interactionId);
            return 'not_found';
        }
        const mismatch = matchInteractionContext(meta.ctx, ctx);
        if (mismatch) return mismatch;
        const label = meta.choices.get(callback.value);
        this.deleteChoiceListener(callback.interactionId, meta.ctx);
        this.deleteInteractionCallbacks(callback.interactionId);
        const answer = {value: callback.value, label};
        this.choices.resolve(callback.interactionId, answer);
        this.updateTrackedMessage(meta.ctx, meta.messageId, renderChoiceResolvedText(meta.question, summarizeUserAnswer(answer)));
        return 'ok';
    }

    async captureFormCallback(data: string, ctx: ChatContext): Promise<TelegramInteractionResolveResult> {
        const token = parseCallbackData(data, TELEGRAM_FORM_CALLBACK_PREFIX);
        if (!token) return 'not_found';
        const callback = this.callbackTokens.get(token);
        if (!callback || callback.kind !== 'form') return 'not_found';
        const meta = this.forms.getMeta(callback.interactionId);
        if (!meta) {
            this.deleteInteractionCallbacks(callback.interactionId);
            return 'not_found';
        }
        const mismatch = matchInteractionContext(meta.ctx, ctx);
        if (mismatch) return mismatch;
        const field = meta.fields.at(meta.cursor);
        if (!field || field.id !== callback.fieldId) return 'not_found';
        const consumed = await this.captureFormAnswer(callback.interactionId, callback.value, ctx);
        return consumed ? 'ok' : 'not_found';
    }

    async askText(params: {ctx: ChatContext; question: string}): Promise<UserAnswer | null> {
        const interactionId = randomUUID();
        const meta: TextMeta = {ctx: params.ctx, question: params.question, messageId: null};
        this.activateTextListener(interactionId, params.ctx);
        const promise = this.texts.waitFor(
            interactionId,
            meta,
            this.timeoutMs,
            (timeoutMeta) => {
                this.deleteTextListener(interactionId, timeoutMeta.ctx);
                this.updateTrackedMessage(timeoutMeta.ctx, timeoutMeta.messageId, renderChoiceResolvedText(timeoutMeta.question, 'Время ожидания истекло.'));
                this.logger.log(`Telegram askText ${interactionId.slice(0, 8)} timed out`);
            },
        );
        try {
            const posted = await this.client.postReply(params.ctx, {
                text: [
                    params.question,
                    '',
                    'Ответьте следующим сообщением, и оно будет использовано как ответ.',
                    'Чтобы отменить запрос, отправьте /cancel.',
                ].join('\n'),
            });
            const stored = this.texts.getMeta(interactionId);
            if (stored) stored.messageId = posted.messageId;
        } catch (error) {
            this.cancelTextInteraction(interactionId, params.ctx);
            throw error;
        }
        return promise;
    }

    findActiveTextListener(ctx: ChatContext): string | null {
        return this.textListenersByUser.get(userKey(ctx)) ?? null;
    }

    captureText(interactionId: string, text: string, ctx: ChatContext): boolean {
        const meta = this.texts.getMeta(interactionId);
        if (!meta) {
            this.deleteTextListener(interactionId, ctx);
            return false;
        }
        if (matchInteractionContext(meta.ctx, ctx)) {
            return false;
        }
        this.deleteTextListener(interactionId, meta.ctx);
        const answer = {value: text};
        this.texts.resolve(interactionId, answer);
        this.updateTrackedMessage(meta.ctx, meta.messageId, renderChoiceResolvedText(meta.question, summarizeUserAnswer(answer)));
        return true;
    }

    async cancelActiveInteraction(ctx: ChatContext): Promise<boolean> {
        const key = userKey(ctx);
        const choiceId = this.choiceListenersByUser.get(key);
        if (choiceId) {
            this.cancelChoiceInteraction(choiceId, ctx, {cancelled: true});
            await this.client.postReply(ctx, {text: 'Запрос отменён.'});
            return true;
        }
        const textId = this.textListenersByUser.get(key);
        if (textId) {
            this.cancelTextInteraction(textId, ctx, {cancelled: true});
            await this.client.postReply(ctx, {text: 'Запрос отменён.'});
            return true;
        }
        const formId = this.formListenersByUser.get(key);
        if (formId) {
            this.cancelFormInteraction(formId, ctx, {cancelled: true});
            await this.client.postReply(ctx, {text: 'Заполнение формы отменено.'});
            return true;
        }
        return false;
    }

    async askForm(params: {
        ctx: ChatContext;
        title: string;
        description?: string;
        fields: InteractionFormField[];
    }): Promise<FormAnswer | null> {
        if (params.fields.length === 0) return {};
        const interactionId = randomUUID();
        this.activateFormListener(interactionId, params.ctx);
        const formMeta: FormMeta = {
            ctx: params.ctx,
            title: params.title,
            description: params.description,
            fields: params.fields,
            cursor: 0,
            answers: {},
            messages: [],
        };
        const promise = this.forms.waitFor(interactionId, formMeta, this.timeoutMs, () => {
            this.deleteFormListener(interactionId, formMeta.ctx);
            this.deleteInteractionCallbacks(interactionId);
            this.updateTrackedFormMessages(formMeta.ctx, formMeta.messages, renderFormResolvedText(formMeta.title, 'Время ожидания истекло.'));
            this.logger.log(`Telegram askForm ${interactionId.slice(0, 8)} timed out (title="${params.title}")`);
        });
        const description = params.description?.trim() ?? '';
        try {
            const introText = [
                `📋 ${params.title}`,
                ...(description ? [description.trim()] : []),
                '',
                `Полей: ${params.fields.length}. Отвечайте на вопросы по очереди.`,
                'Для необязательного поля можно отправить /skip. Чтобы отменить форму, отправьте /cancel.',
            ].join('\n');
            const posted = await this.client.postReply(params.ctx, {
                text: introText,
            });
            if (posted.messageId) formMeta.messages.push({messageId: posted.messageId, text: introText, hasKeyboard: false});
            if (this.forms.has(interactionId)) {
                await this.promptNextFormField(interactionId, formMeta);
            }
        } catch (error) {
            this.cancelFormInteraction(interactionId, params.ctx);
            throw error;
        }
        return promise;
    }

    findActiveFormListener(ctx: ChatContext): string | null {
        return this.formListenersByUser.get(userKey(ctx)) ?? null;
    }

    async captureFormAnswer(interactionId: string, value: string, ctx: ChatContext): Promise<boolean> {
        const meta = this.forms.getMeta(interactionId);
        if (!meta) {
            this.deleteFormListener(interactionId, ctx);
            return false;
        }
        if (matchInteractionContext(meta.ctx, ctx)) return false;
        const field = meta.fields.at(meta.cursor);
        if (!field) return false;
        const validation = validateFormField(field, value);
        if (!validation.valid) {
            await this.client.postReply(meta.ctx, {text: validation.message});
            await this.promptNextFormField(interactionId, meta);
            return true;
        }
        meta.answers[field.id] = validation.value;
        meta.cursor += 1;
        this.deleteInteractionCallbacks(interactionId);
        if (meta.cursor >= meta.fields.length) {
            this.deleteFormListener(interactionId, meta.ctx);
            this.forms.resolve(interactionId, meta.answers);
            this.updateTrackedFormMessages(meta.ctx, meta.messages, renderFormResolvedText(meta.title, summarizeFormValues(meta.answers)));
            return true;
        }
        await this.promptNextFormField(interactionId, meta);
        return true;
    }

    private async promptNextFormField(interactionId: string, meta: FormMeta): Promise<void> {
        const field = meta.fields.at(meta.cursor);
        if (!field) return;
        this.deleteInteractionCallbacks(interactionId);
        const optionsHint = renderOptionsHint(field);
        const formatHint = renderFormatHint(field);
        const requiredHint = field.required ? 'Обязательное поле.' : 'Необязательное поле. Отправьте /skip, чтобы пропустить.';
        const prompt = field.prompt?.trim() || field.label;
        const text = [
            `📋 ${meta.title}`,
            `Поле ${meta.cursor + 1} из ${meta.fields.length}`,
            '',
            `▫️ ${compactPromptText(prompt, 900)}`,
            requiredHint,
            formatHint,
            compactPromptText(optionsHint, 1200),
        ].filter((line) => line.length > 0).join('\n');
        const inlineKeyboard = field.type === 'select' && field.options && field.options.length > 0
            ? chunkButtons(field.options.map((option) => ({
                kind: 'callback' as const,
                label: option.label,
                data: this.registerFormCallback(interactionId, field.id, option.value),
            })), 2)
            : undefined;
        const posted = await this.client.postReply(meta.ctx, {
            text,
            inlineKeyboard,
        });
        if (posted.messageId) meta.messages.push({messageId: posted.messageId, text, hasKeyboard: Boolean(inlineKeyboard)});
    }

    private registerChoiceCallback(interactionId: string, value: string): string {
        const token = this.registerCallback({kind: 'choice', interactionId, value});
        return `${TELEGRAM_ASK_CALLBACK_PREFIX}:${token}`;
    }

    private registerFormCallback(interactionId: string, fieldId: string, value: string): string {
        const token = this.registerCallback({kind: 'form', interactionId, fieldId, value});
        return `${TELEGRAM_FORM_CALLBACK_PREFIX}:${token}`;
    }

    private registerCallback(meta: CallbackMeta): string {
        let token = randomBytes(9).toString('base64url');
        while (this.callbackTokens.has(token)) {
            token = randomBytes(9).toString('base64url');
        }
        this.callbackTokens.set(token, meta);
        const tokens = this.callbackTokensByInteraction.get(meta.interactionId) ?? new Set<string>();
        tokens.add(token);
        this.callbackTokensByInteraction.set(meta.interactionId, tokens);
        return token;
    }

    private deleteInteractionCallbacks(interactionId: string): void {
        const tokens = this.callbackTokensByInteraction.get(interactionId);
        if (!tokens) return;
        for (const token of tokens) {
            this.callbackTokens.delete(token);
        }
        this.callbackTokensByInteraction.delete(interactionId);
    }

    private deleteFormListener(interactionId: string, ctx: ChatContext): void {
        const key = userKey(ctx);
        if (this.formListenersByUser.get(key) === interactionId) {
            this.formListenersByUser.delete(key);
        }
    }

    private activateChoiceListener(interactionId: string, ctx: ChatContext): void {
        const key = userKey(ctx);
        this.cancelChoiceListenerForKey(key, interactionId);
        this.cancelTextListenerForKey(key, interactionId);
        this.cancelFormListenerForKey(key, interactionId);
        this.choiceListenersByUser.set(key, interactionId);
    }

    private activateTextListener(interactionId: string, ctx: ChatContext): void {
        const key = userKey(ctx);
        this.cancelChoiceListenerForKey(key, interactionId);
        this.cancelTextListenerForKey(key, interactionId);
        this.cancelFormListenerForKey(key, interactionId);
        this.textListenersByUser.set(key, interactionId);
    }

    private activateFormListener(interactionId: string, ctx: ChatContext): void {
        const key = userKey(ctx);
        this.cancelChoiceListenerForKey(key, interactionId);
        this.cancelTextListenerForKey(key, interactionId);
        this.cancelFormListenerForKey(key, interactionId);
        this.formListenersByUser.set(key, interactionId);
    }

    private deleteChoiceListener(interactionId: string, ctx: ChatContext): void {
        const key = userKey(ctx);
        if (this.choiceListenersByUser.get(key) === interactionId) {
            this.choiceListenersByUser.delete(key);
        }
    }

    private deleteTextListener(interactionId: string, ctx: ChatContext): void {
        const key = userKey(ctx);
        if (this.textListenersByUser.get(key) === interactionId) {
            this.textListenersByUser.delete(key);
        }
    }

    private cancelTextInteraction(interactionId: string, ctx: ChatContext, value: UserAnswer | null = null): void {
        const meta = this.texts.getMeta(interactionId);
        this.deleteTextListener(interactionId, ctx);
        this.texts.cancel(interactionId, value);
        if (meta) this.updateTrackedMessage(meta.ctx, meta.messageId, renderChoiceResolvedText(meta.question, 'Запрос отменён.'));
    }

    private cancelChoiceInteraction(interactionId: string, ctx: ChatContext, value: UserAnswer | null = null): void {
        const meta = this.choices.getMeta(interactionId);
        this.deleteChoiceListener(interactionId, ctx);
        this.deleteInteractionCallbacks(interactionId);
        this.choices.cancel(interactionId, value);
        if (meta) this.updateTrackedMessage(meta.ctx, meta.messageId, renderChoiceResolvedText(meta.question, 'Запрос отменён.'));
    }

    private cancelFormInteraction(interactionId: string, ctx: ChatContext, value: FormAnswer | null = null): void {
        const meta = this.forms.getMeta(interactionId);
        this.deleteFormListener(interactionId, ctx);
        this.deleteInteractionCallbacks(interactionId);
        this.forms.cancel(interactionId, value);
        if (meta) this.updateTrackedFormMessages(meta.ctx, meta.messages, renderFormResolvedText(meta.title, 'Форма отменена.'));
    }

    private updateTrackedMessage(ctx: ChatContext, messageId: string | null, text: string): void {
        if (!messageId) return;
        void this.client.updateMessage(ctx.channelId, messageId, {text, inlineKeyboard: []});
    }

    private updateTrackedFormMessages(ctx: ChatContext, messages: FormTrackedMessage[], finalText: string): void {
        const unique = uniqueTrackedMessages(messages);
        const final = unique.at(-1);
        for (const message of unique) {
            if (message === final) {
                this.updateTrackedMessage(ctx, message.messageId, finalText);
            } else if (message.hasKeyboard) {
                void this.client.updateMessage(ctx.channelId, message.messageId, {text: message.text, inlineKeyboard: []});
            }
        }
    }

    private cancelChoiceListenerForKey(key: string, replacementInteractionId: string): void {
        const previousInteractionId = this.choiceListenersByUser.get(key);
        if (!previousInteractionId || previousInteractionId === replacementInteractionId) return;
        this.choiceListenersByUser.delete(key);
        this.deleteInteractionCallbacks(previousInteractionId);
        if (this.choices.cancel(previousInteractionId)) {
            this.logger.warn(`Telegram askChoice ${previousInteractionId.slice(0, 8)} cancelled by newer interaction ${replacementInteractionId.slice(0, 8)}`);
        }
    }

    private cancelTextListenerForKey(key: string, replacementInteractionId: string): void {
        const previousInteractionId = this.textListenersByUser.get(key);
        if (!previousInteractionId || previousInteractionId === replacementInteractionId) return;
        this.textListenersByUser.delete(key);
        if (this.texts.cancel(previousInteractionId)) {
            this.logger.warn(`Telegram askText ${previousInteractionId.slice(0, 8)} cancelled by newer interaction ${replacementInteractionId.slice(0, 8)}`);
        }
    }

    private cancelFormListenerForKey(key: string, replacementInteractionId: string): void {
        const previousInteractionId = this.formListenersByUser.get(key);
        if (!previousInteractionId || previousInteractionId === replacementInteractionId) return;
        this.formListenersByUser.delete(key);
        this.deleteInteractionCallbacks(previousInteractionId);
        if (this.forms.cancel(previousInteractionId)) {
            this.logger.warn(`Telegram askForm ${previousInteractionId.slice(0, 8)} cancelled by newer interaction ${replacementInteractionId.slice(0, 8)}`);
        }
    }
}

function userKey(ctx: ChatContext): string {
    return `${ctx.channelId}:${ctx.threadId ?? 'main'}:${ctx.externalUserId}`;
}

function parseCallbackData(data: string, prefix: string): string | null {
    const marker = `${prefix}:`;
    if (!data.startsWith(marker)) return null;
    const token = data.slice(marker.length);
    if (!token || token.includes(':')) return null;
    return token;
}

function matchInteractionContext(expected: ChatContext, actual: ChatContext): TelegramInteractionResolveResult | null {
    if (expected.externalUserId !== actual.externalUserId) return 'wrong_user';
    if (expected.channel !== actual.channel || expected.channelId !== actual.channelId || expected.threadId !== actual.threadId) {
        return 'wrong_chat';
    }
    return null;
}

function renderChoiceResolvedText(question: string, summary: string): string {
    return [
        question,
        '',
        `Итог: ${summary}`,
    ].join('\n');
}

function renderFormResolvedText(title: string, summary: string): string {
    return [
        `📋 ${title}`,
        '',
        `Итог: ${summary}`,
    ].join('\n');
}

function uniqueTrackedMessages(messages: FormTrackedMessage[]): FormTrackedMessage[] {
    const seen = new Set<string>();
    const out: FormTrackedMessage[] = [];
    for (const message of messages) {
        if (seen.has(message.messageId)) continue;
        seen.add(message.messageId);
        out.push(message);
    }
    return out;
}

function chunkButtons(buttons: InlineButton[], maxPerRow: number): InlineButton[][] {
    const rows: InlineButton[][] = [];
    for (let index = 0; index < buttons.length; index += maxPerRow) {
        rows.push(buttons.slice(index, index + maxPerRow));
    }
    return rows;
}

function renderOptionsHint(field: InteractionFormField): string {
    if (!field.options || field.options.length === 0) return '';
    return `Варианты: ${field.options.map(formatOption).join(', ')}`;
}

function formatOption(option: {label: string; value: string}): string {
    return option.label === option.value ? option.value : `${option.label} (${option.value})`;
}

function renderFormatHint(field: InteractionFormField): string {
    if (field.type === 'email') return 'Ожидаемый формат: email, например name@example.com.';
    if (field.type === 'date') return 'Ожидаемый формат: YYYY-MM-DD.';
    if (field.type === 'select' && field.allowCustom) return 'Выберите кнопку или отправьте свой ответ сообщением.';
    if (field.type === 'select') return 'Выберите кнопку или отправьте значение/название варианта сообщением.';
    if (field.type === 'multiselect') return 'Отправьте одно или несколько значений через запятую.';
    return 'Ответьте одним сообщением.';
}

function validateFormField(field: InteractionFormField, rawValue: string): FormValidationResult {
    const value = rawValue.trim();
    const skipped = value.length === 0 || value.toLowerCase() === '/skip';
    if (skipped) {
        if (field.required) return {valid: false, message: 'Поле обязательно. Укажите значение.'};
        return {valid: true, value: null};
    }
    if (field.type === 'email') {
        return validateEmailField(value);
    }
    if (field.type === 'date') {
        return validateDateField(value);
    }
    if (field.type === 'select') {
        return validateSelectField(field, value);
    }
    if (field.type === 'multiselect') {
        return validateMultiselectField(field, value);
    }
    return {valid: true, value};
}

function validateEmailField(value: string): FormValidationResult {
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return {valid: true, value};
    return {valid: false, message: 'Некорректный email. Укажите адрес в формате name@example.com.'};
}

function validateDateField(value: string): FormValidationResult {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        return {valid: false, message: 'Некорректная дата. Используйте формат YYYY-MM-DD.'};
    }
    const [yearRaw, monthRaw, dayRaw] = value.split('-');
    const year = Number(yearRaw);
    const month = Number(monthRaw);
    const day = Number(dayRaw);
    const date = new Date(Date.UTC(year, month - 1, day));
    const valid = date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
    return valid
        ? {valid: true, value}
        : {valid: false, message: 'Некорректная дата. Используйте существующую дату в формате YYYY-MM-DD.'};
}

function validateSelectField(field: InteractionFormField, value: string): FormValidationResult {
    const matched = matchOption(field, value);
    if (matched) return {valid: true, value: matched.value};
    if (!field.options || field.options.length === 0) return {valid: true, value};
    if (field.allowCustom) return {valid: true, value};
    return {valid: false, message: `Выберите один из вариантов: ${field.options.map(formatOption).join(', ')}.`};
}

function validateMultiselectField(field: InteractionFormField, value: string): FormValidationResult {
    const parts = value.split(',').map((part) => part.trim()).filter((part) => part.length > 0);
    if (parts.length === 0) {
        return field.required
            ? {valid: false, message: 'Поле обязательно. Укажите хотя бы одно значение.'}
            : {valid: true, value: null};
    }
    if (!field.options || field.options.length === 0) return {valid: true, value: parts};
    const values: string[] = [];
    const invalid: string[] = [];
    for (const part of parts) {
        const matched = matchOption(field, part);
        if (matched) {
            values.push(matched.value);
        } else {
            invalid.push(part);
        }
    }
    if (invalid.length === 0) return {valid: true, value: values};
    return {
        valid: false,
        message: `Некорректные варианты: ${invalid.join(', ')}. Допустимо: ${field.options.map(formatOption).join(', ')}.`,
    };
}

function matchOption(field: InteractionFormField, rawValue: string): {label: string; value: string} | null {
    const normalized = rawValue.trim().toLowerCase();
    if (!field.options) return null;
    return field.options.find((option) => option.value.toLowerCase() === normalized || option.label.toLowerCase() === normalized) ?? null;
}

function compactPromptText(value: string, maxLength: number): string {
    const text = value.trim();
    if (text.length <= maxLength) return text;
    return `${text.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}
