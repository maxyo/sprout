import 'reflect-metadata';
import {Module} from '@nestjs/common';
import {provideSproutWorkflowDirectory, SproutPackage} from '@sprout/sdk/package';

@SproutPackage({
    metadata: {
        apiVersion: 1,
        name: '@sprout/analysis',
        version: '1.0.0',
        engineRange: '^5.0.0',
        sdkRange: '^1.0.0',
        dependencies: [
            {name: '@sprout/core', range: '^3.0.0'},
            {name: '@sprout/confluence', range: '^3.0.0'},
            {name: '@sprout/jira', range: '^3.0.0'},
            {name: '@sprout/scm', range: '^3.0.0'},
        ],
        workflows: {
            directory: 'workflows',
        },
    },
})
@Module({providers: [provideSproutWorkflowDirectory('workflows')]})
export class SproutPackageModule {}
