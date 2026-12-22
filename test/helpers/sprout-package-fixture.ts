import {
    mkdirSync,
    writeFileSync,
} from 'node:fs';
import path from 'node:path';

export type SproutPackageFixtureDependency = Readonly<{
    name: string;
    range: string;
}>;

export type SproutPackageFixtureOptions = Readonly<{
    packageRoot: string;
    name: string;
    version?: string;
    engineRange?: string;
    sdkRange?: string;
    workflowsDirectory?: string;
    dependencies?: readonly SproutPackageFixtureDependency[];
    contributionExpression?: string;
    modulePrelude?: string;
    packageJson?: Readonly<Record<string, unknown>>;
}>;

export function writeSproutPackageFixture(
    options: SproutPackageFixtureOptions,
): void {
    const version = options.version ?? '1.0.0';
    const main = './dist/main.cjs';
    const dependencies = Object.fromEntries(
        (options.dependencies ?? []).map((dependency) => [dependency.name, dependency.range]),
    );
    mkdirSync(path.join(options.packageRoot, 'dist'), {recursive: true});
    mkdirSync(path.join(options.packageRoot, 'src', 'contracts'), {recursive: true});
    writeFileSync(
        path.join(options.packageRoot, 'package.json'),
        `${JSON.stringify({
            name: options.name,
            version,
            private: true,
            main,
            types: './dist/main.d.ts',
            ...(Object.keys(dependencies).length === 0 ? {} : {dependencies}),
            peerDependencies: {
                '@sprout/sdk': options.sdkRange ?? '^1.0.0',
            },
            ...options.packageJson,
        }, null, 2)}\n`,
        'utf8',
    );
    writeFileSync(
        path.join(options.packageRoot, main),
        sproutPackageModuleSource({
            name: options.name,
            version,
            engineRange: options.engineRange ?? '^5.0.0',
            sdkRange: options.sdkRange ?? '^1.0.0',
            dependencies: options.dependencies ?? [],
            workflowsDirectory: options.workflowsDirectory,
            contributionExpression: options.contributionExpression ?? '{}',
            modulePrelude: options.modulePrelude ?? '',
        }),
        'utf8',
    );
    writeFileSync(
        path.join(options.packageRoot, 'dist', 'main.d.ts'),
        'export declare class SproutPackageModule {}\n',
        'utf8',
    );
    writeFileSync(
        path.join(options.packageRoot, 'src', 'main.ts'),
        'export class SproutPackageModule {}\n',
        'utf8',
    );
    writeFileSync(
        path.join(options.packageRoot, 'src', 'contracts', 'index.ts'),
        'export {};\n',
        'utf8',
    );
}

function sproutPackageModuleSource(input: Readonly<{
    name: string;
    version: string;
    engineRange: string;
    sdkRange: string;
    dependencies: readonly SproutPackageFixtureDependency[];
    workflowsDirectory?: string;
    contributionExpression: string;
    modulePrelude: string;
}>): string {
    const metadata = {
        apiVersion: 1,
        name: input.name,
        version: input.version,
        engineRange: input.engineRange,
        sdkRange: input.sdkRange,
        dependencies: input.dependencies,
        ...(input.workflowsDirectory === undefined
            ? {}
            : {workflows: {directory: input.workflowsDirectory}}),
    };
    return [
        `const {Injectable, Module} = require('@nestjs/common');`,
        `const {Tool} = require('@sprout/sdk');`,
        'const {',
        '  SproutDescriptorProvider,',
        '  SproutIntegrationDescriptor,',
        '  SproutPackage,',
        '  SproutTriggerDescriptor,',
        '  SproutWebhookDescriptor,',
        '  contractRef,',
        '  defineContract,',
        '  defineInputValidator,',
        '  defineIntegration,',
        '  defineSproutPackage,',
        '  defineTool,',
        '  defineTrigger,',
        '  defineWebhook,',
        '  getSchemas,',
        '  provideSproutContracts,',
        '  provideSproutHostCapabilities,',
        '  provideSproutInvocation,',
        '  provideSproutWorkflowDirectory,',
        '  z,',
        `} = require('@sprout/sdk/package');`,
        input.modulePrelude,
        `const contribution = defineSproutPackage(${input.contributionExpression});`,
        'const descriptorProviders = [];',
        'let descriptorProviderOrdinal = 0;',
        'function createDescriptorProviderClass() {',
        "  const name = `GeneratedSproutDescriptorProvider${descriptorProviderOrdinal++}`;",
        '  const providerClass = {[name]: class {}}[name];',
        '  SproutDescriptorProvider()(providerClass);',
        '  descriptorProviders.push(providerClass);',
        '  return providerClass;',
        '}',
        'function defineHandlerMethod(providerClass, propertyKey, handler) {',
        '  Object.defineProperty(providerClass.prototype, propertyKey, {',
        '    value: function(...args) {',
        '      return handler(...args);',
        '    },',
        '    configurable: true,',
        '    enumerable: false,',
        '    writable: false,',
        '  });',
        '  return Object.getOwnPropertyDescriptor(providerClass.prototype, propertyKey);',
        '}',
        'contribution.tools.forEach((descriptor, index) => {',
        '  const providerClass = createDescriptorProviderClass();',
        "  const propertyKey = `tool_${index}`;",
        '  const {kind: _kind, id, handler, ...definition} = descriptor;',
        '  const propertyDescriptor = defineHandlerMethod(providerClass, propertyKey, handler);',
        '  Tool({name: id, description: definition.description ?? id, ...definition})(',
        '    providerClass.prototype,',
        '    propertyKey,',
        '    propertyDescriptor,',
        '  );',
        '});',
        'contribution.webhooks.forEach((descriptor, index) => {',
        '  const providerClass = createDescriptorProviderClass();',
        "  const propertyKey = `webhook_${index}`;",
        '  const {kind: _kind, verifyAndNormalize, ...definition} = descriptor;',
        '  const propertyDescriptor = defineHandlerMethod(providerClass, propertyKey, verifyAndNormalize);',
        '  SproutWebhookDescriptor(definition)(providerClass.prototype, propertyKey, propertyDescriptor);',
        '});',
        'contribution.triggers.forEach((descriptor, index) => {',
        '  const providerClass = createDescriptorProviderClass();',
        "  const propertyKey = `trigger_${index}`;",
        '  const {kind: _kind, idempotencyKey, ...definition} = descriptor;',
        '  const propertyDescriptor = defineHandlerMethod(providerClass, propertyKey, idempotencyKey);',
        '  SproutTriggerDescriptor(definition)(providerClass.prototype, propertyKey, propertyDescriptor);',
        '});',
        'contribution.integrations.forEach((descriptor) => {',
        '  const providerClass = createDescriptorProviderClass();',
        '  const {kind: _kind, connector, ...definition} = descriptor;',
        '  const methods = {};',
        "  for (const methodName of ['getOAuthConfig', 'isPatAvailable', 'getPatHints', 'validatePat', 'isUsernamePasswordAvailable', 'getUsernamePasswordHints', 'validateUsernamePassword', 'resolveRepositoryAuth']) {",
        '    const handler = connector[methodName];',
        "    if (typeof handler !== 'function') continue;",
        '    methods[methodName] = methodName;',
        '    defineHandlerMethod(providerClass, methodName, handler);',
        '  }',
        '  SproutIntegrationDescriptor({descriptor: definition, methods})(providerClass);',
        '});',
        'const moduleProviders = [',
        '  ...descriptorProviders,',
        '  ...(contribution.contracts.length === 0 ? [] : [provideSproutContracts(contribution.contracts)]),',
        '  ...(contribution.invocation === undefined ? [] : [provideSproutInvocation(contribution.invocation)]),',
        '  ...(contribution.requiredHostCapabilities.length === 0',
        '    ? []',
        '    : [provideSproutHostCapabilities(contribution.requiredHostCapabilities)]),',
        ...(input.workflowsDirectory === undefined
            ? []
            : [`  provideSproutWorkflowDirectory(${JSON.stringify(input.workflowsDirectory)}),`]),
        '];',
        'class SproutPackageModule {}',
        'Module({',
        '  providers: moduleProviders,',
        '})(SproutPackageModule);',
        'SproutPackage({',
        `  metadata: ${JSON.stringify(metadata)},`,
        '})(SproutPackageModule);',
        'module.exports = {SproutPackageModule};',
        '',
    ].filter((line) => line.length > 0).join('\n');
}
