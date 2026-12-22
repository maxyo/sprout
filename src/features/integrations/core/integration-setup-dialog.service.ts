import {Injectable} from '@nestjs/common';
import type {IntegrationProviderId} from '@sprout/sdk';
import type {IntegrationConfigField} from './integration-config-form';
import {
    IntegrationSetupError,
    IntegrationSetupService,
    PASSWORD_FIELD,
    type IntegrationSetupSubmission,
    type IntegrationSetupTarget,
} from './integration-setup.service';

const DIALOG_TTL_MS = 15 * 60 * 1000;
const SKIP_TOKENS = new Set(['-', 'skip', 'пропустить']);

export type IntegrationSetupPrompt = {
    readonly kind: 'prompt';
    readonly provider: IntegrationProviderId;
    readonly field: IntegrationConfigField;
    readonly index: number;
    readonly total: number;
};

export type IntegrationSetupCompletion = {
    readonly kind: 'completed';
    readonly provider: IntegrationProviderId;
    readonly submission: IntegrationSetupSubmission;
};

export type IntegrationSetupStep = IntegrationSetupPrompt | IntegrationSetupCompletion;

type ActiveDialog = {
    readonly provider: IntegrationProviderId;
    fields: readonly IntegrationConfigField[];
    readonly answers: Map<string, unknown>;
    index: number;
    startedAt: number;
    stage: 'complete' | 'bootstrap' | 'prepared';
    preparationId?: string;
};

/**
 * Walks a user through an integration's setup one field at a time, for channels
 * that cannot show a form. The field list and the validation are the same ones a
 * modal uses, so both channels ask for exactly the same thing.
 */
@Injectable()
export class IntegrationSetupDialogService {
    private readonly dialogs = new Map<string, ActiveDialog>();

    constructor(private readonly setup: IntegrationSetupService) {}

    listTargets(): readonly IntegrationSetupTarget[] {
        return this.setup.listSetupTargets();
    }

    isActive(userId: string): boolean {
        return this.current(userId) !== null;
    }

    cancel(userId: string): void {
        this.dialogs.delete(userId);
    }

    start(userId: string, provider: IntegrationProviderId): IntegrationSetupStep {
        const form = this.setup.describeForm(provider);
        if (form.fields.length === 0) {
            throw new IntegrationSetupError(
                `Integration "${provider}" has nothing to configure.`,
            );
        }
        this.prune();
        this.dialogs.set(userId, {
            provider,
            fields: form.fields,
            answers: new Map(),
            index: 0,
            startedAt: Date.now(),
            stage: form.stage,
        });
        return this.promptAt(provider, form.fields, 0);
    }

    /** Applies one answer and returns the next prompt, or the finished setup. */
    async answer(userId: string, input: string): Promise<IntegrationSetupStep> {
        const dialog = this.current(userId);
        if (dialog === null) {
            throw new IntegrationSetupError('There is no integration setup in progress.');
        }
        const field = dialog.fields[dialog.index];
        const trimmed = input.trim();
        const skipped = trimmed === '' || SKIP_TOKENS.has(trimmed.toLowerCase());
        if (skipped && field.defaultValue !== undefined) {
            dialog.answers.set(field.path, field.defaultValue);
        } else if (skipped && field.required) {
            throw new IntegrationSetupError(`"${field.label}" is required.`);
        } else if (!skipped) {
            dialog.answers.set(
                field.path,
                coerce(field, field.path === PASSWORD_FIELD ? input : trimmed),
            );
        }
        dialog.index += 1;
        if (dialog.index < dialog.fields.length) {
            return this.promptAt(dialog.provider, dialog.fields, dialog.index);
        }
        if (dialog.stage === 'bootstrap') {
            return this.prepareDialog(dialog);
        }
        this.dialogs.delete(userId);
        return {
            kind: 'completed',
            provider: dialog.provider,
            submission: dialog.stage === 'prepared' && dialog.preparationId !== undefined
                ? this.setup.readPreparedSubmission(
                    dialog.provider,
                    dialog.preparationId,
                    dialog.answers,
                )
                : this.setup.readSubmission(dialog.provider, dialog.answers),
        };
    }

    private async prepareDialog(dialog: ActiveDialog): Promise<IntegrationSetupStep> {
        const prepared = await this.setup.prepareForm(dialog.provider, dialog.answers);
        dialog.fields = prepared.fields;
        dialog.answers.clear();
        dialog.index = 0;
        dialog.stage = 'prepared';
        dialog.preparationId = prepared.preparationId;
        return this.promptAt(dialog.provider, dialog.fields, 0);
    }

    private promptAt(
        provider: IntegrationProviderId,
        fields: readonly IntegrationConfigField[],
        index: number,
    ): IntegrationSetupPrompt {
        const field = fields[index];
        return {kind: 'prompt', provider, field, index, total: fields.length};
    }

    private current(userId: string): ActiveDialog | null {
        const dialog = this.dialogs.get(userId);
        if (dialog === undefined) return null;
        if (Date.now() - dialog.startedAt > DIALOG_TTL_MS) {
            this.dialogs.delete(userId);
            return null;
        }
        return dialog;
    }

    private prune(): void {
        const now = Date.now();
        for (const [userId, dialog] of this.dialogs) {
            if (now - dialog.startedAt > DIALOG_TTL_MS) this.dialogs.delete(userId);
        }
    }
}

function coerce(field: IntegrationConfigField, input: string): unknown {
    if (field.type === 'number') {
        const parsed = Number(input);
        if (!Number.isFinite(parsed)) {
            throw new IntegrationSetupError(`"${field.label}" must be a number.`);
        }
        return parsed;
    }
    if (field.type === 'boolean') {
        const normalized = input.toLowerCase();
        if (['true', 'yes', 'да', '1'].includes(normalized)) return true;
        if (['false', 'no', 'нет', '0'].includes(normalized)) return false;
        throw new IntegrationSetupError(`"${field.label}" must be yes or no.`);
    }
    if (field.type === 'stringArray') {
        return input.split(',').map((entry) => entry.trim()).filter((entry) => entry !== '');
    }
    if (field.type === 'enum' && !field.options.includes(input)) {
        throw new IntegrationSetupError(
            `"${field.label}" must be one of: ${field.options.join(', ')}.`,
        );
    }
    return input;
}
