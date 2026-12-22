import {PanelConnectionsModule} from './connections/panel-connections.module';
import {PanelTeamsModule} from './panel-teams.module';
import {PanelGitModule} from './panel-git.module';
import {APP_FILTER} from '@nestjs/core';
import {PanelHttpExceptionFilter, PanelResponseHeadersMiddleware} from './panel-http.filter';
import {Module, type MiddlewareConsumer, type NestModule} from '@nestjs/common';
import {DiagnosticsModule} from '../diagnostics/diagnostics.module';
import {resolvePanelAssetsDirectory} from './panel-assets';
import {PanelAppController} from './panel-app.controller';
import {PanelBootstrapController} from './panel-bootstrap.controller';
import {PANEL_ASSETS_DIRECTORY} from './panel.tokens';
import {PanelAuthModule} from './panel-auth.module';
import {PanelOperationsModule} from './panel-operations.module';
import {PanelAnalyticsModule} from './panel-analytics.module';
import {PanelEditingModule} from './panel-editing.module';

@Module({
    imports: [PanelConnectionsModule, PanelTeamsModule, DiagnosticsModule, PanelAuthModule, PanelOperationsModule, PanelAnalyticsModule, PanelEditingModule, PanelGitModule],
    controllers: [PanelBootstrapController, PanelAppController],
    providers: [
        {provide: APP_FILTER, useClass: PanelHttpExceptionFilter},
        {
            provide: PANEL_ASSETS_DIRECTORY,
            useFactory: (): string => resolvePanelAssetsDirectory(),
        },
    ],
})
export class PanelModule implements NestModule {
    configure(consumer: MiddlewareConsumer): void {
        consumer.apply(PanelResponseHeadersMiddleware).forRoutes('api/panel/{*path}');
    }
}
