import path from 'node:path';
import {Injectable} from '@nestjs/common';
import type {
    ExternalMcpServerConfig as RuntimeExternalMcpServerConfig,
    ManagedRuntimePolicy,
} from '../../shared/contracts/app.types';
import {ConfigValue, type ConfigValueOptions, Secret} from './config-value';
import {parseEnabledPackages} from './packages.config';
import {
    ArrayMinSize,
    IsArray,
    IsBoolean,
    IsIn,
    IsInt,
    IsNotEmpty,
    IsNumber,
    IsOptional,
    IsString,
    Matches,
    Max,
    Min,
    ValidateBy,
    validateSync,
    type ValidationArguments,
    type ValidationError,
    type ValidationOptions,
} from 'class-validator';
import {DEFAULT_RETRY_POLICY} from '../../shared/utils/retry.utils';
import {
    APPROVAL_ACTION_LEVELS,
    APPROVAL_POLICY_MODES,
    buildApprovalPolicyConfig,
    DEFAULT_APPROVAL_POLICY_CONFIG,
    parseApprovalActionLevel,
    parseApprovalPolicyMode,
    parseApprovalPolicyModes,
    type ApprovalActionLevel,
    type ApprovalPolicyMode,
} from '../../features/approvals/approval-policy';
import {
    parseExternalMcpCredentials,
    parseExternalMcpServers,
    type ExternalMcpCredentialMap,
    type ExternalMcpServerConfig as RegistryExternalMcpServerConfig,
} from '../../features/mcp/external/external-mcp.config';
import {
    parseApiTokenPricing,
    type ApiTokenPrice,
} from '../../features/agents/llm/internal/api-token-pricing';
import {MEMORY_EMBEDDING_DIMENSIONS} from '@sprout/sdk';
import {
    DEFAULT_MEMORY_RANKING_WEIGHTS,
    DEFAULT_MEMORY_RECENCY_HALF_LIFE_DAYS,
    parseMemoryRankingWeights,
    type MemoryRankingWeights,
} from '../../features/memory/retrieval/memory-ranking';
import {
    DEFAULT_MEMORY_FORMATION_EXTRACTION_MODEL_ANTHROPIC,
    DEFAULT_MEMORY_FORMATION_EXTRACTION_MODEL_OPENAI,
    DEFAULT_MEMORY_FORMATION_RECONCILE_MODEL_ANTHROPIC,
    DEFAULT_MEMORY_FORMATION_RECONCILE_MODEL_OPENAI,
    DEFAULT_MEMORY_IMPORTANCE_HALF_LIFE_DAYS,
    DEFAULT_MEMORY_PROJECTION_MAX_IMPORTANCE,
    DEFAULT_MEMORY_PROJECTION_REPEATED_FAILURE_THRESHOLD,
} from '../../features/memory/memory-tuning-defaults';
import {
    parseModelContextWindows,
    parseModelContextWindowsConfig,
    type ModelContextWindows,
} from '../../features/agents/llm/internal/direct-context-compaction';
import {
    DEFAULT_MANAGED_RUNTIME_POLICY,
    parseManagedRuntimePolicy,
} from '../../features/agents/llm/executors/runtime/runtime-policy';
import {
    parseProviderEgressEndpointOverrides,
    type ProviderEgressEndpointOverrides,
} from '../../features/agents/llm/executors/runtime/egress/provider-endpoints';
import {
    DEFAULT_HEALTH_PROBE_POLICY,
    type LogFileFrequency,
    parseHealthProbePolicyConfig,
    type HealthProbePolicy,
    validateObservabilityConfig,
} from './observability-config';
import {
    WorkflowCatalogPackageRuntimePolicyBindingListSchema,
    type WorkflowCatalogPackageRuntimePolicyBinding,
} from '../../features/workflows/catalog/workflow-catalog-package-policy';
import {
    parsePackageInvocationConfigSource,
    type PackageInvocationConfigSource,
} from '../../features/workflows/catalog/package-invocation-config';
import {
    DEFAULT_DOCKER_STORAGE_CONFIG,
    DEFAULT_STORAGE_NPM_CACHE_VOLUME,
    DEFAULT_STORAGE_PROCESSOR_NETWORK_MODE,
    STORAGE_PROCESSOR_NETWORK_MODES,
    parseDockerStorageConfig,
    parseStorageNpmCacheVolume,
    parseStorageProcessorNetworkMode,
    type DockerStorageConfig,
    type StorageProcessorNetworkMode,
} from '../../features/storages/storage.config';

type ExternalMcpCredentialSelector = Extract<
    RuntimeExternalMcpServerConfig['authorization'],
    {type: 'oauth'}
>['credentials'];

export {
    parseApprovalActionLevel,
    parseApprovalPolicyMode,
    parseApprovalPolicyModes,
} from '../../features/approvals/approval-policy';

export type MemoryFormationMode = 'off' | 'shadow' | 'auto';
export type AccessAllowedUserKey = `slack:${string}` | `telegram:${string}`;

const DEFAULT_MCP_TOOL_NAMES = ['developer'] as const;
const DEFAULT_MEMORY_SEARCH_MAX_RESULTS = 25;
const MIN_MEMORY_SEARCH_MAX_RESULTS = 1;
const MAX_MEMORY_SEARCH_MAX_RESULTS = 200;
const DEFAULT_MEMORY_RETRIEVAL_RRF_K = 60;
const DEFAULT_MEMORY_RETRIEVAL_OVER_FETCH = 3;
const DEFAULT_MEMORY_RETRIEVAL_POOL_MAX = 500;
const DEFAULT_MEMORY_RETRIEVAL_LOOSE_WEIGHT = 0.4;
const DEFAULT_MEMORY_RETRIEVAL_RELATION_LIMIT = 20;
const DEFAULT_MEMORY_RETRIEVAL_EXPANSION_DEPTH = 1;
const DEFAULT_MEMORY_EMBEDDING_API_URL = 'https://api.openai.com/v1/embeddings';
const DEFAULT_MEMORY_EMBEDDING_MODEL = 'text-embedding-3-small';
const DEFAULT_MEMORY_EMBEDDING_TIMEOUT_MS = 30_000;
const DEFAULT_MEMORY_EMBEDDING_BATCH_SIZE = 64;
const DEFAULT_MEMORY_EMBEDDING_MAX_INPUT_CHARS = 8_000;
const DEFAULT_MEMORY_EMBEDDING_QUERY_CACHE_SIZE = 256;
const DEFAULT_MEMORY_EMBEDDING_QUERY_CACHE_TTL_MS = 600_000;
const DEFAULT_MEMORY_RECALL_CONTEXT_MAX_BYTES = 12_000;
/** Six hours: recall is frequent, and every stamp is a history row. */
const DEFAULT_MEMORY_ACCESS_STAMP_INTERVAL_MS = 6 * 60 * 60 * 1_000;
const DEFAULT_MEMORY_ACCESS_STAMP_MAX_PER_RECALL = 10;
const DEFAULT_MEMORY_FORMATION_TIMEOUT_MS = 90_000;
const DEFAULT_MEMORY_FORMATION_CONSOLIDATION_INACTIVITY_MS = 15 * 60 * 1_000;
const DEFAULT_MEMORY_FORMATION_MAX_AUTO_IMPORTANCE = 0.5;
const MIN_MEMORY_RECALL_CONTEXT_MAX_BYTES = 512;
const MAX_MEMORY_RECALL_CONTEXT_MAX_BYTES = 200_000;
const DEFAULT_MEMORY_RETENTION_INTERVAL_MS = 60 * 60 * 1_000;
const DEFAULT_MEMORY_RETENTION_NODE_BUDGET_PER_TICK = 2_000;
/** Seventy-two hours: long enough to survive a weekend, short enough to stay an observation. */
export const DEFAULT_MEMORY_RETENTION_LIVE_OBSERVATION_TTL_MS = 72 * 60 * 60 * 1_000;
const DEFAULT_MEMORY_RETENTION_QUARANTINE_AGE_MS = 14 * 24 * 60 * 60 * 1_000;
const DEFAULT_MEMORY_RETENTION_DEDUP_SIMILARITY = 0.9;
const DEFAULT_MCP_TOOL_RESULT_MAX_BYTES = 262_144;
const MIN_MCP_TOOL_RESULT_MAX_BYTES = 4_096;
const MAX_MCP_TOOL_RESULT_MAX_BYTES = 1_048_576;
const DEFAULT_HISTORY_CLEANUP_TTL_MS = 90 * 24 * 60 * 60 * 1_000;
const DEFAULT_HISTORY_CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1_000;

function trimmedString(defaultValue: string, extra?: Partial<ConfigValueOptions>): ConfigValueOptions {
    return {default: defaultValue, transformer: parseOptionalTrimmedString, ...extra};
}

function optionalTrimmedString(extra?: Partial<ConfigValueOptions>): ConfigValueOptions {
    return {transformer: parseOptionalTrimmedString, ...extra};
}

function booleanValue(defaultValue: boolean): ConfigValueOptions {
    return {default: defaultValue, transformer: parseBooleanConfigValue};
}

function csvValue(defaultValue: readonly string[] = [], extra?: Partial<ConfigValueOptions>): ConfigValueOptions {
    return {default: [...defaultValue], transformer: parseCsvConfigValue, ...extra};
}

function approvalPolicyModesValue(): ConfigValueOptions {
    return {
        default: [...DEFAULT_APPROVAL_POLICY_CONFIG.allowedModes],
        transformer: parseApprovalPolicyModes,
    };
}

function resolvedPathValue(defaultValue: string): ConfigValueOptions {
    return {default: defaultValue, transformer: parseResolvedPath};
}

export function parseOptionalTrimmedString(value: string): string | undefined {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

export function parseCsvConfigValue(value: string): string[] {
    return value
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);
}

export function parseAccessAllowedUsers(value: string): AccessAllowedUserKey[] {
    const trimmed = value.trim();
    if (trimmed.length === 0) return [];
    const rawEntries = trimmed.startsWith('[')
        ? parseJsonStringArray(trimmed, 'access.allowedUsers')
        : trimmed.split(',');
    return normalizeAccessAllowedUsers(rawEntries, 'access.allowedUsers');
}

export function parseBooleanConfigValue(value: string, key: string): boolean | undefined {
    const normalized = value.trim().toLowerCase();
    if (!normalized) return undefined;
    if (normalized === 'true') return true;
    if (normalized === 'false') return false;
    throw new Error(`${key} must be "true" or "false".`);
}

export function parseResolvedPath(value: string): string | undefined {
    const trimmed = parseOptionalTrimmedString(value);
    return trimmed ? path.resolve(trimmed) : undefined;
}

export function parseMcpToolNames(value: string): string[] {
    const uniqueTools = new Set<string>();
    for (const tool of parseCsvConfigValue(value)) {
        if (!isValidMcpToolName(tool)) {
            throw new Error(`llm.runtimeMcpToolNames contains invalid tool name "${tool}".`);
        }
        uniqueTools.add(tool);
    }
    return [...uniqueTools];
}

export function parseMcpServers(value: string): RuntimeExternalMcpServerConfig[] {
    const parsed = parseJsonConfigValue<unknown[]>([], 'mcp.servers')(value);
    return normalizeMcpServers(parsed, 'mcp.servers');
}

export function parseJsonConfigValue<T>(defaultValue: T, key: string): (value: string) => T {
    return (value: string): T => {
        const trimmed = value.trim();
        if (trimmed.length === 0) return defaultValue;
        try {
            return JSON.parse(trimmed) as T;
        } catch (err) {
            throw new Error(`${key} must be valid JSON: ${(err as Error).message}`);
        }
    };
}

function parseJsonStringArray(value: string, key: string): string[] {
    try {
        const parsed: unknown = JSON.parse(value);
        if (!Array.isArray(parsed) || !parsed.every((entry) => typeof entry === 'string')) {
            throw new Error('expected an array of strings');
        }
        return parsed;
    } catch (err) {
        throw new Error(`${key} must be a CSV string or JSON array of strings: ${(err as Error).message}`);
    }
}

function parseWorkflowCatalogPackageRuntimePolicies(
    value: string,
): WorkflowCatalogPackageRuntimePolicyBinding[] {
    const parsed: unknown = JSON.parse(value);
    return WorkflowCatalogPackageRuntimePolicyBindingListSchema.parse(parsed);
}

function parseManagedRuntimePolicyConfig(value: string): ManagedRuntimePolicy {
    return parseManagedRuntimePolicy(parseJsonConfigValue<unknown>({}, 'llm.runtimePolicy')(value));
}

function parseProviderEgressEndpointOverridesConfig(value: string): ProviderEgressEndpointOverrides {
    return parseProviderEgressEndpointOverrides(
        parseJsonConfigValue<unknown>({}, 'llm.runtimeEgressProviderEndpoints')(value),
    );
}

function parseDockerStorageConfigValue(value: string): DockerStorageConfig {
    return parseDockerStorageConfig(parseJsonConfigValue<unknown>({}, 'storages.docker')(value));
}

function normalizeAccessAllowedUsers(entries: readonly unknown[], key: string): AccessAllowedUserKey[] {
    const unique = new Set<AccessAllowedUserKey>();
    for (const entry of entries) {
        if (typeof entry !== 'string') {
            throw new Error(`${key} contains a non-string entry.`);
        }
        const normalized = normalizeAccessAllowedUser(entry);
        if (!normalized) {
            throw new Error(`${key} contains invalid entry "${entry}". Expected slack:<id> or telegram:<numeric id>.`);
        }
        unique.add(normalized);
    }
    return [...unique];
}

function normalizeAccessAllowedUser(value: string): AccessAllowedUserKey | null {
    const trimmed = value.trim();
    const separator = trimmed.indexOf(':');
    if (separator <= 0 || separator === trimmed.length - 1) return null;
    const channel = trimmed.slice(0, separator);
    const externalUserId = trimmed.slice(separator + 1).trim();
    if (externalUserId.length === 0) return null;
    if (channel === 'slack') return `slack:${externalUserId}`;
    if (channel === 'telegram' && /^\d+$/.test(externalUserId)) return `telegram:${externalUserId}`;
    return null;
}

function RequiredWhen(
    predicate: (config: AppConfig) => boolean,
    message: string,
    validationOptions?: ValidationOptions,
): PropertyDecorator {
    return ValidateBy(
        {
            name: 'requiredWhen',
            constraints: [predicate],
            validator: {
                validate(value: unknown, args: ValidationArguments): boolean {
                    const [configuredPredicate] = args.constraints as [(config: AppConfig) => boolean];
                    if (!configuredPredicate(args.object as AppConfig)) return true;
                    const unwrapped: unknown = value instanceof Secret ? value.reveal() : value;
                    if (typeof unwrapped === 'string') return unwrapped.trim().length > 0;
                    if (Array.isArray(unwrapped)) return unwrapped.length > 0;
                    return unwrapped !== undefined && unwrapped !== null;
                },
                defaultMessage(): string {
                    return message;
                },
            },
        },
        validationOptions,
    );
}

function IsOptionalHttpUrl(validationOptions?: ValidationOptions): PropertyDecorator {
    return ValidateBy(
        {
            name: 'isOptionalHttpUrl',
            validator: {
                validate(value: unknown): boolean {
                    if (typeof value !== 'string' || value.trim().length === 0) return true;
                    return isValidHttpUrl(value);
                },
                defaultMessage(args: ValidationArguments): string {
                    const key = propertyToConfigKey(args.property);
                    return `${key} must be a valid http(s) URL.`;
                },
            },
        },
        validationOptions,
    );
}

function IsOptionalStringConfig(key: string, validationOptions?: ValidationOptions): PropertyDecorator {
    return ValidateBy(
        {
            name: 'isOptionalStringConfig',
            validator: {
                validate(value: unknown): boolean {
                    return value === undefined || typeof value === 'string';
                },
                defaultMessage(): string {
                    return `${key} must be a string.`;
                },
            },
        },
        validationOptions,
    );
}

function IsAccessAllowedUsers(validationOptions?: ValidationOptions): PropertyDecorator {
    return ValidateBy(
        {
            name: 'isAccessAllowedUsers',
            validator: {
                validate(value: unknown): boolean {
                    if (!Array.isArray(value)) return false;
                    try {
                        normalizeAccessAllowedUsers(value, 'access.allowedUsers');
                        return true;
                    } catch {
                        return false;
                    }
                },
                defaultMessage(): string {
                    return 'access.allowedUsers must contain only slack:<id> or telegram:<numeric id> entries.';
                },
            },
        },
        validationOptions,
    );
}

function isSlackEnabled(config: AppConfig): boolean {
    return config.slackEnabled;
}

function isTelegramEnabled(config: AppConfig): boolean {
    return config.telegramEnabled;
}

function isMemoryEmbeddingEnabled(config: AppConfig): boolean {
    return config.memoryEmbeddingEnabled;
}

function isSlackSingleWorkspaceMode(config: AppConfig): boolean {
    return isSlackEnabled(config) && !config.slackClientId;
}

function isSlackOauthMode(config: AppConfig): boolean {
    return isSlackEnabled(config) && Boolean(config.slackClientId);
}

function IsIntegrationEncryptionKey(validationOptions?: ValidationOptions): PropertyDecorator {
    return ValidateBy(
        {
            name: 'isIntegrationEncryptionKey',
            validator: {
                validate(value: unknown): boolean {
                    const unwrapped: unknown = value instanceof Secret ? value.reveal() : value;
                    if (typeof unwrapped !== 'string' || unwrapped.trim().length === 0) return true;
                    return isSupportedIntegrationEncryptionKey(unwrapped);
                },
                defaultMessage(): string {
                    return 'integration.encryptionKey must be a 32-byte base64/base64url or 64-character hexadecimal key.';
                },
            },
        },
        validationOptions,
    );
}

export function isSupportedIntegrationEncryptionKey(value: string): boolean {
    const trimmed = value.trim();
    if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return true;
    if (!/^[A-Za-z0-9+/=_-]+$/.test(trimmed)) return false;

    const usesUrlAlphabet = /[-_]/.test(trimmed);
    if (usesUrlAlphabet && /[+/]/.test(trimmed)) return false;
    const withoutPadding = trimmed.replace(/=+$/, '');
    const padding = trimmed.slice(withoutPadding.length);
    if (padding.length > 2 || /[=]/.test(withoutPadding)) return false;
    if (withoutPadding.length % 4 === 1) return false;
    const expectedPadding = (4 - (withoutPadding.length % 4)) % 4;
    if (padding.length > 0 && padding.length !== expectedPadding) return false;

    const normalized = withoutPadding.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
    const decoded = Buffer.from(padded, 'base64');
    if (decoded.length !== 32) return false;

    const canonical = decoded.toString('base64').replace(/=+$/, '');
    return normalized === canonical;
}

function minMessage(key: string, min: number): string {
    return `${key} must be greater than or equal to ${min}.`;
}

function maxMessage(key: string, max: number): string {
    return `${key} must be less than or equal to ${max}.`;
}

function intMessage(key: string): string {
    return `${key} must be an integer.`;
}

function finiteNumberMessage(key: string): string {
    return `${key} must be a finite number.`;
}

@Injectable()
export class AppConfig {
    @IsInt({message: intMessage('app.httpPort')})
    @Min(1, {message: minMessage('app.httpPort', 1)})
    @Max(65535, {message: maxMessage('app.httpPort', 65535)})
    @ConfigValue('app.httpPort', {default: 3100, type: 'integer'})
    public readonly appHttpPort!: number;

    @IsInt({message: intMessage('app.httpBodyLimitBytes')})
    @Min(102_400, {message: minMessage('app.httpBodyLimitBytes', 102_400)})
    @Max(8_388_608, {message: maxMessage('app.httpBodyLimitBytes', 8_388_608)})
    @ConfigValue('app.httpBodyLimitBytes', {default: 102_400, type: 'integer'})
    public readonly appHttpBodyLimitBytes!: number;

    @IsString()
    @ConfigValue('app.version', trimmedString(''))
    public readonly appVersion!: string;

    @IsString()
    @ConfigValue('app.revision', trimmedString(''))
    public readonly appRevision!: string;

    @IsString()
    @ConfigValue('app.buildTime', trimmedString(''))
    public readonly appBuildTime!: string;

    @IsBoolean()
    @ConfigValue('panel.enabled', booleanValue(false))
    public readonly panelEnabled!: boolean;

    @IsString()
    @ConfigValue('panel.publicUrl', trimmedString(''))
    public readonly panelPublicUrl!: string;

    @IsBoolean()
    @ConfigValue('panel.allowHttp', booleanValue(false))
    public readonly panelAllowHttp!: boolean;

    @IsString()
    @IsNotEmpty({message: 'log.level is required.'})
    @ConfigValue('log.level', trimmedString('info'))
    public readonly logLevel!: string;

    @IsBoolean()
    @ConfigValue('log.pretty', booleanValue(false))
    public readonly logPretty!: boolean;

    @IsBoolean()
    @ConfigValue('log.file.enabled', booleanValue(true))
    public readonly logFileEnabled!: boolean;

    @IsString()
    @ConfigValue('log.file.directory', trimmedString(''))
    public readonly logFileDirectory!: string;

    @IsString()
    @ConfigValue('log.file.maxSize', trimmedString('20m'))
    public readonly logFileMaxSize!: string;

    @IsIn(['hourly', 'daily'])
    @ConfigValue('log.file.frequency', {default: 'daily'})
    public readonly logFileFrequency!: LogFileFrequency;

    @IsInt({message: intMessage('log.file.retainedFiles')})
    @Min(1, {message: minMessage('log.file.retainedFiles', 1)})
    @Max(100, {message: maxMessage('log.file.retainedFiles', 100)})
    @ConfigValue('log.file.retainedFiles', {default: 7, type: 'integer'})
    public readonly logFileRetainedFiles!: number;

    @IsBoolean()
    @ConfigValue('metrics.prometheus.endpointEnabled', booleanValue(false))
    public readonly metricsPrometheusEndpointEnabled!: boolean;

    @IsInt({message: intMessage('metrics.workflowNameLabelLimit')})
    @Min(1, {message: minMessage('metrics.workflowNameLabelLimit', 1)})
    @Max(10_000, {message: maxMessage('metrics.workflowNameLabelLimit', 10_000)})
    @ConfigValue('metrics.workflowNameLabelLimit', {default: 128, type: 'integer'})
    public readonly metricsWorkflowNameLabelLimit!: number;

    @ConfigValue('health.probes', {
        default: DEFAULT_HEALTH_PROBE_POLICY,
        transformer: parseHealthProbePolicyConfig,
        transformNative: true,
    })
    public readonly healthProbePolicy!: HealthProbePolicy;

    @IsArray()
    @IsString({each: true})
    @IsAccessAllowedUsers()
    @ConfigValue('access.allowedUsers', {
        default: [],
        transformer: parseAccessAllowedUsers,
        transformNative: true,
    })
    public readonly accessAllowedUsers!: AccessAllowedUserKey[];

    @IsString()
    @IsOptionalHttpUrl()
    @ConfigValue('proxy.url', trimmedString(''))
    public readonly proxyUrl!: string;

    @IsInt({message: intMessage('llm.timeoutMs')})
    @Min(0, {message: minMessage('llm.timeoutMs', 0)})
    @ConfigValue('llm.timeoutMs', {default: 60 * 60 * 1000, type: 'integer'})
    public readonly llmTimeoutMs!: number;

    @IsInt({message: intMessage('workflow.nodeTimeoutMs')})
    @Min(0, {message: minMessage('workflow.nodeTimeoutMs', 0)})
    @ConfigValue('workflow.nodeTimeoutMs', {default: 30 * 60 * 1000, type: 'integer'})
    public readonly workflowNodeTimeoutMs!: number;

    @IsOptional()
    @IsArray()
    @ConfigValue('packages.enabled', {transformer: parseEnabledPackages, transformNative: true})
    public readonly enabledPackages?: string[];

    @IsArray()
    @ConfigValue('workflow.catalog.packageRuntimePolicies', {
        default: [],
        transformer: parseWorkflowCatalogPackageRuntimePolicies,
        transformNative: true,
    })
    public readonly workflowCatalogPackageRuntimePolicies!:
        WorkflowCatalogPackageRuntimePolicyBinding[];

    @ConfigValue('workflow.catalog.packageConfigs', {
        default: {},
        secret: true,
        transformer: parsePackageInvocationConfigSource,
        transformNative: true,
    })
    public readonly workflowCatalogPackageConfigs!:
        Secret<PackageInvocationConfigSource>;

    @IsInt({message: intMessage('schedule.pollIntervalMs')})
    @Min(0, {message: minMessage('schedule.pollIntervalMs', 0)})
    @ConfigValue('schedule.pollIntervalMs', {default: 30000, type: 'integer'})
    public readonly schedulePollIntervalMs!: number;

    @IsInt({message: intMessage('mcp.approvalTimeoutMs')})
    @Min(30000, {message: minMessage('mcp.approvalTimeoutMs', 30000)})
    @Max(3600000, {message: maxMessage('mcp.approvalTimeoutMs', 3600000)})
    @ConfigValue('mcp.approvalTimeoutMs', {default: 1800000, type: 'integer'})
    public readonly mcpApprovalTimeoutMs!: number;

    @IsIn([...APPROVAL_POLICY_MODES])
    @ConfigValue('approval.policy.mode', {
        default: DEFAULT_APPROVAL_POLICY_CONFIG.mode,
        transformer: parseApprovalPolicyMode,
    })
    public readonly approvalPolicyMode!: ApprovalPolicyMode;

    @IsArray()
    @ArrayMinSize(1, {message: 'approval.policy.allowedModes must contain at least one mode.'})
    @IsIn([...APPROVAL_POLICY_MODES], {each: true})
    @ConfigValue('approval.policy.allowedModes', approvalPolicyModesValue())
    public readonly approvalPolicyAllowedModes!: ApprovalPolicyMode[];

    @IsOptional()
    @IsIn([...APPROVAL_ACTION_LEVELS])
    @ConfigValue('approval.policy.minimumNoApprovalLevel', {
        transformer: parseApprovalActionLevel,
    })
    public readonly approvalPolicyMinimumNoApprovalLevel?: ApprovalActionLevel;

    @IsInt({message: intMessage('mcp.interactionTimeoutMs')})
    @Min(30000, {message: minMessage('mcp.interactionTimeoutMs', 30000)})
    @Max(3600000, {message: maxMessage('mcp.interactionTimeoutMs', 3600000)})
    @ConfigValue('mcp.interactionTimeoutMs', {default: 1800000, type: 'integer'})
    public readonly mcpInteractionTimeoutMs!: number;

    @IsBoolean()
    @ConfigValue('slack.enabled', booleanValue(false))
    public readonly slackEnabled!: boolean;

    @IsBoolean()
    @ConfigValue('telegram.enabled', booleanValue(false))
    public readonly telegramEnabled!: boolean;

    @RequiredWhen(isTelegramEnabled, 'telegram.botToken is required when telegram.enabled=true.')
    @ConfigValue('telegram.botToken', trimmedString('', {secret: true}))
    public readonly telegramBotToken!: Secret<string>;

    @RequiredWhen(isSlackEnabled, 'slack.signingSecret is required when slack.enabled=true.')
    @ConfigValue('slack.signingSecret', trimmedString('', {secret: true}))
    public readonly slackSigningSecret!: Secret<string>;

    @RequiredWhen(isSlackOauthMode, 'slack.stateSecret is required when slack.clientId is set (OAuth mode).')
    @ConfigValue('slack.stateSecret', trimmedString('', {secret: true}))
    public readonly slackStateSecret!: Secret<string>;

    @RequiredWhen(
        isSlackSingleWorkspaceMode,
        'slack.botToken is required when slack.enabled=true and slack.clientId is not set (single-workspace mode).',
    )
    @ConfigValue('slack.botToken', trimmedString('', {secret: true}))
    public readonly slackBotToken!: Secret<string>;

    @RequiredWhen(isSlackEnabled, 'slack.appToken is required when slack.enabled=true.')
    @ConfigValue('slack.appToken', trimmedString('', {secret: true}))
    public readonly slackAppToken!: Secret<string>;

    @IsString()
    @ConfigValue('slack.clientId', trimmedString(''))
    public readonly slackClientId!: string;

    @RequiredWhen(isSlackOauthMode, 'slack.clientSecret is required when slack.clientId is set (OAuth mode).')
    @ConfigValue('slack.clientSecret', trimmedString('', {secret: true}))
    public readonly slackClientSecret!: Secret<string>;

    @ConfigValue('admin.slackUserIds', csvValue([], {secret: true}))
    public readonly adminSlackUserIds!: Secret<string[]>;

    @IsInt({message: intMessage('llm.retryMaxAttempts')})
    @Min(1, {message: minMessage('llm.retryMaxAttempts', 1)})
    @ConfigValue('llm.retryMaxAttempts', {default: DEFAULT_RETRY_POLICY.maxAttempts, type: 'integer'})
    public readonly llmRetryMaxAttempts!: number;

    @IsInt({message: intMessage('llm.retryInitialDelayMs')})
    @Min(0, {message: minMessage('llm.retryInitialDelayMs', 0)})
    @ConfigValue('llm.retryInitialDelayMs', {default: DEFAULT_RETRY_POLICY.initialDelayMs, type: 'integer'})
    public readonly llmRetryInitialDelayMs!: number;

    @IsInt({message: intMessage('llm.retryMaxDelayMs')})
    @Min(0, {message: minMessage('llm.retryMaxDelayMs', 0)})
    @ConfigValue('llm.retryMaxDelayMs', {default: DEFAULT_RETRY_POLICY.maxDelayMs, type: 'integer'})
    public readonly llmRetryMaxDelayMs!: number;

    @IsNumber({allowInfinity: false, allowNaN: false}, {message: finiteNumberMessage('llm.retryBackoffMultiplier')})
    @Min(1, {message: minMessage('llm.retryBackoffMultiplier', 1)})
    @ConfigValue('llm.retryBackoffMultiplier', {default: DEFAULT_RETRY_POLICY.backoffMultiplier, type: Number})
    public readonly llmRetryBackoffMultiplier!: number;

    @IsNumber({allowInfinity: false, allowNaN: false}, {message: finiteNumberMessage('llm.retryJitterRatio')})
    @Min(0, {message: minMessage('llm.retryJitterRatio', 0)})
    @Max(1, {message: maxMessage('llm.retryJitterRatio', 1)})
    @ConfigValue('llm.retryJitterRatio', {default: DEFAULT_RETRY_POLICY.jitterRatio, type: Number})
    public readonly llmRetryJitterRatio!: number;

    @IsOptionalStringConfig('llm.runtimeDockerImage')
    @IsNotEmpty({message: 'llm.runtimeDockerImage is required.'})
    @ConfigValue('llm.runtimeDockerImage', optionalTrimmedString())
    public readonly llmRuntimeDockerImage?: string;

    @IsString()
    @IsNotEmpty({message: 'llm.runtimeSessionsDir is required.'})
    @ConfigValue('llm.runtimeSessionsDir', resolvedPathValue(path.resolve('data', 'sessions')))
    public readonly llmRuntimeSessionsDir!: string;

    @IsBoolean()
    @ConfigValue('llm.runtimeMcpBridgeEnabled', booleanValue(true))
    public readonly llmRuntimeMcpBridgeEnabled!: boolean;

    @ConfigValue('llm.runtimePolicy', {
        default: DEFAULT_MANAGED_RUNTIME_POLICY,
        transformer: parseManagedRuntimePolicyConfig,
        transformNative: true,
    })
    public readonly llmRuntimePolicy!: ManagedRuntimePolicy;

    @IsString()
    @ConfigValue('llm.runtimeNpmrcPath', trimmedString('.npmrc'))
    public readonly llmRuntimeNpmrcPath!: string;

    @IsString()
    @ConfigValue('llm.runtimeNpmRegistryRewriteFrom', trimmedString(''))
    public readonly llmRuntimeNpmRegistryRewriteFrom!: string;

    @IsString()
    @ConfigValue('llm.runtimeNpmRegistryRewriteTo', trimmedString(''))
    public readonly llmRuntimeNpmRegistryRewriteTo!: string;

    @IsArray()
    @IsString({each: true})
    @ConfigValue('llm.runtimeNoProxyHosts', csvValue([]))
    public readonly llmRuntimeNoProxyHosts!: string[];

    @ConfigValue('llm.runtimeEgressProviderEndpoints', {
        default: {},
        transformer: parseProviderEgressEndpointOverridesConfig,
        transformNative: true,
    })
    public readonly llmRuntimeEgressProviderEndpoints!: ProviderEgressEndpointOverrides;

    @IsInt({message: intMessage('llm.runtimeEgressMaxConnections')})
    @Min(1, {message: minMessage('llm.runtimeEgressMaxConnections', 1)})
    @ConfigValue('llm.runtimeEgressMaxConnections', {default: 64, type: 'integer'})
    public readonly llmRuntimeEgressMaxConnections!: number;

    @IsString()
    @IsNotEmpty({message: 'codex.apiBaseUrl is required.'})
    @ConfigValue('codex.apiBaseUrl', trimmedString('https://api.openai.com/v1'))
    public readonly codexApiBaseUrl!: string;

    @IsArray()
    @ConfigValue('llm.apiTokenPricing', {default: [], transformer: parseApiTokenPricing, transformNative: true})
    public readonly llmApiTokenPricing!: ApiTokenPrice[];

    @IsString()
    @ConfigValue('llm.openAiPricingUrl', trimmedString(''))
    public readonly llmOpenAiPricingUrl!: string;

    @IsString()
    @ConfigValue('llm.anthropicPricingUrl', trimmedString(''))
    public readonly llmAnthropicPricingUrl!: string;

    @IsInt({message: intMessage('llm.pricingCacheTtlMs')})
    @Min(1000, {message: minMessage('llm.pricingCacheTtlMs', 1000)})
    @ConfigValue('llm.pricingCacheTtlMs', {default: 60 * 60 * 1000, type: 'integer'})
    public readonly llmPricingCacheTtlMs!: number;

    @IsInt({message: intMessage('llm.apiTimeoutMs')})
    @Min(1000, {message: minMessage('llm.apiTimeoutMs', 1000)})
    @ConfigValue('llm.apiTimeoutMs', {default: 600000, type: 'integer'})
    public readonly llmApiTimeoutMs!: number;

    @IsInt({message: intMessage('llm.apiMaxToolIterations')})
    @Min(1, {message: minMessage('llm.apiMaxToolIterations', 1)})
    @Max(1024, {message: maxMessage('llm.apiMaxToolIterations', 1024)})
    @ConfigValue('llm.apiMaxToolIterations', {default: 16, type: 'integer'})
    public readonly llmApiMaxToolIterations!: number;

    @IsInt({message: intMessage('llm.contextCompaction.remainingTokens')})
    @Min(1, {message: minMessage('llm.contextCompaction.remainingTokens', 1)})
    @ConfigValue('llm.contextCompaction.remainingTokens', {default: 100_000, type: 'integer'})
    public readonly llmContextCompactionRemainingTokens!: number;

    @IsInt({message: intMessage('llm.contextCompaction.maxOutputTokens')})
    @Min(1, {message: minMessage('llm.contextCompaction.maxOutputTokens', 1)})
    @ConfigValue('llm.contextCompaction.maxOutputTokens', {default: 16_384, type: 'integer'})
    public readonly llmContextCompactionMaxOutputTokens!: number;

    @ConfigValue('llm.contextCompaction.modelContextWindows', {
        default: {},
        transformer: parseModelContextWindowsConfig,
        transformNative: true,
    })
    public readonly llmContextCompactionModelContextWindows!: ModelContextWindows;

    @IsArray()
    @ArrayMinSize(1, {message: 'llm.runtimeMcpToolNames must contain at least one tool name.'})
    @IsString({each: true})
    @Matches(/^[A-Za-z0-9._:-]+$/, {
        each: true,
        message: 'llm.runtimeMcpToolNames contains invalid tool name "$value".',
    })
    @ConfigValue('llm.runtimeMcpToolNames', {default: [...DEFAULT_MCP_TOOL_NAMES], transformer: parseMcpToolNames})
    public readonly llmRuntimeMcpToolNames!: string[];

    @IsString()
    @ConfigValue('oauth.redirectBaseUrl', trimmedString(''))
    public readonly oauthRedirectBaseUrl!: string;

    @RequiredWhen(
        () => true,
        'integration.encryptionKey is required. Generate with: openssl rand -base64 32',
    )
    @IsIntegrationEncryptionKey()
    @ConfigValue('integration.encryptionKey', trimmedString('', {secret: true}))
    public readonly integrationEncryptionKey!: Secret<string>;

    @IsString()
    @IsNotEmpty({message: 'agents.builtInPath is required.'})
    @ConfigValue('agents.builtInPath', resolvedPathValue(path.resolve('agents')))
    public readonly builtInAgentsPath!: string;

    @IsString()
    @IsNotEmpty({message: 'storage.path is required.'})
    @ConfigValue('storage.path', trimmedString('data/tasks.sqlite'))
    public readonly storagePath!: string;

    @ConfigValue('storages.docker', {
        default: DEFAULT_DOCKER_STORAGE_CONFIG,
        transformer: parseDockerStorageConfigValue,
        transformNative: true,
    })
    public readonly storagesDocker!: DockerStorageConfig;

    @IsIn([...STORAGE_PROCESSOR_NETWORK_MODES])
    @ConfigValue('storages.processorNetworkMode', {
        default: DEFAULT_STORAGE_PROCESSOR_NETWORK_MODE,
        transformer: parseStorageProcessorNetworkMode,
    })
    public readonly storagesProcessorNetworkMode!: StorageProcessorNetworkMode;

    @IsString()
    @ConfigValue('storages.npmCacheVolume', {
        default: DEFAULT_STORAGE_NPM_CACHE_VOLUME,
        transformer: parseStorageNpmCacheVolume,
    })
    public readonly storagesNpmCacheVolume!: string;

    @IsBoolean()
    @ConfigValue('memory.enabled', booleanValue(true))
    public readonly memoryEnabled!: boolean;

    @IsString()
    @IsNotEmpty({message: 'memory.storage.path is required.'})
    @ConfigValue('memory.storage.path', trimmedString('data/memory.sqlite'))
    public readonly memoryStoragePath!: string;

    /** Enables vector retrieval in model-facing recall; storage may still serve formation. */
    @IsBoolean()
    @ConfigValue('memory.vector.enabled', booleanValue(false))
    public readonly memoryVectorEnabled!: boolean;

    @IsBoolean()
    @ConfigValue('memory.schema.autoMigrateVectorSlots', booleanValue(true))
    public readonly memorySchemaAutoMigrateVectorSlots!: boolean;

    @IsInt({message: intMessage('memory.searchMaxResults')})
    @Min(MIN_MEMORY_SEARCH_MAX_RESULTS, {
        message: minMessage('memory.searchMaxResults', MIN_MEMORY_SEARCH_MAX_RESULTS),
    })
    @Max(MAX_MEMORY_SEARCH_MAX_RESULTS, {
        message: maxMessage('memory.searchMaxResults', MAX_MEMORY_SEARCH_MAX_RESULTS),
    })
    @ConfigValue('memory.searchMaxResults', {
        default: DEFAULT_MEMORY_SEARCH_MAX_RESULTS,
        type: 'integer',
    })
    public readonly memorySearchMaxResults!: number;

    @IsInt({message: intMessage('memory.retrieval.rrfK')})
    @Min(1, {message: minMessage('memory.retrieval.rrfK', 1)})
    @Max(1_000, {message: maxMessage('memory.retrieval.rrfK', 1_000)})
    @ConfigValue('memory.retrieval.rrfK', {
        default: DEFAULT_MEMORY_RETRIEVAL_RRF_K,
        type: 'integer',
    })
    public readonly memoryRetrievalRrfK!: number;

    @IsInt({message: intMessage('memory.retrieval.overFetch')})
    @Min(1, {message: minMessage('memory.retrieval.overFetch', 1)})
    @Max(20, {message: maxMessage('memory.retrieval.overFetch', 20)})
    @ConfigValue('memory.retrieval.overFetch', {
        default: DEFAULT_MEMORY_RETRIEVAL_OVER_FETCH,
        type: 'integer',
    })
    public readonly memoryRetrievalOverFetch!: number;

    @IsInt({message: intMessage('memory.retrieval.candidatePoolMax')})
    @Min(10, {message: minMessage('memory.retrieval.candidatePoolMax', 10)})
    @Max(5_000, {message: maxMessage('memory.retrieval.candidatePoolMax', 5_000)})
    @ConfigValue('memory.retrieval.candidatePoolMax', {
        default: DEFAULT_MEMORY_RETRIEVAL_POOL_MAX,
        type: 'integer',
    })
    public readonly memoryRetrievalCandidatePoolMax!: number;

    @IsNumber({}, {message: 'memory.retrieval.looseWeight must be a number.'})
    @Min(0, {message: minMessage('memory.retrieval.looseWeight', 0)})
    @Max(1, {message: maxMessage('memory.retrieval.looseWeight', 1)})
    @ConfigValue('memory.retrieval.looseWeight', {
        default: DEFAULT_MEMORY_RETRIEVAL_LOOSE_WEIGHT,
        type: Number,
    })
    public readonly memoryRetrievalLooseWeight!: number;

    @IsNumber({}, {message: 'memory.retrieval.recencyHalfLifeDays must be a number.'})
    @Min(1, {message: minMessage('memory.retrieval.recencyHalfLifeDays', 1)})
    @Max(3_650, {message: maxMessage('memory.retrieval.recencyHalfLifeDays', 3_650)})
    @ConfigValue('memory.retrieval.recencyHalfLifeDays', {
        default: DEFAULT_MEMORY_RECENCY_HALF_LIFE_DAYS,
        type: Number,
    })
    public readonly memoryRetrievalRecencyHalfLifeDays!: number;

    /**
     * Ranking weights keyed by signal name. Parsed by iterating the declared
     * signal list, so an unknown key is ignored and a signal added later picks
     * up its default without this declaration changing.
     */
    @ConfigValue('memory.retrieval.weights', {
        default: DEFAULT_MEMORY_RANKING_WEIGHTS,
        transformer: parseMemoryRankingWeights,
        transformNative: true,
    })
    public readonly memoryRetrievalWeights!: MemoryRankingWeights;

    @IsInt({message: intMessage('memory.retrieval.relationLimit')})
    @Min(0, {message: minMessage('memory.retrieval.relationLimit', 0)})
    @Max(200, {message: maxMessage('memory.retrieval.relationLimit', 200)})
    @ConfigValue('memory.retrieval.relationLimit', {
        default: DEFAULT_MEMORY_RETRIEVAL_RELATION_LIMIT,
        type: 'integer',
    })
    public readonly memoryRetrievalRelationLimit!: number;

    @IsInt({message: intMessage('memory.retrieval.expansionDepth')})
    @Min(1, {message: minMessage('memory.retrieval.expansionDepth', 1)})
    @Max(2, {message: maxMessage('memory.retrieval.expansionDepth', 2)})
    @ConfigValue('memory.retrieval.expansionDepth', {
        default: DEFAULT_MEMORY_RETRIEVAL_EXPANSION_DEPTH,
        type: 'integer',
    })
    public readonly memoryRetrievalExpansionDepth!: number;

    @IsInt({message: intMessage('memory.recall.contextMaxBytes')})
    @Min(MIN_MEMORY_RECALL_CONTEXT_MAX_BYTES, {
        message: minMessage('memory.recall.contextMaxBytes', MIN_MEMORY_RECALL_CONTEXT_MAX_BYTES),
    })
    @Max(MAX_MEMORY_RECALL_CONTEXT_MAX_BYTES, {
        message: maxMessage('memory.recall.contextMaxBytes', MAX_MEMORY_RECALL_CONTEXT_MAX_BYTES),
    })
    @ConfigValue('memory.recall.contextMaxBytes', {
        default: DEFAULT_MEMORY_RECALL_CONTEXT_MAX_BYTES,
        type: 'integer',
    })
    public readonly memoryRecallContextMaxBytes!: number;

    /**
     * Bitemporal recorded-time capture. Turning it on lets `asOf` reads see the
     * graph as it stood, at the cost of one full-property history row per
     * write, forever — the store exposes no purge API. There is also no back
     * history: a recorded read pinned before the day this was enabled returns
     * an empty graph.
     */
    @IsBoolean()
    @ConfigValue('memory.history.enabled', booleanValue(false))
    public readonly memoryHistoryEnabled!: boolean;

    @IsBoolean()
    @ConfigValue('memory.access.stampEnabled', booleanValue(true))
    public readonly memoryAccessStampEnabled!: boolean;

    /**
     * Minimum gap between two recall stamps on the same entry. Under
     * `memory.history.enabled` every stamp appends a history row, so this is
     * the knob that keeps the database from growing with reads.
     */
    @IsInt({message: intMessage('memory.access.stampIntervalMs')})
    @Min(0, {message: minMessage('memory.access.stampIntervalMs', 0)})
    @Max(2_592_000_000, {message: maxMessage('memory.access.stampIntervalMs', 2_592_000_000)})
    @ConfigValue('memory.access.stampIntervalMs', {
        default: DEFAULT_MEMORY_ACCESS_STAMP_INTERVAL_MS,
        type: 'integer',
    })
    public readonly memoryAccessStampIntervalMs!: number;

    /** Hard cap on entries stamped by one recall, whatever the interval says. */
    @IsInt({message: intMessage('memory.access.stampMaxPerRecall')})
    @Min(0, {message: minMessage('memory.access.stampMaxPerRecall', 0)})
    @Max(100, {message: maxMessage('memory.access.stampMaxPerRecall', 100)})
    @ConfigValue('memory.access.stampMaxPerRecall', {
        default: DEFAULT_MEMORY_ACCESS_STAMP_MAX_PER_RECALL,
        type: 'integer',
    })
    public readonly memoryAccessStampMaxPerRecall!: number;

    /**
     * The background pass that lets memory forget: session and live-observation
     * TTLs, quarantine of never-recalled automatic entries, contradiction
     * resolution and deduplication.
     *
     * Off by default. Every pass retires entries that are visible today, so
     * turning it on is a deliberate act rather than something an upgrade does
     * on a graph nobody has looked at. Nothing it does is destructive —
     * retention closes a validity window and never hard-deletes — but an entry
     * whose window is closed stops answering, and that is a behaviour change.
     */
    @IsBoolean()
    @ConfigValue('memory.retention.enabled', booleanValue(false))
    public readonly memoryRetentionEnabled!: boolean;

    @IsInt({message: intMessage('memory.retention.intervalMs')})
    @Min(60_000, {message: minMessage('memory.retention.intervalMs', 60_000)})
    @Max(86_400_000, {message: maxMessage('memory.retention.intervalMs', 86_400_000)})
    @ConfigValue('memory.retention.intervalMs', {
        default: DEFAULT_MEMORY_RETENTION_INTERVAL_MS,
        type: 'integer',
    })
    public readonly memoryRetentionIntervalMs!: number;

    /**
     * Nodes one tick may read, split evenly between the enabled passes. It
     * bounds reads rather than writes because a full-table scan is what would
     * hold the single SQLite writer; nothing can be retired that was not read.
     */
    @IsInt({message: intMessage('memory.retention.nodeBudgetPerTick')})
    @Min(10, {message: minMessage('memory.retention.nodeBudgetPerTick', 10)})
    @Max(100_000, {message: maxMessage('memory.retention.nodeBudgetPerTick', 100_000)})
    @ConfigValue('memory.retention.nodeBudgetPerTick', {
        default: DEFAULT_MEMORY_RETENTION_NODE_BUDGET_PER_TICK,
        type: 'integer',
    })
    public readonly memoryRetentionNodeBudgetPerTick!: number;

    @IsBoolean()
    @ConfigValue('memory.retention.liveObservationEnabled', booleanValue(true))
    public readonly memoryRetentionLiveObservationEnabled!: boolean;

    /**
     * How long a `volatility: 'live'` entry stays readable after the moment it
     * describes. This is what makes remembering a task status safe: the entry
     * is a dated observation that expires, not a timeless fact that never does.
     */
    @IsInt({message: intMessage('memory.retention.liveObservationTtlMs')})
    @Min(60_000, {message: minMessage('memory.retention.liveObservationTtlMs', 60_000)})
    @ConfigValue('memory.retention.liveObservationTtlMs', {
        default: DEFAULT_MEMORY_RETENTION_LIVE_OBSERVATION_TTL_MS,
        type: 'integer',
    })
    public readonly memoryRetentionLiveObservationTtlMs!: number;

    @IsBoolean()
    @ConfigValue('memory.retention.quarantineEnabled', booleanValue(true))
    public readonly memoryRetentionQuarantineEnabled!: boolean;

    @IsInt({message: intMessage('memory.retention.quarantineAgeMs')})
    @Min(60_000, {message: minMessage('memory.retention.quarantineAgeMs', 60_000)})
    @ConfigValue('memory.retention.quarantineAgeMs', {
        default: DEFAULT_MEMORY_RETENTION_QUARANTINE_AGE_MS,
        type: 'integer',
    })
    public readonly memoryRetentionQuarantineAgeMs!: number;

    @IsBoolean()
    @ConfigValue('memory.retention.contradictionEnabled', booleanValue(true))
    public readonly memoryRetentionContradictionEnabled!: boolean;

    @IsBoolean()
    @ConfigValue('memory.retention.dedupEnabled', booleanValue(true))
    public readonly memoryRetentionDedupEnabled!: boolean;

    /**
     * Jaccard overlap two automatic entries of the same kind and team graph must
     * reach to be treated as restatements of each other. High on purpose:
     * a false merge silently loses a fact, while a missed one costs a row.
     */
    @IsNumber({}, {message: 'memory.retention.dedupSimilarity must be a number.'})
    @Min(0.5, {message: minMessage('memory.retention.dedupSimilarity', 0.5)})
    @Max(1, {message: maxMessage('memory.retention.dedupSimilarity', 1)})
    @ConfigValue('memory.retention.dedupSimilarity', {
        default: DEFAULT_MEMORY_RETENTION_DEDUP_SIMILARITY,
        type: Number,
    })
    public readonly memoryRetentionDedupSimilarity!: number;

    /**
     * Half-life of stated importance, used only at read time to order retention
     * candidates and pick the survivor of a duplicate group. Nothing writes a
     * decayed value: under `memory.history.enabled` that would append one
     * history row per node per tick.
     */
    @IsNumber({}, {message: 'memory.retention.importanceHalfLifeDays must be a number.'})
    @Min(1, {message: minMessage('memory.retention.importanceHalfLifeDays', 1)})
    @Max(3_650, {message: maxMessage('memory.retention.importanceHalfLifeDays', 3_650)})
    @ConfigValue('memory.retention.importanceHalfLifeDays', {
        default: DEFAULT_MEMORY_IMPORTANCE_HALF_LIFE_DAYS,
        type: Number,
    })
    public readonly memoryRetentionImportanceHalfLifeDays!: number;

    @IsBoolean()
    @ConfigValue('memory.embedding.enabled', booleanValue(false))
    public readonly memoryEmbeddingEnabled!: boolean;

    @RequiredWhen(
        isMemoryEmbeddingEnabled,
        'memory.embedding.apiKey is required when memory.embedding.enabled=true.',
    )
    @ConfigValue('memory.embedding.apiKey', trimmedString('', {secret: true}))
    public readonly memoryEmbeddingApiKey!: Secret<string>;

    @IsString()
    @IsNotEmpty({message: 'memory.embedding.apiUrl is required.'})
    @ConfigValue('memory.embedding.apiUrl', trimmedString(DEFAULT_MEMORY_EMBEDDING_API_URL))
    public readonly memoryEmbeddingApiUrl!: string;

    /**
     * The model name is part of the stored embedding digest, so changing it
     * marks every row stale and the backfill picks them up with `--stale-only`.
     */
    @IsString()
    @IsNotEmpty({message: 'memory.embedding.model is required.'})
    @ConfigValue('memory.embedding.model', trimmedString(DEFAULT_MEMORY_EMBEDDING_MODEL))
    public readonly memoryEmbeddingModel!: string;

    @IsInt({message: intMessage('memory.embedding.timeoutMs')})
    @Min(1_000, {message: minMessage('memory.embedding.timeoutMs', 1_000)})
    @Max(600_000, {message: maxMessage('memory.embedding.timeoutMs', 600_000)})
    @ConfigValue('memory.embedding.timeoutMs', {
        default: DEFAULT_MEMORY_EMBEDDING_TIMEOUT_MS,
        type: 'integer',
    })
    public readonly memoryEmbeddingTimeoutMs!: number;

    @IsInt({message: intMessage('memory.embedding.batchSize')})
    @Min(1, {message: minMessage('memory.embedding.batchSize', 1)})
    @Max(256, {message: maxMessage('memory.embedding.batchSize', 256)})
    @ConfigValue('memory.embedding.batchSize', {
        default: DEFAULT_MEMORY_EMBEDDING_BATCH_SIZE,
        type: 'integer',
    })
    public readonly memoryEmbeddingBatchSize!: number;

    @IsInt({message: intMessage('memory.embedding.maxInputChars')})
    @Min(256, {message: minMessage('memory.embedding.maxInputChars', 256)})
    @Max(100_000, {message: maxMessage('memory.embedding.maxInputChars', 100_000)})
    @ConfigValue('memory.embedding.maxInputChars', {
        default: DEFAULT_MEMORY_EMBEDDING_MAX_INPUT_CHARS,
        type: 'integer',
    })
    public readonly memoryEmbeddingMaxInputChars!: number;

    @IsInt({message: intMessage('memory.embedding.queryCacheSize')})
    @Min(0, {message: minMessage('memory.embedding.queryCacheSize', 0)})
    @Max(10_000, {message: maxMessage('memory.embedding.queryCacheSize', 10_000)})
    @ConfigValue('memory.embedding.queryCacheSize', {
        default: DEFAULT_MEMORY_EMBEDDING_QUERY_CACHE_SIZE,
        type: 'integer',
    })
    public readonly memoryEmbeddingQueryCacheSize!: number;

    @IsInt({message: intMessage('memory.embedding.queryCacheTtlMs')})
    @Min(0, {message: minMessage('memory.embedding.queryCacheTtlMs', 0)})
    @Max(86_400_000, {message: maxMessage('memory.embedding.queryCacheTtlMs', 86_400_000)})
    @ConfigValue('memory.embedding.queryCacheTtlMs', {
        default: DEFAULT_MEMORY_EMBEDDING_QUERY_CACHE_TTL_MS,
        type: 'integer',
    })
    public readonly memoryEmbeddingQueryCacheTtlMs!: number;

    /**
     * Not configurable. The graph store fixes a slot's dimensions at schema
     * time: a different value is `EmbeddingDimensionChangedError` and a full
     * `store.reembedVectorField`, never a restart with a new number. It is
     * exposed here only so the provider and the digest read one source.
     */
    public readonly memoryEmbeddingDimensions: number = MEMORY_EMBEDDING_DIMENSIONS;

    /**
     * `shadow` stages curated candidates and publishes nothing. `auto`
     * publishes them, which is why every guard in `formation/` exists: there is
     * no approval step behind it.
     */
    @IsIn(['off', 'shadow', 'auto'], {
        message: 'memory.formation.mode must be off, shadow or auto.',
    })
    @ConfigValue('memory.formation.mode', trimmedString('off'))
    public readonly memoryFormationMode!: MemoryFormationMode;

    /** Maximum wall-clock duration of one curator/reconciliation attempt. */
    @IsInt({message: intMessage('memory.formation.timeoutMs')})
    @Min(1_000, {message: minMessage('memory.formation.timeoutMs', 1_000)})
    @Max(1_800_000, {message: maxMessage('memory.formation.timeoutMs', 1_800_000)})
    @ConfigValue('memory.formation.timeoutMs', {
        default: DEFAULT_MEMORY_FORMATION_TIMEOUT_MS,
        type: 'integer',
    })
    public readonly memoryFormationTimeoutMs!: number;

    /**
     * Admit runs whose parent is another agent run, deduplicated by the root
     * run so one delegation fans out into one job rather than one per subagent.
     */
    @IsBoolean()
    @ConfigValue('memory.formation.subagentRuns', booleanValue(false))
    public readonly memoryFormationSubagentRuns!: boolean;

    /**
     * Admit agent runs that belong to a workflow run. They carry no channel
     * observation, so the job is keyed by exact workflow run, node,
     * step-attempt and agent-run coordinates — a separate flag because that is
     * a different provenance, not a wider filter.
     */
    @IsBoolean()
    @ConfigValue('memory.formation.workflowRuns', booleanValue(false))
    public readonly memoryFormationWorkflowRuns!: boolean;

    /** Extraction model per provider. Empty explicitly opts into the source run's model. */
    @IsString()
    @ConfigValue('memory.formation.extractionModel.openai', trimmedString(
        DEFAULT_MEMORY_FORMATION_EXTRACTION_MODEL_OPENAI,
    ))
    public readonly memoryFormationExtractionModelOpenai!: string;

    @IsString()
    @ConfigValue('memory.formation.extractionModel.anthropic', trimmedString(
        DEFAULT_MEMORY_FORMATION_EXTRACTION_MODEL_ANTHROPIC,
    ))
    public readonly memoryFormationExtractionModelAnthropic!: string;

    /** Reconciliation model per provider. Empty explicitly opts into the source run's model. */
    @IsString()
    @ConfigValue('memory.formation.reconcileModel.openai', trimmedString(
        DEFAULT_MEMORY_FORMATION_RECONCILE_MODEL_OPENAI,
    ))
    public readonly memoryFormationReconcileModelOpenai!: string;

    @IsString()
    @ConfigValue('memory.formation.reconcileModel.anthropic', trimmedString(
        DEFAULT_MEMORY_FORMATION_RECONCILE_MODEL_ANTHROPIC,
    ))
    public readonly memoryFormationReconcileModelAnthropic!: string;

    /** Consolidation model per provider. Empty inherits the reconciliation binding. */
    @IsString()
    @ConfigValue('memory.formation.consolidationModel.openai', trimmedString(''))
    public readonly memoryFormationConsolidationModelOpenai!: string;

    @IsString()
    @ConfigValue('memory.formation.consolidationModel.anthropic', trimmedString(''))
    public readonly memoryFormationConsolidationModelAnthropic!: string;

    /** Quiet period after the last completed turn before a conversation is consolidated. */
    @IsInt({message: intMessage('memory.formation.consolidationInactivityMs')})
    @Min(1_000, {
        message: minMessage('memory.formation.consolidationInactivityMs', 1_000),
    })
    @Max(604_800_000, {
        message: maxMessage('memory.formation.consolidationInactivityMs', 604_800_000),
    })
    @ConfigValue('memory.formation.consolidationInactivityMs', {
        default: DEFAULT_MEMORY_FORMATION_CONSOLIDATION_INACTIVITY_MS,
        type: 'integer',
    })
    public readonly memoryFormationConsolidationInactivityMs!: number;

    /**
     * Ceiling on the `importance` an automatically formed entry may carry, so
     * an auto entry never outranks one a person asked for.
     */
    @IsNumber({}, {message: 'memory.formation.maxAutoImportance must be a number.'})
    @Min(0, {message: minMessage('memory.formation.maxAutoImportance', 0)})
    @Max(1, {message: maxMessage('memory.formation.maxAutoImportance', 1)})
    @ConfigValue('memory.formation.maxAutoImportance', {
        default: DEFAULT_MEMORY_FORMATION_MAX_AUTO_IMPORTANCE,
        type: Number,
    })
    public readonly memoryFormationMaxAutoImportance!: number;

    /**
     * Event-driven projection: durable meaning taken from things the runtime
     * already does, written into the shared graph without a model call.
     *
     * Every listener has its own flag and every flag is off. The graph is
     * shared, and an upgrade that silently started filling it with episodes,
     * incidents and standing intentions nobody asked for would be a change of
     * behaviour hiding inside a version bump. There is deliberately no single
     * `memory.projection.enabled` master switch: turning one tap on is a
     * decision about what that tap writes, and a master switch would let all
     * four be opened by someone who had only thought about one.
     */
    @IsBoolean()
    @ConfigValue('memory.projection.workflowRuns', booleanValue(false))
    public readonly memoryProjectionWorkflowRuns!: boolean;

    /**
     * Approval resolutions that carry a stated reason. A bare approve or deny
     * is never projected: it records that someone clicked, not what the team
     * decided, and a remembered "approved" reads later like a standing licence.
     */
    @IsBoolean()
    @ConfigValue('memory.projection.approvals', booleanValue(false))
    public readonly memoryProjectionApprovals!: boolean;

    @IsBoolean()
    @ConfigValue('memory.projection.triggers', booleanValue(false))
    public readonly memoryProjectionTriggers!: boolean;

    @IsBoolean()
    @ConfigValue('memory.projection.schedules', booleanValue(false))
    public readonly memoryProjectionSchedules!: boolean;

    /**
     * Hard ceiling applied before a projection is persisted. This is separate
     * from retrieval ranking so legacy high-importance projections remain
     * bounded and new projections cannot establish high-authority rows.
     */
    @IsNumber({}, {message: 'memory.projection.maxImportance must be a number.'})
    @Min(0, {message: minMessage('memory.projection.maxImportance', 0)})
    @Max(1, {message: maxMessage('memory.projection.maxImportance', 1)})
    @ConfigValue('memory.projection.maxImportance', {
        default: DEFAULT_MEMORY_PROJECTION_MAX_IMPORTANCE,
        type: Number,
    })
    public readonly memoryProjectionMaxImportance!: number;

    /**
     * How many times one workflow has to fail the same way before the failure
     * is worth a `RunLesson`. Two by default: one failure is an event, and the
     * episode already records it; a repeat is what makes it a pattern.
     */
    @IsInt({message: intMessage('memory.projection.repeatedFailureThreshold')})
    @Min(2, {message: minMessage('memory.projection.repeatedFailureThreshold', 2)})
    @Max(100, {message: maxMessage('memory.projection.repeatedFailureThreshold', 100)})
    @ConfigValue('memory.projection.repeatedFailureThreshold', {
        default: DEFAULT_MEMORY_PROJECTION_REPEATED_FAILURE_THRESHOLD,
        type: 'integer',
    })
    public readonly memoryProjectionRepeatedFailureThreshold!: number;

    @IsOptional()
    @IsBoolean()
    @ConfigValue('history.cleanup.enabled', booleanValue(true))
    public readonly historyCleanupEnabled!: boolean;

    @IsOptional()
    @IsInt({message: intMessage('history.cleanup.ttlMs')})
    @Min(60_000, {message: minMessage('history.cleanup.ttlMs', 60_000)})
    @ConfigValue('history.cleanup.ttlMs', {
        default: DEFAULT_HISTORY_CLEANUP_TTL_MS,
        type: 'integer',
    })
    public readonly historyCleanupTtlMs!: number;

    @IsOptional()
    @IsInt({message: intMessage('history.cleanup.intervalMs')})
    @Min(1_000, {message: minMessage('history.cleanup.intervalMs', 1_000)})
    @ConfigValue('history.cleanup.intervalMs', {
        default: DEFAULT_HISTORY_CLEANUP_INTERVAL_MS,
        type: 'integer',
    })
    public readonly historyCleanupIntervalMs!: number;

    @IsBoolean()
    @ConfigValue('mcp.toolCallLoggingEnabled', booleanValue(false))
    public readonly mcpToolCallLoggingEnabled!: boolean;

    @IsInt({message: intMessage('mcp.toolResultMaxBytes')})
    @Min(MIN_MCP_TOOL_RESULT_MAX_BYTES, {message: minMessage('mcp.toolResultMaxBytes', MIN_MCP_TOOL_RESULT_MAX_BYTES)})
    @Max(MAX_MCP_TOOL_RESULT_MAX_BYTES, {message: maxMessage('mcp.toolResultMaxBytes', MAX_MCP_TOOL_RESULT_MAX_BYTES)})
    @ConfigValue('mcp.toolResultMaxBytes', {
        default: DEFAULT_MCP_TOOL_RESULT_MAX_BYTES,
        type: 'integer',
    })
    public readonly mcpToolResultMaxBytes!: number;

    @IsArray()
    @ConfigValue('mcp.externalServers', {
        default: [],
        transformer: parseExternalMcpServers,
        transformNative: true,
    })
    public readonly mcpExternalServers!: RegistryExternalMcpServerConfig[];

    @ConfigValue('mcp.externalServerCredentials', {
        default: {},
        secret: true,
        transformer: parseExternalMcpCredentials,
        transformNative: true,
    })
    public readonly mcpExternalServerCredentials!: Secret<ExternalMcpCredentialMap>;

    @IsArray()
    @ConfigValue('mcp.servers', {default: [], transformer: parseMcpServers, transformNative: true})
    public readonly mcpServers!: RuntimeExternalMcpServerConfig[];

}

export function validateAppConfig<T extends AppConfig>(config: T): T {
    const issues = formatValidationErrors(validateSync(config as object, {
        forbidUnknownValues: false,
        validationError: {
            target: false,
            value: false,
        },
    }));
    try {
        buildApprovalPolicyConfig({
            mode: config.approvalPolicyMode,
            allowedModes: config.approvalPolicyAllowedModes,
            minimumNoApprovalLevel: config.approvalPolicyMinimumNoApprovalLevel,
        });
    } catch (error) {
        issues.push(error instanceof Error ? error.message : String(error));
    }
    try {
        parseManagedRuntimePolicy(config.llmRuntimePolicy);
    } catch (error) {
        issues.push(error instanceof Error ? error.message : String(error));
    }
    try {
        parseProviderEgressEndpointOverrides(config.llmRuntimeEgressProviderEndpoints);
    } catch (error) {
        issues.push(error instanceof Error ? error.message : String(error));
    }
    try {
        const windows = parseModelContextWindows(config.llmContextCompactionModelContextWindows);
        for (const [provider, models] of Object.entries(windows)) {
            for (const [model, contextWindowTokens] of Object.entries(models)) {
                if (contextWindowTokens <= config.llmContextCompactionRemainingTokens) {
                    issues.push(
                        `llm.contextCompaction.modelContextWindows.${provider}.${model} must exceed llm.contextCompaction.remainingTokens.`,
                    );
                }
            }
        }
    } catch (error) {
        issues.push(error instanceof Error ? error.message : String(error));
    }
    if (config.llmRuntimePolicy.network.mode === 'restricted'
        && config.llmRuntimePolicy.network.approvalExpandable
        && !config.llmRuntimeMcpBridgeEnabled) {
        issues.push(
            'llm.runtimePolicy.network.approvalExpandable requires llm.runtimeMcpBridgeEnabled;'
            + ' the approval request tool reaches the agent over the MCP bridge.',
        );
    }
    try {
        parseDockerStorageConfig(config.storagesDocker);
    } catch (error) {
        issues.push(error instanceof Error ? error.message : String(error));
    }
    try {
        validateObservabilityConfig({
            build: {
                version: config.appVersion,
                revision: config.appRevision,
                buildTime: config.appBuildTime,
            },
            logFile: {
                enabled: config.logFileEnabled,
                directory: config.logFileDirectory,
                maxSize: config.logFileMaxSize,
                frequency: config.logFileFrequency,
                retainedFiles: config.logFileRetainedFiles,
            },
            prometheusEndpoint: {enabled: config.metricsPrometheusEndpointEnabled},
            healthProbes: config.healthProbePolicy,
        });
    } catch (error) {
        issues.push(error instanceof Error ? error.message : String(error));
    }
    if (issues.length > 0) {
        throw new Error(`Invalid application configuration:\n- ${issues.join('\n- ')}`);
    }
    if (
        config.memoryEnabled
        && !config.memoryRetentionEnabled
        && (
            config.memoryFormationMode === 'auto'
            || config.memoryProjectionWorkflowRuns
            || config.memoryProjectionApprovals
            || config.memoryProjectionTriggers
            || config.memoryProjectionSchedules
        )
    ) {
        process.emitWarning(
            'automatic memory writers are enabled while memory retention is disabled; '
            + 'live observations and unused automatic memory will not be retired in the background.',
            {code: 'SPROUT_MEMORY_RETENTION_DISABLED'},
        );
    }
    return config;
}

function normalizeMcpServers(entries: readonly unknown[], key: string): RuntimeExternalMcpServerConfig[] {
    const names = new Set<string>();
    return entries.map((entry, index) => {
        if (!isRecordValue(entry)) {
            throw new Error(`${key}[${index}] must be an object.`);
        }
        const name = readRequiredString(entry, 'name', `${key}[${index}]`);
        if (!isValidMcpServerName(name)) {
            throw new Error(`${key}[${index}].name contains invalid server name "${name}".`);
        }
        if (names.has(name)) {
            throw new Error(`${key} contains duplicate server name "${name}".`);
        }
        names.add(name);
        const url = readRequiredString(entry, 'url', `${key}[${index}]`);
        if (!isValidHttpUrl(url)) {
            throw new Error(`${key}[${index}].url must be a valid http(s) URL.`);
        }
        const transport = typeof entry.transport === 'string' ? entry.transport.trim() : 'http';
        if (transport !== 'http') {
            throw new Error(`${key}[${index}].transport must be "http".`);
        }
        const authorization = normalizeMcpServerAuthorization(entry.authorization, `${key}[${index}].authorization`);
        return {name, url, transport, authorization};
    });
}

function normalizeMcpServerAuthorization(value: unknown, key: string): RuntimeExternalMcpServerConfig['authorization'] {
    if (value === undefined || value === null) return {type: 'none'};
    if (!isRecordValue(value)) {
        throw new Error(`${key} must be an object.`);
    }
    const type = typeof value.type === 'string' ? value.type.trim() : 'none';
    if (type === 'none') return {type: 'none'};
    if (type !== 'oauth') {
        throw new Error(`${key}.type must be "none" or "oauth".`);
    }
    const provider = readRequiredString(value, 'provider', key);
    if (!/^[a-z][a-z0-9._:-]{0,62}$/.test(provider)) {
        throw new Error(`${key}.provider contains invalid provider id "${provider}".`);
    }
    const credentials = normalizeMcpCredentialSelector(value.credentials, `${key}.credentials`);
    return credentials ? {type, provider, credentials} : {type, provider};
}

function normalizeMcpCredentialSelector(value: unknown, key: string): ExternalMcpCredentialSelector {
    if (value === undefined || value === null) return undefined;
    if (!isRecordValue(value)) {
        throw new Error(`${key} must be an object.`);
    }
    const selector: {
        source?: 'user' | 'team';
        alias?: string;
        scope?: string;
        fallback?: 'none' | 'user';
    } = {};
    if (value.source !== undefined) {
        if (value.source !== 'user' && value.source !== 'team') {
            throw new Error(`${key}.source must be "user" or "team".`);
        }
        selector.source = value.source;
    }
    if (value.alias !== undefined) selector.alias = readRequiredString(value, 'alias', key);
    if (value.scope !== undefined) selector.scope = readRequiredString(value, 'scope', key);
    if (value.fallback !== undefined) {
        if (value.fallback !== 'none' && value.fallback !== 'user') {
            throw new Error(`${key}.fallback must be "none" or "user".`);
        }
        selector.fallback = value.fallback;
    }
    if (selector.source === 'user' && (selector.alias || selector.scope)) {
        throw new Error(`${key}.source=user cannot include alias or scope.`);
    }
    if ((selector.alias || selector.scope) && selector.source === undefined) selector.source = 'team';
    if (selector.source === 'team' && !selector.alias && !selector.scope) {
        throw new Error(`${key}.source=team requires alias or scope.`);
    }
    return selector;
}

function readRequiredString(record: Record<string, unknown>, field: string, key: string): string {
    const value = record[field];
    if (typeof value !== 'string') {
        throw new Error(`${key}.${field} must be a non-empty string.`);
    }
    const trimmed = value.trim();
    if (!trimmed) {
        throw new Error(`${key}.${field} must be a non-empty string.`);
    }
    return trimmed;
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidMcpToolName(value: string): boolean {
    return /^[A-Za-z0-9._:-]+$/.test(value);
}

function isValidMcpServerName(value: string): boolean {
    return /^[A-Za-z0-9_-]+$/.test(value);
}

function isValidHttpUrl(value: string): boolean {
    try {
        const parsed = new URL(value);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
        return false;
    }
}

function formatValidationErrors(errors: ValidationError[]): string[] {
    const issues: string[] = [];
    for (const error of errors) {
        const key = propertyToConfigKey(error.property);
        for (const message of Object.values(error.constraints ?? {})) {
            issues.push(`${key}: ${message}`);
        }
        issues.push(...formatValidationErrors(error.children ?? []));
    }
    return issues;
}

function propertyToConfigKey(property: string): string {
    const match = property.match(/^([a-z0-9]+)([A-Z].*)$/);
    if (!match) return property;
    const [, group, rest] = match;
    return `${group}.${rest.charAt(0).toLowerCase()}${rest.slice(1)}`;
}
