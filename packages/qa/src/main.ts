import 'reflect-metadata';
import {Module} from '@nestjs/common';
import {
    getSchemas,
    provideSproutContracts,
    provideSproutHostCapabilities,
    provideSproutWorkflowDirectory,
    SPROUT_INTEGRATION_HTTP_CAPABILITY,
    SproutPackage,
} from '@sprout/sdk/package';
import * as contracts from './contracts';
import {QaIntegrationsModule} from './integrations/qa-integrations.module';
import {TRACE_TOOL_CALLS_CAPABILITY} from './contracts/capabilities';
import {QaToolsModule} from './tools/qa-tools.module';

@SproutPackage({
    metadata: {
        apiVersion: 1,
        name: '@sprout/qa',
        version: '3.0.0',
        engineRange: '^5.0.0',
        sdkRange: '^1.0.0',
        dependencies: [
            {name: '@sprout/core', range: '^3.0.0'},
            {name: '@sprout/scm', range: '^3.0.0'},
        ],
        workflows: {
            directory: 'workflows',
        },
    },
})
@Module({
    imports: [
        QaIntegrationsModule,
        QaToolsModule,
    ],
    providers: [
        provideSproutWorkflowDirectory('workflows'),
        provideSproutContracts(getSchemas(contracts)),
        provideSproutHostCapabilities([
            SPROUT_INTEGRATION_HTTP_CAPABILITY,
            TRACE_TOOL_CALLS_CAPABILITY,
        ]),
    ],
})
export class SproutPackageModule {}
