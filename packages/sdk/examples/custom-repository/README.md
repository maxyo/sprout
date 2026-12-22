# Custom Repository Example

External module repositories should depend on `@sprout/sdk` and import only from the documented package entrypoints.

```ts
import {SDK_MINIMUM_CORE_VERSION, SDK_VERSION_METADATA, validateExtensionManifest} from '@sprout/sdk';
import {isSdkApiCompatible} from '@sprout/sdk/compatibility';
import {checkExtensionCompatibility} from '@sprout/sdk/extensions';
import {IntegrationProviderIdSchema} from '@sprout/sdk/integrations';
import {McpToolGrantSchema} from '@sprout/sdk/tools';
import {SDK_PUBLIC_API_VERSION} from '@sprout/sdk/version';

export const compatible = isSdkApiCompatible({
  publicApiVersion: `^${SDK_PUBLIC_API_VERSION}`,
});
```

The companion `external-module.ts` file defines a full typed manifest. The
`sprout.module.json` file shows the repository-root manifest location
loaded by Sprout when a Git catalog is configured.

These manifests include:

- module metadata and capabilities
- a NestJS module entrypoint for exported runtime resources
- workflow directories that Sprout scans for workflow definitions
- network, integration, filesystem and credential-reference permissions
- SDK, core and module compatibility ranges
- Node, memory and disk resource requirements
- representative integration provider metadata, unified Tool metadata/handler types, Tool effects and surfaces, redaction, and workflow-local grants

Run `validateExtensionManifest(manifestInput, {coreVersion: SDK_MINIMUM_CORE_VERSION})` before loading a custom repository. Validation errors are structured and safe for logs or UI because they do not echo submitted values.

This example is compiled by the repository SDK tests against the built package artifacts to verify the external consumption path.
