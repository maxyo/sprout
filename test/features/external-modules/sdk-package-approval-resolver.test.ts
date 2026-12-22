import 'reflect-metadata';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Module} from '@nestjs/common';
import {Tool, type ToolMetadata} from '../../../packages/sdk/src/tools';
import {
  collectSproutPackageModuleArtifactContribution,
  collectSproutPackageModuleContribution,
  defineSproutPackage,
  defineTool,
  isSproutArtifactOnlyHandler,
  readSproutDescriptorHandlerSource,
  SproutArtifactHandlerUnavailableError,
  SproutPackageRuntimeService,
  z,
  type SproutPackageExecutableHandler,
  type SproutPackageHandlerInvocation,
  type SproutToolContext,
} from '../../../packages/sdk/src/package';

const Input = z.object({value: z.string()}).strict();
const context: SproutToolContext = {
  signal: new AbortController().signal,
  host: {invoke: () => Promise.resolve(undefined)},
  package: {name: '@sprout/approval', version: '1.0.0', configRevision: 'config-1'},
  origin: {kind: 'agent', agentName: 'assistant'},
  caller: {},
  integrations: new Map(),
  packageSnapshot: {
    name: '@sprout/approval',
    version: '1.0.0',
    artifactDigest: `sha256:${'a'.repeat(64)}`,
    configRevision: 'config-1',
  },
};

const definition = {
  id: 'approval.write',
  effect: 'mutation' as const,
  idempotent: true,
  approvalFloor: 'normal' as const,
  surfaces: ['agent', 'workflow'] as const,
  input: Input,
  output: Input,
  handler: (input: {value: string}) => input,
};

void test('package approval resolver preserves typed input and invocation context through normalization', async () => {
  const tool = defineTool({
    ...definition,
    resolveApproval(input: {value: string}, receivedContext: SproutToolContext) {
      assert.equal(receivedContext, context);
      return input.value === 'delete' ? 'critical' : 'none';
    },
  });
  const normalized = defineSproutPackage({tools: [tool]}).tools[0];
  assert.equal(normalized?.resolveApproval, tool.resolveApproval);
  assert.equal(normalized?.approvalFloor, 'normal');
  assert.equal(await normalized?.resolveApproval?.({value: 'delete'}, context), 'critical');
  assert.equal(await normalized?.resolveApproval?.({value: 'read'}, context), 'none');
});

void test('package resolvers require mutation effect, a static floor and a function', () => {
  const resolveApproval = () => 'normal' as const;
  assert.throws(
    () => defineTool({...definition, approvalFloor: undefined, resolveApproval} as never),
    /approvalFloor must be/u,
  );
  assert.throws(
    () => defineTool({...definition, effect: 'read', approvalFloor: undefined, resolveApproval} as never),
    /cannot declare resolveApproval when effect is read/u,
  );
  assert.throws(
    () => defineTool({...definition, resolveApproval: 'critical'} as never),
    /resolveApproval must be a function/u,
  );
  assert.throws(
    () => defineTool({...definition, approval: resolveApproval} as never),
    /unsupported field "approval"/u,
  );
});

void test('decorated resolver binds the live provider and cannot execute from artifact metadata', async () => {
  class ApprovalProvider {
    readonly protectedValue = 'delete';
    calls = 0;

    @Tool({
      ...definition,
      name: definition.id,
      description: 'Write with invocation-specific approval.',
      resolveApproval: function (this: ApprovalProvider, input, receivedContext) {
        this.calls += 1;
        assert.equal(receivedContext, context);
        return Promise.resolve(input.value === this.protectedValue ? 'critical' : 'normal');
      },
    })
    write(input: {value: string}): {value: string} {
      return input;
    }
  }

  @Module({providers: [ApprovalProvider]})
  class ApprovalModule {}

  const provider = new ApprovalProvider();
  const artifact = collectSproutPackageModuleArtifactContribution(ApprovalModule).contribution.tools[0];
  const live = collectSproutPackageModuleContribution(ApprovalModule, [provider]).contribution.tools[0];
  assert.ok(artifact?.resolveApproval);
  assert.ok(live?.resolveApproval);
  assert.equal(isSproutArtifactOnlyHandler(artifact.resolveApproval), true);
  assert.throws(
    () => artifact.resolveApproval?.({value: 'delete'}, context),
    SproutArtifactHandlerUnavailableError,
  );
  assert.equal(await live.resolveApproval({value: 'delete'}, context), 'critical');
  assert.equal(await live.resolveApproval({value: 'write'}, context), 'normal');
  assert.equal(provider.calls, 2);
  assert.equal(isSproutArtifactOnlyHandler(live.resolveApproval), false);
  assert.equal(
    readSproutDescriptorHandlerSource(live.resolveApproval),
    readSproutDescriptorHandlerSource(artifact.resolveApproval),
  );
  assert.match(readSproutDescriptorHandlerSource(live.resolveApproval) ?? '', /this.protectedValue/u);
});

void test('package decorator rejects read resolvers and host-only approval metadata', () => {
  for (const [override, expected] of [
    [{effect: 'read', approvalFloor: undefined, resolveApproval: () => 'normal'}, /cannot declare resolveApproval/u],
    [{approval: () => 'normal'}, /package @Tool cannot declare approval/u],
  ] as const) {
    class InvalidProvider {
      write(input: unknown): unknown { return input; }
    }
    Tool({
      ...definition,
      name: definition.id,
      description: 'Invalid package approval metadata.',
      ...override,
    } as ToolMetadata)(InvalidProvider.prototype, 'write', Object.getOwnPropertyDescriptor(InvalidProvider.prototype, 'write')!);
    @Module({providers: [InvalidProvider]})
    class InvalidModule {}
    assert.throws(() => collectSproutPackageModuleArtifactContribution(InvalidModule), expected);
  }
});

void test('runtime service delegates approval resolver separately with its original receiver', async () => {
  const receivers: object[] = [];
  const artifact = defineSproutPackage({tools: [defineTool({
    ...definition,
    resolveApproval: function (this: object, input: {value: string}, receivedContext: SproutToolContext): 'critical' {
      receivers.push(this);
      assert.equal(input.value, 'delete');
      assert.equal(receivedContext, context);
      return 'critical';
    },
  })]});
  class RecordingRuntime extends SproutPackageRuntimeService {
    readonly calls: SproutPackageHandlerInvocation[] = [];

    protected override invokePackageHandler(
      invocation: SproutPackageHandlerInvocation,
      handler: SproutPackageExecutableHandler,
      receiver: object,
      args: readonly unknown[],
    ): unknown {
      this.calls.push(invocation);
      return super.invokePackageHandler(invocation, handler, receiver, args);
    }
  }
  const runtime = new RecordingRuntime(artifact);
  const live = runtime.getSproutPackageContribution().tools[0];
  assert.equal(await live?.resolveApproval?.({value: 'delete'}, context), 'critical');
  assert.deepEqual(receivers, [artifact.tools[0]]);
  assert.deepEqual(runtime.calls, [{
    descriptorKind: 'tool', descriptorId: definition.id, operation: 'resolveApproval',
  }]);
});
