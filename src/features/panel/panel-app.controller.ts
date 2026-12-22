import {Controller, Get, Header, Inject, NotFoundException, Res} from '@nestjs/common';
import type {Response} from 'express';
import {AppConfig} from '../../platform/config/app.config';
import {panelAssetsPresent} from './panel-assets';
import {PANEL_ASSETS_DIRECTORY} from './panel.tokens';

/**
 * History fallback for the SPA. Only `/panel` and everything under it reaches
 * this controller, so `/health`, `/metrics`, `/webhooks` and the integration
 * OAuth callback keep their own handlers.
 */
@Controller('panel')
export class PanelAppController {
    constructor(
        private readonly config: AppConfig,
        @Inject(PANEL_ASSETS_DIRECTORY) private readonly assetsDirectory: string,
    ) {}

    @Get()
    @Header('Cache-Control', 'no-store')
    index(@Res() response: Response): void {
        this.sendIndex(response);
    }

    @Get('*rest')
    @Header('Cache-Control', 'no-store')
    fallback(@Res() response: Response): void {
        this.sendIndex(response);
    }

    private sendIndex(response: Response): void {
        if (!this.config.panelEnabled || !panelAssetsPresent(this.assetsDirectory)) {
            throw new NotFoundException();
        }
        response.sendFile('index.html', {root: this.assetsDirectory});
    }
}
