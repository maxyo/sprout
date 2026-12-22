import {Controller, Get, NotFoundException} from '@nestjs/common';
import {ApplicationInfoService} from '../diagnostics/application-info.service';
import {AppConfig} from '../../platform/config/app.config';

export type PanelBootstrap = {
    name: string;
    version: string;
    revision: string | null;
    buildTime: string | null;
};

@Controller('api/panel')
export class PanelBootstrapController {
    constructor(
        private readonly config: AppConfig,
        private readonly applicationInfo: ApplicationInfoService,
    ) {}

    @Get('bootstrap')
    bootstrap(): PanelBootstrap {
        if (!this.config.panelEnabled) {
            throw new NotFoundException();
        }
        const info = this.applicationInfo.snapshot();
        return {
            name: info.name,
            version: info.version,
            revision: info.revision,
            buildTime: info.buildTime,
        };
    }
}
