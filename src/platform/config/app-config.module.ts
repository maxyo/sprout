import {Global, Module} from '@nestjs/common';
import {AppConfig, validateAppConfig} from './app.config';
import {loadConfigFile, populateConfig, type RawConfig} from './config-loader';

export const RAW_CONFIG = Symbol('RAW_CONFIG');

@Global()
@Module({
    providers: [
        {
            provide: RAW_CONFIG,
            useFactory: (): RawConfig => loadConfigFile(process.env.CONFIG_FILE),
        },
        {
            provide: AppConfig,
            inject: [RAW_CONFIG],
            useFactory: (raw: RawConfig): AppConfig => validateAppConfig(populateConfig(new AppConfig(), raw)),
        },
    ],
    exports: [
        AppConfig,
        RAW_CONFIG,
    ],
})
export class AppConfigModule {}
