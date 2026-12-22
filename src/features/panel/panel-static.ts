import {Logger} from '@nestjs/common';
import type {NestExpressApplication} from '@nestjs/platform-express';
import type {ServerResponse} from 'node:http';
import {sep} from 'node:path';
import type {AppConfig} from '../../platform/config/app.config';
import {PANEL_ROUTE_PREFIX, panelAssetsPresent, resolvePanelAssetsDirectory} from './panel-assets';

const IMMUTABLE_MAX_AGE_SECONDS = 31_536_000;
const FINGERPRINTED_SEGMENT = `${sep}assets${sep}`;

/**
 * Mounts the built SPA under `/panel`. `index: false` keeps `index.html` in the
 * hands of `PanelAppController`, so the history fallback and the cache headers
 * for the entry document are decided in exactly one place.
 */
export function applyPanelStaticAssets(app: NestExpressApplication, config: AppConfig): void {
    const logger = new Logger('Panel');
    if (!config.panelEnabled) return;

    const directory = resolvePanelAssetsDirectory();
    if (!panelAssetsPresent(directory)) {
        logger.warn(
            `panel.enabled is true but no SPA bundle was found in ${directory} — run "npm run build:web".`,
        );
        return;
    }

    app.useStaticAssets(directory, {
        prefix: PANEL_ROUTE_PREFIX,
        index: false,
        redirect: false,
        setHeaders: (response: ServerResponse, filePath: string): void => {
            const cacheControl = filePath.includes(FINGERPRINTED_SEGMENT)
                ? `public, max-age=${String(IMMUTABLE_MAX_AGE_SECONDS)}, immutable`
                : 'no-store';
            response.setHeader('Cache-Control', cacheControl);
        },
    });

    logger.log(`Panel SPA served from ${directory} at ${PANEL_ROUTE_PREFIX}`);
}
