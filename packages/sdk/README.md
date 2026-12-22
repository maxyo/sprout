# Sprout SDK

`@sprout/sdk` is the public boundary for Sprout packages and team-owned custom
repositories. It exposes stable schemas, decorators, descriptor types, and
compatibility helpers without exposing credentials, workflow-engine services,
or privileged host APIs.

## Installation and imports

Install the published SDK as a normal dependency or peer dependency:

```sh
npm install @sprout/sdk
```

For local development in this repository, use the workspace package. Build and
pack it with:

```sh
npm run build:sdk
npm run pack:sdk
```

The root entrypoint is the normal import surface:

```ts
import {
  Tool,
  SDK_VERSION_METADATA,
  type SproutToolContext,
  type SproutMutationToolContext,
} from '@sprout/sdk';
```

Focused consumers may use these public subpaths:

- `@sprout/sdk/version`
- `@sprout/sdk/version-range`
- `@sprout/sdk/compatibility`
- `@sprout/sdk/extensions`
- `@sprout/sdk/entities`
- `@sprout/sdk/integrations`
- `@sprout/sdk/tools`
- `@sprout/sdk/storages`
- `@sprout/sdk/package`
- `@sprout/sdk/package.json`

Agents and workflows invoke the same Tool descriptors and handlers; the SDK has
no second callable API or callable-specific subpath.

## Module-first packages

A Sprout package is a prebuilt npm package whose exact `src/main.ts` export
`SproutPackageModule` owns the authoritative Sprout metadata. There is no custom
`manifest.json`. `package.json` owns npm transport and dependency metadata;
`@SproutPackage` owns the engine range and package contribution.

```ts
import {Injectable, Module} from '@nestjs/common';
import {
  Tool,
  type SproutMutationToolContext,
  type SproutToolContext,
} from '@sprout/sdk';
import {
  SproutPackage,
  defineContract,
  getSchemas,
  provideSproutContracts,
  provideSproutWorkflowDirectory,
  z,
} from '@sprout/sdk/package';
import {ExampleClient} from './integrations/example-client';

const ReadInputSchema = z.object({id: z.string().min(1)}).strict();
const ResultSchema = defineContract(
  'sprout://contracts/example-result',
  z.object({id: z.string(), published: z.boolean()}).strict(),
);

@Injectable()
class ExampleTools {
  constructor(private readonly client: ExampleClient) {}

  @Tool({
    name: 'get_example',
    description: 'Read an example by id.',
    input: ReadInputSchema,
    output: ResultSchema,
    effect: 'read',
    idempotent: true,
    surfaces: ['agent', 'workflow'],
  })
  async getExample(rawInput: unknown, context: SproutToolContext) {
    const input = ReadInputSchema.parse(rawInput);
    return ResultSchema.parse(await this.client.get(input, context));
  }

  @Tool({
    name: 'publish_example',
    description: 'Publish an example exactly once.',
    input: ReadInputSchema,
    output: ResultSchema,
    effect: 'mutation',
    idempotent: true,
    approvalFloor: 'normal',
    surfaces: ['workflow'],
  })
  async publishExample(rawInput: unknown, context: SproutMutationToolContext) {
    const input = ReadInputSchema.parse(rawInput);
    return ResultSchema.parse(
      await this.client.publish(input, {
        context,
        idempotencyKey: context.action.idempotencyKey,
      }),
    );
  }
}

@Module({
  providers: [
    ExampleClient,
    ExampleTools,
    // In a real package this is `getSchemas(contracts)` over the
    // `src/contracts` barrel; a single-file example names them directly.
    provideSproutContracts(getSchemas({ResultSchema})),
    provideSproutWorkflowDirectory('workflows'),
  ],
})
class ExampleModule {}

@SproutPackage({
  metadata: {
    apiVersion: 1,
    name: '@sprout/example',
    version: '1.0.0',
    engineRange: '^5.0.0',
    sdkRange: '^1.0.0',
    dependencies: [],
    workflows: {directory: 'workflows'},
  },
})
@Module({imports: [ExampleModule]})
export class SproutPackageModule {}
```

The package name and version attached to the module must match `package.json`.
Sprout dependency ranges and the SDK peer range are read from `package.json`.
The runtime does not install dependencies or compile TypeScript.

The loader collects an immutable static recovery blueprint recursively from
decorated provider classes and binds live handlers to the exact singleton
instances created by their owning Nest modules. Constructor injection, provider
scope, and module ownership therefore apply to every handler. Static and live
collection must produce identical descriptor and schema identities.

`@Tool`, `@Webhook`, and `@Trigger` decorate provider methods.
`@PackageIntegration` decorates a connector service that explicitly implements
`SproutIntegrationConnector<TConfig, TCredential>`. Contracts, memory
entities/relations, invocation schemas, workflow and agent directories, and
host capabilities use the matching `provideSprout*` value providers.

## Unified Tool descriptor

`@Tool` metadata is normalized into one collected `SproutTool` descriptor. The
decorator field is `name`; its exact value becomes `SproutTool.id`. A descriptor
contains exactly one input schema or `inputContractId`, and exactly one output
schema or `outputContractId`.

Required execution metadata is explicit:

- `effect` is `read` or `mutation`;
- `idempotent` records the real provider operation property and has no inferred
  default;
- `surfaces` is a non-empty subset of `agent` and `workflow`;
- a mutation declares `approvalFloor` as `none`, `normal`, or `critical`;
- a read Tool cannot declare `approvalFloor` or `resolveApproval`.

A mutation can additionally declare `resolveApproval(input, context)` in
`@Tool` metadata or `defineTool`. It receives `SproutToolContext` before an action
exists and returns `none`, `normal`, or `critical`, synchronously or as a promise.
The literal `approvalFloor` is still required. The host validates the resolved
level and combines it with the floor and its approval policy. Resolver callbacks
belong to the immutable package handler identity and use the live Nest provider
instance when declared through `@Tool`; artifact-only callbacks cannot execute.
The host-only `approval` field remains forbidden for package Tools.

Optional descriptor metadata includes `integrationIds`, `visibility`,
`redaction`, and `annotations`. `visibility.allowedAgents` and
`visibility.allowedWorkflows` can further constrain exact callers. Duplicated
IDs, unavailable integration bindings, invalid schema selections, or
inconsistent metadata reject catalog activation.

The same handler is used from both surfaces. `SproutToolContext` is a
discriminated union:

```ts
async function inspectOrigin(context: SproutToolContext) {
  if (context.origin.kind === 'agent') {
    return context.origin.agentName;
  }
  return `${context.origin.workflow.name}:${context.origin.stepId}`;
}
```

The narrower public types are `SproutAgentToolContext` and
`SproutWorkflowToolContext`; their origin types are `AgentToolOrigin` and
`WorkflowToolOrigin`. Context includes the cancellation signal, host dispatcher,
exact caller, exact package snapshot, and exact bound integrations. It never
fabricates an agent identity for a workflow call.

A mutation handler receives `SproutMutationToolContext`, which adds
`SproutMutationActionContext`. Use `context.action.idempotencyKey` for an
external idempotency key when supported. Approval, durable state, fencing,
retry admission, and recovery remain host-owned. The workflow runtime
automatically executes every mutation Tool step through its action journal;
standalone agent/MCP mutation calls use central MCP approval and invoke the
package handler directly.

Agent availability is fail-closed: a descriptor admitting the `agent` surface
is still unavailable until its exact ID is included in `AgentConfig.tools[]`.
A workflow calls the same ID through DSL v3:

```yaml
dslVersion: 3
name: example-flow

steps:
  read:
    tool: get_example
    with:
      id: ${inputs.id}

  publish:
    tool: publish_example
    with:
      id: ${steps.read.output.id}
```

Both steps expose their validated business result through
`steps.<id>.output`; durable execution details are not part of the normal Tool
output. Source workflows use DSL v3, compile to graph v8, and run on workflow
engine 5.

For descriptor-table consumers, the equivalent public types are `SproutTool`,
`SproutToolDefinition`, and `defineTool`. New Nest packages normally use
`@Tool`, so their handler participates in constructor injection.

## Contracts and integrations

Package-owned Zod schemas and inline workflow JSON Schemas coexist in one
catalog. The loader converts Zod to canonical Draft 2020-12 JSON Schema.
`contractRef()` creates a checked cross-contract `$ref`; a cross-package
reference requires a direct package dependency. Duplicate contract or Tool IDs
reject the complete candidate catalog.

Handlers receive invocation-local package data and exact integration bindings
through their context. External I/O must use `context.host.invoke(...)`; the
canonical HTTP capability is `integration.http` with operation `request`.
Repository-backed integrations may declare `repositoryAuth`; the host invokes
it only against the exact persisted connection binding and keeps returned Git
credentials ephemeral.

Integration connection contracts contain identifiers only. `connectionRef` is
an immutable, opaque, non-secret reference. `connectionAlias` is mutable
authoring/display data accepted only by the trusted-interactive selector and is
never authority. These contracts never carry internal connection IDs, tokens,
passwords, URLs, DSNs, or driver configuration.

Packages may bundle normal npm and Node dependencies. Package code is trusted
in-process code, not a security sandbox. Provider I/O should still use host
capabilities so exact connection binding, credentials, audit, and network policy
remain enforceable. Immutable remote pins, content digests, verified signatures,
and npm integrity evidence form the remote-package trust boundary.

## Redaction and visibility

Tool redaction paths accept dot-separated object paths and wildcard segments
such as `*.settings`. `ToolRedactionSchema` describes input and output fields
that are redacted from retained payloads. Tool requests and responses are
retained when call logging is enabled; there is no tool-level payload omission
policy. `redactToolPayload` applies the shared redaction behavior.

`McpToolVisibilitySchema` contains channel and caller constraints, including
exact agent and workflow allowlists. Visibility is an additional restriction;
it does not grant an agent a Tool that is absent from `AgentConfig.tools[]`.
Credential-bearing runtime payloads remain private core contracts.

## Memory entities and relations

Use `defineEntity`, `defineRelation`, and `provideSproutEntities` for
package-local memory graph declarations.

- An entity chooses exactly one payload mechanism: inline `schema` or an exact
  `contractId`.
- `searchable`, `embeddings`, and `identity` declare full-text fields, vector
  slots, and uniqueness fields.
- `memoryGuidance: {write, recall, update}` owns the entity's rules for choosing
  subjects, relations, evidence and update behavior. Each phase has 1–8 rules
  of at most 1,000 characters. Rules enter the model catalog and explicit
  contract; formation receives the write and update phases without truncation.
- `contextSubject: {fields, labels?}` opts an entity into active conversation
  subject resolution. Fields must name 1–8 string or string-array payload
  properties. Optional labels (1–8 strings of at most 64 characters) distinguish
  types with the same object name: `service admin-backend` can identify a Service
  while the unqualified name remains ambiguous with its repository.
- A relation declares `from`, `to`, optional cardinality, and an optional data
  schema.
- Memory system and dimension property names exported by the SDK are reserved.

The host owns the `memory_recall`, `memory_remember`, `memory_correct`, and
`memory_forget` Tools. Packages contribute graph schema, not a competing memory
implementation.

## Version and extension metadata

`SDK_VERSION_METADATA` exposes the SDK package version, public API version, and
minimum core version. `isSdkApiCompatible` and `satisfiesVersionRange` accept
exact versions and standard ranges such as `^3.0.0`, `~3.0.0`,
`>=3.0.0 <4.0.0`, and `*`.

```ts
import {SDK_VERSION_METADATA, isSdkApiCompatible} from '@sprout/sdk';

if (!isSdkApiCompatible({
  publicApiVersion: `^${SDK_VERSION_METADATA.publicApiVersion}`,
})) {
  throw new Error('Unsupported Sprout SDK API version');
}
```

External extension manifests are data-only declarations of tools, workflows,
integrations, permissions, compatibility, and resource requirements. They must
never contain credentials, tokens, authorization headers, or private runtime
objects. Executable package capabilities still enter the runtime through the
module-first Tool API described above.

## Source layout and checks

The recommended layout is `src/main.ts`, `src/contracts/**/*.ts`,
`src/domain/**/*.ts`, `src/tools/**/*.ts`, and `src/integrations/**/*.ts`, with
workflow assets under `workflows/**/*.yaml`. Generated `dist/` output is
gitignored. Each package provides `clean`, `typecheck`, `build`, `prepack`, and
`pack:check` scripts.

See [Sprout package architecture](../../docs/guide-development/24-packages.md) for
the host import, atomic activation, and recovery boundary.
