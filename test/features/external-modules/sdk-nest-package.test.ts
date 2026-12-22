import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Inject, Injectable, Module} from '@nestjs/common';
import {Test} from '@nestjs/testing';
import {
  SPROUT_NEST_PACKAGE_METADATA,
  SPROUT_NEST_PACKAGE_RUNTIME_PROVIDER,
  SPROUT_PACKAGE_PROVIDER_METADATA,
  SPROUT_WORKFLOW_FAILURE,
  SproutPackage,
  SproutPackageProvider,
  SproutPackageRuntimeService,
  SproutWorkflowFailureError,
  attachSproutNestPackage,
  defineSproutNestPackage,
  defineSproutPackage,
  defineTool,
  isSproutWorkflowFailureError,
  readSproutNestPackage,
  readSproutNestPackageRuntimeProvider,
  readSproutPackageProvider,
  type DefinedSproutNestPackage,
  type SproutNestModuleClass,
  type SproutNestPackageDefinition,
  type SproutNestPackageMetadata,
  type SproutPackageExecutableHandler,
  type SproutPackageHandlerInvocation,
  z,
} from '../../../packages/sdk/src/package';

const BASE_METADATA: SproutNestPackageMetadata = {
  apiVersion: 1,
  name: '@sprout/example',
  version: '1.2.3',
  engineRange: '^4.0.0',
  sdkRange: '^1.0.0',
  dependencies: [
    {
      name: '@sprout/core',
      range: '^2.0.0',
    },
  ],
  workflows: {
    directory: 'workflows',
  },
  agents: {
    directory: 'agents',
  },
};

function definePackage(
  metadata: SproutNestPackageMetadata = BASE_METADATA,
): DefinedSproutNestPackage {
  return defineSproutNestPackage({
    metadata,
    contribution: defineSproutPackage({}),
  });
}

void test('defineSproutNestPackage validates exact module-first metadata and snapshots contribution', () => {
  const contribution = defineSproutPackage({
    requiredHostCapabilities: ['integration.http'],
  });
  const definition = defineSproutNestPackage({
    metadata: BASE_METADATA,
    contribution,
  });

  assert.deepEqual(definition.metadata, BASE_METADATA);
  assert.notEqual(definition.metadata, BASE_METADATA);
  assert.notEqual(definition.contribution, contribution);
  assert.equal(Object.isFrozen(definition), true);
  assert.equal(Object.isFrozen(definition.metadata), true);
  assert.equal(Object.isFrozen(definition.metadata.dependencies), true);
  assert.equal(Object.isFrozen(definition.metadata.dependencies[0]), true);
  assert.equal(Object.isFrozen(definition.metadata.workflows), true);
  assert.equal(Object.isFrozen(definition.metadata.agents), true);
  assert.equal(Object.isFrozen(definition.contribution), true);
  assert.equal(Object.isFrozen(definition.contribution.requiredHostCapabilities), true);

  assert.throws(
    () => defineSproutNestPackage({
      metadata: BASE_METADATA,
      contribution,
      unsupported: true,
    } as unknown as SproutNestPackageDefinition),
    /unsupported field "unsupported"/u,
  );
  assert.throws(
    () => defineSproutNestPackage({
      metadata: {
        ...BASE_METADATA,
        unsupported: true,
      },
      contribution,
    } as unknown as SproutNestPackageDefinition),
  );
  assert.throws(
    () => defineSproutNestPackage({
      metadata: {
        ...BASE_METADATA,
        apiVersion: 2,
      },
      contribution,
    } as unknown as SproutNestPackageDefinition),
  );
  assert.throws(
    () => defineSproutNestPackage({
      metadata: {
        ...BASE_METADATA,
        version: 'v1',
      },
      contribution,
    }),
  );
  assert.throws(
    () => defineSproutNestPackage({
      metadata: {
        ...BASE_METADATA,
        engineRange: 'latest',
      },
      contribution,
    }),
  );
  assert.throws(
    () => defineSproutNestPackage({
      metadata: {
        ...BASE_METADATA,
        dependencies: [{
          name: '@Sprout/core',
          range: '^1.0.0',
        }],
      },
      contribution,
    }),
  );
  assert.throws(
    () => defineSproutNestPackage({
      metadata: BASE_METADATA,
      contribution: {},
    } as unknown as SproutNestPackageDefinition),
    /contribution was tampered/u,
  );
});

void test('defineSproutNestPackage rejects duplicate dependency identities', () => {
  assert.throws(
    () => definePackage({
      ...BASE_METADATA,
      dependencies: [
        {
          name: '@sprout/core',
          range: '^1.0.0',
        },
        {
          name: '@sprout/core',
          range: '^2.0.0',
        },
      ],
    }),
    /Duplicate package dependency/u,
  );
});

void test('workflow directory is canonical and confined to the package root', () => {
  for (const directory of ['workflows', 'workflows/review', 'catalog/v1/workflows']) {
    assert.equal(
      definePackage({
        ...BASE_METADATA,
        workflows: {directory},
      }).metadata.workflows?.directory,
      directory,
    );
  }

  for (const directory of [
    '../workflows',
    'catalog/../workflows',
    '/workflows',
    './workflows',
    'workflows/',
    'workflows//review',
    'C:\\workflows',
    'file:workflows',
    ' workflows',
  ]) {
    assert.throws(() => definePackage({
      ...BASE_METADATA,
      workflows: {directory},
    }), directory);
  }
});

void test('agent directory is canonical and confined to the package root', () => {
  for (const directory of ['agents', 'catalog/v1/agents']) {
    assert.equal(
      definePackage({...BASE_METADATA, agents: {directory}}).metadata.agents?.directory,
      directory,
    );
  }
  for (const directory of ['../agents', '/agents', './agents', 'agents/', 'agents//shared']) {
    assert.throws(() => definePackage({...BASE_METADATA, agents: {directory}}), directory);
  }
});

void test('Nest module helpers attach stable immutable metadata and do not inherit it', () => {
  class SproutPackageModule {}
  class ChildModule extends SproutPackageModule {}

  const moduleClass: SproutNestModuleClass = SproutPackageModule;
  const definition = definePackage();

  assert.equal(
    SPROUT_NEST_PACKAGE_METADATA,
    Symbol.for('@sprout/sdk/package/nest-package-metadata/v1'),
  );
  assert.equal(attachSproutNestPackage(moduleClass, definition), SproutPackageModule);
  assert.equal(attachSproutNestPackage(moduleClass, definition), SproutPackageModule);
  assert.equal(readSproutNestPackage(SproutPackageModule), definition);
  assert.equal(readSproutNestPackage(ChildModule), undefined);
  assert.equal(readSproutNestPackage({}), undefined);
  assert.equal(readSproutNestPackageRuntimeProvider(SproutPackageModule), undefined);

  const descriptor = Object.getOwnPropertyDescriptor(
    SproutPackageModule,
    SPROUT_NEST_PACKAGE_METADATA,
  );
  assert.deepEqual(
    descriptor === undefined
      ? undefined
      : {
          configurable: descriptor.configurable,
          enumerable: descriptor.enumerable,
          writable: descriptor.writable,
        },
    {
      configurable: false,
      enumerable: false,
      writable: false,
    },
  );
  assert.equal(Reflect.set(definition.metadata, 'name', '@sprout/tampered'), false);
  assert.equal(Reflect.set(SproutPackageModule, SPROUT_NEST_PACKAGE_METADATA, {}), false);
  assert.throws(
    () => attachSproutNestPackage(SproutPackageModule, definePackage({
      ...BASE_METADATA,
      version: '1.2.4',
    })),
    /already has Sprout Nest package metadata/u,
  );
});

void test('readSproutNestPackage fails closed for forged or mutable metadata', () => {
  const definition = definePackage();

  class ConfigurableMetadataModule {}
  Object.defineProperty(ConfigurableMetadataModule, SPROUT_NEST_PACKAGE_METADATA, {
    value: definition,
    configurable: true,
    enumerable: false,
    writable: false,
  });
  assert.throws(
    () => readSproutNestPackage(ConfigurableMetadataModule),
    /tampered/u,
  );

  class MutableContributionModule {}
  const mutableDefinition = Object.freeze({
    metadata: definition.metadata,
    contribution: {...definition.contribution},
  });
  Object.defineProperty(MutableContributionModule, SPROUT_NEST_PACKAGE_METADATA, {
    value: mutableDefinition,
    configurable: false,
    enumerable: false,
    writable: false,
  });
  assert.throws(
    () => readSproutNestPackage(MutableContributionModule),
    /contribution was tampered/u,
  );
});

void test('package decorators attach immutable artifact and runtime provider metadata separately', () => {
  const contribution = defineSproutPackage({});

  @SproutPackageProvider()
  class ExamplePackageRuntimeService extends SproutPackageRuntimeService {
    constructor() {
      super(contribution);
    }
  }
  class ChildRuntimeService extends ExamplePackageRuntimeService {}

  class SproutPackageModule {}
  class ChildModule extends SproutPackageModule {}
  const decorateModule = SproutPackage({
    metadata: BASE_METADATA,
    contribution,
    runtimeProvider: ExamplePackageRuntimeService,
  });

  assert.equal(decorateModule(SproutPackageModule), SproutPackageModule);
  assert.equal(decorateModule(SproutPackageModule), SproutPackageModule);
  assert.equal(readSproutPackageProvider(ExamplePackageRuntimeService), ExamplePackageRuntimeService);
  assert.equal(readSproutPackageProvider(ChildRuntimeService), undefined);
  assert.equal(
    readSproutNestPackageRuntimeProvider(SproutPackageModule),
    ExamplePackageRuntimeService,
  );
  assert.equal(readSproutNestPackageRuntimeProvider(ChildModule), undefined);
  assert.equal(readSproutPackageProvider(ChildModule), undefined);

  const definition = readSproutNestPackage(SproutPackageModule);
  assert.deepEqual(definition?.metadata, BASE_METADATA);
  assert.notEqual(definition?.contribution, contribution);
  assert.equal(Object.isFrozen(definition), true);

  assert.equal(
    SPROUT_PACKAGE_PROVIDER_METADATA,
    Symbol.for('@sprout/sdk/package/provider-metadata/v1'),
  );
  assert.equal(
    SPROUT_NEST_PACKAGE_RUNTIME_PROVIDER,
    Symbol.for('@sprout/sdk/package/nest-package-runtime-provider/v1'),
  );
  const providerDescriptor = Object.getOwnPropertyDescriptor(
    ExamplePackageRuntimeService,
    SPROUT_PACKAGE_PROVIDER_METADATA,
  );
  const moduleDescriptor = Object.getOwnPropertyDescriptor(
    SproutPackageModule,
    SPROUT_NEST_PACKAGE_RUNTIME_PROVIDER,
  );
  for (const descriptor of [providerDescriptor, moduleDescriptor]) {
    assert.deepEqual(
      descriptor === undefined
        ? undefined
        : {
            configurable: descriptor.configurable,
            enumerable: descriptor.enumerable,
            writable: descriptor.writable,
          },
      {
        configurable: false,
        enumerable: false,
        writable: false,
      },
    );
  }
  assert.equal(
    providerDescriptor !== undefined && 'value' in providerDescriptor
      ? Object.isFrozen(providerDescriptor.value)
      : false,
    true,
  );
});

void test('package decorators reject unmarked, forged, and tampered runtime providers', () => {
  const contribution = defineSproutPackage({});

  class UnmarkedProvider extends SproutPackageRuntimeService {
    constructor() {
      super(contribution);
    }
  }
  assert.throws(
    () => SproutPackage({
      metadata: BASE_METADATA,
      contribution,
      runtimeProvider: UnmarkedProvider,
    }),
    /@SproutPackageProvider/u,
  );

  class MissingContractProvider {}
  assert.throws(
    () => SproutPackageProvider()(
      MissingContractProvider as unknown as typeof UnmarkedProvider,
    ),
    /getSproutPackageContribution/u,
  );

  class OverridingProvider extends SproutPackageRuntimeService {
    constructor() {
      super(contribution);
    }

    override getSproutPackageContribution() {
      return defineSproutPackage({});
    }
  }
  assert.throws(
    () => SproutPackageProvider()(OverridingProvider),
    /without overriding getSproutPackageContribution/u,
  );

  class ForgedProvider extends SproutPackageRuntimeService {
    constructor() {
      super(contribution);
    }
  }
  Object.defineProperty(ForgedProvider, SPROUT_PACKAGE_PROVIDER_METADATA, {
    value: Object.freeze({
      providerClass: ForgedProvider,
      contributionGetter: ForgedProvider.prototype.getSproutPackageContribution,
    }),
    configurable: true,
    enumerable: false,
    writable: false,
  });
  assert.throws(
    () => readSproutPackageProvider(ForgedProvider),
    /tampered/u,
  );

  @SproutPackageProvider()
  class TamperedProvider extends SproutPackageRuntimeService {
    constructor() {
      super(contribution);
    }
  }
  Object.defineProperty(TamperedProvider.prototype, 'getSproutPackageContribution', {
    value: () => contribution,
    configurable: true,
    writable: true,
  });
  assert.throws(
    () => readSproutPackageProvider(TamperedProvider),
    /method contract was tampered/u,
  );

  class ForgedModule {}
  Object.defineProperty(ForgedModule, SPROUT_NEST_PACKAGE_RUNTIME_PROVIDER, {
    value: UnmarkedProvider,
    configurable: false,
    enumerable: false,
    writable: false,
  });
  assert.throws(
    () => readSproutNestPackageRuntimeProvider(ForgedModule),
    /tampered/u,
  );
});

void test('Nest resolves the marked package provider and its live handlers use constructor DI', async () => {
  const injectedPrefix = Symbol('injected-prefix');
  const contribution = defineSproutPackage({
    tools: [
      defineTool({
        id: 'runtime.injected',
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
        input: z.string(),
        output: z.string(),
        handler: input => input,
      }),
    ],
  });

  @SproutPackageProvider()
  @Injectable()
  class InjectedPackageRuntimeService extends SproutPackageRuntimeService {
    constructor(@Inject(injectedPrefix) private readonly prefix: string) {
      super(contribution);
    }

    protected override invokePackageHandler(
      invocation: SproutPackageHandlerInvocation,
      handler: SproutPackageExecutableHandler,
      receiver: object,
      args: readonly unknown[],
    ): unknown {
      const result = super.invokePackageHandler(invocation, handler, receiver, args);
      return `${this.prefix}:${String(result)}`;
    }
  }

  @SproutPackage({
    metadata: BASE_METADATA,
    contribution,
    runtimeProvider: InjectedPackageRuntimeService,
  })
  @Module({
    providers: [
      {
        provide: injectedPrefix,
        useValue: 'injected',
      },
      InjectedPackageRuntimeService,
    ],
    exports: [InjectedPackageRuntimeService],
  })
  class SproutPackageModule {}

  const testingModule = await Test.createTestingModule({
    imports: [SproutPackageModule],
  }).compile();
  try {
    const providerClass = readSproutNestPackageRuntimeProvider(SproutPackageModule);
    assert.equal(providerClass, InjectedPackageRuntimeService);
    const runtimeService = testingModule.get(InjectedPackageRuntimeService);
    const liveContribution = runtimeService.getSproutPackageContribution();
    assert.notEqual(liveContribution, contribution);
    const liveTool = liveContribution.tools[0];
    if (liveTool?.effect !== 'read') throw new Error('Expected a read Tool descriptor.');
    assert.equal(
      await liveTool.handler(
        'handler',
        {
          signal: new AbortController().signal,
          host: {
            invoke: () => Promise.resolve(undefined),
          },
          package: {
            name: '@sprout/example',
            version: '1.2.3',
            configRevision: 'config-1',
          },
          origin: {
            kind: 'agent',
            agentName: 'runtime-test-agent',
          },
          caller: {},
          integrations: new Map(),
          packageSnapshot: {
            name: '@sprout/example',
            version: '1.2.3',
            artifactDigest: `sha256:${'a'.repeat(64)}`,
            configRevision: 'config-1',
          },
        },
      ),
      'injected:handler',
    );
  } finally {
    await testingModule.close();
  }
});

void test('workflow failure boundary is strict and recognized across SDK copies by stable symbol', () => {
  const workflowFailure = {
    kind: 'external_terminal' as const,
    code: 'provider.request_rejected',
    retryable: false,
    sideEffectState: 'none' as const,
    stepPath: ['hydrate'],
  };
  const cause = new Error('provider response');
  const failure = new SproutWorkflowFailureError(
    'Provider rejected the request.',
    workflowFailure,
    cause,
  );

  assert.equal(SPROUT_WORKFLOW_FAILURE, Symbol.for('@sprout/sdk/package/workflow-failure/v1'));
  assert.equal(failure.name, 'SproutWorkflowFailureError');
  assert.deepEqual(failure.workflowFailure, workflowFailure);
  assert.equal(failure.cause, cause);
  assert.equal(isSproutWorkflowFailureError(failure), true);

  const crossCopyFailure: {
    message: string;
    workflowFailure: typeof workflowFailure;
  } = {
    message: failure.message,
    workflowFailure,
  };
  Object.defineProperty(crossCopyFailure, SPROUT_WORKFLOW_FAILURE, {
    value: 1,
    configurable: false,
    enumerable: false,
    writable: false,
  });
  assert.equal(isSproutWorkflowFailureError(crossCopyFailure), true);

  crossCopyFailure.workflowFailure.code = '';
  assert.equal(isSproutWorkflowFailureError(crossCopyFailure), false);
  assert.throws(
    () => new SproutWorkflowFailureError('Invalid evidence.', {
      ...workflowFailure,
      unsupported: true,
    } as unknown as typeof workflowFailure),
  );
});
