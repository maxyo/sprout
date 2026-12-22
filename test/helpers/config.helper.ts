import path from 'node:path';
import {Secret} from '../../src/platform/config/config-value';
import {AppConfig} from '../../src/platform/config/app.config';
import {DEFAULT_MEMORY_RANKING_WEIGHTS} from '../../src/features/memory/retrieval/memory-ranking';
import {DEFAULT_RETRY_POLICY} from '../../src/shared/utils/retry.utils';
import {DEFAULT_HEALTH_PROBE_POLICY, parseHealthProbePolicy} from '../../src/platform/config/observability-config';

export const TEST_INTEGRATION_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');

export function secret<T>(value: T): Secret<T> {
  return new Secret(value);
}

const BASE_TEST_CONFIG: Partial<AppConfig> = {
  appHttpPort: 3100,
  appHttpBodyLimitBytes: 102_400,
  appVersion: '',
  appRevision: '',
  appBuildTime: '',
  panelEnabled: false,
  panelPublicUrl: '',
  panelAllowHttp: false,
  logLevel: 'info',
  logPretty: false,
  logFileEnabled: true,
  logFileDirectory: '',
  logFileMaxSize: '20m',
  logFileFrequency: 'daily',
  logFileRetainedFiles: 7,
  metricsPrometheusEndpointEnabled: false,
  metricsWorkflowNameLabelLimit: 128,
  healthProbePolicy: parseHealthProbePolicy(DEFAULT_HEALTH_PROBE_POLICY),
  integrationEncryptionKey: secret(TEST_INTEGRATION_ENCRYPTION_KEY),
  accessAllowedUsers: [],
  proxyUrl: '',
  llmTimeoutMs: 120000,
  workflowNodeTimeoutMs: 1800000,
  workflowCatalogPackageRuntimePolicies: [],
  workflowCatalogPackageConfigs: secret({}),
  schedulePollIntervalMs: 30000,
  mcpApprovalTimeoutMs: 1800000,
  approvalPolicyMode: 'approvals_for_all',
  approvalPolicyAllowedModes: ['full_auto', 'critical_only', 'approvals_for_all'],
  approvalPolicyMinimumNoApprovalLevel: 'normal',
  mcpInteractionTimeoutMs: 1800000,
  slackEnabled: false,
  slackSigningSecret: secret(''),
  slackStateSecret: secret(''),
  slackBotToken: secret(''),
  slackAppToken: secret(''),
  slackClientId: '',
  slackClientSecret: secret(''),
  adminSlackUserIds: secret([]),
  telegramEnabled: false,
  telegramBotToken: secret(''),
  llmRetryMaxAttempts: DEFAULT_RETRY_POLICY.maxAttempts,
  llmRetryInitialDelayMs: DEFAULT_RETRY_POLICY.initialDelayMs,
  llmRetryMaxDelayMs: DEFAULT_RETRY_POLICY.maxDelayMs,
  llmRetryBackoffMultiplier: DEFAULT_RETRY_POLICY.backoffMultiplier,
  llmRetryJitterRatio: DEFAULT_RETRY_POLICY.jitterRatio,
  llmRuntimeDockerImage: 'registry.example.com/sprout-worker:test',
  llmRuntimeSessionsDir: path.resolve('data', 'sessions'),
  llmRuntimeMcpBridgeEnabled: true,
  llmRuntimePolicy: {
    resources: {memoryBytes: 4294967296, mcplsMemoryBytes: 6442450944, pidsLimit: 512},
    network: {mode: 'open'},
  },
  llmRuntimeEgressProviderEndpoints: {},
  llmRuntimeEgressMaxConnections: 64,
  llmRuntimeNpmrcPath: '',
  llmRuntimeNpmRegistryRewriteFrom: '',
  llmRuntimeNpmRegistryRewriteTo: '',
  llmRuntimeNoProxyHosts: [],
  codexApiBaseUrl: 'https://api.openai.com/v1',
  llmApiTokenPricing: [],
  llmOpenAiPricingUrl: '',
  llmAnthropicPricingUrl: '',
  llmPricingCacheTtlMs: 3600000,
  llmApiTimeoutMs: 600000,
  llmApiMaxToolIterations: 16,
  llmContextCompactionRemainingTokens: 100_000,
  llmContextCompactionMaxOutputTokens: 16_384,
  llmContextCompactionModelContextWindows: {},
  llmRuntimeMcpToolNames: ['developer'],
  oauthRedirectBaseUrl: '',
  builtInAgentsPath: path.resolve('agents'),
  storagePath: 'data/tasks.sqlite',
  storagesDocker: {driver: 'local', driverOptions: {}},
  storagesProcessorNetworkMode: 'host',
  storagesNpmCacheVolume: 'sprout-npm-cache',
  memoryEnabled: true,
  memoryStoragePath: 'data/memory.sqlite',
  memoryVectorEnabled: false,
  memorySchemaAutoMigrateVectorSlots: true,
  memoryEmbeddingEnabled: false,
  memoryEmbeddingApiKey: secret(''),
  memoryEmbeddingApiUrl: 'https://api.openai.com/v1/embeddings',
  memoryEmbeddingModel: 'text-embedding-3-small',
  memoryEmbeddingDimensions: 1024,
  memoryEmbeddingTimeoutMs: 30000,
  memoryEmbeddingBatchSize: 64,
  memoryEmbeddingMaxInputChars: 8000,
  memoryEmbeddingQueryCacheSize: 256,
  memoryEmbeddingQueryCacheTtlMs: 600000,
  memorySearchMaxResults: 25,
  memoryRetrievalRrfK: 60,
  memoryRetrievalOverFetch: 3,
  memoryRetrievalCandidatePoolMax: 500,
  memoryRetrievalLooseWeight: 0.4,
  memoryRetrievalRecencyHalfLifeDays: 30,
  memoryRetrievalWeights: DEFAULT_MEMORY_RANKING_WEIGHTS,
  memoryRetrievalRelationLimit: 20,
  memoryRetrievalExpansionDepth: 1,
  memoryRecallContextMaxBytes: 12_000,
  memoryHistoryEnabled: false,
  memoryAccessStampEnabled: true,
  memoryAccessStampIntervalMs: 21600000,
  memoryAccessStampMaxPerRecall: 10,
  memoryRetentionEnabled: false,
  memoryRetentionIntervalMs: 3600000,
  memoryRetentionNodeBudgetPerTick: 2000,
  memoryRetentionLiveObservationEnabled: true,
  memoryRetentionLiveObservationTtlMs: 259200000,
  memoryRetentionQuarantineEnabled: true,
  memoryRetentionQuarantineAgeMs: 1209600000,
  memoryRetentionContradictionEnabled: true,
  memoryRetentionDedupEnabled: true,
  memoryRetentionDedupSimilarity: 0.9,
  memoryRetentionImportanceHalfLifeDays: 90,
  memoryFormationMode: 'off',
  memoryFormationTimeoutMs: 90_000,
  memoryFormationSubagentRuns: false,
  memoryFormationWorkflowRuns: false,
  memoryFormationExtractionModelOpenai: 'gpt-6-luna',
  memoryFormationExtractionModelAnthropic: 'claude-haiku-5-5',
  memoryFormationReconcileModelOpenai: 'gpt-6.1-sol',
  memoryFormationReconcileModelAnthropic: 'claude-sonnet-5-5',
  memoryFormationConsolidationModelOpenai: '',
  memoryFormationConsolidationModelAnthropic: '',
  memoryFormationConsolidationInactivityMs: 15 * 60 * 1_000,
  memoryFormationMaxAutoImportance: 0.5,
  memoryProjectionWorkflowRuns: false,
  memoryProjectionApprovals: false,
  memoryProjectionTriggers: false,
  memoryProjectionSchedules: false,
  memoryProjectionMaxImportance: 0.25,
  memoryProjectionRepeatedFailureThreshold: 2,
  historyCleanupEnabled: true,
  historyCleanupTtlMs: 90 * 24 * 60 * 60 * 1_000,
  historyCleanupIntervalMs: 24 * 60 * 60 * 1_000,
  mcpToolCallLoggingEnabled: false,
  mcpToolResultMaxBytes: 262_144,
  mcpExternalServers: [],
  mcpExternalServerCredentials: secret({}),
  mcpServers: [],
};

export function createAppConfig(
  overrides: Partial<AppConfig> = {},
): AppConfig {
  const config = new AppConfig();
  applyConfigValues(config, BASE_TEST_CONFIG);
  applyConfigValues(config, overrides);
  return config;
}

function applyConfigValues(config: AppConfig, values: Partial<AppConfig>): void {
  const record = config as unknown as Record<string, unknown>;
  for (const [property, value] of Object.entries(values)) {
    defineConfigProperty(record, property, value);
  }
}

function defineConfigProperty(record: Record<string, unknown>, property: string, value: unknown): void {
  Object.defineProperty(record, property, {
    configurable: true,
    enumerable: true,
    value,
    writable: false,
  });
}
