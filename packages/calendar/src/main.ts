import 'reflect-metadata';
import {Module} from '@nestjs/common';
import {
    provideSproutAgentDirectory,
    provideSproutHostCapabilities,
    SproutPackage,
} from '@sprout/sdk/package';
import {
    GoogleCalendarModule,
} from './integrations/google/google-calendar.module';

@SproutPackage({
    metadata: {
        apiVersion: 1,
        name: '@sprout/calendar',
        version: '2.0.0',
        engineRange: '^5.0.0',
        sdkRange: '^1.0.0',
        dependencies: [],
        agents: {directory: 'agents'},
    },
})
@Module({
    imports: [GoogleCalendarModule],
    providers: [
        provideSproutAgentDirectory('agents'),
        provideSproutHostCapabilities(['integration.http']),
    ],
})
export class SproutPackageModule {}
