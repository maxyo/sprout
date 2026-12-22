import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {
  AppConfig,
  parseApprovalActionLevel,
  parseApprovalPolicyMode,
  parseApprovalPolicyModes,
  parseAccessAllowedUsers,
  parseCsvConfigValue,
  parseMcpServers,
  parseMcpToolNames,
  parseResolvedPath,
  validateAppConfig,
} from '../../src/platform/config/app.config';
import {APP_CONFIG_NAMESPACE, populateConfig} from '../../src/platform/config/config-loader';
import {getConfigFields} from '../../src/platform/config/config-value';
import {createAppConfig, secret, TEST_INTEGRATION_ENCRYPTION_KEY} from '../helpers/config.helper';
import {
  ApiTokenPricingSchema,
  findApiTokenPrice,
  VERIFIED_STATIC_PRICING,
} from '../../src/features/agents/llm/internal/api-token-pricing';
import {WorkflowCatalogPackageRuntimePolicyBindingListSchema} from '../../src/features/workflows/catalog/workflow-catalog-package-policy';
import {parsePackageInvocationConfigSource} from '../../src/features/workflows/catalog/package-invocation-config';

function validate(overrides: Partial<AppConfig> = {}): AppConfig {
  return validateAppConfig(createAppConfig(overrides));
}

void test('AppConfig values apply defaults', () => {
  const parsed = populateConfig(new AppConfig(), {}, {});

  assert.equal(parsed.appHttpPort, 3100);
  assert.equal(parsed.appHttpBodyLimitBytes, 102_400);
  assert.equal(parsed.appVersion, '');
  assert.equal(parsed.appRevision, '');
  assert.equal(parsed.appBuildTime, '');
  assert.equal(parsed.logLevel, 'info');
  assert.equal(parsed.logPretty, false);
  assert.equal(parsed.logFileEnabled, true);
  assert.equal(parsed.logFileDirectory, '');
  assert.equal(parsed.logFileMaxSize, '20m');
  assert.equal(parsed.logFileFrequency, 'daily');
  assert.equal(parsed.logFileRetainedFiles, 7);
  assert.equal(parsed.metricsPrometheusEndpointEnabled, false);
  assert.equal(parsed.metricsWorkflowNameLabelLimit, 128);
  assert.equal(parsed.llmTimeoutMs, 60 * 60 * 1000);
  assert.deepEqual(parsed.storagesDocker, {driver: 'local', driverOptions: {}});
  assert.equal(parsed.historyCleanupEnabled, true);
  assert.equal(parsed.historyCleanupTtlMs, 90 * 24 * 60 * 60 * 1_000);
  assert.equal(parsed.historyCleanupIntervalMs, 24 * 60 * 60 * 1_000);
  assert.equal(parsed.mcpInteractionTimeoutMs, 1800000);
  assert.equal(parsed.approvalPolicyMode, 'approvals_for_all');
  assert.deepEqual(parsed.approvalPolicyAllowedModes, ['full_auto', 'critical_only', 'approvals_for_all']);
  assert.equal(parsed.approvalPolicyMinimumNoApprovalLevel, undefined);
  assert.deepEqual(parsed.workflowCatalogPackageRuntimePolicies, []);
  assert.deepEqual(parsed.workflowCatalogPackageConfigs.reveal(), {});
  assert.equal(parsed.storagePath, 'data/tasks.sqlite');
  assert.equal(parsed.memoryEnabled, true);
  assert.equal(parsed.memoryStoragePath, 'data/memory.sqlite');
  assert.equal(parsed.memoryVectorEnabled, false);
  assert.equal(parsed.memorySearchMaxResults, 25);
  assert.equal(parsed.memoryFormationMode, 'off');
  assert.equal(parsed.memoryProjectionMaxImportance, 0.25);
  assert.deepEqual(parsed.mcpExternalServers, []);
  assert.deepEqual(parsed.mcpExternalServerCredentials.reveal(), {});
  assert.deepEqual(parsed.mcpServers, []);
  assert.equal(parsed.mcpToolCallLoggingEnabled, false);
  assert.equal(parsed.mcpToolResultMaxBytes, 262_144);
  assert.deepEqual(parsed.llmApiTokenPricing, []);
  assert.equal(parsed.llmContextCompactionRemainingTokens, 100_000);
  assert.equal(parsed.llmContextCompactionMaxOutputTokens, 16_384);
  assert.deepEqual(parsed.llmContextCompactionModelContextWindows, {});
});

void test('AppConfig bounds the configurable HTTP request body limit', () => {
  assert.equal(validate({appHttpBodyLimitBytes: 2_097_152}).appHttpBodyLimitBytes, 2_097_152);
  assert.throws(
    () => validate({appHttpBodyLimitBytes: 8_388_609}),
    /app\.httpBodyLimitBytes must be less than or equal to 8388608/u,
  );
});

void test('AppConfig validates context compaction model windows against the threshold', () => {
  const parsed = populateConfig(new AppConfig(), {
    'sprout/integration.encryptionKey': TEST_INTEGRATION_ENCRYPTION_KEY,
    'sprout/llm.runtimeDockerImage': 'sprout-worker:latest',
    'sprout/llm.contextCompaction.remainingTokens': 100_000,
    'sprout/llm.contextCompaction.maxOutputTokens': 12_000,
    'sprout/llm.contextCompaction.modelContextWindows': {
      codex: {'gpt-test': 200_000},
      claude: {'claude-test': 180_000},
    },
  }, {});

  assert.deepEqual(validateAppConfig(parsed).llmContextCompactionModelContextWindows, {
    codex: {'gpt-test': 200_000},
    claude: {'claude-test': 180_000},
  });
  assert.throws(
    () => validate({
      llmContextCompactionRemainingTokens: 100_000,
      llmContextCompactionModelContextWindows: {codex: {'gpt-test': 100_000}},
    }),
    /must exceed llm\.contextCompaction\.remainingTokens/u,
  );
});

void test('tracked deployment examples use the fixed namespace and contain valid installed-package policy and pricing configuration', () => {
  for (const relativePath of ['deploy/config.example.json']) {
    const document = JSON.parse(fs.readFileSync(path.resolve(relativePath), 'utf8')) as Record<string, unknown>;
    assert.ok(Object.keys(document)
      .filter((key) => !key.startsWith('_'))
      .every((key) => key.startsWith(`${APP_CONFIG_NAMESPACE}/`)));
    assert.deepEqual(
      WorkflowCatalogPackageRuntimePolicyBindingListSchema.parse(
        document['sprout/workflow.catalog.packageRuntimePolicies'],
      ),
      [],
    );
    assert.deepEqual(
      parsePackageInvocationConfigSource(JSON.stringify(
        document['sprout/workflow.catalog.packageConfigs'],
      )),
      document['sprout/workflow.catalog.packageConfigs'],
    );
    assertExamplePricingCoverage(document['sprout/llm.apiTokenPricing']);
  }
});

function assertExamplePricingCoverage(value: unknown): void {
  const pricing = ApiTokenPricingSchema.parse(value);
  assert.deepEqual(pricing, []);
  for (const [provider, model, reasoningEffort] of [
    ['codex', 'gpt-5.6-terra', 'medium'],
    ['codex', 'gpt-5.6-luna', 'low'],
    ['codex', 'gpt-5.6-sol', 'high'],
    ['codex', 'gpt-5.6-sol', 'xhigh'],
    ['codex', 'gpt-6-astra', 'high'],
    ['codex', 'text-embedding-3-small', null],
    ['codex', 'text-embedding-3-large', null],
    ['claude', 'claude-sonnet-4-5', null],
    ['claude', 'claude-haiku-4-5', null],
  ] as const) {
    assert.ok(findApiTokenPrice(VERIFIED_STATIC_PRICING, provider, model, reasoningEffort,
      new Date('2026-09-15T00:00:00.000Z')));
  }
}

void test('AppConfig rejects invalid observability configuration', () => {
  assert.throws(
    () => validate({logFileMaxSize: '20mb'}),
    /log\.file\.maxSize/,
  );
  assert.throws(
    () => validate({appBuildTime: 'yesterday'}),
    /buildTime|datetime/,
  );
});

void test('AppConfig validates the global MCP tool result byte limit', () => {
  assert.equal(validate({mcpToolResultMaxBytes: 4_096}).mcpToolResultMaxBytes, 4_096);
  assert.equal(validate({mcpToolResultMaxBytes: 1_048_576}).mcpToolResultMaxBytes, 1_048_576);
  assert.throws(
    () => validate({mcpToolResultMaxBytes: 4_095}),
    /mcp\.toolResultMaxBytes must be greater than or equal to 4096/u,
  );
  assert.throws(
    () => validate({mcpToolResultMaxBytes: 1_048_577}),
    /mcp\.toolResultMaxBytes must be less than or equal to 1048576/u,
  );
});

void test('AppConfig parses API token pricing with model and reasoning variants', () => {
  const parsed = populateConfig(new AppConfig(), {
    'sprout/llm.apiTokenPricing': JSON.stringify([{
      provider: 'codex',
      model: 'gpt-x',
      reasoningEffort: 'high',
      apiModel: 'gpt-api-x',
      inputUsdPerMillion: 2,
      cachedInputUsdPerMillion: 1,
      outputUsdPerMillion: 10,
    }]),
  }, {});
  assert.deepEqual(parsed.llmApiTokenPricing, [{
    provider: 'codex',
    model: 'gpt-x',
    reasoningEffort: 'high',
    apiModel: 'gpt-api-x',
    inputUsdPerMillion: 2,
    cachedInputUsdPerMillion: 1,
    outputUsdPerMillion: 10,
    currency: 'USD',
    version: 'config-v1',
    effectiveFrom: '1970-01-01T00:00:00.000Z',
    provenance: 'runtime configuration',
  }]);
});

void test('AppConfig rejects invalid API token pricing', () => {
  assert.throws(
    () => populateConfig(new AppConfig(), {
      'sprout/llm.apiTokenPricing': [{
        provider: 'codex',
        model: 'gpt-x',
        inputUsdPerMillion: -1,
        cachedInputUsdPerMillion: 1,
        outputUsdPerMillion: 10,
      }],
    }, {}),
    /expected number to be >=0/,
  );
});

void test('AppConfig does not expose global LLM routing defaults', () => {
  const retiredKeys = new Set([
    'llm.provider',
    'llm.providers',
    'workflow.llmProfiles',
    'codex.model',
    'codex.apiModel',
    'codex.reasoningEffort',
    'claude.model',
  ]);
  const configuredRetiredKeys = getConfigFields(AppConfig)
    .map((field) => field.key)
    .filter((key) => retiredKeys.has(key));

  assert.deepEqual(configuredRetiredKeys, []);
});

void test('AppConfig does not expose retired memory formation loss gates', () => {
  const retiredKeys = new Set([
    'memory.formation.minTurnChars',
    'memory.formation.maxPerUserPerDay',
    'memory.formation.maxPerTeamPerHour',
  ]);
  const configuredRetiredKeys = getConfigFields(AppConfig)
    .map((field) => field.key)
    .filter((key) => retiredKeys.has(key));

  assert.deepEqual(configuredRetiredKeys, []);
});

void test('AppConfig does not expose the retired duplicate agent prompts path', () => {
  const keys = getConfigFields(AppConfig).map((field) => field.key);

  assert.equal(keys.includes('agents.promptsPath'), false);
  assert.equal(keys.includes('agents.builtInPath'), true);
  assert.equal(keys.includes('agents.commonPromptsPath'), false);
});

void test('AppConfig exposes only installed-package runtime policy without remote catalog config', () => {
  const keys = getConfigFields(AppConfig).map((field) => field.key);

  assert.equal(keys.includes('workflow.builtInPath'), false);
  assert.equal(keys.includes('workflow.catalog.sources'), false);
  assert.equal(keys.includes('workflow.catalog.packageRuntimePolicies'), true);
  assert.equal(keys.includes('workflow.catalog.packageConfigs'), true);
  assert.equal(keys.includes('workflow.catalog.allowedPathRoots'), false);
  assert.equal(keys.includes('workflow.catalog.allowedNpmScopes'), false);
  assert.equal(keys.includes('workflow.catalog.allowedGitHosts'), false);
  assert.equal(keys.includes('workflow.catalog.gitCheckoutRoot'), false);
});

void test('AppConfig keeps generic package invocation config secret-wrapped', () => {
  const parsed = populateConfig(new AppConfig(), {
    'sprout/workflow.catalog.packageConfigs': {
      '@sprout/example': {
        endpoint: 'https://integration.example.test',
        username: 'reader',
        password: 'package-secret',
      },
    },
  }, {});

  assert.deepEqual(parsed.workflowCatalogPackageConfigs.reveal(), {
    '@sprout/example': {
      endpoint: 'https://integration.example.test',
      username: 'reader',
      password: 'package-secret',
    },
  });
  assert.equal(JSON.stringify(parsed.workflowCatalogPackageConfigs), '"[REDACTED]"');
});

void test('AppConfig does not expose TypeORM persistence switches', () => {
  const keys = getConfigFields(AppConfig).map((field) => field.key);

  assert.equal(keys.includes('storage.synchronize'), false);
  assert.equal(keys.includes('storage.runMigrations'), false);
});

void test('config transformers parse csv values and Docker/GitLab settings', () => {
  assert.deepEqual(parseCsvConfigValue('--mode,worker'), ['--mode', 'worker']);
  assert.deepEqual(parseCsvConfigValue('group/repo, other/repo'), ['group/repo', 'other/repo']);

  const parsed = validate({
    llmRuntimeDockerImage: 'sprout-worker:latest',
  });

  assert.equal(parsed.llmRuntimeDockerImage, 'sprout-worker:latest');
});

void test('config transformers parse and deduplicate MCP tool names', () => {
  assert.deepEqual(
    parseMcpToolNames('developer, custom.tool , developer'),
    ['developer', 'custom.tool'],
  );
});

void test('config transformers parse approval policy values', () => {
  assert.equal(parseApprovalPolicyMode('critical_only'), 'critical_only');
  assert.equal(parseApprovalActionLevel('critical'), 'critical');
  assert.deepEqual(
    parseApprovalPolicyModes('full_auto, critical_only, full_auto'),
    ['full_auto', 'critical_only'],
  );
});

void test('AppConfig rejects approval mode not allowed by team policy', () => {
  assert.throws(
    () => validate({
      approvalPolicyMode: 'full_auto',
      approvalPolicyAllowedModes: ['critical_only', 'approvals_for_all'],
      approvalPolicyMinimumNoApprovalLevel: 'critical',
    }),
    /approval\.policy\.mode "full_auto" is not allowed/,
  );
});

void test('config transformers parse and deduplicate chat access whitelist users', () => {
  assert.deepEqual(
    parseAccessAllowedUsers(' slack:U1,telegram:42,slack:U1 '),
    ['slack:U1', 'telegram:42'],
  );
  assert.deepEqual(
    parseAccessAllowedUsers('["slack:U2"," telegram:99 ","slack:U2"]'),
    ['slack:U2', 'telegram:99'],
  );
});

void test('config transformers reject invalid chat access whitelist users', () => {
  assert.throws(
    () => parseAccessAllowedUsers('slack:,discord:123'),
    /access\.allowedUsers contains invalid entry/,
  );
  assert.throws(
    () => parseAccessAllowedUsers('telegram:not-number'),
    /access\.allowedUsers contains invalid entry/,
  );
});

void test('AppConfig populates access whitelist from native JSON arrays', () => {
  const parsed = populateConfig(new AppConfig(), {
    'sprout/integration.encryptionKey': TEST_INTEGRATION_ENCRYPTION_KEY,
    'sprout/access.allowedUsers': [' slack:U1 ', 'telegram:42', 'slack:U1'],
  }, {});

  assert.deepEqual(parsed.accessAllowedUsers, ['slack:U1', 'telegram:42']);
});

void test('config transformers reject invalid MCP tool names', () => {
  assert.throws(
    () => parseMcpToolNames('developer,bad tool'),
    /llm\.runtimeMcpToolNames contains invalid tool name/,
  );
});

void test('AppConfig populates external MCP servers and secret credentials from native config', () => {
  const parsed = validateAppConfig(populateConfig(
    new AppConfig(),
    {
      'sprout/integration.encryptionKey': TEST_INTEGRATION_ENCRYPTION_KEY,
      'sprout/llm.runtimeDockerImage': 'registry.example.com/sprout-worker:test',
      'sprout/mcp.externalServers': [{
        id: 'search',
        url: 'https://mcp.example.com/mcp',
        scope: 'user',
        ownerUserIds: ['U1'],
        credentials: {source: 'user'},
        defaultApproval: 'critical',
      }],
      'sprout/mcp.externalServerCredentials': {
        search: {type: 'bearer', token: 'secret-token'},
      },
    },
    {},
  ));

  assert.equal(parsed.mcpExternalServers[0]?.id, 'search');
  assert.equal(parsed.mcpExternalServers[0]?.scope, 'user');
  assert.equal(parsed.mcpExternalServers[0]?.defaultApproval, 'critical');
  assert.equal(parsed.mcpExternalServerCredentials.reveal().search?.type, 'bearer');
});

void test('config transformers parse OAuth-authorized HTTP MCP servers', () => {
  assert.deepEqual(parseMcpServers(JSON.stringify([{
    name: 'jira_remote',
    url: 'https://mcp.example.com/mcp',
    authorization: {
      type: 'oauth',
      provider: 'jira',
      credentials: {
        alias: 'delivery-jira',
        scope: 'mcp:read',
        fallback: 'user',
      },
    },
  }])), [{
    name: 'jira_remote',
    url: 'https://mcp.example.com/mcp',
    transport: 'http',
    authorization: {
      type: 'oauth',
      provider: 'jira',
      credentials: {
        source: 'team',
        alias: 'delivery-jira',
        scope: 'mcp:read',
        fallback: 'user',
      },
    },
  }]);
});

void test('config transformers reject non-http MCP server transports', () => {
  assert.throws(
    () => parseMcpServers(JSON.stringify([{name: 'bad', url: 'https://mcp.example.com/mcp', transport: 'stdio'}])),
    /transport must be "http"/,
  );
});

void test('AppConfig validation rejects invalid numeric values', () => {
  assert.throws(
    () => validate({llmTimeoutMs: -1}),
    /llm\.timeoutMs must be greater than or equal to 0/,
  );
});

void test('AppConfig config-file numbers consume the whole source string', () => {
  assert.throws(
    () => populateConfig(new AppConfig(), {'sprout/app.httpPort': '3100oops'}, {}),
    /app\.httpPort must be a finite number/u,
  );
  assert.throws(
    () => populateConfig(new AppConfig(), {'sprout/llm.retryBackoffMultiplier': '2oops'}, {}),
    /llm\.retryBackoffMultiplier must be a finite number/u,
  );
});

void test('AppConfig requires a worker Docker image', () => {
  assert.throws(
    () => validate({llmRuntimeDockerImage: undefined}),
    /llm\.runtimeDockerImage is required/,
  );
});

void test('AppConfig requires slack secrets only in matching slack modes', () => {
  assert.throws(
    () => validate({slackEnabled: true}),
    /slack\.signingSecret is required when slack\.enabled=true/,
  );
  assert.throws(
    () => validate({slackEnabled: true, slackSigningSecret: secret('signing')}),
    /slack\.appToken is required when slack\.enabled=true/,
  );
  assert.throws(
    () => validate({
      slackEnabled: true,
      slackSigningSecret: secret('signing'),
      slackAppToken: secret('xapp-token'),
    }),
    /slack\.botToken is required when slack\.enabled=true and slack\.clientId is not set/,
  );
  assert.throws(
    () => validate({
      slackEnabled: true,
      slackSigningSecret: secret('signing'),
      slackAppToken: secret('xapp-token'),
      slackClientId: 'client-id',
    }),
    /slack\.stateSecret is required when slack\.clientId is set/,
  );
  assert.throws(
    () => validate({
      slackEnabled: true,
      slackSigningSecret: secret('signing'),
      slackAppToken: secret('xapp-token'),
      slackClientId: 'client-id',
      slackStateSecret: secret('state'),
    }),
    /slack\.clientSecret is required when slack\.clientId is set/,
  );

  const singleWorkspace = validate({
    slackEnabled: true,
    slackSigningSecret: secret('signing'),
    slackAppToken: secret('xapp-token'),
    slackBotToken: secret('xoxb-token'),
  });
  assert.equal(singleWorkspace.slackEnabled, true);

  const oauthMode = validate({
    slackEnabled: true,
    slackSigningSecret: secret('signing'),
    slackAppToken: secret('xapp-token'),
    slackClientId: 'client-id',
    slackStateSecret: secret('state'),
    slackClientSecret: secret('client-secret'),
  });
  assert.equal(oauthMode.slackClientId, 'client-id');

  const disabled = validate({slackEnabled: false});
  assert.equal(disabled.slackEnabled, false);
});

void test('AppConfig requires a usable Telegram bot token only when Telegram is enabled', () => {
  assert.throws(
    () => validate({telegramEnabled: true}),
    /telegram\.botToken is required when telegram\.enabled=true/u,
  );
  assert.throws(
    () => validate({telegramEnabled: true, telegramBotToken: secret('   ')}),
    /telegram\.botToken is required when telegram\.enabled=true/u,
  );

  const enabled = validate({telegramEnabled: true, telegramBotToken: secret('bot-token')});
  assert.equal(enabled.telegramEnabled, true);
  assert.equal(enabled.telegramBotToken.reveal(), 'bot-token');

  const disabled = validate({telegramEnabled: false, telegramBotToken: secret('')});
  assert.equal(disabled.telegramEnabled, false);
});

void test('AppConfig requires integration encryption key', () => {
  assert.throws(
    () => validate({integrationEncryptionKey: secret('')}),
    /integration\.encryptionKey is required/,
  );
  assert.throws(
    () => validate({integrationEncryptionKey: secret('not-a-key')}),
    /integration\.encryptionKey must be a 32-byte base64\/base64url or 64-character hexadecimal key/u,
  );
  assert.throws(
    () => validate({integrationEncryptionKey: secret(Buffer.alloc(31, 7).toString('base64'))}),
    /integration\.encryptionKey must be a 32-byte base64\/base64url or 64-character hexadecimal key/u,
  );
  const base64urlKey = Buffer.alloc(32, 7).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '');
  assert.equal(validate({integrationEncryptionKey: secret(base64urlKey)}).integrationEncryptionKey.reveal(), base64urlKey);
  assert.throws(
    () => validate({integrationEncryptionKey: secret(`${base64urlKey}==`)}),
    /integration\.encryptionKey must be a 32-byte base64\/base64url or 64-character hexadecimal key/u,
  );
  assert.equal(
    validate({integrationEncryptionKey: secret('a'.repeat(64))}).integrationEncryptionKey.reveal(),
    'a'.repeat(64),
  );
});

void test('memory.searchMaxResults stays inside its allowed range', () => {
  assert.throws(
    () => validate({memorySearchMaxResults: 0}),
    /memory.searchMaxResults must be greater than or equal to 1/u,
  );
  assert.throws(
    () => validate({memorySearchMaxResults: 500}),
    /memory.searchMaxResults must be less than or equal to 200/u,
  );
  assert.equal(validate({memorySearchMaxResults: 200}).memorySearchMaxResults, 200);
});

void test('memory.storage.path must not be empty', () => {
  assert.throws(() => validate({memoryStoragePath: ''}), /memory.storage.path is required/u);
});

void test('memory.formation.mode accepts only off, shadow or auto', () => {
  assert.equal(validate({memoryFormationMode: 'shadow'}).memoryFormationMode, 'shadow');
  assert.equal(validate({memoryFormationMode: 'auto'}).memoryFormationMode, 'auto');
  assert.throws(
    () => validate({memoryFormationMode: 'automatic' as never}),
    /memory.formation.mode must be off, shadow or auto/u,
  );
});

void test('memory.formation.timeoutMs has a bounded 90 second default', () => {
  assert.equal(validate().memoryFormationTimeoutMs, 90_000);
  assert.equal(validate({memoryFormationTimeoutMs: 300_000}).memoryFormationTimeoutMs, 300_000);
  assert.throws(
    () => validate({memoryFormationTimeoutMs: 999}),
    /memory\.formation\.timeoutMs must be greater than or equal to 1000/u,
  );
  assert.throws(
    () => validate({memoryFormationTimeoutMs: 1_800_001}),
    /memory\.formation\.timeoutMs must be less than or equal to 1800000/u,
  );
});

void test('memory formation phase models are independent', () => {
  const defaults = validate();
  assert.equal(defaults.memoryFormationExtractionModelOpenai, 'gpt-6-luna');
  assert.equal(defaults.memoryFormationExtractionModelAnthropic, 'claude-haiku-5-5');
  assert.equal(defaults.memoryFormationReconcileModelOpenai, 'gpt-6.1-sol');
  assert.equal(defaults.memoryFormationReconcileModelAnthropic, 'claude-sonnet-5-5');
  assert.equal(defaults.memoryFormationConsolidationModelOpenai, '');
  assert.equal(defaults.memoryFormationConsolidationModelAnthropic, '');

  const configured = validate({
    memoryFormationExtractionModelOpenai: 'gpt-extract',
    memoryFormationExtractionModelAnthropic: 'claude-extract',
    memoryFormationReconcileModelOpenai: 'gpt-reconcile',
    memoryFormationReconcileModelAnthropic: 'claude-reconcile',
    memoryFormationConsolidationModelOpenai: 'gpt-consolidate',
    memoryFormationConsolidationModelAnthropic: 'claude-consolidate',
  });
  assert.equal(configured.memoryFormationExtractionModelOpenai, 'gpt-extract');
  assert.equal(configured.memoryFormationExtractionModelAnthropic, 'claude-extract');
  assert.equal(configured.memoryFormationReconcileModelOpenai, 'gpt-reconcile');
  assert.equal(configured.memoryFormationReconcileModelAnthropic, 'claude-reconcile');
  assert.equal(configured.memoryFormationConsolidationModelOpenai, 'gpt-consolidate');
  assert.equal(configured.memoryFormationConsolidationModelAnthropic, 'claude-consolidate');
});

void test('memory formation consolidation inactivity is bounded', () => {
  assert.equal(validate().memoryFormationConsolidationInactivityMs, 15 * 60 * 1_000);
  assert.equal(
    validate({memoryFormationConsolidationInactivityMs: 60_000})
      .memoryFormationConsolidationInactivityMs,
    60_000,
  );
  assert.throws(
    () => validate({memoryFormationConsolidationInactivityMs: 999}),
    /memory\.formation\.consolidationInactivityMs must be greater than or equal to 1000/u,
  );
  assert.throws(
    () => validate({memoryFormationConsolidationInactivityMs: 604_800_001}),
    /memory\.formation\.consolidationInactivityMs must be less than or equal to 604800000/u,
  );
});

void test('memory.projection.maxImportance is configurable and bounded', () => {
  assert.equal(validate().memoryProjectionMaxImportance, 0.25);
  assert.equal(
    validate({memoryProjectionMaxImportance: 0.1}).memoryProjectionMaxImportance,
    0.1,
  );
  assert.throws(
    () => validate({memoryProjectionMaxImportance: -0.01}),
    /memory\.projection\.maxImportance must be greater than or equal to 0/u,
  );
  assert.throws(
    () => validate({memoryProjectionMaxImportance: 1.01}),
    /memory\.projection\.maxImportance must be less than or equal to 1/u,
  );
});

void test('auto formation and projections warn when retention is disabled', () => {
  const warnings: string[] = [];
  const originalEmitWarning = process.emitWarning;
  process.emitWarning = ((warning: string | Error) => {
    warnings.push(warning instanceof Error ? warning.message : warning);
  }) as typeof process.emitWarning;
  try {
    for (const overrides of [
      {memoryFormationMode: 'auto' as const},
      {memoryProjectionWorkflowRuns: true},
      {memoryProjectionApprovals: true},
      {memoryProjectionTriggers: true},
      {memoryProjectionSchedules: true},
    ]) {
      assert.doesNotThrow(() => validate({memoryRetentionEnabled: false, ...overrides}));
    }
  } finally {
    process.emitWarning = originalEmitWarning;
  }

  assert.equal(warnings.length, 5);
  assert.ok(warnings.every((warning) => (
    /memory retention is disabled/u.test(warning)
    && /automatic memory/u.test(warning)
  )));
});

void test('config path transformer resolves relative paths', () => {
  assert.equal(parseResolvedPath('agents'), path.resolve('agents'));
  assert.equal(parseResolvedPath('   '), undefined);
});
