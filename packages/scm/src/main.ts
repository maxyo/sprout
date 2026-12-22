import 'reflect-metadata';
import {Module} from '@nestjs/common';
import {
    SPROUT_INTEGRATION_HTTP_CAPABILITY,
    SproutPackage,
    provideSproutAgentDirectory,
    getSchemas,
    provideSproutContracts,
    provideSproutHostCapabilities,
    provideSproutWorkflowDirectory,
} from '@sprout/sdk/package';
import * as contracts from './contracts';
import {GitLabModule} from './integrations/gitlab';

@SproutPackage({
    metadata: {
        apiVersion: 1,
        name: '@sprout/scm',
        version: '3.0.0',
        engineRange: '^5.1.0',
        sdkRange: '^1.0.0',
        dependencies: [
            {
                name: '@sprout/core',
                range: '^3.0.0',
            },
        ],
        workflows: {
            directory: 'workflows',
        },
        agents: {directory: 'agents'},
    },
})
@Module({
    imports: [
        GitLabModule,
    ],
    providers: [
        provideSproutAgentDirectory('agents'),
        provideSproutWorkflowDirectory('workflows'),
        provideSproutContracts(getSchemas(contracts)),
        provideSproutHostCapabilities([
            SPROUT_INTEGRATION_HTTP_CAPABILITY,
        ]),
    ],
})
export class SproutPackageModule {}
