import 'reflect-metadata';
import {Module} from '@nestjs/common';
import {
    SproutPackage,
    provideSproutAgentDirectory,
    getSchemas,
    provideSproutContracts,
    provideSproutWorkflowDirectory,
} from '@sprout/sdk/package';
import * as contracts from './contracts';
import {JiraModule} from './jira.module';

@SproutPackage({
    metadata: {
        apiVersion: 1,
        name: '@sprout/jira',
        version: '3.0.0',
        engineRange: '^5.0.0',
        sdkRange: '^1.0.0',
        dependencies: [
            {name: '@sprout/core', range: '^3.0.0'},
            {name: '@sprout/confluence', range: '^3.0.0'},
            {name: '@sprout/scm', range: '^3.0.0'},
        ],
        workflows: {
            directory: 'workflows',
        },
        agents: {directory: 'agents'},
    },
})
@Module({
    imports: [JiraModule],
    providers: [
        provideSproutAgentDirectory('agents'),
        provideSproutWorkflowDirectory('workflows'),
        provideSproutContracts(getSchemas(contracts)),
    ],
})
export class SproutPackageModule {}
