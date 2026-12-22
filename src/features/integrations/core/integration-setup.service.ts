import {Injectable} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import type {IntegrationProviderId} from '@sprout/sdk';
import {
    deriveIntegrationConfigFields,
    IntegrationConfigFormError,
    assembleIntegrationConfig,
    type IntegrationConfigField,
} from './integration-config-form';
import {IntegrationRegistryService} from './integration-registry.service';

export const ACCESS_TOKEN_FIELD = 'credential.accessToken';
export const USERNAME_FIELD = 'credential.username';
export const PASSWORD_FIELD = 'credential.password';
export const CONNECTION_ALIAS_FIELD = 'connection.alias';

const NON_CONFIG_FIELDS = new Set([
    ACCESS_TOKEN_FIELD,
    USERNAME_FIELD,
    PASSWORD_FIELD,
    CONNECTION_ALIAS_FIELD,
]);

export type IntegrationSetupForm = {
    readonly provider: IntegrationProviderId;
    readonly label: string;
    readonly instructions: string | null;
    readonly fields: readonly IntegrationConfigField[];
    readonly stage: 'complete' | 'bootstrap' | 'prepared';
    readonly preparationId?: string;
};

export type IntegrationSetupTarget = {
    readonly provider: IntegrationProviderId;
    readonly label: string;
};

export type IntegrationSetupCredentialInput =
    | Readonly<{kind: 'pat'; token: string}>
    | Readonly<{kind: 'username_password'; username: string; password: string}>
    | null;

export type IntegrationSetupSubmission = {
    readonly connectionAlias: string;
    readonly config: Record<string, unknown>;
    readonly credential: IntegrationSetupCredentialInput;
};

export class IntegrationSetupError extends Error {}

/**
 * Turns an integration's own declared config schema into one setup form, and turns
 * a filled form back into a validated config plus the credential entered with it.
 * Both channels share this so a provider is described in exactly one place.
 */
@Injectable()
export class IntegrationSetupService {
    private readonly preparations = new Map<string, Readonly<{
        provider: IntegrationProviderId;
        config: Readonly<Record<string, unknown>>;
        connectionAlias: string;
        expiresAt: number;
    }>>();
    constructor(private readonly registry: IntegrationRegistryService) {}

    /**
     * Integrations a user can pick from. Only those describable as a form are
     * offered: listing one that cannot be filled in would dead-end the picker.
     */
    listSetupTargets(includeOAuth = false): readonly IntegrationSetupTarget[] {
        return Object.freeze(
            this.registry.listProviders()
                .filter((registration) => registration.configSchema !== undefined)
                .filter((registration) => registration.capabilities?.pat === true
                    || registration.capabilities?.usernamePassword === true
                    || includeOAuth && registration.capabilities?.oauth === true)
                .map((registration) => ({
                    provider: registration.id,
                    label: registration.label,
                }))
                .sort((left, right) => left.label.localeCompare(right.label)),
        );
    }

    describeForm(provider: IntegrationProviderId, includeOAuthConfiguration = false): IntegrationSetupForm {
        const registration = this.registry.get(provider);
        if (registration === undefined) {
            throw new IntegrationSetupError(`Integration "${provider}" is not available.`);
        }
        const schema = registration.configSchema;
        if (schema === undefined) {
            throw new IntegrationSetupError(
                `Integration "${provider}" declares no configuration schema.`,
            );
        }
        let configFields: readonly IntegrationConfigField[];
        try {
            configFields = deriveIntegrationConfigFields(
                schema,
                registration.configSecretFields ?? [],
            );
        } catch (error) {
            if (error instanceof IntegrationConfigFormError) {
                throw new IntegrationSetupError(error.message);
            }
            throw error;
        }
        const visibleConfigFields = configFields.filter(
            (field) => includeOAuthConfiguration || !isOAuthConfigPath(field.path),
        );
        const bootstrapPaths = registration.connector.getSetupBootstrapConfigPaths?.() ?? [];
        if (bootstrapPaths.length > 0) {
            if (registration.connector.prepareSetup === undefined) {
                throw new IntegrationSetupError(
                    `Integration "${provider}" declares bootstrap fields without setup preparation.`,
                );
            }
            const bootstrap = new Set(bootstrapPaths);
            const fields = visibleConfigFields.filter(({path}) => bootstrap.has(path));
            if (fields.length !== bootstrap.size) {
                throw new IntegrationSetupError(
                    `Integration "${provider}" declares unknown setup bootstrap fields.`,
                );
            }
            return {
                provider,
                label: registration.label,
                instructions: 'Сначала укажи источник конфигурации интеграции.',
                fields: Object.freeze(fields),
                stage: 'bootstrap',
            };
        }
        const credentialFields = this.credentialFields(provider).map(field => includeOAuthConfiguration && registration.capabilities?.oauth === true ? {...field, required: false} : field);
        return {
            provider,
            label: registration.label,
            instructions: this.credentialInstructions(provider),
            fields: Object.freeze([
                connectionAliasField(),
                ...visibleConfigFields,
                ...credentialFields,
            ]),
            stage: 'complete',
        };
    }

    async prepareForm(
        provider: IntegrationProviderId,
        answers: ReadonlyMap<string, unknown>,
    ): Promise<IntegrationSetupForm> {
        const registration = this.registry.get(provider);
        const prepare = registration?.connector.prepareSetup;
        const schema = registration?.configSchema;
        if (registration === undefined || prepare === undefined || schema === undefined) {
            throw new IntegrationSetupError(`Integration "${provider}" has no staged setup.`);
        }
        const prepared = await prepare(assembleIntegrationConfig(answers));
        const parsed = schema.safeParse(prepared.config);
        if (!parsed.success) {
            throw new IntegrationSetupError(
                `Integration "${provider}" prepared invalid configuration: `
                + parsed.error.issues.map((issue) =>
                    `${issue.path.join('.') || '<root>'}: ${issue.message}`
                ).join('; '),
            );
        }
        const allFields = deriveIntegrationConfigFields(
            schema,
            registration.configSecretFields ?? [],
        ).filter((field) => !isOAuthConfigPath(field.path));
        const editable = new Set(prepared.editableConfigPaths);
        const editableFields = allFields.filter(({path}) => editable.has(path));
        if (editableFields.length !== editable.size) {
            throw new IntegrationSetupError(
                `Integration "${provider}" prepared unknown editable config fields.`,
            );
        }
        const preparationId = randomUUID();
        this.preparations.set(preparationId, {
            provider,
            config: parsed.data as Record<string, unknown>,
            connectionAlias: prepared.connectionAlias,
            expiresAt: Date.now() + 15 * 60 * 1000,
        });
        return {
            provider,
            label: registration.label,
            instructions: prepared.patHints?.instructions ?? this.credentialInstructions(provider),
            fields: Object.freeze([
                {...connectionAliasField(), defaultValue: prepared.connectionAlias},
                ...editableFields.map((field) => ({
                    ...field,
                    defaultValue: readPath(parsed.data, field.path),
                })),
                ...this.credentialFields(provider, prepared.patHints),
            ]),
            stage: 'prepared',
            preparationId,
        };
    }

    readPreparedSubmission(
        provider: IntegrationProviderId,
        preparationId: string,
        answers: ReadonlyMap<string, unknown>,
    ): IntegrationSetupSubmission {
        const prepared = this.preparations.get(preparationId);
        this.preparations.delete(preparationId);
        if (
            prepared === undefined
            || prepared.provider !== provider
            || prepared.expiresAt < Date.now()
        ) {
            throw new IntegrationSetupError('Integration setup preparation expired. Start again.');
        }
        const completedAnswers = answers.has(CONNECTION_ALIAS_FIELD)
            ? answers
            : new Map([
                ...answers,
                [CONNECTION_ALIAS_FIELD, prepared.connectionAlias],
            ]);
        return this.readSubmission(provider, completedAnswers, prepared.config);
    }

    /** Validates a filled form against the integration's own schema. */
    readSubmission(
        provider: IntegrationProviderId,
        answers: ReadonlyMap<string, unknown>,
        preparedConfig: Readonly<Record<string, unknown>> = {},
        allowOAuth = false,
    ): IntegrationSetupSubmission {
        const registration = this.registry.get(provider);
        const schema = registration?.configSchema;
        if (schema === undefined) {
            throw new IntegrationSetupError(`Integration "${provider}" is not available.`);
        }
        const configAnswers = new Map(
            [...answers].filter(([path]) => !NON_CONFIG_FIELDS.has(path)),
        );
        const connectionAlias = normalizedNonEmpty(answers.get(CONNECTION_ALIAS_FIELD));
        if (connectionAlias === null) {
            throw new IntegrationSetupError('Integration connection name is required.');
        }
        const parsed = schema.safeParse(mergeRecords(
            preparedConfig,
            assembleIntegrationConfig(configAnswers),
        ));
        if (!parsed.success) {
            throw new IntegrationSetupError(
                `Integration "${provider}" configuration is invalid: `
                + parsed.error.issues
                    .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
                    .join('; '),
            );
        }
        return {
            connectionAlias,
            config: parsed.data as Record<string, unknown>,
            credential: this.readCredential(provider, answers, allowOAuth),
        };
    }

    private credentialFields(
        provider: IntegrationProviderId,
        patHints?: Readonly<{
            providerLabel: string;
            instructions: string;
            requiresEmail: boolean;
            tokenPlaceholder?: string;
        }>,
    ): readonly IntegrationConfigField[] {
        const capabilities = this.registry.get(provider)?.capabilities;
        const fields: IntegrationConfigField[] = [];
        if (capabilities?.pat === true) {
            fields.push({
                path: ACCESS_TOKEN_FIELD,
                label: patHints === undefined ? 'Personal access token' : `${patHints.providerLabel} token`,
                type: 'string',
                required: capabilities.usernamePassword !== true,
                secret: true,
                description: patHints?.tokenPlaceholder
                    ?? 'Personal access token used by this integration.',
                options: [],
                defaultValue: undefined,
            });
        }
        if (capabilities?.usernamePassword === true) {
            const required = capabilities.pat !== true;
            fields.push(
                {
                    path: USERNAME_FIELD,
                    label: 'Username',
                    type: 'string',
                    required,
                    secret: true,
                    description: 'Username stored in the encrypted integration credential.',
                    options: [],
                    defaultValue: undefined,
                },
                {
                    path: PASSWORD_FIELD,
                    label: 'Password',
                    type: 'string',
                    required,
                    secret: true,
                    description: 'Password stored in the encrypted integration credential.',
                    options: [],
                    defaultValue: undefined,
                },
            );
        }
        return Object.freeze(fields);
    }

    private readCredential(
        provider: IntegrationProviderId,
        answers: ReadonlyMap<string, unknown>,
        allowOAuth: boolean,
    ): IntegrationSetupCredentialInput {
        const capabilities = this.registry.get(provider)?.capabilities;
        const token = normalizedNonEmpty(answers.get(ACCESS_TOKEN_FIELD));
        const username = normalizedNonEmpty(answers.get(USERNAME_FIELD));
        const password = nonEmptyString(answers.get(PASSWORD_FIELD));
        if (token !== null && (username !== null || password !== null)) {
            throw new IntegrationSetupError(
                `Integration "${provider}" accepts either a token or username/password, not both.`,
            );
        }
        if (username !== null || password !== null) {
            if (capabilities?.usernamePassword !== true) {
                throw new IntegrationSetupError(
                    `Integration "${provider}" does not support username/password authentication.`,
                );
            }
            if (username === null || password === null) {
                throw new IntegrationSetupError(
                    `Integration "${provider}" requires both username and password.`,
                );
            }
            return {kind: 'username_password', username, password};
        }
        if (token !== null) {
            if (capabilities?.pat !== true) {
                throw new IntegrationSetupError(
                    `Integration "${provider}" does not support personal access tokens.`,
                );
            }
            return {kind: 'pat', token};
        }
        if (allowOAuth && capabilities?.oauth === true) return null;
        if (capabilities?.pat === true && capabilities.usernamePassword === true) {
            throw new IntegrationSetupError(
                `Integration "${provider}" requires either a personal access token `
                + 'or both username and password.',
            );
        }
        if (capabilities?.pat === true) {
            throw new IntegrationSetupError(
                `Integration "${provider}" requires a personal access token.`,
            );
        }
        if (capabilities?.usernamePassword === true) {
            throw new IntegrationSetupError(
                `Integration "${provider}" requires both username and password.`,
            );
        }
        return null;
    }

    private credentialInstructions(provider: IntegrationProviderId): string | null {
        const registration = this.registry.get(provider);
        const connector = registration?.connector;
        try {
            if (registration?.capabilities?.usernamePassword === true) {
                return connector?.getUsernamePasswordHints?.({}).instructions ?? null;
            }
            if (registration?.capabilities?.pat === true) {
                return connector?.getPatHints?.({}).instructions ?? null;
            }
        } catch {
            return null;
        }
        return null;
    }
}

function readPath(value: unknown, path: string): unknown {
    return path.split('.').reduce<unknown>((current, key) =>
        isRecord(current) ? current[key] : undefined, value);
}

function mergeRecords(
    base: Readonly<Record<string, unknown>>,
    overrides: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
    const merged: Record<string, unknown> = {...base};
    for (const [key, value] of Object.entries(overrides)) {
        merged[key] = isRecord(value) && isRecord(merged[key])
            ? mergeRecords(merged[key], value)
            : value;
    }
    return merged;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function connectionAliasField(): IntegrationConfigField {
    return {
        path: CONNECTION_ALIAS_FIELD,
        label: 'Имя подключения',
        type: 'string',
        required: true,
        secret: false,
        description: 'Уникальное имя, по которому workflows выбирают это подключение.',
        options: [],
        defaultValue: undefined,
    };
}

function isOAuthConfigPath(path: string): boolean {
    return /^oauth(?:\.|[A-Z_])/u.test(path);
}

function normalizedNonEmpty(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const normalized = value.trim();
    return normalized.length === 0 ? null : normalized;
}

function nonEmptyString(value: unknown): string | null {
    return typeof value === 'string' && value.trim().length > 0 ? value : null;
}
