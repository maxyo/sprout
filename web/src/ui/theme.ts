import {theme as antdTheme} from 'antd';
import type {ThemeConfig} from 'antd';

export type PanelColorScheme = 'light' | 'dark';

/**
 * Seed tokens are the single source of our visual identity. Everything else in
 * the kit derives from them, so restyling the panel means editing this object
 * rather than hunting component overrides.
 */
const SEED = {
    colorPrimary: '#087f76',
    colorInfo: '#147ca8',
    colorSuccess: '#238768',
    colorWarning: '#d99a2b',
    colorError: '#d9534f',
    borderRadius: 12,
    fontFamily:
        "'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif",
    fontFamilyCode: "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
} as const;

export function buildPanelTheme(scheme: PanelColorScheme): ThemeConfig {
    return {
        algorithm: scheme === 'dark' ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm,
        token: {
            ...SEED,
            wireframe: false,
            colorPrimary: scheme === 'dark' ? '#64dfc3' : SEED.colorPrimary,
            colorInfo: scheme === 'dark' ? '#6ec6ee' : SEED.colorInfo,
            colorBgLayout: scheme === 'dark' ? '#08121f' : '#f3f6fa',
            colorBgContainer: scheme === 'dark' ? '#111f30' : '#ffffff',
            colorBgElevated: scheme === 'dark' ? '#16283b' : '#ffffff',
            colorBorder: scheme === 'dark' ? '#354a61' : '#ced9e5',
            colorBorderSecondary: scheme === 'dark' ? '#26374c' : '#e0e7ef',
            colorText: scheme === 'dark' ? '#e6eef7' : '#172b42',
            colorTextSecondary: scheme === 'dark' ? '#93a7bd' : '#62758b',
            controlHeight: 36,
            controlHeightLG: 44,
            fontSize: 13,
        },
        components: {
            Layout: {
                headerHeight: 48,
                headerPadding: '0 16px',
            },
            Table: {
                cellPaddingBlockSM: 10,
                headerBg: scheme === 'dark' ? '#142438' : '#f6f9fc',
                rowHoverBg: scheme === 'dark' ? '#182d40' : '#f0f8f7',
            },
            Card: {paddingLG: 22},
            Button: {
                primaryColor: scheme === 'dark' ? '#081b23' : '#ffffff',
                fontWeight: 600,
                primaryShadow: '0 3px 8px rgb(8 127 118 / 16%)',
            },
            Input: {activeShadow: '0 0 0 3px rgb(8 127 118 / 12%)'},
            Select: {optionSelectedBg: scheme === 'dark' ? '#173b3e' : '#e3f4f0'},
        },
    };
}

export const PANEL_COLOR_SCHEME_STORAGE_KEY = 'sprout.panel.colorScheme';

export function readStoredColorScheme(): PanelColorScheme | null {
    try {
        const stored = window.localStorage.getItem(PANEL_COLOR_SCHEME_STORAGE_KEY);
        return stored === 'light' || stored === 'dark' ? stored : null;
    } catch {
        return null;
    }
}

export function storeColorScheme(scheme: PanelColorScheme): void {
    try {
        window.localStorage.setItem(PANEL_COLOR_SCHEME_STORAGE_KEY, scheme);
    } catch {
        // Private browsing and blocked site data are not errors for a preference.
    }
}
