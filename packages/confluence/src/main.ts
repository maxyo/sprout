import 'reflect-metadata';
import {Module} from '@nestjs/common';
import {
    SproutPackage,
    provideSproutAgentDirectory,
    getSchemas,
    provideSproutContracts,
} from '@sprout/sdk/package';
import * as contracts from './contracts';
import {ConfluenceToolsModule} from './tools';

@SproutPackage({
    metadata: {
        apiVersion: 1,
        name: '@sprout/confluence',
        version: '3.0.0',
        engineRange: '^5.0.0',
        sdkRange: '^1.0.0',
        dependencies: [{name: '@sprout/core', range: '^3.0.0'}],
        agents: {directory: 'agents'},
    },
})
@Module({
    imports: [ConfluenceToolsModule],
    providers: [
        provideSproutAgentDirectory('agents'),
        provideSproutContracts(getSchemas(contracts)),
    ],
})
export class SproutPackageModule {}
