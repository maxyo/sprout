import 'reflect-metadata';
import {Module} from '@nestjs/common';
import {
    SproutPackage,
    provideSproutWorkflowDirectory,
} from '@sprout/sdk/package';
import {CoreContractsModule} from './core-contracts.module';
import {CoreToolsModule} from './tools/core-tools.module';

@SproutPackage({
    metadata: {
        apiVersion: 1,
        name: '@sprout/core',
        version: '3.0.0',
        engineRange: '^5.0.0',
        sdkRange: '^1.0.0',
        dependencies: [],
        workflows: {
            directory: 'workflows',
        },
    },
})
@Module({
    imports: [
        CoreContractsModule,
        CoreToolsModule,
    ],
    providers: [
        provideSproutWorkflowDirectory('workflows'),
    ],
})
export class SproutPackageModule {}
