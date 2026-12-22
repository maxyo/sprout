import {existsSync} from 'node:fs';
import {join, resolve} from 'node:path';

export const PANEL_ROUTE_PREFIX = '/panel';
export const PANEL_ASSETS_ROUTE_PREFIX = '/panel/assets';

/**
 * The SPA is emitted by Vite into `dist/panel`, next to the compiled server.
 * This file lands in `dist/features/panel`, so the bundle is two levels up.
 */
export function resolvePanelAssetsDirectory(): string {
    return resolve(__dirname, '..', '..', 'panel');
}

export function panelIndexHtmlPath(assetsDirectory: string): string {
    return join(assetsDirectory, 'index.html');
}

export function panelAssetsPresent(assetsDirectory: string): boolean {
    return existsSync(panelIndexHtmlPath(assetsDirectory));
}
