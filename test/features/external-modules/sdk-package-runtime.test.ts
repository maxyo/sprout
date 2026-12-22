import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  SproutPackageRuntimeService,
  defineContract,
  getSchemas,
  defineInputValidator,
  defineIntegration,
  defineSproutPackage,
  defineTool,
  defineTrigger,
  defineWebhook,
  z,
  type SproutBoundIntegrationInvocationContext,
  type SproutIntegrationConnectorContext,
  type SproutPackageExecutableHandler,
  type SproutPackageHandlerInvocation,
  type SproutToolContext,
  type SproutWebhookContext,
} from '../../../packages/sdk/src/package';

type HandlerCall = Readonly<{
  invocation: SproutPackageHandlerInvocation;
  handler: SproutPackageExecutableHandler;
  receiver: object;
  args: readonly unknown[];
}>;

void test('runtime contribution delegates every executable package handler through the DI service', async () => {
  const originalReceivers: object[] = [];
  const EmptySchema = z.object({}).strict();
  const PayloadSchema = z.object({value: z.string()}).strict();
  const EventSchema = z.object({eventId: z.string()}).strict();

  const artifactContribution = defineSproutPackage({
    contracts: [
      ...getSchemas({PayloadContract: defineContract(
        'sprout://contracts/runtime-test-payload',
        PayloadSchema,
      )}),
    ],
    validators: [
      defineInputValidator({
        id: 'runtime.validator',
        input: PayloadSchema,
        validate: function (this: object) {
          originalReceivers.push(this);
        },
      }),
    ],
    integrations: [
      defineIntegration({
        id: 'runtime-provider',
        label: 'Runtime provider',
        capabilities: {
          oauth: true,
          pat: true,
          repositoryAuth: true,
        },
        config: EmptySchema,
        credential: EmptySchema,
        credentialSchemaVersion: 1,
        configSecretFields: [],
        credentialSecretFields: [],
        connector: {
          getOAuthConfig: function (this: object) {
            originalReceivers.push(this);
            return null;
          },
          isPatAvailable: function (this: object) {
            originalReceivers.push(this);
            return true;
          },
          getPatHints: function (this: object) {
            originalReceivers.push(this);
            return {
              providerLabel: 'Runtime provider',
              instructions: 'Enter a token.',
              requiresEmail: false,
            };
          },
          validatePat: function (this: object, input) {
            originalReceivers.push(this);
            return Promise.resolve({
              authType: 'pat_bearer' as const,
              accessToken: input,
              refreshToken: null,
              expiresAt: null,
              scopes: null,
              accountId: null,
            });
          },
          resolveRepositoryAuth: function (this: object) {
            originalReceivers.push(this);
            return {
              kind: 'git_http' as const,
              username: 'runtime',
              password: 'token',
            };
          },
        },
      }),
    ],
    tools: [
      defineTool({
        id: 'runtime.tool',
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: PayloadSchema,
        output: PayloadSchema,
        handler: function (this: object, input) {
          originalReceivers.push(this);
          return input;
        },
      }),
    ],
    webhooks: [
      defineWebhook({
        id: 'runtime.webhook',
        provider: 'runtime-provider',
        event: EventSchema,
        verifyAndNormalize: function (this: object) {
          originalReceivers.push(this);
          return {eventId: 'webhook-event'};
        },
      }),
    ],
    triggers: [
      defineTrigger({
        id: 'runtime.trigger',
        provider: 'runtime-provider',
        event: EventSchema,
        idempotencyKey: function (this: object, event) {
          originalReceivers.push(this);
          return event.eventId;
        },
      }),
    ],
    requiredHostCapabilities: ['integration.http'],
  });

  class RecordingRuntimeService extends SproutPackageRuntimeService {
    readonly calls: HandlerCall[] = [];

    constructor() {
      super(artifactContribution);
    }

    protected override invokePackageHandler(
      invocation: SproutPackageHandlerInvocation,
      handler: SproutPackageExecutableHandler,
      receiver: object,
      args: readonly unknown[],
    ): unknown {
      this.calls.push({invocation, handler, receiver, args});
      return super.invokePackageHandler(invocation, handler, receiver, args);
    }
  }

  const runtimeService = new RecordingRuntimeService();
  const liveContribution = runtimeService.getSproutPackageContribution();
  assert.equal(runtimeService.getSproutPackageContribution(), liveContribution);
  assert.notEqual(liveContribution, artifactContribution);
  assert.equal(Object.isFrozen(liveContribution), true);
  assert.equal(liveContribution.contracts[0], artifactContribution.contracts[0]);
  assert.equal(liveContribution.tools[0]?.input, artifactContribution.tools[0]?.input);
  assert.notEqual(liveContribution.tools[0], artifactContribution.tools[0]);
  assert.notEqual(liveContribution.tools[0]?.handler, artifactContribution.tools[0]?.handler);
  assert.notEqual(
    liveContribution.integrations[0]?.connector,
    artifactContribution.integrations[0]?.connector,
  );
  for (const registry of [
    liveContribution.validators,
    liveContribution.integrations,
    liveContribution.tools,
    liveContribution.webhooks,
    liveContribution.triggers,
  ]) {
    assert.equal(Object.isFrozen(registry), true);
    assert.equal(registry.every((descriptor) => Object.isFrozen(descriptor)), true);
  }
  assert.equal(Object.isFrozen(liveContribution.integrations[0]?.connector), true);

  const signal = new AbortController().signal;
  const host = {
    invoke: () => Promise.resolve(undefined),
  };
  const packageInvocation = {
    name: '@sprout/runtime-test',
    version: '1.0.0',
    configRevision: 'config-1',
  };
  const handlerContext: SproutToolContext = {
    signal,
    host,
    package: packageInvocation,
    origin: {
      kind: 'agent',
      agentName: 'runtime-test-agent',
    },
    caller: {},
    integrations: new Map(),
    packageSnapshot: {
      name: '@sprout/runtime-test',
      version: '1.0.0',
      artifactDigest: `sha256:${'a'.repeat(64)}`,
      configRevision: 'config-1',
    },
  };
  const connectorContext: SproutIntegrationConnectorContext = {
    signal,
    host,
    integration: {
      provider: 'runtime-provider',
      config: {},
    },
  };
  const boundIntegrationContext: SproutBoundIntegrationInvocationContext = {
    signal,
    host,
    package: packageInvocation,
    integration: {
      provider: 'runtime-provider',
      config: {},
      credential: {},
      connection: {
        ref: 'connection-1',
        packageName: '@sprout/runtime-test',
        packageVersion: '1.0.0',
        credentialSchemaVersion: 1,
        configRevision: 'config-1',
      },
    },
  };
  const webhookContext: SproutWebhookContext = {
    signal,
    host,
    package: packageInvocation,
  };
  const payload = {value: 'payload'};
  const liveTool = liveContribution.tools[0];
  if (liveTool?.effect !== 'read') throw new Error('Expected a read Tool descriptor.');

  await liveContribution.validators[0]?.validate(payload);
  assert.equal(
    await liveContribution.integrations[0]?.connector.getOAuthConfig?.(
      'https://sprout.test/callback',
      connectorContext,
    ),
    null,
  );
  assert.equal(
    await liveContribution.integrations[0]?.connector.isPatAvailable?.(connectorContext),
    true,
  );
  assert.deepEqual(
    await liveContribution.integrations[0]?.connector.getPatHints?.(connectorContext),
    {
      providerLabel: 'Runtime provider',
      instructions: 'Enter a token.',
      requiresEmail: false,
    },
  );
  assert.deepEqual(
    await liveContribution.integrations[0]?.connector.validatePat?.(
      'pat-token',
      connectorContext,
    ),
    {
      authType: 'pat_bearer',
      accessToken: 'pat-token',
      refreshToken: null,
      expiresAt: null,
      scopes: null,
      accountId: null,
    },
  );
  assert.deepEqual(
    await liveContribution.integrations[0]?.connector.resolveRepositoryAuth?.(
      {repositoryUrl: 'https://sprout.test/example.git'},
      boundIntegrationContext,
    ),
    {
      kind: 'git_http',
      username: 'runtime',
      password: 'token',
    },
  );
  assert.deepEqual(
    await liveTool.handler(payload, handlerContext),
    payload,
  );
  assert.deepEqual(
    await liveContribution.webhooks[0]?.verifyAndNormalize(
      {
        headers: {},
        body: new Uint8Array(),
      },
      webhookContext,
    ),
    {eventId: 'webhook-event'},
  );
  assert.equal(
    liveContribution.triggers[0]?.idempotencyKey({eventId: 'trigger-event'}),
    'trigger-event',
  );

  const expectedInvocations: readonly SproutPackageHandlerInvocation[] = [
    {descriptorKind: 'validator', descriptorId: 'runtime.validator', operation: 'validate'},
    {
      descriptorKind: 'integration',
      descriptorId: 'runtime-provider',
      operation: 'getOAuthConfig',
    },
    {
      descriptorKind: 'integration',
      descriptorId: 'runtime-provider',
      operation: 'isPatAvailable',
    },
    {
      descriptorKind: 'integration',
      descriptorId: 'runtime-provider',
      operation: 'getPatHints',
    },
    {
      descriptorKind: 'integration',
      descriptorId: 'runtime-provider',
      operation: 'validatePat',
    },
    {
      descriptorKind: 'integration',
      descriptorId: 'runtime-provider',
      operation: 'resolveRepositoryAuth',
    },
    {descriptorKind: 'tool', descriptorId: 'runtime.tool', operation: 'handler'},
    {
      descriptorKind: 'webhook',
      descriptorId: 'runtime.webhook',
      operation: 'verifyAndNormalize',
    },
    {
      descriptorKind: 'trigger',
      descriptorId: 'runtime.trigger',
      operation: 'idempotencyKey',
    },
  ];
  assert.deepEqual(
    runtimeService.calls.map(({invocation}) => invocation),
    expectedInvocations,
  );
  assert.equal(runtimeService.calls.every(({invocation}) => Object.isFrozen(invocation)), true);

  const expectedReceivers = [
    artifactContribution.validators[0],
    artifactContribution.integrations[0]?.connector,
    artifactContribution.integrations[0]?.connector,
    artifactContribution.integrations[0]?.connector,
    artifactContribution.integrations[0]?.connector,
    artifactContribution.integrations[0]?.connector,
    artifactContribution.tools[0],
    artifactContribution.webhooks[0],
    artifactContribution.triggers[0],
  ];
  assert.deepEqual(runtimeService.calls.map(({receiver}) => receiver), expectedReceivers);
  assert.deepEqual(originalReceivers, expectedReceivers);
  const toolCall = runtimeService.calls.find(
    ({invocation}) => invocation.descriptorKind === 'tool',
  );
  assert.equal(toolCall?.args[0], payload);
  assert.equal(toolCall?.args[1], handlerContext);
});

void test('runtime service rejects a forged mutable artifact contribution', () => {
  assert.throws(
    () => new SproutPackageRuntimeService({} as never),
    /contribution was tampered/u,
  );
});

void test('package executable descriptors bind only declared local integrations', () => {
  const Schema = z.object({value: z.string()}).strict();
  const integration = defineIntegration({
    id: 'provider-a',
    label: 'Provider A',
    config: z.object({}).strict(),
    credential: z.object({}).strict(),
    credentialSchemaVersion: 1,
    configSecretFields: [],
    credentialSecretFields: [],
    connector: {},
  });
  const contribution = defineSproutPackage({
    integrations: [integration],
    tools: [defineTool({
      id: 'provider.tool',
      integrationIds: ['provider-a'],
      effect: 'read',
      idempotent: true,
      surfaces: ['agent', 'workflow'],
      input: Schema,
      output: Schema,
      handler: (input) => input,
    })],
  });

  assert.deepEqual(contribution.tools[0]?.integrationIds, ['provider-a']);
  assert.equal(Object.isFrozen(contribution.tools[0]?.integrationIds), true);

  assert.throws(
    () => defineTool({
      id: 'provider.duplicate',
      integrationIds: ['provider-a', 'provider-a'],
      effect: 'read',
      idempotent: true,
      surfaces: ['workflow'],
      input: Schema,
      output: Schema,
      handler: (input) => input,
    }),
    /duplicate "provider-a"/u,
  );
  assert.throws(
    () => defineSproutPackage({
      tools: [defineTool({
        id: 'provider.missing',
        integrationIds: ['provider-missing'],
        effect: 'read',
        idempotent: true,
        surfaces: ['workflow'],
        input: Schema,
        output: Schema,
        handler: (input) => input,
      })],
    }),
    /references missing package integration "provider-missing"/u,
  );
});
