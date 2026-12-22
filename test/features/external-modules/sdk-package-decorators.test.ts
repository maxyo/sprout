import 'reflect-metadata';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Injectable, Module, type DynamicModule} from '@nestjs/common';
import {Test} from '@nestjs/testing';
import {
  Tool,
  type SproutMutationToolContext,
} from '../../../packages/sdk/src';
import {
  PackageIntegration,
  type SproutIntegrationConnector,
  SproutPackage,
  SproutPackageRuntimeService,
  SproutInputValidatorDescriptor,
  Trigger,
  Webhook,
  collectSproutPackageModuleArtifactContribution,
  collectSproutPackageModuleContribution,
  defineContract,
  getSchemas,
  defineEntity,
  defineIntegration,
  defineRelation,
  defineSproutPackage,
  defineTool,
  isSproutArtifactOnlyContribution,
  isSproutArtifactOnlyHandler,
  provideSproutContracts,
  provideSproutEntities,
  provideSproutHostCapabilities,
  provideSproutInvocation,
  provideSproutWorkflowDirectory,
  provideSproutAgentDirectory,
  readSproutPackageModuleDescriptorProviders,
  readSproutDescriptorHandlerSource,
  SproutArtifactHandlerUnavailableError,
  z,
} from '../../../packages/sdk/src/package';

const InputSchema = z.object({value: z.string()}).strict();
const NoteEntitySchema = z.object({title: z.string(), body: z.string()}).strict();
const IntegrationResourceSchema = z.object({key: z.string()}).strict();
const OutputSchema = z.object({value: z.string()}).strict();
const IntegrationConfigSchema = z.object({baseUrl: z.url()}).strict();
const IntegrationCredentialSchema = z.object({token: z.string().min(1)}).strict();

@Injectable()
class ExamplePrefix {
  readonly value = 'injected';
}

@PackageIntegration({
  id: 'example',
  label: 'Example',
  capabilities: {pat: true},
  config: IntegrationConfigSchema,
  credential: IntegrationCredentialSchema,
  credentialSchemaVersion: 1,
  configSecretFields: [],
  credentialSecretFields: ['token'],
  entities: [
    defineEntity({
      id: 'example://entities/integration-resource',
      name: 'IntegrationResource',
      description: 'A resource owned by the example integration.',
      schema: IntegrationResourceSchema,
      identity: ['key'],
    }),
  ],
  relations: [
    defineRelation({
      id: 'example://relations/resource-note',
      name: 'resourceNote',
      description: 'Associates an integration resource with a note.',
      from: ['IntegrationResource'],
      to: ['Note'],
    }),
  ],
})
@Injectable()
class ExampleDescriptorProvider implements SproutIntegrationConnector {
  constructor(private readonly prefix: ExamplePrefix) {}

  @Tool({
    name: 'example.tool',
    description: 'Mutate an example value.',
    effect: 'mutation',
    idempotent: true,
    approvalFloor: 'normal',
    surfaces: ['agent', 'workflow'],
    integrationIds: ['example'],
    input: InputSchema,
    output: OutputSchema,
  })
  tool(
    input: {value: string},
    context: SproutMutationToolContext,
  ): {value: string} {
    return {
      value: `${this.prefix.value}:tool:${input.value}:${context.action.idempotencyKey}`,
    };
  }

  @SproutInputValidatorDescriptor({
    id: 'example.validator',
    input: InputSchema,
  })
  validate(input: {value: string}): void {
    if (input.value.length === 0) throw new Error('value is required');
  }

  @Webhook({
    id: 'example.webhook',
    provider: 'example',
    event: InputSchema,
  })
  webhook(): {value: string} {
    return {value: `${this.prefix.value}:webhook`};
  }

  @Trigger({
    id: 'example.trigger',
    provider: 'example',
    event: InputSchema,
  })
  trigger(event: {value: string}): string {
    return `${this.prefix.value}:trigger:${event.value}`;
  }

  isPatAvailable(): boolean {
    return true;
  }

  getPatHints() {
    return {
      providerLabel: 'Example',
      instructions: 'Create an Example token.',
      requiresEmail: false,
    };
  }

  async validatePat(token: string) {
    return {
      authType: 'pat_bearer' as const,
      accessToken: `${this.prefix.value}:${token}`,
      refreshToken: null,
      expiresAt: null,
      scopes: null,
      accountId: null,
    };
  }
}

@Module({
  providers: [
    ExamplePrefix,
    ExampleDescriptorProvider,
  ],
  exports: [ExampleDescriptorProvider],
})
class ExampleDescriptorsModule {}

@SproutPackage({
  metadata: {
    apiVersion: 1,
    name: '@sprout/example',
    version: '1.0.0',
    engineRange: '^4.0.0',
    sdkRange: '^1.0.0',
    dependencies: [],
    workflows: {directory: 'workflows'},
    agents: {directory: 'agents'},
  },
})
@Module({
  imports: [ExampleDescriptorsModule],
  providers: [
    provideSproutAgentDirectory('agents'),
    provideSproutWorkflowDirectory('workflows'),
    provideSproutContracts(getSchemas({InputContract: defineContract(
      'example://contracts/input',
      InputSchema,
    )})),
    provideSproutEntities(
      [
        defineEntity({
          id: 'example://entities/note',
          name: 'Note',
          description: 'An example remembered note.',
          schema: NoteEntitySchema,
          searchable: ['title'],
        }),
        defineEntity({
          id: 'example://entities/input',
          name: 'Input',
          description: 'An entity backed by the package contract.',
          contractId: 'example://contracts/input',
        }),
      ],
      [
        defineRelation({
          id: 'example://relations/relates-to',
          name: 'relatesTo',
          description: 'Associates two example entries.',
          from: ['Note'],
          to: ['Input'],
        }),
      ],
    ),
    provideSproutInvocation({
      config: IntegrationConfigSchema,
      configSecretFields: [],
      credentialSecretFields: [],
    }),
    provideSproutHostCapabilities(['integration.http']),
  ],
})
class ExamplePackageModule {}

@Injectable()
class DynamicChildDescriptorProvider {
  @Tool({
    name: 'dynamic.child',
    description: 'Run the dynamic child tool.',
    effect: 'read',
    idempotent: true,
    surfaces: ['workflow'],
    input: InputSchema,
    output: OutputSchema,
  })
  run(input: {value: string}): {value: string} {
    return {value: `child:${input.value}`};
  }
}

@Module({providers: []})
class DynamicChildModule {}

const dynamicChildImport: DynamicModule = {
  module: DynamicChildModule,
  providers: [DynamicChildDescriptorProvider],
  exports: [DynamicChildDescriptorProvider],
};

@Injectable()
class DynamicParentDescriptorProvider {
  @Tool({
    name: 'dynamic.parent',
    description: 'Run the dynamic parent tool.',
    effect: 'read',
    idempotent: true,
    surfaces: ['workflow'],
    input: InputSchema,
    output: OutputSchema,
  })
  run(input: {value: string}): {value: string} {
    return {value: `parent:${input.value}`};
  }
}

@Module({})
class DynamicParentModule {}

const dynamicParentImport: DynamicModule = {
  module: DynamicParentModule,
  imports: [dynamicChildImport],
  providers: [DynamicParentDescriptorProvider],
  exports: [DynamicParentDescriptorProvider],
};

const equivalentDynamicParentImport: DynamicModule = {
  module: DynamicParentModule,
  imports: [{forwardRef: () => DynamicChildModule}],
  providers: [DynamicParentDescriptorProvider],
  exports: [DynamicParentDescriptorProvider],
};

@Injectable()
class ConflictingDynamicParentDescriptorProvider {
  @Tool({
    name: 'dynamic.parent',
    description: 'Run the conflicting dynamic parent tool.',
    effect: 'read',
    idempotent: true,
    surfaces: ['workflow'],
    input: InputSchema,
    output: OutputSchema,
  })
  run(input: {value: string}): {value: string} {
    return {value: `conflict:${input.value}`};
  }
}

const conflictingDynamicParentImport: DynamicModule = {
  module: DynamicParentModule,
  providers: [ConflictingDynamicParentDescriptorProvider],
};

@SproutPackage({
  metadata: {
    apiVersion: 1,
    name: '@sprout/dynamic-example',
    version: '1.0.0',
    engineRange: '^4.0.0',
    sdkRange: '^1.0.0',
    dependencies: [],
  },
})
@Module({
  imports: [dynamicParentImport, equivalentDynamicParentImport],
})
class DynamicPackageModule {}

@SproutPackage({
  metadata: {
    apiVersion: 1,
    name: '@sprout/dynamic-conflict',
    version: '1.0.0',
    engineRange: '^4.0.0',
    sdkRange: '^1.0.0',
    dependencies: [],
  },
})
@Module({
  imports: [dynamicParentImport, conflictingDynamicParentImport],
})
class ConflictingDynamicPackageModule {}

void test('decorated Nest providers collect static and live package contributions', async () => {
  assert.deepEqual(
    readSproutPackageModuleDescriptorProviders(ExamplePackageModule),
    [ExampleDescriptorProvider],
  );

  const artifact = collectSproutPackageModuleArtifactContribution(ExamplePackageModule);
  assert.equal(isSproutArtifactOnlyContribution(artifact.contribution), true);
  const artifactHandlers = [
    artifact.contribution.validators[0]?.validate,
    artifact.contribution.integrations[0]?.connector.isPatAvailable,
    artifact.contribution.integrations[0]?.connector.getPatHints,
    artifact.contribution.integrations[0]?.connector.validatePat,
    artifact.contribution.tools[0]?.handler,
    artifact.contribution.webhooks[0]?.verifyAndNormalize,
    artifact.contribution.triggers[0]?.idempotencyKey,
  ];
  assert.equal(artifactHandlers.every(isSproutArtifactOnlyHandler), true);
  assert.throws(
    () => artifact.contribution.tools[0]?.handler({value: 'one'}, {} as never),
    (error: unknown) => error instanceof SproutArtifactHandlerUnavailableError,
  );
  assert.deepEqual(artifact.workflows, {directory: 'workflows'});
  assert.deepEqual(artifact.agents, {directory: 'agents'});
  assert.equal(artifact.contribution.contracts[0]?.id, 'example://contracts/input');
  assert.deepEqual(
    artifact.contribution.entities.map((entity) => entity.name),
    ['Note', 'Input', 'IntegrationResource'],
  );
  assert.deepEqual(
    artifact.contribution.integrations[0]?.entities.map((entity) => entity.name),
    ['IntegrationResource'],
  );
  assert.deepEqual(
    artifact.contribution.relations.map((relation) => relation.name),
    ['relatesTo', 'resourceNote'],
  );
  assert.equal(artifact.contribution.entities[0]?.schema, NoteEntitySchema);
  assert.equal(artifact.contribution.entities[1]?.contractId, 'example://contracts/input');
  const pairedRuntimeContribution = new SproutPackageRuntimeService(
    artifact.contribution,
  ).getSproutPackageContribution();
  assert.equal(
    pairedRuntimeContribution.entities[0],
    artifact.contribution.entities[0],
  );
  assert.equal(
    pairedRuntimeContribution.entities[1],
    artifact.contribution.entities[1],
  );
  assert.equal(
    pairedRuntimeContribution.relations[0],
    artifact.contribution.relations[0],
  );
  assert.deepEqual(artifact.contribution.requiredHostCapabilities, ['integration.http']);
  assert.equal(artifact.contribution.invocation?.config, IntegrationConfigSchema);
  assert.equal(artifact.contribution.validators[0]?.id, 'example.validator');
  assert.match(
    readSproutDescriptorHandlerSource(artifact.contribution.tools[0]?.handler) ?? '',
    /tool/u,
  );
  assert.deepEqual(artifact.contribution.tools[0]?.integrationIds, ['example']);
  assert.equal(artifact.contribution.tools[0]?.effect, 'mutation');
  assert.equal(artifact.contribution.tools[0]?.idempotent, true);
  assert.deepEqual(artifact.contribution.tools[0]?.surfaces, ['agent', 'workflow']);
  assert.equal(artifact.contribution.tools[0]?.approvalFloor, 'normal');
  assert.equal('functions' in artifact.contribution, false);
  assert.equal('actions' in artifact.contribution, false);

  const testingModule = await Test.createTestingModule({
    imports: [ExamplePackageModule],
  }).compile();
  try {
    const live = collectSproutPackageModuleContribution(
      ExamplePackageModule,
      [testingModule.get(ExampleDescriptorProvider)],
    );
    const context: SproutMutationToolContext = {
      signal: new AbortController().signal,
      host: {invoke: () => Promise.resolve(undefined)},
      package: {
        name: '@sprout/example',
        version: '1.0.0',
        configRevision: 'config-1',
      },
      origin: {kind: 'agent', agentName: 'example-agent'},
      caller: {},
      integrations: new Map(),
      packageSnapshot: {
        name: '@sprout/example',
        version: '1.0.0',
        artifactDigest: `sha256:${'a'.repeat(64)}`,
        configRevision: 'config-1',
      },
      action: {
        idempotencyKey: 'idempotency',
        actionSetId: 'action-set-1',
        actionId: 'action-1',
        approvalLevel: 'normal',
      },
    };
    const connectorContext = {
      signal: context.signal,
      host: context.host,
      integration: {
        provider: 'example',
        config: {baseUrl: 'https://example.test'},
      },
    };
    const liveTool = live.contribution.tools[0];
    if (liveTool?.effect !== 'mutation') {
      throw new Error('Expected a mutation Tool descriptor.');
    }
    assert.match(
      readSproutDescriptorHandlerSource(live.contribution.tools[0]?.handler) ?? '',
      /tool/u,
    );
    assert.deepEqual(
      await liveTool.handler({value: 'two'}, context),
      {value: 'injected:tool:two:idempotency'},
    );
    await live.contribution.validators[0]?.validate({value: 'valid'});
    assert.deepEqual(
      await live.contribution.webhooks[0]?.verifyAndNormalize({
        headers: {},
        body: new Uint8Array(),
      }, context),
      {value: 'injected:webhook'},
    );
    assert.equal(live.contribution.triggers[0]?.idempotencyKey({value: 'three'}), 'injected:trigger:three');
    assert.deepEqual(
      live.contribution.entities.map((entity) => entity.name),
      artifact.contribution.entities.map((entity) => entity.name),
    );
    assert.deepEqual(
      live.contribution.relations.map((relation) => relation.name),
      artifact.contribution.relations.map((relation) => relation.name),
    );
    assert.equal(
      await live.contribution.integrations[0]?.connector.isPatAvailable?.(connectorContext),
      true,
    );
    assert.equal(
      (await live.contribution.integrations[0]?.connector.validatePat?.(
        'token',
        connectorContext,
      ))?.accessToken,
      'injected:token',
    );
  } finally {
    await testingModule.close();
  }
});

void test('package collection includes DynamicModule imports and providers exactly once', async () => {
  assert.deepEqual(
    readSproutPackageModuleDescriptorProviders(DynamicPackageModule),
    [DynamicChildDescriptorProvider, DynamicParentDescriptorProvider],
  );
  const artifact = collectSproutPackageModuleArtifactContribution(DynamicPackageModule);
  assert.deepEqual(
    artifact.contribution.tools.map(({id}) => id),
    ['dynamic.child', 'dynamic.parent'],
  );

  const testingModule = await Test.createTestingModule({
    imports: [DynamicPackageModule],
  }).compile();
  try {
    const live = collectSproutPackageModuleContribution(
      DynamicPackageModule,
      [
        testingModule.get(DynamicChildDescriptorProvider),
        testingModule.get(DynamicParentDescriptorProvider),
      ],
    );
    const context = {} as never;
    assert.deepEqual(
      await live.contribution.tools[0]?.handler({value: 'one'}, context),
      {value: 'child:one'},
    );
    assert.deepEqual(
      await live.contribution.tools[1]?.handler({value: 'two'}, context),
      {value: 'parent:two'},
    );
  } finally {
    await testingModule.close();
  }
});

void test('package collection still rejects conflicting DynamicModule descriptor providers', () => {
  assert.throws(
    () => collectSproutPackageModuleArtifactContribution(
      ConflictingDynamicPackageModule,
    ),
    /Duplicate package descriptor id "dynamic\.parent"/u,
  );
});

void test('package mutation tools require explicit effect facets and a literal approval floor', () => {
  const toolDefinition = {
    id: 'example.mutate-tool',
    effect: 'mutation' as const,
    idempotent: true,
    surfaces: ['agent', 'workflow'] as const,
    approvalFloor: 'critical' as const,
    input: InputSchema,
    output: OutputSchema,
    handler: (input: {value: string}) => input,
  };
  const tool = defineTool(toolDefinition);

  assert.equal(
    defineSproutPackage({tools: [tool]}).tools[0]?.approvalFloor,
    'critical',
  );
  assert.throws(
    () => defineTool({...toolDefinition, approval: () => 'normal'} as never),
    /unsupported field "approval"/u,
  );
  assert.throws(
    () => defineTool({...toolDefinition, readOnly: true} as never),
    /unsupported field "readOnly"/u,
  );
  assert.throws(
    () => defineTool({...toolDefinition, functionId: 'legacy.function'} as never),
    /unsupported field "functionId"/u,
  );
  assert.throws(
    () => defineTool({...toolDefinition, approvalFloor: undefined} as never),
    /approvalFloor must be "none", "normal" or "critical"/u,
  );
  assert.throws(
    () => defineTool({
      ...toolDefinition,
      effect: 'read',
    } as never),
    /cannot declare approvalFloor when effect is read/u,
  );
});

void test('tool workflow visibility rejects an empty exact allowlist', () => {
  const toolDefinition = {
    id: 'example.workflow-visible',
    effect: 'read' as const,
    idempotent: true,
    surfaces: ['workflow'] as const,
    input: InputSchema,
    output: OutputSchema,
    handler: (input: {value: string}) => input,
  };

  assert.doesNotThrow(() => defineTool(toolDefinition));
  assert.doesNotThrow(() => defineTool({
    ...toolDefinition,
    visibility: {allowedWorkflows: ['example-flow']},
  }));
  assert.throws(
    () => defineTool({...toolDefinition, visibility: {allowedWorkflows: []}}),
    /valid tool visibility metadata/u,
  );
});

void test('package tools bind only integrations declared by the same descriptor', () => {
  const tool = defineTool({
    id: 'example.mutate-tool',
    effect: 'mutation',
    idempotent: true,
    approvalFloor: 'critical',
    surfaces: ['workflow'],
    integrationIds: ['example'],
    input: InputSchema,
    output: OutputSchema,
    handler: (input: {value: string}) => input,
  });
  const integration = defineIntegration({
    id: 'example',
    label: 'Example',
    config: IntegrationConfigSchema,
    credential: IntegrationCredentialSchema,
    credentialSchemaVersion: 1,
    configSecretFields: [],
    credentialSecretFields: ['token'],
    connector: {},
  });

  assert.doesNotThrow(() => defineSproutPackage({integrations: [integration], tools: [tool]}));
  assert.throws(
    () => defineSproutPackage({tools: [tool]}),
    /references missing package integration "example"/u,
  );

  const secondaryIntegration = defineIntegration({
    id: 'secondary',
    label: 'Secondary',
    config: IntegrationConfigSchema,
    credential: IntegrationCredentialSchema,
    credentialSchemaVersion: 1,
    configSecretFields: [],
    credentialSecretFields: ['token'],
    connector: {},
  });
  const multiProviderTool = defineTool({
    id: 'example.multi-mutate-tool',
    effect: 'mutation',
    idempotent: true,
    approvalFloor: 'normal',
    surfaces: ['agent', 'workflow'],
    integrationIds: ['example', 'secondary'],
    input: InputSchema,
    output: OutputSchema,
    handler: (input: {value: string}) => input,
  });

  assert.doesNotThrow(() => defineSproutPackage({
    integrations: [integration, secondaryIntegration],
    tools: [multiProviderTool],
  }));
});
