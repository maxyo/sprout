import 'reflect-metadata';
import {Module} from '@nestjs/common';
import {SproutPackage, provideSproutAgentDirectory} from '@sprout/sdk/package';
import {DatabaseModule} from './database.module';

@SproutPackage({
    metadata: {
        apiVersion: 1,
        name: '@sprout/database',
        version: '2.0.0',
        engineRange: '^5.0.0',
        sdkRange: '^1.0.0',
        dependencies: [],
        agents: {directory: 'agents'},
    },
})
@Module({
    imports: [DatabaseModule],
    providers: [provideSproutAgentDirectory('agents')],
})
export class SproutPackageModule {}
