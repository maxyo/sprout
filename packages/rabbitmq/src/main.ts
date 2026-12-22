import 'reflect-metadata';
import {Module} from '@nestjs/common';
import {
    SproutPackage, provideSproutAgentDirectory, provideSproutHostCapabilities,
    SPROUT_INTEGRATION_HTTP_CAPABILITY,
} from '@sprout/sdk/package';
import {RabbitMqClient} from './rabbitmq-client';
import {RabbitMqIntegration, RabbitMqTools} from './rabbitmq-tools';

@SproutPackage({metadata: {
    apiVersion: 1, name: '@sprout/rabbitmq', version: '1.0.0', engineRange: '^5.0.0', sdkRange: '^1.0.0',
    dependencies: [], agents: {directory: 'agents'},
}})
@Module({providers: [RabbitMqClient, RabbitMqIntegration, RabbitMqTools,
    provideSproutAgentDirectory('agents'),
    provideSproutHostCapabilities([SPROUT_INTEGRATION_HTTP_CAPABILITY]),
]})
export class SproutPackageModule {}
